/**
 * 问数本体图谱约束检索（第 1 步）：把用户问题与结构化 query_slots 提交
 * `POST /ontology/v2/ask-data/search`，获取图谱约束命中（hits）、解析结论
 * （resolution）、关键词（keywords）与命中资产本体定义（asset_definitions）。
 *
 * 契约见 dataforge-server docs/askdata-search-response-contract-revision.md（askdata-search/v2）：
 * - `query_slots` 必填，由 data-agent 按 §4.2 生成；不生成 keywords（服务端从槽位派生）；
 * - 严格模式：metric_query 高置信槽位无 Tier1/2 精确指标时后端返回 outcome.status=denied +
 *   outcome.code=E_ASKDATA_NO_EXACT_METRIC，不得用近义/语义候选替代；
 * - 命中资产（metric/rule/table/field）的本体定义随响应 asset_definitions 返回，不再额外拉取 payload；
 * - 同一轮最多调用 3 次（调整 query_slots 重试），每次成功检索都会清空本轮旧校验结果。
 */
import { agentSessionId } from "../../sdk/execution"
import { defineTool, arrayOf, num, objSchema, str } from "../../sdk/define-tool"
import { sessionContextForAgent } from "../../sdk/session-context"
import type {
  AskDataAssetDefinitionVO,
  AskDataChainNodeVO,
  AskDataHitVO,
  AskDataKeywordsVO,
  AskDataOutcomeVO,
  AskDataPhysicalPlanVO,
  AskDataQuerySlotsVO,
  AskDataResolutionVO,
  AskDataRetrievalVO,
  AskDataSearchResponseVO,
  AskDataWarningVO,
} from "../../core/gateway/client"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import {
  MAX_METADATA_ATTEMPTS,
  MAX_RESOLVE_ATTEMPTS,
  MAX_WORKFLOW_ROUNDS,
  type CandidateRef,
  rememberDiscoveredVersion,
  requestedVersion,
} from "./state"

const MAX_QUERY_LENGTH = 2000
const MAX_MEASURE_RAW = 64
const MAX_MEASURE_HEAD = 32
const MAX_FILTERS = 16
const MAX_DIMENSIONS = 8
const MAX_TERM_LENGTH = 64
const MAX_TOP_K = 5
const INTENTS = new Set(["metric_query", "cleaning_query", "table_field_query", "unknown"])
const AGGREGATIONS = new Set(["count", "count_distinct", "sum", "avg", "ratio", "other"])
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

