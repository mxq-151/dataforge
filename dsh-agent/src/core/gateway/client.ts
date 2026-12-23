/** dataforge-server 本体网关客户端（00 §6.1 端点总表；响应信封 {code, message, data}）。
 *
 * 形状已对 dataforge-new/dsh-kit/shared/lib/ontology.ts 与真实后端 8082 探测结果对齐：
 * - 路径前缀 /api/ontology/v2/*（context-path /api 固定）；
 * - 鉴权 Authorization: Bearer <token>；
 * - 非 2xx 或 envelope.code 非 0 视为失败（ONT_BACKEND_ERROR）。
 */
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { AssetReceipt, EntityCommit, Violation } from "../../shared/model"

/** 发布资产 VO 兼容：assetId→entityId，{payload:{payload,relations}}→扁平 payload/relations。 */
function normalizeEntity(raw: Record<string, unknown>): OntologyEntityVO {
  const envelope = raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
    ? raw.payload as Record<string, unknown>
    : {}
  const nestedPayload = envelope.payload && typeof envelope.payload === "object"
    ? envelope.payload as Record<string, unknown>
    : undefined
  const entityId = String(raw.entityId ?? raw.assetId ?? raw.id ?? "")
  return {
    ...(raw as unknown as OntologyEntityVO),
    entityId,
    payload: (nestedPayload ?? (raw.payload as Record<string, unknown> | undefined) ?? null),
    relations: (envelope.relations ?? raw.relations ?? null) as OntologyEntityVO["relations"],
  }
}

// ── 响应 VO（对齐 dsh-kit 与后端实际字段）────────────────────────────

export interface SchemaEntityClassVO {
  name: string
  label?: string
  relations?: string[]
  abstract?: boolean
}

export interface SchemaReleaseVO {
  releaseVersion: string
  checksumSha256?: string | null
  status?: string | null
  publishedAt?: string | null
  vocabulary?: {
    releaseVersion?: string
    entityClasses?: SchemaEntityClassVO[]
    relations?: Array<{ name: string; domain?: string; domains?: string[]; range?: string; multiValued?: boolean }>
    vocabularies?: Record<string, unknown>
  } | null
  constraints?: unknown
}

export interface OntologyEntityVO {
  entityId: string
  entityType: string
  name?: string | null
  status?: string | null
  revision?: number | null
  instanceVersion?: number | null
  updatedAt?: string | null
  payload?: Record<string, unknown> | null
  relations?: Record<string, string | string[]> | null
}

export interface PublishVersionVO {
  publishVersion: number
  status: string
  assetCount: number
  contentHash?: string | null
  schemaRelease?: string | null
  publishedAt?: string | null
}

export interface SparqlResultVO {
  kind: "select" | "ask" | string
  columns: string[]
  rows: Array<Record<string, string>>
  booleanValue?: boolean | null
  truncated: boolean
}

export interface SparqlQueryRequestVO {
  query: string
  publishVersion?: number
  /** 后端上限 5000；data-agent 默认使用更小值。 */
  limit?: number
  /** 后端上限 60000ms。 */
  timeoutMs?: number
}

export interface GraphValidationVO {
  mode?: string | null
  resultState?: "ok" | "violations" | "unknown" | string
  violations?: Array<Record<string, unknown>>
  ruleViolations?: Array<Record<string, unknown>>
  notCovered?: string[]
}

export interface OntologyClientOptions {
  apiHost: string
  authToken?: string
  timeoutMs?: number
  /** 测试注入 fetch。 */
  fetchImpl?: typeof fetch
}

type Envelope<T> = { code?: number | string; message?: string; msg?: string; data?: T; meta?: OntologyMetaVO }

/** 网关请求级元信息（旧信封接口兼容字段）。 */
export interface OntologyMetaVO {
  publishVersion?: number | null
  currentPublishVersion?: number | null
  stale?: boolean
  warnings?: Array<{ code: string; message: string }>
  elapsedMs?: number
  [key: string]: unknown
}

/** 请求信封：dsh 工具信封只有 {ok,data,error}，meta 需要由 handler 合并进 data。 */
export interface OntologyEnvelope<T> {
  code: number
  message?: string
  data: T
  meta?: OntologyMetaVO
}

// ── 问数本体图谱约束检索（/ontology/v2/ask-data/search，AskDataController）──
// 契约见 dataforge-server docs/askdata-search-response-contract-revision.md §3（askdata-search/v2）。

/** 查询槽位（§4.2）：由 data-agent 生成，服务端做确定性校验与图谱解析。 */
export interface AskDataQuerySlotsVO {
  schema_version?: string
  measure?: {
    raw: string
    head?: string
    object?: string
    grain?: string
    unit?: string
    aggregation?: "count" | "count_distinct" | "sum" | "avg" | "ratio" | "other"
    canonical_name?: string
  }
  filters?: string[]
  time?: {
    range_text?: string
    start?: string
    end?: string
    grain?: "day" | "month" | "none"
  } | null
  dimensions?: string[]
  confidence?: number
}

export interface AskDataSearchRequestVO {
  /** 原始用户问题（≤512 字符）；与 query_slots 至少提供其一。 */
  question?: string
  query_slots?: AskDataQuerySlotsVO
  /** 返回命中数上限 1–10，缺省由服务端决定。 */
  top_k?: number
  publish_version?: number
}

/** 智能体决策结论（askdata-search/v2）：确定性路由 metric / adhoc / clarify。 */
export interface AskDataDecisionVO {
  mode: "metric" | "adhoc" | "clarify" | string
  /** EXACT_METRIC | AMBIGUOUS_METRIC | METRIC_CONDITION_UNSUPPORTED | NO_EXACT_METRIC | CLEANING_RULE_QUERY | NO_ONTOLOGY_MATCH | SCOPE_DENIED | INDEXING | LOW_RELEVANCE | REQUEST_DENIED */
  reason_code?: string
  reason?: string
  metric_asset_id?: string
  unsupported_dimensions?: string[]
  unresolved_filters?: string[]
  time_grain_unsupported?: boolean
  suggested_metric_asset_ids?: string[]
  suggested_rule_asset_ids?: string[]
  suggested_field_asset_ids?: string[]
  missing_terms?: string[]
}

