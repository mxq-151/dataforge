/**
 * 问数语义规约资源检索（第 1 步）：把用户问题拆成最小粒度关键词组，提交
 * `POST /semspec/ask-data/search`，获取 Top 表及其完整语义规约（字段/指标/清洗规则/质检规则/血缘）、
 * 候选资源与 warnings。
 *
 * 契约见 dataforge-server docs/contracts/askdata-search.schema.json：
 * - 请求 `{question?, keywords, time?, top_k_tables?, publish_version?}`；
 * - keywords 为关键词组数组，每组是最小词数组（如 [["评分"],["订单","占比"],["下单","时间"]]）；
 *   时间词放 time，不进入 keywords；单字词必须与同组其他词组合；
 * - 响应 `{publish_version, top_tables[{score, table}], candidate_resources[], warnings[]}`，
 *   top_tables[].table 已是完整表语义规约，可直接据此选表并生成 SQL；
 * - 同一轮最多调用 3 次（调整 keywords/question/time 重试），每次成功检索都会清空本轮旧表语义规约与校验结果。
 */
import { defineTool, arrayOf, num, objSchema, str } from "../../sdk/define-tool"
import type {
  AskDataCandidateResourceVO,
  AskDataSearchRequestVO,
  AskDataSearchResponseVO,
  AskDataTableContextTableVO,
  AskDataTimeVO,
  AskDataTopTableVO,
  AskDataWarningVO,
} from "../../core/gateway/client"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import {
  MAX_RESOLVE_ATTEMPTS,
  MAX_WORKFLOW_ROUNDS,
  rememberDiscoveredVersion,
  requestedVersion,
} from "./state"

const MAX_KEYWORD_GROUPS = 16
const MAX_TERMS_PER_GROUP = 8
const MAX_TERM_LENGTH = 64
const MAX_TOP_K_TABLES = 10
const DEFAULT_TOP_K_TABLES = 5
const MAX_QUESTION_LENGTH = 512
const TIME_GRAINS = new Set(["day", "month", "none"])
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function optionalText(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须为字符串`)
  }
  const text = value.trim()
  if (!text) return undefined
  if (text.length > maxLength) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 长度不能超过 ${maxLength}`)
  }
  return text
}