function requiredText(value: unknown, field: string, maxLength: number): string {
  const text = optionalText(value, field, maxLength)
  if (!text) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必填且不能为空`)
  }
  return text
}

function stringArray(value: unknown, field: string, maxItems: number): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是字符串数组`)
  }
  if (value.length > maxItems) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 最多 ${maxItems} 项`)
  }
  const out: string[] = []
  for (const item of value) {
    if (item === null || item === undefined) continue
    if (typeof item !== "string") {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 数组项必须为字符串`)
    }
    const text = item.trim()
    if (!text) continue
    if (text.length > MAX_TERM_LENGTH) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 单项长度不能超过 ${MAX_TERM_LENGTH}`)
    }
    if (!out.includes(text)) out.push(text)
  }
  return out
}

/** 按 §4.2 校验并归一 query_slots；未知字段忽略（服务端 schema v1 向前兼容）。 */
function normalizeQuerySlots(value: unknown): AskDataQuerySlotsVO {
  const root = asRecord(value)
  if (!root) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query_slots 必填且必须是对象（见查询槽位契约）")
  }
  const schemaVersion = optionalText(root.schema_version, "query_slots.schema_version", 16)
  if (schemaVersion && schemaVersion !== "v1") {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: 不支持的 query_slots.schema_version: ${schemaVersion}`)
  }
  const intent = requiredText(root.intent, "query_slots.intent", 32)
  if (!INTENTS.has(intent)) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_ARGS: query_slots.intent 仅支持 metric_query / cleaning_query / table_field_query / unknown",
    )
  }

  let measure: AskDataQuerySlotsVO["measure"]
  if (root.measure !== undefined && root.measure !== null) {
    const rawMeasure = asRecord(root.measure)
    if (!rawMeasure) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query_slots.measure 必须是对象")
    }
    const raw = requiredText(rawMeasure.raw, "query_slots.measure.raw", MAX_MEASURE_RAW)
    const head = optionalText(rawMeasure.head, "query_slots.measure.head", MAX_MEASURE_HEAD)
    const object = optionalText(rawMeasure.object, "query_slots.measure.object", MAX_TERM_LENGTH)
    const grain = optionalText(rawMeasure.grain, "query_slots.measure.grain", MAX_TERM_LENGTH)
    const unit = optionalText(rawMeasure.unit, "query_slots.measure.unit", MAX_TERM_LENGTH)
    const aggregation = optionalText(rawMeasure.aggregation, "query_slots.measure.aggregation", 32)
    if (aggregation && !AGGREGATIONS.has(aggregation)) {
      throw new ToolFailure(
        ErrCodes.E_ARGS,
        "E_ARGS: query_slots.measure.aggregation 仅支持 count / count_distinct / sum / avg / ratio / other",
      )
    }
    const canonicalName = optionalText(rawMeasure.canonical_name, "query_slots.measure.canonical_name", MAX_TERM_LENGTH)
    measure = {
      raw,
      ...(head ? { head } : {}),
      ...(object ? { object } : {}),
      ...(grain ? { grain } : {}),
      ...(unit ? { unit } : {}),
      ...(aggregation ? { aggregation: aggregation as NonNullable<AskDataQuerySlotsVO["measure"]>["aggregation"] } : {}),
      ...(canonicalName ? { canonical_name: canonicalName } : {}),
    }
  }

  const filters = stringArray(root.filters, "query_slots.filters", MAX_FILTERS)
  const dimensions = stringArray(root.dimensions, "query_slots.dimensions", MAX_DIMENSIONS)

  let time: AskDataQuerySlotsVO["time"] = null
  if (root.time !== undefined && root.time !== null) {
    const rawTime = asRecord(root.time)
    if (!rawTime) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query_slots.time 必须是对象或 null")
    }
    const rangeText = optionalText(rawTime.range_text, "query_slots.time.range_text", MAX_TERM_LENGTH)
    const start = optionalText(rawTime.start, "query_slots.time.start", 10)
    const end = optionalText(rawTime.end, "query_slots.time.end", 10)
    for (const [field, date] of [["start", start], ["end", end]] as const) {
      if (date && !DATE_PATTERN.test(date)) {
        throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: query_slots.time.${field} 必须为 yyyy-MM-dd 字符串`)
      }
    }
    if (start && end && start > end) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query_slots.time.start 不能晚于 time.end")
    }
    const grain = optionalText(rawTime.grain, "query_slots.time.grain", 16)
    if (grain && !TIME_GRAINS.has(grain)) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query_slots.time.grain 仅支持 day / month / none")
    }
    const resolvedTime: NonNullable<AskDataQuerySlotsVO["time"]> = {
      ...(rangeText ? { range_text: rangeText } : {}),
      ...(start ? { start } : {}),
      ...(end ? { end } : {}),
      ...(grain ? { grain: grain as "day" | "month" | "none" } : {}),
    }
    time = Object.keys(resolvedTime).length > 0 ? resolvedTime : null
  }

  let confidence: number | undefined
  if (root.confidence !== undefined && root.confidence !== null) {
    if (typeof root.confidence !== "number" || !Number.isFinite(root.confidence)) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query_slots.confidence 必须为数字")
    }
    if (root.confidence < 0 || root.confidence > 1) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query_slots.confidence 必须在 0–1 之间")
    }
    confidence = root.confidence
  }

  return {
    ...(schemaVersion ? { schema_version: schemaVersion } : { schema_version: "v1" }),
    intent: intent as AskDataQuerySlotsVO["intent"],
    ...(measure ? { measure } : {}),
    ...(filters ? { filters } : {}),
    ...(time !== null ? { time } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  }
}

function normalizeTopK(value: unknown): number {
  if (value === undefined || value === null) return MAX_TOP_K
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TOP_K) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: top_k 必须为 1–${MAX_TOP_K} 的整数`)
  }
  return value
}

function upstreamAssetIds(hit: AskDataHitVO): string[] {
  const out: string[] = []
  for (const node of hit.chain ?? []) {
    if (!node?.asset_id || node.asset_id === hit.asset_id) continue
    if (!out.includes(node.asset_id)) out.push(node.asset_id)
  }
  return out
}