/** 结果状态与原因：status ∈ ok|denied|indexing；code 仅 denied/indexing 出现。 */
export interface AskDataOutcomeVO {
  status: "ok" | "denied" | "indexing" | string
  code?: string
  message?: string
}

export interface AskDataLaneStatVO {
  ms: number
  hits: number
  status: "ok" | "skipped" | "failed" | "indexing" | string
}

export interface AskDataRetrievalVO {
  mode?: "graph" | "graph+vector" | string
  lanes: {
    doc: AskDataLaneStatVO
    rule: AskDataLaneStatVO
  }
}

export interface AskDataGraphStatsVO {
  status: string
  ms: number
  candidates: number
}

export interface AskDataMetricCandidateVO {
  asset_id: string
  tier: number
  score: number
  reason?: string
}

export interface AskDataMetricBindingVO {
  status: "RESOLVED" | "AMBIGUOUS" | "NO_EXACT" | string
  asset_id?: string
  tier?: number
  candidates: AskDataMetricCandidateVO[]
}

export interface AskDataAssetBindingVO {
  asset_id: string
  reason?: string
}

export interface AskDataTimeBindingVO {
  asset_id: string
  grain?: "day" | "month" | string
  reason?: string
}

export interface AskDataFilterBindingVO {
  term: string
  status: "BOUND" | "UNRESOLVED" | string
  metric_asset_id?: string
  predicate_id?: string
  rule_asset_id?: string
  rule_code?: string
  evidence_refs?: string[]
}

export interface AskDataRequiredPredicateVO {
  id: string
  scope: "row_filter" | "time_binding" | string
  kind: string
  required: boolean
  required_when: "filter_term" | "always" | string
  matched_terms: string[]
  rule_asset_id: string
  rule_code: string
  target_field: string
  source_fields: string[]
  expression: string
  expected_value: number
  evidence_refs: string[]
}

export interface AskDataResolutionVO {
  applied: boolean
  graph: AskDataGraphStatsVO
  metric?: AskDataMetricBindingVO
  rule?: AskDataAssetBindingVO
  time_field?: AskDataTimeBindingVO
  dimensions: AskDataAssetBindingVO[]
  measure_fields: AskDataAssetBindingVO[]
  filters: AskDataFilterBindingVO[]
  predicates: AskDataRequiredPredicateVO[]
  unresolved_terms: string[]
}

export interface AskDataKeywordsVO {
  effective: string[]
  source: "slots" | "none" | string
}

export interface AskDataWarningVO {
  code: string
  message?: string
  [key: string]: unknown
}

export interface AskDataChainNodeVO {
  asset_id: string
  asset_type: string
  layer?: string | null
  name?: string | null
  remark?: string | null
  sql_expression?: string | null
}

export interface AskDataChainEdgeVO {
  from: string
  to: string
  relation: string
}

export interface AskDataHitScoreVO {
  final: number
  basis: "graph_confidence" | "semantic_weighted" | string
  graph_confidence?: number
  semantic?: number
  vector?: number
  ontology_boost?: number
  measure_conflict_penalty?: number
  keyword_boost?: number
}

export interface AskDataKeywordEvidenceVO {
  coverage: number
  hit_count: number
  gated: boolean
  used: string[]
}

export interface AskDataAnchorVO {
  asset_id: string
  asset_version: number
  asset_type: string
  score: number
  source: "graph" | "vector" | string
}

export interface AskDataHitVO {
  asset_id: string
  asset_version: number
  asset_type: string
  source: "graph" | "vector" | string
  role: "metric" | "rule" | "time_field" | "dimension_field" | "measure_field" | "semantic" | string
  score: AskDataHitScoreVO
  keyword?: AskDataKeywordEvidenceVO
  anchors: AskDataAnchorVO[]
  chain: AskDataChainNodeVO[]
  edges: AskDataChainEdgeVO[]
}

// 命中资产本体定义（asset_definitions，按 asset_type 判别）

export interface AskDataMetricComputationVO {
  kind?: string
  fn?: string
  from_fields?: string[]
  formula?: string
  operands?: Record<string, AskDataMetricComputationVO>
}

export interface AskDataTimeBindingDefinitionVO {
  event_time_field?: string
  event_time_role?: string
  grain?: string
  timezone?: string
  boundary?: string
  time_field_source?: string
}

export interface AskDataRequiredFiltersVO {
  cleaning_code?: string
  cleaning_version?: string
}

export interface AskDataMetricDefinitionVO {
  asset_type: "metric"
  name?: string
  aliases?: string[]
  unit?: string
  grain?: string
  source_table?: string
  caliber?: string
  definition?: string
  remark?: string
  indicator_kind?: string
  additivity?: string
  direction?: string
  computation?: AskDataMetricComputationVO
  computation_basis?: string
  time_binding?: AskDataTimeBindingDefinitionVO
  query_semantics?: Record<string, unknown>
  required_filters?: AskDataRequiredFiltersVO
  drill_paths?: Array<Record<string, unknown>>
  from_fields?: string[]
  derived_from?: string[]
  uses_cleaning?: string[]
  sliceable_by?: string[]
}

export interface AskDataRuleDefinitionVO {
  asset_type: "rule"
  sql?: string
}

export interface AskDataUniqueKeyDefinitionVO {
  name?: string
  fields?: string[]
  source?: string
  confidence?: string
  enforced?: boolean
}

export interface AskDataForeignKeyDefinitionVO {
  name?: string
  fields?: string[]
  ref_table?: string
  ref_fields?: string[]
}

export interface AskDataTableDefinitionVO {
  asset_type: "table"
  table_name?: string
  comment?: string
  engine?: string
  primary_key?: string[]
  unique_keys?: AskDataUniqueKeyDefinitionVO[]
  foreign_keys?: AskDataForeignKeyDefinitionVO[]
}

export interface AskDataEnumValueDefinitionVO {
  code: string
  label?: string
  description?: string
}

export interface AskDataFieldDefinitionVO {
  asset_type: "field"
  field_name?: string
  field_type?: string
  comment?: string
  enum_values?: AskDataEnumValueDefinitionVO[]
  is_primary_key?: boolean
  is_partition?: boolean
  nullable?: boolean
  ordinal?: number
  referenced_table?: string
  referenced_column?: string
  constraints?: Record<string, unknown>
  aliases?: string[]
  sensitivity_level?: string
}