function normalizeKeywords(value: unknown): string[][] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_ARGS: keywords 必填且不能为空（最小粒度关键词组数组，如 [[\"评分\"],[\"订单\",\"占比\"]]）",
    )
  }
  if (value.length > MAX_KEYWORD_GROUPS) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: keywords 最多 ${MAX_KEYWORD_GROUPS} 个关键词组`)
  }
  const groups: string[][] = []
  const seenGroups = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const rawGroup = value[i]
    const field = `keywords[${i}]`
    if (!Array.isArray(rawGroup)) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是字符串数组`)
    }
    if (rawGroup.length === 0) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 不能为空`)
    }
    if (rawGroup.length > MAX_TERMS_PER_GROUP) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 最多 ${MAX_TERMS_PER_GROUP} 个最小词`)
    }
    const terms: string[] = []
    for (const item of rawGroup) {
      if (typeof item !== "string") {
        throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 数组项必须为字符串`)
      }
      const text = item.trim()
      if (!text) continue
      if (text.length > MAX_TERM_LENGTH) {
        throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 单项长度不能超过 ${MAX_TERM_LENGTH}`)
      }
      if (!terms.includes(text)) terms.push(text)
    }
    if (terms.length === 0) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 不能为空`)
    }
    if (terms.length === 1 && Array.from(terms[0]).length === 1) {
      throw new ToolFailure(
        ErrCodes.E_ARGS,
        `E_ARGS: ${field} 单字词「${terms[0]}」不能单独成组，必须与同组其他词组成组合关键词（如 ["客户","州"]）`,
      )
    }
    const groupKey = terms.join("\u0001")
    if (seenGroups.has(groupKey)) continue
    seenGroups.add(groupKey)
    groups.push(terms)
  }
  if (groups.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: keywords 至少包含一个有效关键词组")
  }
  return groups
}

function normalizeTime(value: unknown): AskDataTimeVO | undefined {
  if (value === undefined || value === null) return undefined
  const root = asRecord(value)
  if (!root) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: time 必须是对象或 null")
  }
  const rangeText = optionalText(root.range_text, "time.range_text", MAX_TERM_LENGTH)
  const start = optionalText(root.start, "time.start", 10)
  const end = optionalText(root.end, "time.end", 10)
  for (const [field, date] of [["start", start], ["end", end]] as const) {
    if (date && !DATE_PATTERN.test(date)) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: time.${field} 必须为 yyyy-MM-dd 字符串`)
    }
  }
  if (start && end && start > end) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: time.start 不能晚于 time.end")
  }
  const grain = optionalText(root.grain, "time.grain", 16)
  if (grain && !TIME_GRAINS.has(grain)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: time.grain 仅支持 day / month / none")
  }
  const basis = optionalText(root.basis, "time.basis", MAX_TERM_LENGTH)
  const resolved: AskDataTimeVO = {
    ...(rangeText ? { range_text: rangeText } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(grain ? { grain: grain as AskDataTimeVO["grain"] } : {}),
    ...(basis ? { basis } : {}),
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined
}

function normalizeTopKTables(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_TOP_K_TABLES
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TOP_K_TABLES) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: top_k_tables 必须为 1–${MAX_TOP_K_TABLES} 的整数`)
  }
  return value
}

function parseTopTables(value: unknown): AskDataTopTableVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataTopTableVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    const rawTable = asRecord(record?.table)
    if (!record || !rawTable || typeof rawTable.asset_id !== "string" || !rawTable.asset_id.trim()) {
      continue
    }
    const score = typeof record.score === "number" && Number.isFinite(record.score) ? record.score : 0
    out.push({ score, table: rawTable as unknown as AskDataTableContextTableVO })
  }
  return out
}

function parseCandidateResources(value: unknown): AskDataCandidateResourceVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataCandidateResourceVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record || typeof record.asset_id !== "string" || !record.asset_id.trim()) continue
    const matched = Array.isArray(record.matched_keywords)
      ? record.matched_keywords.filter((term): term is string => typeof term === "string")
      : []
    out.push({
      asset_id: record.asset_id.trim(),
      asset_type: typeof record.asset_type === "string" ? record.asset_type : "",
      matched_keywords: matched,
    })
  }
  return out
}

function parseWarnings(value: unknown): AskDataWarningVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataWarningVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record || typeof record.code !== "string") continue
    out.push(record as AskDataWarningVO)
  }
  return out
}

function collectAllowedMetricIds(
  topTables: AskDataTopTableVO[],
  candidateResources: AskDataCandidateResourceVO[],
): string[] {
  const ids = new Set<string>()
  for (const item of topTables) {
    const metrics = Array.isArray(item.table.metrics) ? item.table.metrics : []
    for (const metric of metrics) {
      if (metric && typeof metric.asset_id === "string" && metric.asset_id) ids.add(metric.asset_id)
    }
  }
  for (const resource of candidateResources) {
    if (resource.asset_type === "metric" && resource.asset_id) ids.add(resource.asset_id)
  }
  return [...ids]
}

function collectAllowedCleaningIds(
  topTables: AskDataTopTableVO[],
  candidateResources: AskDataCandidateResourceVO[],
): string[] {
  const ids = new Set<string>()
  for (const item of topTables) {
    const rules = Array.isArray(item.table.cleaning_rules) ? item.table.cleaning_rules : []
    for (const rule of rules) {
      if (rule && typeof rule.asset_id === "string" && rule.asset_id) ids.add(rule.asset_id)
    }
  }
  for (const resource of candidateResources) {
    if (resource.asset_type === "rule" && resource.asset_id) ids.add(resource.asset_id)
  }
  return [...ids]
}

function tableLabel(table: AskDataTableContextTableVO): string {
  const qualified = table.qualified_name
    || (table.database && table.table_name ? `${table.database}.${table.table_name}` : table.table_name)
  const name = qualified ? `（${qualified}）` : ""
  const layer = table.layer ? ` [${String(table.layer).toUpperCase()}]` : ""
  return `${table.asset_id}${name}${layer}`
}

function buildInstruction(input: {
  topTables: AskDataTopTableVO[]
  candidateResources: AskDataCandidateResourceVO[]
  time?: AskDataTimeVO
  remainingResolveAttempts: number
  round: number
}): string {
  const { topTables, candidateResources, time, remainingResolveAttempts, round } = input
  const parts: string[] = []
  if (topTables.length === 0) {
    parts.push(
      "本次检索未命中任何候选资源与 Top 表：不得生成 SQL；请用业务语言向用户说明未检索到相关表/字段/指标/规则，并请其补充或调整问题描述。",
    )
    if (remainingResolveAttempts > 0) {
      parts.push(
        "可在本轮剩余次数内调整 keywords（按最小粒度拆分业务词、补充同义词/业务词、剔除时间词与泛词）后重试 data_resolve_metrics。",
      )
    }
  } else {
    const tableSummaries = topTables
      .slice(0, 5)
      .map((item, index) => `${index + 1}) score=${item.score}，table=${tableLabel(item.table)}`)
      .join("；")
    parts.push(
      `已返回 ${topTables.length} 张 Top 表（按 boost 得分降序）：${tableSummaries}。每张表的 table 对象已是完整表语义规约，包含 fields（全部字段）、metrics（指标定义；metrics[].plans_on_table 为该指标在此表上的物化物理计划，含 physical_table/physical_field/formula/time_field/allowed_group_by/materialized_filters/query_applicable_filters/covered_predicate_ids/fallback_table）、cleaning_rules（清洗规则）、quality_rules（质检规则）、lineage（上下游表/血缘边/字段级血缘），可直接据此选表并生成 SQL。`,
    )
    parts.push(
      `候选资源 candidate_resources 共 ${candidateResources.length} 条，用于诊断命中来源；命中依据为 keywords 最小词邻近匹配与同义词扩展，最终选表与口径以 top_tables[].table 完整语义规约为准。`,
    )
    if (time) {
      const range = time.range_text ?? [time.start, time.end].filter(Boolean).join("~")
      const basis = time.basis ? `，时间口径依据=${time.basis}` : ""
      parts.push(
        `time 条件（range_text=${range || "未指定"}${time.grain ? `，grain=${time.grain}` : ""}${basis}）不参与检索匹配，生成 SQL 时必须按该时间范围、粒度与时间字段依据落实时间过滤与时间字段选择。`,
      )
    }
    parts.push(
      "生成 SQL 前，请对用户问题中的每个业务限定词（如有效订单、排除取消、清洗、去重、时间归属等）在 top_tables[].table 的 fields / metrics（口径、time_binding、plans_on_table）/ cleaning_rules / quality_rules / lineage 中逐项核对并在 SQL 中显式落实；找不到依据时不得编造或省略，应先澄清或调整 keywords 重试。",
    )
    parts.push(
      "校验模式选择：若本次查询可直接使用 top_tables[].table.metrics 中的标准指标，data_validate_sql 传 metricAssetIds=[该指标 asset_id] 且不传 cleaningAssetIds；否则按自定义指标查询，不传 metricAssetIds，按需传 top_tables[].table.cleaning_rules 中适用规则的 cleaningAssetIds；只能使用本轮返回过的 asset_id。",
    )
    parts.push(
      "选层仍按 ADS → DWS → DIM → DWD → ODS 优先级；高层无法满足时必须完成降层证明并优先使用能覆盖口径与维度/时间/过滤的层。",
    )
  }
  parts.push(
    remainingResolveAttempts > 0
      ? `当前为第 ${round}/${MAX_WORKFLOW_ROUNDS} 轮，本轮还可调用 data_resolve_metrics ${remainingResolveAttempts} 次。`
      : "本轮 data_resolve_metrics 调用次数已用完，不得继续重试；请使用已有 Top 表继续校验，或向用户澄清/说明缺失来源。",
  )
  return parts.join("")
}

export function createResolveTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_resolve_metrics",
      description: [
        "第 1 步（关键词检索语义规约资源 + Top 表完整语义规约）：把用户问题拆成最小粒度关键词组 keywords（与可选 question、time），提交 POST /semspec/ask-data/search（请求体 {question?, keywords, time?, top_k_tables?, publish_version?}），返回 top_tables（得分 + 完整表语义规约：字段/指标及 plans_on_table/清洗规则/质检规则/血缘）、candidate_resources 与 warnings。",
        "keywords 生成规则（必须遵守）：keywords 为关键词组数组，每组是最小词数组（每组 1–8 个最小词，最多 16 组）：单业务词如 [\"支付方式\"]、[\"评分\"]；组合业务短语拆成最小词并用邻近匹配，如 有效订单 → [\"有效\",\"订单\"]、客户所在州 → [\"客户\",\"州\"]、订单占比 → [\"订单\",\"占比\"]、下单时间 → [\"下单\",\"时间\"]；剔除时间词（2018下半年、按月等放 time）、泛词（数据/指标/查询/统计/明细/信息/表/字段等）、停用词与纯标点；单字词（如“州”）不能单独成组，必须与同组其他词组合；不要输出 query_slots，也不要输出 assetId。",
        "time 为可选时间条件 {range_text, start, end, grain, basis}：start/end 为 yyyy-MM-dd 且 start<=end，grain ∈ day/month/none；basis 记录时间口径（如“订单下单时间”）。time 不参与关键词匹配，供生成 SQL 时选择时间范围与时间字段。",
        "top_k_tables 取值 1–10（建议 5，缺省 5）；同一轮最多调用 3 次，每次成功检索会覆盖本轮旧 Top 表快照并清空旧校验结论；若结果不符合需求，可调整 keywords/time/question 后重试。",
        "响应 top_tables[].table 已是完整表语义规约，可直接用于选表、口径核对与 SQL 生成；metrics[].plans_on_table 是后端返回的该指标在表上的物化物理计划（physical_table/physical_field/formula/time_field/allowed_group_by/materialized_filters/query_applicable_filters/covered_predicate_ids/fallback_table），用于生成 SQL 与判断维度/时间/过滤支持范围。",
        "后续 data_validate_sql：使用 top_tables[].table.metrics 中的标准指标时传 metricAssetIds（且不传 cleaningAssetIds）；自定义指标时传 applicable 的 cleaningAssetIds（来自 top_tables[].table.cleaning_rules）或不传。",
      ].join("\n"),
      parameters: objSchema(
        {
          question: {
            type: "string",
            description: "原始用户问题（trim 后 ≤512 字符，始终建议传；用于理解业务语义、限定词与生成 SQL）",
          },
          keywords: {
            ...arrayOf(arrayOf(str)),
            description: "最小粒度关键词组数组（必填，1–16 组，每组 1–8 个最小词）：如 [[\"评分\"],[\"订单\",\"占比\"],[\"下单\",\"时间\"]]；时间词不放入，放 time",
          },
          time: {
            type: "object",
            description: "时间条件（可选）：不参与关键词匹配，用于生成 SQL 时的时间范围与时间字段依据",
            properties: {
              range_text: { type: "string", description: "原始时间描述（如 2018下半年）" },
              start: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
              end: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
              grain: { type: "string", enum: ["day", "month", "none"], description: "期望时间粒度，缺省 none" },
              basis: { type: "string", description: "时间口径/时间字段依据（如 订单下单时间）" },
            },
          },
          top_k_tables: {
            ...num,
            minimum: 1,
            maximum: MAX_TOP_K_TABLES,
            description: "返回 Top 表数量上限 1–10（建议 5），缺省 5",
          },
        },
        ["keywords"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const keywords = normalizeKeywords(args.keywords)
        const question = optionalText(args.question, "question", MAX_QUESTION_LENGTH)
        const time = normalizeTime(args.time)
        const topKTables = normalizeTopKTables(args.top_k_tables)

        if (state.exhausted) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "resolve",
              code: ErrCodes.E_REPAIR_LIMIT,
              round: state.round,
              maxRounds: MAX_WORKFLOW_ROUNDS,
              repairExhausted: true,
              nextAction: `已完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验，必须停止自动重试，把 issues 与缺失来源交还用户确认口径后再试。`,
            },
            error: {
              code: ErrCodes.E_REPAIR_LIMIT,
              message: `问数流程已用完 ${MAX_WORKFLOW_ROUNDS} 轮，请停止自动重试并交还用户确认`,
            },
          }
        }
        if (state.resolveAttempts >= MAX_RESOLVE_ATTEMPTS) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "resolve",
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              round: state.round,
              attempts: state.resolveAttempts,
              limit: MAX_RESOLVE_ATTEMPTS,
              resolveExhausted: true,
              nextAction: `本轮已调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，不得继续重试；请使用已返回 Top 表继续生成 SQL 并校验，或向用户澄清/说明缺失来源。`,
            },
            error: {
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              message: `当前轮最多调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，已达上限`,
            },
          }
        }

        const requested = requestedVersion(exec.agent, state, runtime)
        const request: AskDataSearchRequestVO = {
          ...(question ? { question } : {}),
          keywords,
          ...(time ? { time } : {}),
          top_k_tables: topKTables,
          ...(typeof requested === "number" ? { publish_version: requested } : {}),
        }
        const response: AskDataSearchResponseVO = await gateway.client.searchAskData(request)
        state.resolveAttempts += 1

        const responseVersion = typeof response.publish_version === "number" ? response.publish_version : requested
        const discovered = rememberDiscoveredVersion(exec.agent, state, runtime, responseVersion, requested)
        const publishVersion = typeof discovered === "number" ? discovered : responseVersion
        if (typeof publishVersion !== "number") {
          throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, "POST /semspec/ask-data/search 未返回 publish_version")
        }

        const topTables = parseTopTables(response.top_tables)
        const candidateResources = parseCandidateResources(response.candidate_resources)
        const warnings = parseWarnings(response.warnings)
        const allowedMetricIds = collectAllowedMetricIds(topTables, candidateResources)
        const allowedCleaningIds = collectAllowedCleaningIds(topTables, candidateResources)

        state.resolution = {
          publishVersion,
          keywords,
          ...(time ? { time } : {}),
          topTables,
          candidateResources,
          allowedMetricIds,
          allowedCleaningIds,
        }
        // 新的检索结果意味着旧的 SQL 校验结论不再适用。
        state.validation = undefined

        const remainingResolveAttempts = Math.max(0, MAX_RESOLVE_ATTEMPTS - state.resolveAttempts)
        const instruction = buildInstruction({
          topTables,
          candidateResources,
          ...(time ? { time } : {}),
          remainingResolveAttempts,
          round: state.round,
        })
        return ok({
          ok: true,
          stage: "resolve",
          publishVersion,
          datasource: selection.name,
          keywords,
          ...(time ? { time } : {}),
          warnings,
          top_tables: topTables,
          candidate_resources: candidateResources,
          round: state.round,
          maxRounds: MAX_WORKFLOW_ROUNDS,
          resolveAttempt: state.resolveAttempts,
          maxResolveAttempts: MAX_RESOLVE_ATTEMPTS,
          remainingResolveAttempts,
          instruction,
        })
      },
    }),
  ]
}