/** 命中资产定义（asset_definitions 条目）去掉空值与 asset_type，作为候选紧凑证据。 */
function compactDefinition(definition: AskDataAssetDefinitionVO | undefined): Record<string, unknown> {
  const record = asRecord(definition)
  if (!record) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === "asset_type") continue
    if (value === undefined || value === null || value === "") continue
    if (Array.isArray(value) && value.length === 0) continue
    const nested = asRecord(value)
    if (nested && Object.keys(nested).length === 0) continue
    out[key] = value
  }
  return out
}

function chainAnchorNode(hit: AskDataHitVO): AskDataChainNodeVO | undefined {
  const chain = hit.chain ?? []
  return chain.find(node => node.asset_id === hit.asset_id) ?? chain[0]
}

function plansForMetric(
  physicalPlans: Record<string, unknown>,
  metricAssetId: string,
): AskDataPhysicalPlanVO[] {
  const raw = physicalPlans[metricAssetId]
  if (!Array.isArray(raw)) return []
  return raw.filter((plan): plan is AskDataPhysicalPlanVO =>
    Boolean(plan) && typeof plan === "object" && !Array.isArray(plan))
}

function buildCandidate(
  hit: AskDataHitVO,
  definition: AskDataAssetDefinitionVO | undefined,
  physicalPlans: AskDataPhysicalPlanVO[] = [],
): Record<string, unknown> & CandidateRef {
  const anchor = chainAnchorNode(hit)
  const evidence = compactDefinition(definition)
  return {
    asset_id: hit.asset_id,
    asset_version: hit.asset_version,
    asset_type: hit.asset_type,
    ...(typeof evidence.name === "string" ? { name: evidence.name } : anchor?.name ? { name: anchor.name } : {}),
    source: hit.source,
    role: hit.role,
    score: hit.score,
    ...(hit.keyword ? { keyword: hit.keyword } : {}),
    evidence,
    chain: hit.chain ?? [],
    upstream_asset_ids: upstreamAssetIds(hit),
    ...(physicalPlans.length > 0 ? { physical_plans: physicalPlans } : {}),
  }
}

function presentHit(hit: AskDataHitVO): Record<string, unknown> {
  const anchor = chainAnchorNode(hit)
  return {
    asset_id: hit.asset_id,
    asset_version: hit.asset_version,
    asset_type: hit.asset_type,
    ...(anchor?.name ? { name: anchor.name } : {}),
    ...(anchor?.remark ? { remark: anchor.remark } : {}),
    source: hit.source,
    role: hit.role,
    score: hit.score,
    ...(hit.keyword ? { keyword: hit.keyword } : {}),
    anchors: hit.anchors ?? [],
    chain: hit.chain ?? [],
    edges: hit.edges ?? [],
  }
}