export interface AskDataMinimalDefinitionVO {
  asset_type: "metric" | "rule" | "table" | "field" | string
  [key: string]: unknown
}

export type AskDataAssetDefinitionVO =
  | AskDataMetricDefinitionVO
  | AskDataRuleDefinitionVO
  | AskDataTableDefinitionVO
  | AskDataFieldDefinitionVO
  | AskDataMinimalDefinitionVO

/** 物理执行计划（StorageBinding）：DWS/ADS 物化字段/公式及可用维度、时间、过滤能力。 */
export interface AskDataPhysicalPlanTimeFieldVO {
  asset_id?: string
  column?: string
  role?: string
  grain?: string
  timezone?: string
  alignment?: string
  required_filter?: boolean
}

export interface AskDataPhysicalPlanGroupByVO {
  asset_id?: string
  column?: string
  kind?: string
  derivation_expr?: string
  metric_dimension?: string
}

export interface AskDataPhysicalPlanMaterializedFilterVO {
  term?: string
  predicate_id?: string
  rule_code?: string
  cleaning_version?: string
  predicate_expression?: string
  field_embedding_expr?: string
  proof?: string
}

export interface AskDataPhysicalPlanQueryFilterVO {
  field_asset_id?: string
  predicate_expression?: string
  required?: boolean
  note?: string
}

export interface AskDataPhysicalPlanVO {
  binding_id?: string
  priority?: number
  physical_table?: string
  physical_table_name?: string
  physical_field?: string
  formula?: string
  fields?: string[]
  formula_fields?: string[]
  time_field?: AskDataPhysicalPlanTimeFieldVO
  allowed_group_by?: AskDataPhysicalPlanGroupByVO[]
  materialized_filters?: AskDataPhysicalPlanMaterializedFilterVO[]
  query_applicable_filters?: AskDataPhysicalPlanQueryFilterVO[]
  covered_predicate_ids?: string[]
  fallback_table?: string
}

export interface AskDataSearchResponseVO {
  publish_version: number
  outcome: AskDataOutcomeVO
  retrieval: AskDataRetrievalVO
  resolution: AskDataResolutionVO
  keywords: AskDataKeywordsVO
  warnings: AskDataWarningVO[]
  hits: AskDataHitVO[]
  asset_definitions: Record<string, AskDataAssetDefinitionVO>
  /** 智能体决策结论（旧版后端可能缺省）。 */
  decision?: AskDataDecisionVO
}

// ── 问数流程第 5 步：完整表本体（/ontology/v2/ask-data/table-context，AskDataController）──

export interface AskDataTableRefVO {
  asset_id: string
  database?: string
  table_name?: string
  layer?: string
  comment?: string
}

export interface AskDataTableContextFieldVO {
  asset_id: string
  table_asset_id?: string
  parent_field?: string
  definition?: AskDataAssetDefinitionVO
}

export interface AskDataTableContextMetricVO {
  asset_id: string
  name?: string
  related_by?: string[]
  definition?: AskDataAssetDefinitionVO
  plans_on_table?: AskDataPhysicalPlanVO[]
}

export interface AskDataTableCleaningRuleVO {
  asset_id: string
  name?: string
  rule_code?: string
  cleaning_version?: string
  action?: string
  phase?: string
  execution_order?: number
  status?: string
  idempotency?: string
  target_level?: string
  target_field_ids?: string[]
  target_table_id?: string
  source_table_id?: string
  applies_table?: boolean
  applies_field?: boolean
  params?: Record<string, unknown>
  raw_sql?: string
  machine_spec?: Record<string, unknown>
  definition?: AskDataAssetDefinitionVO
  [key: string]: unknown
}

export interface AskDataTableQualityRuleVO {
  asset_id: string
  name?: string
  rule_type?: string
  field_id?: string
  column?: string
  status?: string
  definition?: Record<string, unknown>
  [key: string]: unknown
}

export interface AskDataTableLineageEdgeVO {
  asset_id?: string
  lineage_code?: string
  lineage_type?: string
  lineage_source?: string
  lineage_confidence?: string
  status?: string
  upstream_table_id?: string
  downstream_table_id?: string
  column_lineages?: Array<Record<string, unknown>>
  [key: string]: unknown
}

export interface AskDataTableLineageVO {
  upstream_tables?: AskDataTableRefVO[]
  downstream_tables?: AskDataTableRefVO[]
  edges?: AskDataTableLineageEdgeVO[]
}

export interface AskDataTableContextTableVO {
  asset_id: string
  database?: string
  table_name?: string
  qualified_name?: string
  layer?: string
  comment?: string
  engine?: string
  table_kind?: string
  uniqueness_evidence?: string
  key_fields?: string[]
  unique_keys?: Array<Record<string, unknown>>
  foreign_keys?: Array<Record<string, unknown>>
  fields?: AskDataTableContextFieldVO[]
  metrics?: AskDataTableContextMetricVO[]
  cleaning_rules?: AskDataTableCleaningRuleVO[]
  quality_rules?: AskDataTableQualityRuleVO[]
  lineage?: AskDataTableLineageVO
}

export interface AskDataTableContextRequestVO {
  table_asset_ids: string[]
  publish_version?: number
}

export interface AskDataTableContextResponseVO {
  publish_version: number
  tables: AskDataTableContextTableVO[]
  missing_table_ids: string[]
  warnings: AskDataWarningVO[]
}

// ── 问数 query-hints（/ontology/v2/ask-data/query-hints，AskDataController）──
// 按传入的多个关键词递进检索（整词 → 单字 → 向量），返回检索前的规范词汇 related_words；不调用模型。

export interface AskDataQueryHintsRequestVO {
  keywords: string[]
  publish_version?: number
}

export interface AskDataQueryHintsResponseVO {
  version?: string
  publish_version?: number
  related_words?: string[]
  warnings?: AskDataWarningVO[]
}

// ── SQL 校验（/ontology/v2/sql/validate，SqlParseController）────────────

export interface SqlCheckContextVO {
  sessionId: string
  userId?: string
  datasource: string
  attemptId?: string
}

export interface SqlValidateTargetVO {
  metricId?: string
  processId?: string
  statementIndex?: number
  outputAlias?: string
}

export interface SqlValidateTimeRangeVO {
  from?: string
  to?: string
  boundary?: string
  timezone?: string
}

