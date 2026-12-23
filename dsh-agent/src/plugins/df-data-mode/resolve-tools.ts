/**
 * 问数本体资源检索（第 1 步）：把原始用户问题（question）与结构化槽位（query_slots）
 * 提交 `POST /ontology/v2/ask-data/search`，获取图谱约束命中（hits）、解析结论
 * （resolution）、关键词（keywords）、命中资产本体定义（asset_definitions）与决策结论（decision）。
 *
 * 契约见 dataforge-server docs/askdata-search-response-contract-revision.md（askdata-search/v2）：
 * - 请求 `{question?, query_slots?, top_k?, publish_version?}`：question 与 query_slots 至少提供其一；
 *   不传 `query`/`keywords`；question 为原问题（≤512 字符），query_slots 为结构化槽位（无 intent）；
 * - 响应顶层 decision{mode: metric|adhoc|clarify, reason_code, ...} 是确定性路由结论：
 *   metric=精确指标且条件支持；adhoc=无精确指标或指标条件不支持，需按本体资源生成自定义指标 SQL；
 *   clarify=必须向用户澄清且不得生成 SQL；
 * - 命中资产（metric/rule/table/field）的本体定义随响应 asset_definitions 返回，不再额外拉取 payload；
 * - 同一轮最多调用 3 次（调整 query_slots/question 重试），每次成功检索都会清空本轮旧校验结果。
 */
import { defineTool, arrayOf, num, objSchema, str } from "../../sdk/define-tool"
import type {
  AskDataAssetDefinitionVO,
  AskDataChainNodeVO,
  AskDataDecisionVO,
  AskDataHitVO,
  AskDataKeywordsVO,
  AskDataOutcomeVO,
  AskDataQuerySlotsVO,
  AskDataResolutionVO,
  AskDataRetrievalVO,
  AskDataSearchRequestVO,
  AskDataSearchResponseVO,
  AskDataWarningVO,
} from "../../core/gateway/client"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok } from "./presenters"
import { relatedTablesFromSearch } from "./related-tables"
import { dataToolContext } from "./tool-deps"
import {
  MAX_RESOLVE_ATTEMPTS,
  MAX_WORKFLOW_ROUNDS,
  type CandidateRef,
  rememberDiscoveredVersion,
  requestedVersion,
} from "./state"

const MAX_MEASURE_RAW = 64
const MAX_MEASURE_HEAD = 32
const MAX_FILTERS = 16
const MAX_DIMENSIONS = 8
const MAX_TERM_LENGTH = 64
const MAX_TOP_K = 10
const DEFAULT_TOP_K = 10
const MAX_QUESTION_LENGTH = 512
const AGGREGATIONS = new Set(["count", "count_distinct", "sum", "avg", "ratio", "other"])
const TIME_GRAINS = new Set(["day", "month", "none"])
const DECISION_MODES = new Set(["metric", "adhoc", "clarify"])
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
    ...(measure ? { measure } : {}),
    ...(filters ? { filters } : {}),
    ...(time !== null ? { time } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  }
}