function buildInstruction(input: {
  outcome: AskDataOutcomeVO
  resolution: AskDataResolutionVO
  metricCount: number
  cleaningCount: number
  remainingResolveAttempts: number
  round: number
}): string {
  const parts: string[] = []
  const { outcome, resolution } = input
  const status = outcome.status
  const metric = resolution.metric
  const unresolved = resolution.unresolved_terms ?? []
  const ambiguous = metric?.status === "AMBIGUOUS"
  const ambiguousMetrics = (metric?.candidates ?? []).map(candidate => candidate.asset_id)

  if (status === "denied") {
    const detail = [outcome.code, outcome.message].filter(Boolean).join("：")
    if (outcome.code === "E_ASKDATA_NO_EXACT_METRIC") {
      parts.push(
        "严格模式未找到精确指标（E_ASKDATA_NO_EXACT_METRIC）：不得用语义/向量召回或相近口径指标替代，也不得编造口径或数值；请向用户说明缺少精确指标并请其补充/确认业务口径，或在本轮剩余次数内修正 query_slots（intent/measure/filters/time/dimensions）后重试。",
      )
    } else {
      parts.push(
        `检索被拒绝（${detail || "denied"}）：不得继续生成 SQL；请说明原因并向用户澄清，或在本轮剩余次数内修正 query_slots 后重试。`,
      )
    }
  } else if (status === "indexing") {
    parts.push(
      `问数向量索引尚未就绪且无图谱精确命中（${outcome.code || "E_ASKDATA_INDEXING"}）：不得生成或执行 SQL；请向用户说明索引构建中，稍后重试或联系管理员处理。`,
    )
  } else {
    if (metric?.status === "NO_EXACT") {
      parts.push(
        "resolution.metric.status=NO_EXACT：未找到 Tier1/Tier2 精确指标（命中仅为语义补充候选）；不得把近似候选当精确口径，需向用户明确说明缺口并请其确认或调整 query_slots。",
      )
    }
    if (ambiguous) {
      parts.push(
        `resolution.metric.status=AMBIGUOUS：候选指标 ${ambiguousMetrics.length > 0 ? ambiguousMetrics.join("、") : "（见 resolution.metric.candidates）"} 分数接近，必须向用户展示候选并请其选择，不得静默任选或把第一项当默认答案。`,
      )
    }
    const ruleAssetId = resolution.rule?.asset_id
    const rulePrimary = Boolean(ruleAssetId) && input.cleaningCount > 0
    if (rulePrimary) {
      parts.push(
        `resolution.rule.asset_id=${ruleAssetId}：本次为清洗规则主导查询，规则槽优先；请按 candidate_cleanings[].evidence（sql，以及 resolution.filters / resolution.predicates 中的规则绑定）落实清洗规则，补充召回的 candidate_metrics 不得冒充标准指标口径。使用 candidate_cleanings 全部 asset_id（adhoc 模式）编写 SQL 并提交 data_validate_sql，并在回答中明确「未匹配标准指标，本次为按清洗规则校验的自定义查询」。若规则不符合需求，可调整 query_slots 重试或请用户确认。`,
      )
    } else if (input.metricCount > 0) {
      parts.push(
        "请结合 candidate_metrics[].evidence（definition 来自 asset_definitions：口径/定义/computation/computation_basis/time_binding/source_table/uses_cleaning/from_fields/sliceable_by）与 chain（表/字段/清洗规则血缘）判断候选是否精确匹配用户目标：唯一明确匹配则选用其 asset_id（优先 resolution.metric.asset_id；维度/时间/度量字段优先采用 resolution.dimensions / resolution.time_field / resolution.measure_fields 指向的命中）；存在多个相似候选或 resolution.metric.status=AMBIGUOUS 时必须向用户展示候选并请其选择，不得用相近但不等价指标替代。",
      )
      parts.push(
        "若 candidate_metrics[].physical_plans 非空：选用物理计划时按该计划的 formula / time_field / allowed_group_by / materialized_filters / query_applicable_filters 以及 physical_table_name / fields 生成 SQL，不得猜测未返回的字段；covered_predicate_ids 中的谓词已在 DWS/ADS 物化字段中落实，不得重复施加（不要再次追加 DWD 的 order_status / is_valid_order 等过滤）；materialized_filters 仅说明已物化过滤，query_applicable_filters 中 required=true 的谓词需在 SQL 中显式应用；若所需维度/时间/过滤不在 allowed_group_by / time_field / query_applicable_filters 支持范围内，必须回退到原始 DWD 契约生成 SQL。",
      )
    } else if (input.cleaningCount > 0) {
      parts.push(
        "未返回候选指标，但返回了相关数据清洗规则：属于无标准指标定义的自定义查询场景，必须先向用户说明「未匹配标准指标，本次为按清洗规则校验的自定义查询」，再按 candidate_cleanings 的全部 asset_id（adhoc 模式）比照 evidence.sql 编写 SQL 并提交 data_validate_sql；不得冒充标准指标口径，也不得用相近指标替代。若规则仍不符合需求，可调整 query_slots 重试或请用户确认。",
      )
    } else {
      parts.push(
        "未返回候选指标或数据清洗规则：请向用户说明未找到已发布定义，引导用户补充描述/澄清，或调整 query_slots 重试；不得编造指标、规则、字段或用代理口径生成数值。",
      )
    }
  }

  if (unresolved.length > 0) {
    parts.push(
      `resolution.unresolved_terms 包含未被识别的术语（${unresolved.slice(0, 10).join("、")}），可据此向用户澄清或调整 query_slots，不要猜测其含义。`,
    )
  }
  const unresolvedFilters = (resolution.filters ?? [])
    .filter(filter => filter.status === "UNRESOLVED")
    .map(filter => filter.term)
    .filter(Boolean)
  const predicates = resolution.predicates ?? []
  if (unresolvedFilters.length > 0) {
    parts.push(
      `resolution.filters 中 status=UNRESOLVED 的过滤词（${unresolvedFilters.join("、")}）未绑定到指标口径规则：不得假设整表已按该限定过滤或省略该限定词，必须先向用户澄清或调整 query_slots，禁止生成忽略该限定词的可执行 SQL。`,
    )
  }
  if (predicates.length > 0) {
    const lines = predicates.slice(0, 8).map(predicate =>
      `${predicate.id ?? "-"}=${predicate.expression ?? "(规则表达式)"}${predicate.rule_code ? ` [${predicate.rule_code}]` : ""}`)
    parts.push(
      `resolution.predicates 要求 SQL 显式落实以下必需谓词（不得省略或只写在说明中）：${lines.join("；")}。`,
    )
  }
  if (status === "ok") {
    parts.push(
      "【必须】生成 SQL 前，对用户问题与 query_slots.filters/dimensions/time 中的每个业务限定词逐项核对本轮 resolution.filters / resolution.predicates 与 asset_definitions 中的对应规则（口径定义、过滤依赖、清洗/派生规则、时间绑定）：找到对应规则必须在 SQL 中显式落实；未提供对应规则时不得假设整表已满足或省略该限定词，必须先澄清或补查表字段元数据后再生成 SQL。",
    )
  }
  parts.push(
    input.remainingResolveAttempts > 0
      ? `当前为第 ${input.round}/${MAX_WORKFLOW_ROUNDS} 轮，本轮还可调用 data_resolve_metrics ${input.remainingResolveAttempts} 次。`
      : "本轮 data_resolve_metrics 调用次数已用完，不得继续重试；请使用已有候选继续校验，或向用户澄清/说明缺失来源。",
  )
  return parts.join("")
}