export interface SqlValidateRequestVO {
  publishVersion: number
  metricAssetIds?: string[]
  cleaningAssetIds?: string[]
  processAssetId?: string
  sql: string
  targets?: SqlValidateTargetVO[]
  context: SqlCheckContextVO
  expectations?: { timeRange?: SqlValidateTimeRangeVO }
  options?: { mode?: "metric" | "adhoc"; strict?: boolean; returnPatches?: boolean }
}

export interface SqlValidatePatchVO {
  start: number
  end: number
  replacement: string
  standalone?: boolean
}

export interface SqlValidateSuggestionVO {
  type?: string
  action?: string
  confidence?: string
  patch?: SqlValidatePatchVO
  explanation?: string
}

export interface SqlValidateLocationVO {
  line?: number
  column?: number
  start?: number
  end?: number
  sqlFragment?: string
}

export interface SqlValidateTargetRefVO {
  metricId?: string
  processId?: string
  statementIndex?: number
  outputAlias?: string
}

export interface SqlValidateIssueVO {
  issueId?: string
  code?: string
  severity?: string
  blocking?: boolean
  category?: string
  targetRef?: SqlValidateTargetRefVO
  location?: SqlValidateLocationVO
  message?: string
  expected?: unknown
  actual?: unknown
  evidenceRefs?: string[]
  suggestion?: SqlValidateSuggestionVO
}

export interface SqlValidateCheckVO {
  dimension?: string
  targetRef?: SqlValidateTargetRefVO
  status?: string
  summary?: string
  evidenceRefs?: string[]
}

export interface SqlValidateTargetResultVO {
  metricId?: string
  processId?: string
  statementIndex?: number
  outputAlias?: string
  verdict?: string
}

/** 校验命中的 StorageBinding 证据（DWS/ADS 物化字段或公式）。 */
export interface SqlStorageBindingEvidenceVO {
  bindingId?: string
  source?: string
  physicalTable?: string
  physicalField?: string
  formula?: string
  evidenceRefs?: string[]
}

export interface SqlValidateResponseVO {
  analysisId?: string
  publishVersion: number
  sqlHash?: string
  validationMode?: string
  metricCompliant?: boolean
  validationScope?: string[]
  verdict: string
  summary?: { errors?: number; warnings?: number; unverifiable?: number; deterministicFixable?: number }
  targets?: SqlValidateTargetResultVO[]
  resolvedContracts?: { metrics?: string[]; cleaningVersions?: string[]; processes?: string[] }
  inferred?: Record<string, unknown>
  checks?: SqlValidateCheckVO[]
  issues?: SqlValidateIssueVO[]
  storage_binding?: SqlStorageBindingEvidenceVO
  storage_bindings?: SqlStorageBindingEvidenceVO[]
}

export interface AgentSqlExecutionRequestVO {
  sql: string
  datasource: string
}

// ── SQL → Metric/CleaningRule/QualityRule 只读提取预览 ─────────────

// ── SQL → Metric/CleaningRule/QualityRule 只读提取预览 ─────────────

export interface SqlRuleParseRequestVO {
  sql: string
  dialect?: string
  defaultDatabase?: string
  storageEngine?: string
  catalogScope?: "workspace" | "published" | string
  publishVersion?: number
  businessInputs?: Record<string, Record<string, unknown>>
}

export interface SqlRuleRequiredInputVO {
  path: string
  reason: string
}

export interface SqlRuleSourceLocationVO {
  statementIndex: number
  line?: number
  column?: number
  start?: number
  end?: number
  statementSql?: string
}

export interface SqlRuleCandidateVO {
  entityType: "Metric" | "CleaningRule" | "QualityRule" | string
  code: string | null
  name?: string | null
  assetId?: string | null
  status: "READY" | "NEEDS_INPUT" | "UNSUPPORTED" | string
  confidence?: string
  location?: SqlRuleSourceLocationVO | null
  expressionSql?: string | null
  payload?: Record<string, unknown> | null
  relations?: Record<string, unknown> | null
  evidence?: Record<string, unknown> | null
  requiredInputs?: SqlRuleRequiredInputVO[]
  warnings?: string[]
  defaulted?: string[]
}

export interface SqlRuleUnmappedVO {
  code?: string | null
  entityType?: string | null
  reasonCode?: string | null
  message?: string | null
  location?: SqlRuleSourceLocationVO | null
  sql?: string | null
}

export interface SqlRuleDiagnosticVO {
  code: string
  severity: "error" | "warning" | string
  message: string
  location?: SqlRuleSourceLocationVO | null
}

export interface SqlRuleParseResultVO {
  parserVersion: string
  catalog?: {
    scope?: string
    publishVersion?: number | null
    complete?: boolean
    warning?: string | null
    partitions?: Array<Record<string, unknown>>
  }
  items: SqlRuleCandidateVO[]
  unmapped: SqlRuleUnmappedVO[]
  diagnostics: SqlRuleDiagnosticVO[]
  stats?: Record<string, number>
}

/** 执行结果（success/failed/blocked 三种信封共用 data 形状）。 */
export interface SqlExecutionVO {
  success?: boolean
  executionId?: string
  status?: string
  outputLog?: string
  errorMessage?: string | null
  affectedRows?: number | null
  resultData?: string | null
  columns?: string[]
  rows?: string[][]
  durationMs?: number | null
  /** 拒绝通道附加字段。 */
  errorCode?: string
  issues?: Array<Record<string, unknown>>
  publishVersion?: number | null
  datasource?: string
  statementCount?: number
}

/**
 * /assets/published 单页硬上限：后端 AssetReadService.publishedPage 对 limit 做
 * {@code min(limit,100)} 截断，客户端传更大值不会多拿数据（只会拿到前 100 条）。
 */
const PUBLISHED_PAGE_MAX = 100

/** /assets/published?assetIds= 单次最多 50 个 id（后端 publishedPageByIds 硬约束）。 */
const PUBLISHED_IDS_MAX = 50

/** 翻页安全上限（500 页 × 100 = 5 万资产）；超过即判定后端未按 offset 推进，避免死循环。 */
const PUBLISHED_MAX_PAGES = 500