function normalizeTopK(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_TOP_K
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TOP_K) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: top_k 必须为 1–${MAX_TOP_K} 的整数`)
  }
  return value
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") continue
    const text = item.trim()
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

/** 防御性解析后端 decision（旧版后端可能缺省或字段不全）；mode 非 metric/adhoc/clarify 视为缺失。 */
function parseDecision(value: unknown): AskDataDecisionVO | undefined {
  const root = asRecord(value)
  if (!root) return undefined
  const mode = typeof root.mode === "string" ? root.mode.trim() : ""
  if (!DECISION_MODES.has(mode)) return undefined
  const reasonCode = typeof root.reason_code === "string" && root.reason_code.trim() ? root.reason_code.trim() : undefined
  const reason = typeof root.reason === "string" && root.reason.trim() ? root.reason.trim() : undefined
  const metricAssetId = typeof root.metric_asset_id === "string" && root.metric_asset_id.trim()
    ? root.metric_asset_id.trim()
    : undefined
  const unsupportedDimensions = optionalStringArray(root.unsupported_dimensions)
  const unresolvedFilters = optionalStringArray(root.unresolved_filters)
  const suggestedMetricAssetIds = optionalStringArray(root.suggested_metric_asset_ids)
  const suggestedRuleAssetIds = optionalStringArray(root.suggested_rule_asset_ids)
  const suggestedFieldAssetIds = optionalStringArray(root.suggested_field_asset_ids)
  const missingTerms = optionalStringArray(root.missing_terms)
  const timeGrainUnsupported = root.time_grain_unsupported === true
  return {
    mode,
    ...(reasonCode ? { reason_code: reasonCode } : {}),
    ...(reason ? { reason } : {}),
    ...(metricAssetId ? { metric_asset_id: metricAssetId } : {}),
    ...(unsupportedDimensions && unsupportedDimensions.length > 0 ? { unsupported_dimensions: unsupportedDimensions } : {}),
    ...(unresolvedFilters && unresolvedFilters.length > 0 ? { unresolved_filters: unresolvedFilters } : {}),
    ...(timeGrainUnsupported ? { time_grain_unsupported: true } : {}),
    ...(suggestedMetricAssetIds && suggestedMetricAssetIds.length > 0 ? { suggested_metric_asset_ids: suggestedMetricAssetIds } : {}),
    ...(suggestedRuleAssetIds && suggestedRuleAssetIds.length > 0 ? { suggested_rule_asset_ids: suggestedRuleAssetIds } : {}),
    ...(suggestedFieldAssetIds && suggestedFieldAssetIds.length > 0 ? { suggested_field_asset_ids: suggestedFieldAssetIds } : {}),
    ...(missingTerms && missingTerms.length > 0 ? { missing_terms: missingTerms } : {}),
  }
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

function buildCandidate(
  hit: AskDataHitVO,
  definition: AskDataAssetDefinitionVO | undefined,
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

/** 旧版后端未返回 decision 时的兜底推导：RESOLVED→metric，AMBIGUOUS→clarify，其余按候选推导 adhoc/clarify。 */
function deriveDecision(input: {
  resolution: AskDataResolutionVO
  metricCount: number
  cleaningCount: number
}): AskDataDecisionVO {
  const { resolution, metricCount, cleaningCount } = input
  const metric = resolution.metric
  if (metric?.status === "AMBIGUOUS") {
    return { mode: "clarify", reason_code: "AMBIGUOUS_METRIC" }
  }
  if (metric?.status === "RESOLVED" && metric.asset_id) {
    return { mode: "metric", reason_code: "EXACT_METRIC", metric_asset_id: metric.asset_id }
  }
  if (resolution.rule?.asset_id && cleaningCount > 0) {
    return { mode: "adhoc", reason_code: "CLEANING_RULE_QUERY" }
  }
  if (metricCount > 0 || cleaningCount > 0) {
    return { mode: "adhoc", reason_code: "NO_EXACT_METRIC" }
  }
  return { mode: "clarify", reason_code: "NO_ONTOLOGY_MATCH" }
}

function describeMetricDecision(decision: AskDataDecisionVO, resolution: AskDataResolutionVO): string[] {
  const metricId = decision.metric_asset_id ?? resolution.metric?.asset_id
  const reasonCode = decision.reason_code ?? "EXACT_METRIC"
  return [
    `decision.mode=metric（reason_code=${reasonCode}）：已匹配精确标准指标${metricId ? ` ${metricId}` : "（见 resolution.metric / candidate_metrics）"}，且请求的维度/过滤/时间粒度均在指标定义支持范围内；必须直接使用该标准指标定义（metric 模式，data_validate_sql 传 metricAssetIds=[${metricId ?? "选定标准指标 asset_id"}]），不得无故改走 adhoc。`,
    "请结合 candidate_metrics[].evidence（definition 来自 asset_definitions：口径/定义/computation/computation_basis/time_binding/source_table/uses_cleaning/from_fields/sliceable_by）与 chain（表/字段/清洗规则血缘）核对口径；维度/时间/度量字段优先采用 resolution.dimensions / resolution.time_field / resolution.measure_fields 指向的命中。",
    "检索响应不返回 physical_plans，不得假设或等待索引响应中的物理计划：物理计划只能在下一步 data_table_context 返回的 metrics[].plans_on_table 中获取；选表后按其中的 formula / time_field / allowed_group_by / materialized_filters / query_applicable_filters 以及 physical_table_name / fields 生成 SQL，不得猜测未返回的字段；covered_predicate_ids 中的谓词已在 DWS/ADS 物化字段中落实，不得重复施加（不要再次追加 DWD 的 order_status / is_valid_order 等过滤）；materialized_filters 仅说明已物化过滤，query_applicable_filters 中 required=true 的谓词需在 SQL 中显式应用；若所需维度/时间/过滤不在 allowed_group_by / time_field / query_applicable_filters 支持范围内，必须回退到原始 DWD 契约生成 SQL。",
  ]
}

function describeAdhocDecision(input: {
  decision: AskDataDecisionVO
  resolution: AskDataResolutionVO
}): string[] {
  const { decision, resolution } = input
  const reasonCode = decision.reason_code ?? "NO_EXACT_METRIC"
  const reasonNote = decision.reason ? `：${decision.reason}` : ""
  const parts: string[] = []
  if (reasonCode === "METRIC_CONDITION_UNSUPPORTED") {
    const metricRef = decision.metric_asset_id ?? resolution.metric?.asset_id
    parts.push(
      `decision.mode=adhoc（reason_code=METRIC_CONDITION_UNSUPPORTED${reasonNote}）：指标基础口径命中，但所需维度/过滤/时间粒度超出指标定义支持范围；${metricRef ? `metric_asset_id=${metricRef} 仅作为基础口径参考，不能直接按标准指标完成本次查询，` : ""}必须按本体资源生成自定义指标 SQL（adhoc 模式），不得声称使用了标准指标，并在回答「口径」段明确「未匹配标准指标，本次为按本体清洗规则/字段定义校验的自定义查询」。`,
    )
    const conditions: string[] = []
    const unsupportedDimensions = decision.unsupported_dimensions ?? []
    const unresolvedFilterTerms = decision.unresolved_filters ?? []
    if (unsupportedDimensions.length > 0) conditions.push(`不支持的维度：${unsupportedDimensions.join("、")}`)
    if (unresolvedFilterTerms.length > 0) conditions.push(`未绑定过滤条件：${unresolvedFilterTerms.join("、")}`)
    if (decision.time_grain_unsupported) conditions.push("不支持的期望时间粒度")
    if (conditions.length > 0) {
      parts.push(
        `未满足条件（${conditions.join("；")}）：必须在自定义 SQL 中逐项落实（如通过时间函数/派生字段/关联维度表实现）并遵守 resolution.predicates / resolution.filters 的规则绑定；若基于表本体证据仍无法满足，必须向用户澄清，不得省略、放宽或假设已满足。`,
      )
    }
  } else if (reasonCode === "CLEANING_RULE_QUERY") {
    const ruleAssetId = resolution.rule?.asset_id
    parts.push(
      `decision.mode=adhoc（reason_code=CLEANING_RULE_QUERY${reasonNote}）：${ruleAssetId ? `resolution.rule.asset_id=${ruleAssetId}，` : ""}本次为清洗规则主导查询，规则槽优先；补充召回的 candidate_metrics 不得冒充标准指标口径。请按 candidate_cleanings[].evidence（sql，以及 resolution.filters / resolution.predicates 中的规则绑定）落实清洗规则，使用 applicable 的清洗规则 asset_id（adhoc 模式）编写 SQL 并提交 data_validate_sql，并在回答中明确「未匹配标准指标，本次为按本体清洗规则/字段定义校验的自定义查询」。若规则不符合需求，可调整 question/query_slots 重试或请用户确认。`,
    )
  } else {
    parts.push(
      `decision.mode=adhoc（reason_code=${reasonCode}${reasonNote}）：未匹配标准指标（或未返回可用标准指标定义），必须按 hits / asset_definitions（清洗规则/字段/表定义）与下一步 data_table_context 的完整表本体生成自定义指标 SQL（adhoc 模式），不得声称使用了标准指标，也不得用相近指标替代；回答「口径」段必须明确「未匹配标准指标，本次为按本体清洗规则/字段定义校验的自定义查询」。`,
      "若本轮返回了 candidate_cleanings，请按各规则 evidence.sql 与 resolution.filters / resolution.predicates 的规则绑定逐项落实清洗规则；若资源不符合需求，可调整 question/query_slots 重试或请用户确认。",
    )
  }
  const suggestedMetrics = decision.suggested_metric_asset_ids ?? []
  const suggestedRules = decision.suggested_rule_asset_ids ?? []
  const suggestedFields = decision.suggested_field_asset_ids ?? []
  parts.push(
    `本决策参考资产：suggested_metric_asset_ids=${suggestedMetrics.length > 0 ? suggestedMetrics.join("、") : "无"}；suggested_rule_asset_ids=${suggestedRules.length > 0 ? suggestedRules.join("、") : "无"}；suggested_field_asset_ids=${suggestedFields.length > 0 ? suggestedFields.join("、") : "无"}。data_validate_sql 使用 adhoc 模式且不传 metricAssetIds；cleaningAssetIds 传本轮 applicable 的清洗规则 asset_id（candidate_cleanings 与 data_table_context.cleaning_rules 中与查询表/字段相关的规则；没有则省略）。`,
  )
  return parts
}

function describeClarifyDecision(input: {
  decision: AskDataDecisionVO
  resolution: AskDataResolutionVO
  unresolved: string[]
}): string {
  const { decision, resolution, unresolved } = input
  const reasonCode = decision.reason_code ?? "NO_ONTOLOGY_MATCH"
  const reasonNote = decision.reason ? `：${decision.reason}` : ""
  const candidateIds = (resolution.metric?.candidates ?? []).map(candidate => candidate.asset_id).filter(Boolean)
  const suggestedMetrics = decision.suggested_metric_asset_ids ?? []
  if (reasonCode === "AMBIGUOUS_METRIC") {
    const ids = candidateIds.length > 0
      ? candidateIds
      : suggestedMetrics.length > 0
        ? suggestedMetrics
        : (decision.metric_asset_id ? [decision.metric_asset_id] : [])
    return `decision.mode=clarify（reason_code=AMBIGUOUS_METRIC${reasonNote}）：resolution.metric.status=AMBIGUOUS，候选指标 ${ids.length > 0 ? ids.join("、") : "（见 resolution.metric.candidates）"} 分数接近，必须向用户展示候选（名称与口径摘要）并请其选择，不得静默任选或把第一项当默认答案，也不得生成 SQL。`
  }
  const missingTerms = decision.missing_terms && decision.missing_terms.length > 0 ? decision.missing_terms : unresolved
  const missingNote = missingTerms.length > 0 ? `缺失/未识别术语：${missingTerms.slice(0, 10).join("、")}；` : ""
  if (reasonCode === "NO_ONTOLOGY_MATCH") {
    return `decision.mode=clarify（reason_code=NO_ONTOLOGY_MATCH${reasonNote}）：未检索到可用本体资源（未匹配标准指标，也无可用清洗规则/字段/表证据）；${missingNote}不得生成 SQL，请向用户说明缺失的业务口径/资源并请其补充或调整问题描述。`
  }
  return `decision.mode=clarify（reason_code=${reasonCode}${reasonNote}）：${missingNote}不得生成 SQL，必须先向用户澄清/说明原因，可在本轮剩余次数内调整 question/query_slots 后重试。`
}

function buildInstruction(input: {
  outcome: AskDataOutcomeVO
  resolution: AskDataResolutionVO
  decision?: AskDataDecisionVO
  metricCount: number
  cleaningCount: number
  remainingResolveAttempts: number
  round: number
}): string {
  const parts: string[] = []
  const { outcome, resolution, metricCount, cleaningCount } = input
  const status = outcome.status
  const unresolved = resolution.unresolved_terms ?? []

  if (status === "denied") {
    const detail = [outcome.code, outcome.message].filter(Boolean).join("：")
    if (outcome.code === "E_ASKDATA_NO_EXACT_METRIC") {
      parts.push(
        "严格模式未找到精确指标（E_ASKDATA_NO_EXACT_METRIC）：不得用语义/向量召回或相近口径指标替代，也不得编造口径或数值；请向用户说明缺少精确指标并请其补充/确认业务口径，或在本轮剩余次数内修正 question/query_slots（measure/filters/time/dimensions）后重试。",
      )
    } else {
      parts.push(
        `检索被拒绝（${detail || "denied"}）：不得继续生成 SQL；请说明原因并向用户澄清，或在本轮剩余次数内修正 question/query_slots 后重试。`,
      )
    }
  } else if (status === "indexing") {
    parts.push(
      `问数向量索引尚未就绪且无图谱精确命中（${outcome.code || "E_ASKDATA_INDEXING"}）：不得生成或执行 SQL；请向用户说明索引构建中，稍后重试或联系管理员处理。`,
    )
  } else {
    const decision = input.decision ?? deriveDecision({ resolution, metricCount, cleaningCount })
    if (decision.mode === "metric") {
      parts.push(...describeMetricDecision(decision, resolution))
    } else if (decision.mode === "adhoc") {
      parts.push(...describeAdhocDecision({ decision, resolution }))
    } else {
      parts.push(describeClarifyDecision({ decision, resolution, unresolved }))
    }
  }

  if (unresolved.length > 0) {
    parts.push(
      `resolution.unresolved_terms 包含未被识别的术语（${unresolved.slice(0, 10).join("、")}），可据此向用户澄清或调整 question/query_slots，不要猜测其含义。`,
    )
  }
  const unresolvedFilters = (resolution.filters ?? [])
    .filter(filter => filter.status === "UNRESOLVED")
    .map(filter => filter.term)
    .filter(Boolean)
  const predicates = resolution.predicates ?? []
  if (unresolvedFilters.length > 0) {
    parts.push(
      `resolution.filters 中 status=UNRESOLVED 的过滤词（${unresolvedFilters.join("、")}）未绑定到指标口径规则：不得假设整表已按该限定过滤或省略该限定词，必须先向用户澄清或调整为可绑定的 question/query_slots，禁止生成忽略该限定词的可执行 SQL。`,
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
        "第 1 步（检索本体资源）：直接从用户问题生成 question（原始用户问题，≤512 字符，始终建议传）与 query_slots（结构化槽位），提交 POST /ontology/v2/ask-data/search（请求体 {question, query_slots?, top_k?, publish_version?}，question 与 query_slots 至少提供其一；不再传 query、keywords，query_slots 也不含 intent 字段），获取 metric/rule/field/table 本体资源的命中（hits）、解析结论（resolution）、关键词（keywords）、命中资产定义（asset_definitions）、关联表 related_tables 与决策结论 decision。",
        "decision 是确定性路由结论（mode=metric|adhoc|clarify，reason_code 为确定性原因码，附带 metric_asset_id / unsupported_dimensions / unresolved_filters / time_grain_unsupported / suggested_metric_asset_ids / suggested_rule_asset_ids / suggested_field_asset_ids / missing_terms）：metric=精确指标且维度/过滤/时间条件均支持；adhoc=无精确指标或指标条件不支持，须按本体资源生成自定义指标 SQL；clarify=必须先向用户澄清且不得生成 SQL。必须按 decision 路由执行，不得自行推翻。",
        "question 为原始用户问题（trim 后 ≤512 字符）；query_slots 按契约生成（schema_version 缺省 v1；measure={raw,head,object,grain,unit,aggregation,canonical_name}（measure 存在时 raw 必填）；filters；time={range_text,start,end,grain}；dimensions；confidence）；无明确度量/表字段/清洗类问题时 measure 可省略，但必须传 question。不要生成 keywords，也不要输出 assetId。",
        "top_k 取值 1–10（建议 10，缺省 10）；response.decision 缺省（旧版后端）时按 resolution.metric.status 推导：RESOLVED→metric，AMBIGUOUS→clarify，其余有候选→adhoc，否则 clarify。",
        "返回 publishVersion、outcome、decision、retrieval、resolution、keywords、warnings、hits、asset_definitions、related_tables、candidate_metrics、candidate_cleanings（检索响应不返回 physical_plans；物理计划由下一步 data_table_context 的 metrics[].plans_on_table 提供）；不符合需求时可调整 question/query_slots 再次调用，同一轮最多 3 次（每次成功检索会覆盖本轮旧候选、关联表、决策结论与表本体快照并清空旧校验结论）。后续 data_validate_sql 固定使用该发布版。",
        "物理计划使用规则（仅针对下一步 data_table_context 返回的 metrics[].plans_on_table）：按 formula/time_field/allowed_group_by/materialized_filters/query_applicable_filters 生成 SQL；covered_predicate_ids 中的谓词已物化，不得重复施加（不要再追加 DWD 的 order_status/is_valid_order 等过滤）；维度/时间/过滤超出计划支持范围时回退原始 DWD 契约；不得猜测未返回字段。",
      ].join("\n"),
      parameters: objSchema(
        {
          question: {
            type: "string",
            description: "原始用户问题（trim 后 ≤512 字符，始终建议传：服务端据此派生关键词并辅助意图/度量识别）；与 query_slots 至少提供其一",
          },
          query_slots: {
            type: "object",
            description: "结构化查询槽位（可选，schema v1；与 question 至少提供其一）：只包含 schema_version/measure/filters/time/dimensions/confidence，不含 intent；服务端按槽位做图谱约束检索，未知字段忽略",
            properties: {
              schema_version: { type: "string", enum: ["v1"], description: "槽位 schema 版本，缺省 v1" },
              measure: {
                type: "object",
                description: "度量语义槽位（指标口径/清洗类查询建议填；measure 存在时 raw 必填）",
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
              filters: { ...arrayOf(str), description: "过滤条件原词，最多 16 项（含修饰/状态/清洗等非时间类业务词，不放时间表达）" },
              time: {
                type: "object",
                description: "时间条件（可为 null）；start/end 格式 yyyy-MM-dd 且 start<=end",
                properties: {
                  range_text: { type: "string", description: "原始时间描述（如 2018上半年）" },
                  start: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
                  end: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
                  grain: { type: "string", enum: ["day", "month", "none"], description: "期望时间粒度（按日/按月趋势填 day/month，否则 none），缺省 none" },
                },
              },
              dimensions: { ...arrayOf(str), description: "分组维度原词，最多 8 项（如商品品类、客户州）" },
              confidence: { ...num, minimum: 0, maximum: 1, description: "槽位抽取置信度 0–1，缺省 1.0" },
            },
          },
          top_k: { ...num, minimum: 1, maximum: 10, description: "返回命中数上限 1–10（建议 10），缺省 10" },
        },
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const hasSlots = args.query_slots !== undefined && args.query_slots !== null
        const question = optionalText(args.question, "question", MAX_QUESTION_LENGTH)
        if (!hasSlots && !question) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_ARGS: 必须提供 question（原始用户问题，≤512 字符）或 query_slots（查询槽位）之一",
          )
        }
        const querySlots = hasSlots ? normalizeQuerySlots(args.query_slots) : undefined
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
              nextAction: `本轮已调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，不得继续重试；请使用已返回候选继续生成 SQL 并校验，或向用户澄清/说明缺失来源。`,
            },
            error: {
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              message: `当前轮最多调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，已达上限`,
            },
          }
        }

        const requested = requestedVersion(exec.agent, state, runtime)
        const request: AskDataSearchRequestVO = {
          ...(querySlots ? { query_slots: querySlots } : {}),
          ...(question ? { question } : {}),
          top_k: topK,
          ...(typeof requested === "number" ? { publish_version: requested } : {}),
        }
        const response: AskDataSearchResponseVO = await gateway.client.searchAskData(request)
        state.resolveAttempts += 1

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
        const decision = parseDecision(response.decision)
        const warnings: AskDataWarningVO[] = Array.isArray(response.warnings) ? response.warnings : []
        const assetDefinitions = asRecord(response.asset_definitions) ?? {}
        const rawHits = Array.isArray(response.hits) ? response.hits : []
        // 第 3 步输入：从本轮指标/规则/字段定义、asset_id 路径与 hits[].chain 提取关联表（去重）。
        const relatedTables = relatedTablesFromSearch(response)
        const relatedTableIds = relatedTables.map(table => table.asset_id)

        // 候选证据直接取自响应 asset_definitions（与 hits 同发布版快照，无需额外拉取 payload）。
        const definitionFor = (assetId: string): AskDataAssetDefinitionVO | undefined =>
          assetDefinitions[assetId] as AskDataAssetDefinitionVO | undefined
        const candidateMetrics = rawHits
          .filter(hit => hit?.asset_type === "metric")
          .map(hit => buildCandidate(hit, definitionFor(hit.asset_id)))
        const candidateCleanings = rawHits
          .filter(hit => hit?.asset_type === "rule")
          .map(hit => buildCandidate(hit, definitionFor(hit.asset_id)))

        state.resolution = {
          publishVersion,
          ...(querySlots ? { querySlots } : {}),
          outcome,
          ...(decision ? { decision } : {}),
          candidateMetrics: candidateMetrics.map(candidate => ({
            asset_id: candidate.asset_id,
            asset_type: candidate.asset_type,
          })),
          candidateCleanings: candidateCleanings.map(candidate => ({
            asset_id: candidate.asset_id,
            asset_type: candidate.asset_type,
          })),
          relatedTableIds,
        }
        // 新的检索结果意味着旧的完整表本体快照与 SQL 校验结论不再适用。
        state.tableContext = undefined
        state.tableContextAttempts = 0
        state.validation = undefined

        const remainingResolveAttempts = Math.max(0, MAX_RESOLVE_ATTEMPTS - state.resolveAttempts)
        const instruction = buildInstruction({
          outcome,
          resolution,
          ...(decision ? { decision } : {}),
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
          ...(decision ? { decision } : {}),
          retrieval,
          resolution,
          keywords,
          warnings,
          hits: rawHits.map(presentHit),
          asset_definitions: assetDefinitions,
          related_tables: relatedTables,
          candidate_metrics: candidateMetrics,
          candidate_cleanings: candidateCleanings,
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