export function createResolveTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_resolve_metrics",
      description: [
        "第 1 步（问数本体图谱约束检索）：把用户问题与结构化 query_slots 提交 POST /ontology/v2/ask-data/search，获取图谱约束命中（hits）、槽位解析结论（resolution）、关键词（keywords）与命中资产本体定义（asset_definitions），以及候选指标/清洗规则证据。",
        "query 传用户原始问题；query_slots 按契约生成（intent=metric_query|cleaning_query|table_field_query|unknown；measure={raw,head,object,grain,unit,aggregation,canonical_name}；filters；time={range_text,start,end,grain}；dimensions；confidence）。不要生成 keywords，服务端会从槽位派生 keywords.effective。",
        "严格模式：metric_query 高置信槽位找不到 Tier1/Tier2 精确指标时返回 outcome.status=denied 与 outcome.code=E_ASKDATA_NO_EXACT_METRIC，不得用近似指标替代；resolution.metric.status=AMBIGUOUS 时须向用户展示 resolution.metric.candidates 请其选择。",
        "返回 publishVersion、outcome、retrieval、resolution、keywords、warnings、hits、asset_definitions、candidate_metrics、candidate_cleanings（candidate_metrics[].physical_plans 为可用 StorageBinding 物理计划，无绑定则省略）；不符合需求时可调整 query_slots 再次调用，指标/清洗解析同一轮最多 3 次；table_field_query 表字段元数据补查最多 3 次且不消耗该次数、不覆盖已锁定的候选指标/清洗规则。后续 data_validate_sql 固定使用该发布版。",
        "物理计划使用规则：按 physical_plans 的 formula/time_field/allowed_group_by/materialized_filters/query_applicable_filters 生成 SQL；covered_predicate_ids 中的谓词已物化，不得重复施加（不要再追加 DWD 的 order_status/is_valid_order 等过滤）；维度/时间/过滤超出计划支持范围时回退原始 DWD 契约；不得猜测未返回字段。",
      ].join("\n"),
      parameters: objSchema(
        {
          query: { type: "string", description: "用户原始问题（必填，≤2000 字符）" },
          query_slots: {
            type: "object",
            description: "结构化查询槽位（必填，schema v1）；服务端按槽位做图谱约束检索，未知字段忽略",
            properties: {
              schema_version: { type: "string", enum: ["v1"], description: "槽位 schema 版本，缺省 v1" },
              intent: {
                type: "string",
                enum: ["metric_query", "cleaning_query", "table_field_query", "unknown"],
                description: "查询意图：metric_query 指标口径/统计；cleaning_query 数据清洗/异常处理；table_field_query 表字段元数据；unknown 无法归类/泛化探索",
              },
              measure: {
                type: "object",
                description: "度量语义槽位（metric_query/cleaning_query 建议必填；measure 存在时 raw 必填）",
                properties: {
                  raw: { type: "string", description: "度量原词（≤64 字符）" },
                  head: { type: "string", description: "中心词，如去掉修饰后的核心度量词（≤32 字符）" },
                  object: { type: "string", description: "对象/主题（如商品、订单、客户、卖家、评价、支付）" },
                  grain: { type: "string", description: "期望统计粒度（如订单商品行、订单、自然人客户、卖家、评价、支付）" },
                  unit: { type: "string", description: "单位（如元、万元、件、%、天、人、家）" },
                  aggregation: {
                    type: "string",
                    enum: ["count", "count_distinct", "sum", "avg", "ratio", "other"],
                    description: "聚合方式",
                  },
                  canonical_name: { type: "string", description: "规范度量名提示，仅作候选参考，服务端以图谱校验为准" },
                },
                required: ["raw"],
              },
              filters: { ...arrayOf(str), description: "过滤条件原词，最多 16 项（含修饰/状态/清洗等非时间类业务词）" },
              time: {
                type: "object",
                description: "时间条件（可为 null）；start/end 格式 yyyy-MM-dd 且 start<=end",
                properties: {
                  range_text: { type: "string", description: "原始时间描述（如 2018上半年）" },
                  start: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
                  end: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
                  grain: { type: "string", enum: ["day", "month", "none"], description: "期望时间粒度，缺省 none" },
                },
              },
              dimensions: { ...arrayOf(str), description: "分组维度原词，最多 8 项（如商品品类、客户州）" },
              confidence: { ...num, minimum: 0, maximum: 1, description: "槽位抽取置信度 0–1，缺省 1.0" },
            },
            required: ["intent"],
          },
          top_k: { ...num, minimum: 1, maximum: 5, description: "返回命中数上限 1–5，缺省 5" },
        },
        ["query", "query_slots"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const query = typeof args.query === "string" ? args.query.trim() : ""
        if (!query) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query 不能为空；需要传用户原始问题")
        }
        if (query.length > MAX_QUERY_LENGTH) {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: query 长度不能超过 ${MAX_QUERY_LENGTH} 字符`)
        }
        const querySlots = normalizeQuerySlots(args.query_slots)
        const topK = normalizeTopK(args.top_k)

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
        const isMetadataLookup = querySlots.intent === "table_field_query"
        if (!isMetadataLookup && state.resolveAttempts >= MAX_RESOLVE_ATTEMPTS) {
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
              nextAction: `本轮已调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，不得继续重试；请使用已返回候选继续生成 SQL 并校验，或向用户澄清/说明缺失来源。`,
            },
            error: {
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              message: `当前轮最多调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，已达上限`,
            },
          }
        }
        if (isMetadataLookup && state.metadataAttempts >= MAX_METADATA_ATTEMPTS) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "resolve",
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              round: state.round,
              attempts: state.metadataAttempts,
              limit: MAX_METADATA_ATTEMPTS,
              resolveExhausted: false,
              nextAction: `本轮 table_field_query 元数据补查已达 ${MAX_METADATA_ATTEMPTS} 次上限；请使用已有字段信息与候选继续生成 SQL 并校验。`,
            },
            error: {
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              message: `当前轮 table_field_query 元数据补查最多 ${MAX_METADATA_ATTEMPTS} 次，已达上限`,
            },
          }
        }

        const requested = requestedVersion(exec.agent, state, runtime)
        const response: AskDataSearchResponseVO = await gateway.client.searchAskData({
          query,
          query_slots: querySlots,
          top_k: topK,
          ...(typeof requested === "number" ? { publish_version: requested } : {}),
        })
        if (isMetadataLookup) {
          state.metadataAttempts += 1
        } else {
          state.resolveAttempts += 1
        }

        const responseVersion = typeof response.publish_version === "number" ? response.publish_version : requested
        const discovered = rememberDiscoveredVersion(exec.agent, state, runtime, responseVersion, requested)
        const publishVersion = typeof discovered === "number" ? discovered : responseVersion
        if (typeof publishVersion !== "number") {
          throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, "POST /ontology/v2/ask-data/search 未返回 publish_version")
        }

        const rawOutcome = asRecord(response.outcome)
        const outcome: AskDataOutcomeVO = {
          status: typeof rawOutcome?.status === "string" && rawOutcome.status ? rawOutcome.status : "ok",
          ...(typeof rawOutcome?.code === "string" && rawOutcome.code ? { code: rawOutcome.code } : {}),
          ...(typeof rawOutcome?.message === "string" && rawOutcome.message ? { message: rawOutcome.message } : {}),
        }
        const resolution = (asRecord(response.resolution) as AskDataResolutionVO | undefined) ?? {
          applied: false,
          graph: { status: "SKIPPED", ms: 0, candidates: 0 },
          dimensions: [],
          measure_fields: [],
          filters: [],
          predicates: [],
          unresolved_terms: [],
        }
        const retrieval = (asRecord(response.retrieval) as AskDataRetrievalVO | undefined) ?? {
          lanes: {
            doc: { ms: 0, hits: 0, status: "skipped" },
            rule: { ms: 0, hits: 0, status: "skipped" },
          },
        }
        const keywords = (asRecord(response.keywords) as AskDataKeywordsVO | undefined) ?? {
          effective: [],
          source: "none",
        }
        const warnings: AskDataWarningVO[] = Array.isArray(response.warnings) ? response.warnings : []
        const assetDefinitions = asRecord(response.asset_definitions) ?? {}
        const rawHits = Array.isArray(response.hits) ? response.hits : []
        const rawPhysicalPlans = asRecord(response.physical_plans) ?? {}

        // 候选证据直接取自响应 asset_definitions（与 hits 同发布版快照，无需额外拉取 payload）。
        const definitionFor = (assetId: string): AskDataAssetDefinitionVO | undefined =>
          assetDefinitions[assetId] as AskDataAssetDefinitionVO | undefined
        const candidatePhysicalPlans: Record<string, AskDataPhysicalPlanVO[]> = {}
        const candidateMetrics = rawHits
          .filter(hit => hit?.asset_type === "metric")
          .map(hit => {
            const plans = plansForMetric(rawPhysicalPlans, hit.asset_id)
            if (plans.length > 0) candidatePhysicalPlans[hit.asset_id] = plans
            return buildCandidate(hit, definitionFor(hit.asset_id), plans)
          })
        const candidateCleanings = rawHits
          .filter(hit => hit?.asset_type === "rule")
          .map(hit => buildCandidate(hit, definitionFor(hit.asset_id)))

        // table_field_query 只是补查表/字段元数据：不覆盖本轮已锁定的指标/清洗候选，也不清空校验结论
        const preservePrimaryResolution = isMetadataLookup && Boolean(state.resolution)
        if (!preservePrimaryResolution) {
          state.resolution = {
            publishVersion,
            query,
            querySlots,
            outcome,
            candidateMetrics: candidateMetrics.map(candidate => ({
              asset_id: candidate.asset_id,
              asset_type: candidate.asset_type,
            })),
            candidateCleanings: candidateCleanings.map(candidate => ({
              asset_id: candidate.asset_id,
              asset_type: candidate.asset_type,
            })),
            ...(Object.keys(candidatePhysicalPlans).length > 0
              ? { physicalPlans: candidatePhysicalPlans }
              : {}),
          }
          // 新的检索结果意味着旧的 SQL 校验结论不再适用。
          state.validation = undefined
        }

        const remainingResolveAttempts = Math.max(0, MAX_RESOLVE_ATTEMPTS - state.resolveAttempts)
        const instruction = buildInstruction({
          outcome,
          resolution,
          metricCount: candidateMetrics.length,
          cleaningCount: candidateCleanings.length,
          remainingResolveAttempts,
          round: state.round,
        })
        return ok({
          ok: true,
          stage: "resolve",
          publishVersion,
          datasource: selection.name,
          outcome,
          retrieval,
          resolution,
          keywords,
          warnings,
          hits: rawHits.map(presentHit),
          asset_definitions: assetDefinitions,
          candidate_metrics: candidateMetrics,
          candidate_cleanings: candidateCleanings,
          round: state.round,
          maxRounds: MAX_WORKFLOW_ROUNDS,
          resolveAttempt: state.resolveAttempts,
          maxResolveAttempts: MAX_RESOLVE_ATTEMPTS,
          metadataAttempt: state.metadataAttempts,
          remainingResolveAttempts,
          instruction: preservePrimaryResolution
            ? `${instruction}本次为 table_field_query 表字段元数据补查，不改变本轮已锁定的候选指标/清洗规则与校验结论；data_validate_sql 仍可使用此前 data_resolve_metrics 返回的 candidate_metrics / candidate_cleanings，且未消耗指标解析次数。`
            : instruction,
        })
      },
    }),
  ]
}