/** /assets/published 的 entityType 必填；未指定时覆盖常用本体类型。 */
const DEFAULT_PUBLISHED_ENTITY_TYPES = [
  "BusinessDomain", "BusinessTerm", "BusinessEntity", "BusinessRelation",
  "SourceEntity", "SourceField", "ValueDomain", "Dimension", "DimensionLevel", "DimensionValueMap",
  "CleaningRule", "CleaningVersion", "Metric", "QualityRule", "LineageEdge",
  "DataTask", "DeliveryObject", "AcceptanceItem", "BusinessGoal", "OpenQuestion",
].join(",")

export class OntologyClient {
  private readonly apiHost: string
  private readonly authToken?: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: OntologyClientOptions) {
    this.apiHost = opts.apiHost.replace(/\/$/, "")
    this.authToken = opts.authToken
    this.timeoutMs = opts.timeoutMs ?? 15000
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  /** 传输层：返回 HTTP 状态与已解析 JSON；仅传输失败/鉴权失败抛错。 */
  private async send(path: string, init?: { method?: string; body?: unknown; formData?: FormData; query?: Record<string, string | number | boolean | undefined> }): Promise<{ status: number; ok: boolean; parsed: unknown }> {
    const url = new URL(`${this.apiHost}/api${path}`)
    for (const [k, v] of Object.entries(init?.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v))
    }
    const headers: Record<string, string> = { Accept: "application/json" }
    if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`
    if (init?.body !== undefined) headers["Content-Type"] = "application/json"

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method: init?.method ?? "GET",
        headers,
        body: init?.formData ?? (init?.body === undefined ? undefined : JSON.stringify(init.body)),
        signal: controller.signal,
      })
    } catch (error) {
      const reason = controller.signal.aborted ? `请求超时（${this.timeoutMs}ms）` : `请求失败：${error instanceof Error ? error.message : String(error)}`
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${reason}：${init?.method ?? "GET"} ${path}`, { details: { retryable: true } })
    } finally {
      clearTimeout(timer)
    }

    const text = await res.text().catch(() => "")
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    if (res.status === 401 || res.status === 403) {
      const env = (parsed ?? {}) as Envelope<unknown>
      throw new ToolFailure(ErrCodes.ONT_403_ROLE, `${init?.method ?? "GET"} ${path} 鉴权失败：${env.message ?? env.msg ?? `HTTP ${res.status}`}`)
    }
    return { status: res.status, ok: res.ok, parsed }
  }

  /** 请求信封：保留 data 与 meta（§8.2），非 2xx / 业务码非 0/200 归一化为 ONT_BACKEND_ERROR。 */
  private async requestEnvelope<T>(path: string, init?: { method?: string; body?: unknown; formData?: FormData; query?: Record<string, string | number | boolean | undefined> }): Promise<OntologyEnvelope<T>> {
    const { status, ok, parsed } = await this.send(path, init)
    if (!ok) {
      const env = (parsed ?? {}) as Envelope<unknown>
      const message = env.message ?? env.msg ?? `HTTP ${status}`
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${message}`, { details: { httpStatus: status, raw: parsed } })
    }
    const env = (parsed ?? {}) as Envelope<T>
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (Number.isFinite(bizCode) && bizCode !== 0 && bizCode !== 200) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${env.message ?? env.msg ?? `code ${env.code}`}`, { details: { raw: parsed } })
    }
    return {
      code: bizCode,
      ...(env.message !== undefined ? { message: env.message } : env.msg !== undefined ? { message: env.msg } : {}),
      data: env.data as T,
      ...(env.meta ? { meta: env.meta } : {}),
    }
  }

  /** 既有调用方零改动：内部改为信封后只取 data。 */
  private async request<T>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | undefined> }): Promise<T> {
    return (await this.requestEnvelope<T>(path, init)).data
  }

  // ── 读面 ─────────────────────────────────────────────────────────

  schemaLatest(): Promise<SchemaReleaseVO> {
    return this.request<SchemaReleaseVO>("/ontology/v2/releases/schema/latest")
  }

  publishCurrent(): Promise<PublishVersionVO> {
    return this.request<PublishVersionVO>("/ontology/v2/releases/current")
  }

  assetDetail(assetId: string): Promise<OntologyEntityVO> {
    return this.request<OntologyEntityVO>("/ontology/v2/assets/detail", { query: { assetId } })
  }

  assetHead(assetId: string): Promise<{ assetId: string; assetVersion: number; contentHash?: string; exists?: boolean }> {
    return this.request("/ontology/v2/assets/head", { query: { assetId } })
  }

  async publishedAssets(opts: { entityType?: string; publishVersion?: number; offset?: number; limit?: number; includePayload?: boolean }): Promise<{ total: number; publishVersion?: number; entityType?: string; list: OntologyEntityVO[] }> {
    const query = {
      entityType: opts.entityType ?? DEFAULT_PUBLISHED_ENTITY_TYPES,
      publishVersion: opts.publishVersion,
      offset: opts.offset,
      limit: opts.limit,
      includePayload: opts.includePayload,
    }
    let data: Record<string, unknown>
    try {
      data = await this.request<Record<string, unknown>>("/ontology/v2/assets/published", { query })
    } catch (error) {
      // 旧后端兼容：/assets/published 在早期构建中不存在，Dispatcher 会以 404/405 拒绝；
      // 两种状态都回退到同一读服务的旧路径 /releases/assets（支持 entityType/publishVersion/includePayload）。
      const httpStatus = (error instanceof ToolFailure ? error.details as { httpStatus?: number } | undefined : undefined)?.httpStatus
      if (httpStatus !== 404 && httpStatus !== 405) throw error
      data = await this.request<Record<string, unknown>>("/ontology/v2/releases/assets", { query })
    }
    return {
      total: Number(data["total"] ?? 0),
      publishVersion: data["publishVersion"] as number | undefined,
      entityType: data["entityType"] as string | undefined,
      list: ((data["records"] ?? data["assets"] ?? data["list"] ?? data["rows"] ?? []) as Record<string, unknown>[]).map(normalizeEntity),
    }
  }

  /**
   * 按 assetId 集合读取已发布内容（分析读面唯一入口，§7.2）。
   * 传 assetIds 时 entityType 可省略；内容钉在指定 publishVersion 上，不混当前头。
   * 单次最多 50 个 id：超出部分必须先经 {@link publishedByIdsAll} 分批，禁止静默截断。
   */
  async publishedByIds(assetIds: string[], publishVersion?: number): Promise<{ publishVersion?: number; list: OntologyEntityVO[] }> {
    const ids = [...new Set(assetIds.filter(Boolean))]
    if (ids.length > PUBLISHED_IDS_MAX) {
      throw new ToolFailure(ErrCodes.E_ARGS, `publishedByIds 单次最多 ${PUBLISHED_IDS_MAX} 个 assetId（收到 ${ids.length} 个），请用 publishedByIdsAll 分批读取`)
    }
    const data = await this.request<Record<string, unknown>>("/ontology/v2/assets/published", {
      query: {
        assetIds: ids.join(","),
        publishVersion,
        limit: 100,
        includePayload: true,
      },
    })
    const rows = (data["records"] ?? data["assets"] ?? data["list"] ?? data["rows"] ?? []) as Record<string, unknown>[]
    return {
      publishVersion: data["publishVersion"] as number | undefined,
      list: rows.map(normalizeEntity),
    }
  }

  /** 按 id 全量读取：自动按 50 个/批切分，首批复用发布版本并钉住后续批次，按 entityId 去重。 */
  async publishedByIdsAll(assetIds: string[], publishVersion?: number): Promise<{ publishVersion?: number; list: OntologyEntityVO[] }> {
    const ids = [...new Set(assetIds.filter(Boolean))]
    const list: OntologyEntityVO[] = []
    const seen = new Set<string>()
    let version = publishVersion
    for (let start = 0; start < ids.length; start += PUBLISHED_IDS_MAX) {
      const batch = ids.slice(start, start + PUBLISHED_IDS_MAX)
      const page = await this.publishedByIds(batch, version)
      if (version === undefined) version = page.publishVersion
      for (const row of page.list) {
        if (!row.entityId || seen.has(row.entityId)) continue
        seen.add(row.entityId)
        list.push(row)
      }
    }
    return { publishVersion: version, list }
  }

  /**
   * 已发布资产全量读取（按类型翻页拼装）。
   *
   * <p>服务端单页上限固定 100，任何大于该值的 limit 都会被截断，因此这里主动以 100 为页长
   * 翻页，而不是放大 limit。终止条件按优先级：</p>
   * <ol>
   *   <li>返回空页（末页之后）——总条数未知（total 缺省）时的唯一可靠终点；</li>
   *   <li>服务端给出 total 时，offset ≥ total；单页上限若被下调，只要 total 准确仍能取全；</li>
   *   <li>不足一整页且 total 缺省——旧后端（/releases/assets）不回总数时的末页判据。</li>
   * </ol>
   * 每页按 entityId 去重；整页都是重复（后端未按 offset 推进）或翻页超过安全上限时明确报错，
   * 绝不把"没取到"当成"没有数据"。
   */
  async publishedAll(opts: { entityType?: string; publishVersion?: number; includePayload?: boolean; pageSize?: number }): Promise<{ total: number; publishVersion?: number; entityType?: string; list: OntologyEntityVO[] }> {
    const requested = Number.isFinite(opts.pageSize) ? Math.trunc(opts.pageSize as number) : PUBLISHED_PAGE_MAX
    const pageSize = Math.max(1, Math.min(requested, PUBLISHED_PAGE_MAX))
    const label = opts.entityType ?? "全部实体"
    const list: OntologyEntityVO[] = []
    const seen = new Set<string>()
    let offset = 0
    let total = 0
    let publishVersion = opts.publishVersion
    let entityType: string | undefined

    for (let pageIndex = 0; ; pageIndex += 1) {
      if (pageIndex >= PUBLISHED_MAX_PAGES) {
        throw new ToolFailure(
          ErrCodes.ONT_BACKEND_ERROR,
          `翻页读取 ${label} 超过 ${PUBLISHED_MAX_PAGES} 页仍未结束（offset=${offset}，已取 ${list.length} 条），疑似后端未按 offset 翻页`
        )
      }
      const page = await this.publishedAssets({
        entityType: opts.entityType,
        publishVersion,
        offset,
        limit: pageSize,
        includePayload: opts.includePayload,
      })
      // 首页钉住发布版本与实体类型，后续页复用，避免翻页途中跨版本。
      if (publishVersion === undefined) publishVersion = page.publishVersion
      if (entityType === undefined) entityType = page.entityType
      if (page.total > 0) total = page.total
      const rows = page.list
      if (rows.length === 0) break

      let added = 0
      for (const row of rows) {
        if (!row.entityId || seen.has(row.entityId)) continue
        seen.add(row.entityId)
        list.push(row)
        added += 1
      }
      if (added === 0) {
        throw new ToolFailure(
          ErrCodes.ONT_BACKEND_ERROR,
          `翻页读取 ${label} 无进展：offset=${offset} 返回的 ${rows.length} 条全部与已取内容重复，无法保证完整性`
        )
      }
      offset += rows.length
      if (total > 0) {
        if (offset >= total) break
        continue
      }
      // 旧后端不回总数：不足一整页视为末页。
      if (rows.length < pageSize) break
    }

    return {
      total: total > 0 ? total : list.length,
      publishVersion,
      entityType: entityType ?? opts.entityType,
      list,
    }
  }

  // ── 问数本体图谱约束检索（/ontology/v2/ask-data/search，AskDataController）──

  /**
   * 问数检索：直接返回契约对象（不包 Result 信封）；失败体统一
   * `{"error":{"code","message"}}`（HTTP 400/404/409/503），由调用方映射成
   * 受控诊断/重试或澄清建议。
   */
  async searchAskData(req: AskDataSearchRequestVO): Promise<AskDataSearchResponseVO> {
    const path = "/ontology/v2/ask-data/search"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown; trace_id?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      const traceId = typeof body.error?.trace_id === "string" ? body.error.trace_id : undefined
      throw new ToolFailure(
        ErrCodes.ONT_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, ...(traceId ? { traceId } : {}), raw: parsed } },
      )
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST ${path} 返回空响应`, { details: { httpStatus: status } })
    }
    return parsed as AskDataSearchResponseVO
  }

  /**
   * 问数流程第 5 步：按从本轮本体资产定义/血缘中提取并去重的表资产 ID，批量读取完整表本体
   * （字段定义、指标定义与物化计划、清洗规则、质检规则、上下游及字段级血缘）。
   */
  async tableContext(req: AskDataTableContextRequestVO): Promise<AskDataTableContextResponseVO> {
    const path = "/ontology/v2/ask-data/table-context"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown; trace_id?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      const traceId = typeof body.error?.trace_id === "string" ? body.error.trace_id : undefined
      throw new ToolFailure(
        ErrCodes.ONT_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, ...(traceId ? { traceId } : {}), raw: parsed } },
      )
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST ${path} 返回空响应`, { details: { httpStatus: status } })
    }
    return parsed as AskDataTableContextResponseVO
  }

  // ── SQL 校验（/ontology/v2/sql/validate，SqlParseController）────────────

  /**
   * 执行前 SQL 本体契约校验（不执行 SQL）：
   * 成功体为 `Result<ValidateResponse>`（`{code:200, message, data}`）；
   * 失败体为 SqlKernelException 的 `{code, message, details}`（HTTP 4xx），
   * 受控错误由调用方按 backendCode/details 映射成工作流失败或澄清建议。
   */
  async validateSql(req: SqlValidateRequestVO): Promise<SqlValidateResponseVO> {
    const path = "/ontology/v2/sql/validate"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const err = parsed && typeof parsed === "object" ? parsed as { code?: unknown; message?: unknown; details?: unknown } : {}
      const code = typeof err.code === "string" ? err.code : undefined
      const message = typeof err.message === "string" ? err.message : `HTTP ${status}`
      throw new ToolFailure(
        ErrCodes.ONT_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, raw: parsed, backendDetails: err.details } },
      )
    }
    const env = parsed && typeof parsed === "object" ? parsed as { code?: unknown; message?: unknown; data?: unknown } : {}
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (Number.isFinite(bizCode) && bizCode !== 0 && bizCode !== 200) {
      throw new ToolFailure(
        ErrCodes.ONT_BACKEND_ERROR,
        `POST ${path} 失败（${String(env.code)}）：${typeof env.message === "string" ? env.message : "未知错误"}`,
        { details: { httpStatus: status, code: String(env.code), raw: parsed } },
      )
    }
    if (!env.data || typeof env.data !== "object") {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST ${path} 返回缺少 data 对象`, { details: { httpStatus: status, raw: parsed } })
    }
    return env.data as SqlValidateResponseVO
  }

  /** SQL → 三类治理规则候选的只读解析与契约校验；不创建草稿、不写本体。 */
  async parseSqlRules(req: SqlRuleParseRequestVO): Promise<SqlRuleParseResultVO> {
    return this.request<SqlRuleParseResultVO>("/ontology/v2/sql/parse", { method: "POST", body: req })
  }

  /**
   * 维度标准字段配置（/ontology/v2/ask-data/canonical-fields）：
   * 成功直接返回 `{version, dimensions:{维度概念:[标准字段列名]}}`（不包 Result 信封），
   * 失败体为 `{"error":{"code","message"}}`。供 docs preflight 确定性校验 sliceableBy。
   */
  async canonicalFields(): Promise<{ version?: string; dimensions: Record<string, string[]> }> {
    const path = "/ontology/v2/ask-data/canonical-fields"
    const { status, ok, parsed } = await this.send(path, { method: "GET" })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      throw new ToolFailure(
        ErrCodes.ONT_BACKEND_ERROR,
        `GET ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, raw: parsed } },
      )
    }
    const body = parsed && typeof parsed === "object" ? parsed as { version?: unknown; dimensions?: unknown } : undefined
    const rawDimensions = body?.dimensions
    if (!rawDimensions || typeof rawDimensions !== "object" || Array.isArray(rawDimensions)) {
      throw new ToolFailure(
        ErrCodes.ONT_BACKEND_ERROR,
        `GET ${path} 返回缺少 dimensions 对象`,
        { details: { httpStatus: status, raw: parsed } },
      )
    }
    const dimensions: Record<string, string[]> = {}
    for (const [concept, fields] of Object.entries(rawDimensions as Record<string, unknown>)) {
      if (!Array.isArray(fields)) continue
      dimensions[concept] = fields.map(field => String(field ?? "").trim()).filter(Boolean)
    }
    return {
      ...(typeof body?.version === "string" ? { version: body.version } : {}),
      dimensions,
    }
  }

  /**
   * 问数问题相关规范词汇提示（/ontology/v2/ask-data/query-hints）：
   * 请求 {keywords, publish_version?}，成功直接返回契约对象（不包 Result 信封，related_words 最多 100 个）；
   * publish_version 省略时由后端解析当前发布版；错误体为 `{"error":{"code","message"}}`。
   */
  async queryHints(req: AskDataQueryHintsRequestVO): Promise<AskDataQueryHintsResponseVO> {
    const path = "/ontology/v2/ask-data/query-hints"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      throw new ToolFailure(
        ErrCodes.ONT_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, raw: parsed } },
      )
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST ${path} 返回缺少 query-hints 对象`, { details: { httpStatus: status } })
    }
    return parsed as AskDataQueryHintsResponseVO
  }

  /**
   * Agent 专用 SQL 同步执行（/development/execution/agent/sql）：
   * 请求体 {sql, datasource}，由后端按数据源解析执行引擎并同步返回执行结果。
   * 业务码 409 保留给调用方按拒绝通道处理，其余非 2xx/非 200 统一归一化为后端错误。
   */
  async executeAgentSql(req: AgentSqlExecutionRequestVO): Promise<OntologyEnvelope<SqlExecutionVO>> {
    const { status, ok, parsed } = await this.send("/development/execution/agent/sql", { method: "POST", body: req })
    const env = (parsed ?? {}) as Envelope<SqlExecutionVO>
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    const code = Number.isFinite(bizCode) ? bizCode : 0
    if (!ok) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST /development/execution/agent/sql 失败：${env.message ?? env.msg ?? `HTTP ${status}`}`, { details: { httpStatus: status, raw: parsed } })
    }
    if (code !== 0 && code !== 200 && code !== 409) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST /development/execution/agent/sql 失败：${env.message ?? env.msg ?? `code ${env.code}`}`, { details: { httpStatus: status, raw: parsed } })
    }
    return {
      code,
      ...(env.message !== undefined ? { message: env.message } : env.msg !== undefined ? { message: env.msg } : {}),
      data: env.data as SqlExecutionVO,
      ...(env.meta ? { meta: env.meta } : {}),
    }
  }

  sparql(req: SparqlQueryRequestVO): Promise<OntologyEnvelope<SparqlResultVO>> {
    return this.requestEnvelope<SparqlResultVO>("/ontology/v2/graph/sparql", {
      method: "POST",
      body: {
        query: req.query,
        ...(req.publishVersion !== undefined ? { publishVersion: req.publishVersion } : {}),
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      },
    })
  }

  // ── 写面（网关内部；approve/publish 无入口）──────────────────────

  validate(entities: EntityCommit[]): Promise<GraphValidationVO> {
    return this.request<GraphValidationVO>("/ontology/v2/graph/validation", { method: "POST", body: { mode: "payload", entities } })
  }

  createDraft(input: { entityType: string; assetId: string; payload: Record<string, unknown>; relations?: Record<string, string | string[]>; batchId?: string }): Promise<AssetReceipt> {
    const { entityType, assetId, payload, relations, batchId } = input
    return this.request<AssetReceipt>("/ontology/v2/assets/drafts", {
      method: "POST",
      body: { assetId, entityType, content: { payload, relations: relations ?? {} }, ...(batchId ? { batchId } : {}) },
    })
  }

  updateDraft(assetId: string, assetVersion: number, input: { payload: Record<string, unknown>; relations?: Record<string, string | string[]>; expectedContentHash: string; batchId?: string }): Promise<AssetReceipt> {
    const { payload, relations, expectedContentHash, batchId } = input
    return this.request<AssetReceipt>(`/ontology/v2/assets/drafts/${encodeURIComponent(assetId)}/${assetVersion}`, {
      method: "PUT",
      body: {
        content: { payload, relations: relations ?? {} },
        expectedContentHash,
        ...(batchId ? { batchId } : {}),
      },
    })
  }

  /** 当前后端 /commit 为单资源写入；保留批量兼容签名，按拓扑顺序逐条提交。 */
  async commitMachine(input: { releaseVersion?: string; entities: EntityCommit[]; batchId?: string }): Promise<Array<AssetReceipt & { entityId: string }>> {
    const out: Array<AssetReceipt & { entityId: string }> = []
    for (const entity of input.entities) {
      const receipt = await this.request<AssetReceipt>("/ontology/v2/assets/commit", {
        method: "POST",
        body: {
          assetId: entity.entityId,
          entityType: entity.entityType,
          content: { payload: entity.payload, relations: entity.relations ?? {} },
          ...(input.batchId ? { batchId: input.batchId } : {}),
        },
      })
      out.push({ ...receipt, entityId: entity.entityId })
    }
    return out
  }

  /** 引用检查远端兜底：返回实际存在的 entityId 集合。 */
  async exists(entityIds: string[]): Promise<Set<string>> {
    if (entityIds.length === 0) return new Set()
    const out = new Set<string>()
    const BATCH = 50
    for (let i = 0; i < entityIds.length; i += BATCH) {
      const batch = entityIds.slice(i, i + BATCH)
      try {
        const res = await this.request<{ exists?: string[]; missing?: string[] }>("/ontology/v2/graph/exists", { method: "POST", body: { entityIds: batch } })
        for (const id of res.exists ?? []) out.add(id)
        // 兜底端点不可用时逐个 head 检查由调用方决定；此处吞掉失败按「全部存在」放行（远端校验兜底）
        if (!res.exists && !res.missing) batch.forEach((id) => out.add(id))
      } catch {
        batch.forEach((id) => out.add(id))
      }
    }
    return out
  }

  /** SPARQL 白名单（00 §6.1：只读 SELECT/ASK），保留 meta 供 data-agent 钉版核验。 */
  sparqlSafeEnvelope(req: SparqlQueryRequestVO | string): Promise<OntologyEnvelope<SparqlResultVO>> {
    const normalized = typeof req === "string" ? { query: req } : req
    const query = normalized.query
    const trimmed = query.replace(/^\s+|\s+$/g, "")
    // PREFIX 头之后的查询类型也要检查，不能只看整个字符串开头。
    const withoutPrefixes = trimmed.replace(/^(?:\s*PREFIX\s+\S+\s+<[^>]*>\s*)+/i, "")
    const head = withoutPrefixes.slice(0, 32).toUpperCase()
    if (!/^(SELECT|ASK)\b/.test(head)) {
      throw new ToolFailure(ErrCodes.ONT_SPARQL_FORBIDDEN, "SPARQL 仅允许 SELECT / ASK 只读查询")
    }
    if (/\b(INSERT|DELETE|DROP|LOAD|CLEAR|CREATE|CONSTRUCT|UPDATE|SERVICE|FROM)\b/i.test(withoutPrefixes)) {
      throw new ToolFailure(ErrCodes.ONT_SPARQL_FORBIDDEN, "SPARQL 查询包含被禁止的更新、SERVICE 或 FROM 关键字")
    }
    const limit = normalized.limit === undefined ? undefined : Math.max(1, Math.min(5000, Math.trunc(normalized.limit)))
    const timeoutMs = normalized.timeoutMs === undefined ? undefined : Math.max(1000, Math.min(60000, Math.trunc(normalized.timeoutMs)))
    return this.sparql({ ...normalized, limit, timeoutMs })
  }

  /** 兼容只需要 data 的既有调用方。 */
  async sparqlSafe(req: SparqlQueryRequestVO | string): Promise<SparqlResultVO> {
    return (await this.sparqlSafeEnvelope(req)).data
  }
}

/** violations 归一化（00 §6.4：{entityId, rule, level, message}）。 */
export function normalizeViolations(vo: GraphValidationVO): Violation[] {
  const raw = vo.violations ?? vo.ruleViolations ?? []
  return raw.map((v) => {
    const severity = String(v["severity"] ?? v["level"] ?? "error").toLowerCase()
    return {
      entityId: String(v["entityId"] ?? v["focusNode"] ?? v["assetId"] ?? ""),
      rule: String(v["rule"] ?? v["ruleCode"] ?? v["constraint"] ?? "unknown"),
      level: severity === "warn" || severity === "warning" || severity === "info" ? "warn" : "error",
      message: String(v["message"] ?? v["detail"] ?? JSON.stringify(v)),
    }
  })
}
