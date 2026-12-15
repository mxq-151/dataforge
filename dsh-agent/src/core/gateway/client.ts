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

/** 网关请求级元信息（与 /search/resources、/sql/validate 共用）。 */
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

// ── SQL 本体守卫（docs/sql-ontology-guard-design.md §4.7 / §4.8）────────

export interface SqlOntologyIssueVO {
  code: string
  severity: "error" | "warning" | string
  rule?: string
  statementIndex?: number
  message: string
  suggestion?: string
  sqlSnippet?: string
  assetIds?: string[]
  impact?: string
}

export interface SqlGuardMarkerVO {
  status?: "skipped" | string
  reason?: "write" | string
  statementIndexes?: number[]
}

export interface SqlOntologyValidateVO {
  ok: boolean
  parseable: boolean
  publishVersion?: number | null
  /** 灰度开关：后端显式回传，缺省即 enforce。 */
  mode?: "off" | "observe" | "enforce" | string
  datasource?: string
  storageEngine?: string
  statements?: Array<{ index: number; kind: string; parseable: boolean; ok: boolean }>
  issues: SqlOntologyIssueVO[]
  /** 写场景等显式跳过标记；缺失表示后端未声明跳过，不能由 agent 本地猜测。 */
  guard?: SqlGuardMarkerVO | null
}

export interface SqlOntologyValidateRequestVO {
  sql: string
  datasource: string
  datasourceId?: number
  publishVersion?: number
  scene?: "explore" | "batch"
}

export type SqlObjectiveStatus =
  | "candidate"
  | "unchecked"
  | "definition_found"
  | "source_complete"
  | "partial"
  | "unsupported"
  | "unknown"
  | "suspended"
  | string

export interface SqlObjectiveRequestVO {
  objectiveId: string
  targetRaw: string
  targetConceptId?: string
  targetAssetId?: string
  /** 已核实的钉版正式名称/别名；不得放入普通用户消息短语。 */
  targetNames?: string[]
  status: SqlObjectiveStatus
  /** suspended 前的门禁/核查状态；历史 unsupported 目标仍需接受显式引用检查。 */
  gateStatus?: SqlObjectiveStatus
  sourceTurnId: string
  userMessageEvidence?: string
  publishVersion?: number
  policyId?: string
}

export interface SqlObjectiveContextVO {
  mode: "objectives" | "general_query"
  objectives: SqlObjectiveRequestVO[]
  /** 当前 SQL 明确关联的目标；agent 不根据 SQL 内容自行推断，缺省由后端判定。 */
  sqlObjectiveIds?: string[]
}

export interface SqlObjectiveBindingVO {
  objectiveId: string
  objectiveRevision?: number | null
  planId?: string | null
  planVersion?: number | null
  planHash?: string | null
  /** 空数组表示绑定全部语句。 */
  statementIndexes?: number[]
  analysisId?: string | null
}

export interface SqlMetricIntentRequestVO {
  sql: string
  datasource: string
  publishVersion: number
  turnId: string
  purpose?: "source-coverage-probe" | string
  objectiveContext: SqlObjectiveContextVO
  /** v1.27 服务端权威会话与计划绑定（由 data-agent 的闭环会话同步层填充）。 */
  sessionContextId?: string
  objectiveRevision?: number
  planId?: string
  planVersion?: number
  planHash?: string
  attemptId?: string
  parentAttemptId?: string
  probePlanId?: string
  objectiveBindings?: SqlObjectiveBindingVO[]
}

export interface SqlSemanticEvidenceVO {
  ruleOrigin?: string
  objectiveId?: string
  targetConceptId?: string
  targetAssetId?: string
  policyId?: string
  policyVersion?: number | string
  publishVersion?: number
  queryBlockId?: string
  parentQueryBlockId?: string
  role?: string
  structuralRoles?: string[]
  fieldId?: string
  tableId?: string
  value?: unknown
  valueCode?: string
  bindingId?: string
  conceptId?: string
  dimensionConceptIds?: string[]
  missingRequirements?: unknown[]
  [key: string]: unknown
}

export interface SqlExpressionFactsVO {
  form?: "value_expression" | "predicate_expression" | "unknown_expression" | string
  predicateScope?: string
  polarity?: "none" | "positive" | "negative" | "non_equality" | "disjunctive" | "unknown" | string
  valueSetEvidence?: "none" | "concrete_value" | "concrete_value_set" | "pattern" | "range"
    | "null_test" | "non_literal" | "unknown" | string
  trueBranch?: "none" | "one" | "zero" | "null" | "other_constant" | "unknown" | string
  falseBranch?: "none" | "one" | "zero" | "null" | "other_constant" | "unknown" | string
  operator?: string | null
  /** 保留外层 OR/DISJUNCTIVE 时，叶节点自身的 positive/negative 极性。 */
  leafPolarity?: "positive" | "negative" | "non_equality" | "disjunctive" | "unknown" | string
}

export interface SqlQueryColumnRefVO {
  queryBlockId?: string
  columnKey?: string
  column?: string
  fieldId?: string
  valueCode?: string
  structuralRoles?: string[]
  aggregateArgument?: boolean
  aggregateFunction?: string | null
  caseContext?: boolean
  windowFunction?: string | null
  resolutionStatus?: string
  expressionFacts?: SqlExpressionFactsVO
  [key: string]: unknown
}

export interface SqlSemanticBindingVO {
  assetId?: string
  conceptId?: string
  targetType?: "field" | "value" | string
  targetFieldId?: string
  valueCode?: string | null
  scope?: string | null
  enforcementLevel?: string
  enabled?: boolean
  assetVersion?: number
  contentHash?: string
  [key: string]: unknown
}

export interface SqlQuerySemanticUsageVO {
  queryBlockId?: string
  columnKey?: string
  column?: string
  rawQualifiedName?: string
  tableId?: string | null
  fieldId?: string | null
  candidateTableIds?: string[]
  role?: "group_dimension" | "window_partition" | "window_order"
    | "filter" | "having" | "join_key" | string
  operator?: string | null
  valueCode?: string | null
  rawLiteral?: string | null
  expressionFacts?: SqlExpressionFactsVO
  resolutionStatus?: "resolved" | "unresolved" | "ambiguous" | string
  unresolvedReason?: string | null
  semanticStatus?: "resolved" | "unbound" | "value_unmapped" | "ambiguous" | "unresolved" | string
  concepts?: string[]
  bindings?: SqlSemanticBindingVO[]
  scopes?: string[]
}

export interface SqlMetricIntentVO {
  decision: "allow" | "block" | "review" | "parse_error" | string
  reason: string
  analysisId?: string
  effectiveAction?: "execute" | "warn_execute" | "repair" | "clarify" | "block" | "observe" | string
  publishVersion?: number
  currentPublishVersion?: number
  stale?: boolean
  degraded?: boolean
  truncated?: boolean
  complete?: boolean
  warnings?: string[]
  objectiveId?: string
  policyId?: string
  policyVersion?: number
  explanation?: string | null
  errors?: string[]
  semanticEvidence?: SqlSemanticEvidenceVO | SqlSemanticEvidenceVO[] | Record<string, unknown>
  unresolvedReferences?: unknown[]
  ambiguousReferences?: unknown[]
  missingConcepts?: unknown[]
  missingRequirements?: string[]
  objectiveContext?: Record<string, unknown>
  ruleOrigin?: string
  targetMetrics?: string[]
  tables?: string[]
  columns?: string[]
  aliases?: string[]
  groupBy?: boolean
  ordered?: boolean
  ranked?: boolean
  aggregates?: string[]
  windowFunctions?: string[]
  joins?: string[]
  proxySignals?: string[]
  statements?: Array<{ index: number; kind: string; readOnly: boolean; parseable: boolean; parseError?: string | null }>
  columnRefs?: SqlQueryColumnRefVO[]
  dimensions?: SqlQuerySemanticUsageVO[]
  filters?: SqlQuerySemanticUsageVO[]
  closure?: {
    analysisId?: string
    effectiveAction?: string
    requirementResults?: Array<Record<string, unknown>>
    planChecks?: Array<Record<string, unknown>>
    objectiveResults?: Array<Record<string, unknown>>
    objectiveBindings?: SqlObjectiveBindingVO[]
    warnings?: string[]
    [key: string]: unknown
  } | null
  [key: string]: unknown
}

// ── 闭环会话/目标/计划/澄清/来源推荐/语义包/探查（v1.27）──────────────

export interface QuerySessionVO {
  sessionContextId: string
  sessionId?: string
  turnId?: string | null
  publishVersion: number
  datasource?: string | null
  mode: "objectives" | "general_query" | string
  status?: string
  expiresAt?: string | null
  [key: string]: unknown
}

export interface QueryObjectiveVO {
  objectiveId: string
  objectiveRevision: number
  sessionContextId?: string
  targetRaw?: string
  targetConceptId?: string | null
  targetAssetId?: string | null
  metricId?: string | null
  status: string
  gateStatus?: string | null
  policyId?: string | null
  publishVersion?: number
  sourceTurnId?: string
  userMessageEvidence?: string
  evidenceRefsJson?: string | null
  confirmationJson?: string | null
  [key: string]: unknown
}

export interface SemanticPlanVO {
  planId: string
  planVersion: number
  planHash: string
  status: string
  objectiveId?: string
  objectiveRevision?: number
  publishVersion?: number
  confirmationBasis?: string | null
  planJson?: string
  [key: string]: unknown
}

export interface QueryClarificationVO {
  clarificationId: string
  sessionContextId?: string
  session_context_id?: string
  turnId?: string | null
  sourceType?: string | null
  sourceAnalysisId?: string | null
  questionCode?: string | null
  term?: string | null
  ambiguityType?: string | null
  optionsJson?: string | null
  status: string
  answerJson?: string | null
  objectiveId?: string | null
  objectiveRevision?: number | null
  planId?: string | null
  planVersion?: number | null
  planHash?: string | null
  expiresAt?: string | null
  createdAt?: string | null
  [key: string]: unknown
}

export interface SemanticNormalizationRequestVO {
  publishVersion?: number
  text?: string
  terms?: string[]
  sessionContextId?: string
  limit?: number
  filters?: Record<string, string>
  includeResourceCandidates?: boolean | null
}

export interface SemanticNormalizationResponseVO {
  publishVersion: number
  currentPublishVersion?: number
  stale?: boolean
  normalizedText?: string
  concepts: Array<Record<string, unknown>>
  candidateMetrics: Array<Record<string, unknown>>
  dimensions: Array<Record<string, unknown>>
  scope?: Record<string, unknown> | null
  bindings: Array<Record<string, unknown>>
  literalCandidates: unknown[]
  ambiguities: Array<Record<string, unknown>>
  unknownTerms: string[]
  resourceCandidates: Array<Record<string, unknown>>
  warnings: string[]
  complete: boolean
  [key: string]: unknown
}

export interface SourceRecommendationVO {
  publishVersion: number
  recommendations: Array<Record<string, unknown>>
  ambiguities: Array<Record<string, unknown>>
  warnings: string[]
  complete: boolean
  truncated: boolean
}

export interface SemanticPackageVO {
  publishVersion: number
  objectiveIds: string[]
  planHash?: string | null
  confirmed: boolean
  planValid: boolean
  concepts: Array<Record<string, unknown>>
  metrics: Array<Record<string, unknown>>
  bindings: Array<Record<string, unknown>>
  sourceRecommendations: Array<Record<string, unknown>>
  requiredFilters?: unknown
  dimensions?: unknown
  timeSemantics?: unknown
  joinPaths?: unknown[]
  policies?: Array<Record<string, unknown>>
  valueMappings?: Array<Record<string, unknown>>
  evidenceRefs?: string[]
  truncated: boolean
  warnings: string[]
  ambiguities?: Array<Record<string, unknown>>
  reasoning?: Array<Record<string, unknown>>
}

export interface CoverageProbeVO {
  probeId: string
  status: string
  purpose?: string
  sqlHash?: string
  objectiveId?: string
  objectiveRevision?: number
  planId?: string | null
  planVersion?: number | null
  planHash?: string | null
  publishVersion?: number
  timeoutMs?: number
  maxRows?: number
  expiresAt?: string | null
  [key: string]: unknown
}

export interface PrepareTargetVO {
  objectiveId: string
  objectiveRevision: number
  targetRaw: string
  status: string
  metricId?: string | null
  conceptId?: string | null
  metricName?: string | null
  fromFields?: string[]
  caliber?: string | null
  filters?: string | null
  timeWindow?: string | null
  timeZone?: string | null
  grain?: string | null
  planId: string
  planVersion: number
  planHash: string
  planStatus: string
  decision: string
  warnings?: string[]
  /** partial/unsupported 目标的候选已发布指标（名称相似度 Top-3），供一次改名重试。 */
  candidates?: Array<{ metricId: string; name: string; score: number }>
}

export interface PrepareSourceBriefVO {
  objectiveId: string
  warnings?: string[]
  recommendations?: Array<{
    rank: number
    sourceType?: string
    assetId?: string
    tableId?: string | null
    fieldIds?: string[]
    coverageStatus?: string
    policyIds?: string[]
    grain?: string | null
    blockingReasons?: string[]
    warnings?: string[]
  }>
  ambiguities?: string[]
  complete?: boolean
  truncated?: boolean
}

export interface PrepareTableBriefVO {
  tableId: string
  sqlName?: string
  name: string
  fields?: Array<{ name?: string; type?: string | null; comment?: string | null }>
}

export interface PrepareQueryResponseVO {
  sessionContextId: string
  sessionId: string
  turnId: string
  publishVersion: number
  datasource: string
  mode: string
  status: string
  targets: PrepareTargetVO[]
  sources: PrepareSourceBriefVO[]
  tables?: PrepareTableBriefVO[]
  warnings?: string[]
}

export interface SqlExecutionRequestVO {
  codeContent: string
  codeType: string
  engineType: string
  datasources?: string[]
  remark?: string
  sessionContextId?: string
  publishVersion?: number
  objectiveRevision?: number | null
  planId?: string | null
  planVersion?: number | null
  planHash?: string | null
  attemptId?: string | null
  turnId?: string
  sqlHash?: string
  probeId?: string
  purpose?: string
}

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

export interface SearchResourcesRequestVO {
  query: string
  publishVersion?: number
  entityType?: string
  limit?: number
  offset?: number
  filters?: Record<string, string>
}

export interface SearchHitVO {
  assetId: string
  assetVersion?: number
  entityType: string
  name?: string | null
  score?: number | null
}

export interface SearchResourcesVO {
  publishVersion: number
  query?: string
  hits: SearchHitVO[]
  relaxed?: boolean
  total?: number
}

// ── 本体推理（/ontology/v2/reasoning，只读）────────────────────────

export type ReasoningIntentVO =
  | "relation-path"
  | "impact-analysis"
  | "metric-lineage"
  | "join-path"
  | "constraint-closure"
  | "class-hierarchy"
  | "value-resolution"
  | string

export interface ReasoningCapabilitiesVO {
  engine: string
  reasoner: string
  profile: string
  intents: ReasoningIntentVO[]
  maxDepth: number
  maxLimit: number
}

export interface ReasoningInferenceVO {
  subject: string
  predicate: string
  object: string
  subjectType?: string | null
  objectType?: string | null
  confidence: number
  origin?: string | null
  rule?: string | null
  basis: string[]
  explanation?: string | null
}

export interface ReasoningResultVO {
  inferences: ReasoningInferenceVO[]
  truncated: boolean
  unsupported: string[]
  unknownSeeds: string[]
  scannedTriples: number
}

export interface ReasoningRequestVO {
  publishVersion: number
  intent: ReasoningIntentVO
  seeds?: string[]
  relations?: string[]
  depth?: number
  limit?: number
  minConfidence?: number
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
  /** 拒绝通道附加字段（§4.8）。 */
  errorCode?: string
  issues?: SqlOntologyIssueVO[]
  guard?: SqlGuardMarkerVO | null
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
  "SourceEntity", "SourceField", "Dimension", "DimensionLevel", "DimensionValueMap",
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

  listAssets(entityType?: string, offset = 0, limit = 50): Promise<{ total?: number; list?: OntologyEntityVO[]; rows?: OntologyEntityVO[] }> {
    return this.request("/ontology/v2/assets", { query: { entityType, offset, limit } })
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

  /** 检索本体资源并保留 meta（版本错位必须回给调用方）。 */
  async searchResources(req: SearchResourcesRequestVO): Promise<OntologyEnvelope<SearchResourcesVO>> {
    return this.requestEnvelope<SearchResourcesVO>("/ontology/v2/search/resources", { method: "POST", body: req })
  }

  /** SQL 本体校验：规则只在后端实现，这里只透传结果与 meta。 */
  async validateSql(req: SqlOntologyValidateRequestVO): Promise<OntologyEnvelope<SqlOntologyValidateVO>> {
    return this.requestEnvelope<SqlOntologyValidateVO>("/ontology/v2/sql/validate", { method: "POST", body: req })
  }

  /** 无来源指标门禁的 AST 语义分类；只返回事实与建议，不执行 SQL。 */
  async analyzeSqlIntent(req: SqlMetricIntentRequestVO): Promise<SqlMetricIntentVO> {
    return this.request<SqlMetricIntentVO>("/ontology/v2/sql/analyze-intent", { method: "POST", body: req })
  }

  /** 一次准备：服务端事务完成会话/目标/来源/计划，返回紧凑 brief。 */
  prepareQuery(req: {
    sessionId: string
    turnId: string
    evidenceText: string
    publishVersion: number
    datasource: string
    targets: Array<{ targetRaw: string; targetConceptId?: string; targetAssetId?: string }>
    purpose?: string
    idempotencyKey?: string
  }): Promise<PrepareQueryResponseVO> {
    return this.request<PrepareQueryResponseVO>("/ontology/v2/sql/prepare", { method: "POST", body: req })
  }

  // ── 闭环会话/目标/计划（/ontology/v2/sqlguard/**）─────────────────

  createQuerySession(req: Record<string, unknown>): Promise<QuerySessionVO> {
    return this.request<QuerySessionVO>("/ontology/v2/sqlguard/sessions", { method: "POST", body: req })
  }

  getQuerySession(contextId: string): Promise<QuerySessionVO> {
    return this.request<QuerySessionVO>(`/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}`)
  }

  switchQuerySessionPublishVersion(contextId: string, publishVersion: number, reason: string): Promise<QuerySessionVO> {
    return this.request<QuerySessionVO>(`/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/publish-version`, {
      method: "POST", body: { publishVersion, reason },
    })
  }

  listQueryObjectives(contextId: string): Promise<QueryObjectiveVO[]> {
    return this.request<QueryObjectiveVO[]>(`/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/objectives`)
  }

  submitQueryObjective(contextId: string, req: Record<string, unknown>): Promise<QueryObjectiveVO> {
    return this.request<QueryObjectiveVO>(`/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/objectives`, {
      method: "POST", body: req,
    })
  }

  transitionQueryObjective(contextId: string, objectiveId: string, req: Record<string, unknown>): Promise<QueryObjectiveVO> {
    return this.request<QueryObjectiveVO>(
      `/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/objectives/${encodeURIComponent(objectiveId)}/transitions`,
      { method: "POST", body: req },
    )
  }

  confirmQueryObjective(contextId: string, objectiveId: string, req: Record<string, string>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/objectives/${encodeURIComponent(objectiveId)}/confirmations`,
      { method: "POST", body: req },
    )
  }

  switchQuerySessionMode(contextId: string, req: { mode: string; reason: string; idempotencyKey?: string }): Promise<QuerySessionVO> {
    return this.request<QuerySessionVO>(`/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/mode`, {
      method: "POST", body: req,
    })
  }

  getQueryObjectiveRevision(contextId: string, objectiveId: string, revision: number): Promise<QueryObjectiveVO> {
    return this.request<QueryObjectiveVO>(
      `/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/objectives/${encodeURIComponent(objectiveId)}/revisions/${revision}`,
    )
  }

  createSemanticPlan(contextId: string, plan: Record<string, unknown>): Promise<SemanticPlanVO> {
    return this.request<SemanticPlanVO>(`/ontology/v2/sqlguard/plans/${encodeURIComponent(contextId)}`, {
      method: "POST", body: plan,
    })
  }

  getSemanticPlan(contextId: string, planId: string, version: number): Promise<SemanticPlanVO> {
    return this.request<SemanticPlanVO>(
      `/ontology/v2/sqlguard/plans/${encodeURIComponent(contextId)}/${encodeURIComponent(planId)}`,
      { query: { version } },
    )
  }

  confirmSemanticPlan(contextId: string, planId: string, version: number, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/ontology/v2/sqlguard/plans/${encodeURIComponent(contextId)}/${encodeURIComponent(planId)}/${version}/confirmations`,
      { method: "POST", body: req },
    )
  }

  // ── 澄清状态机（/ontology/v2/sqlguard/clarifications）───────────────

  createClarification(contextId: string, req: Record<string, unknown>): Promise<QueryClarificationVO> {
    return this.request<QueryClarificationVO>(
      `/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/clarifications`,
      { method: "POST", body: req },
    )
  }

  listClarifications(contextId: string, status?: string, limit?: number): Promise<QueryClarificationVO[]> {
    return this.request<QueryClarificationVO[]>(
      `/ontology/v2/sqlguard/sessions/${encodeURIComponent(contextId)}/clarifications`,
      { query: { status, limit } },
    )
  }

  getClarification(clarificationId: string): Promise<QueryClarificationVO> {
    return this.request<QueryClarificationVO>(
      `/ontology/v2/sqlguard/clarifications/${encodeURIComponent(clarificationId)}`,
    )
  }

  answerClarification(clarificationId: string, req: Record<string, unknown>): Promise<QueryClarificationVO> {
    return this.request<QueryClarificationVO>(
      `/ontology/v2/sqlguard/clarifications/${encodeURIComponent(clarificationId)}/answers`,
      { method: "POST", body: req },
    )
  }

  // ── 来源推荐与最小语义包（/ontology/v2/semantic/**）─────────────────

  sourceRecommendations(req: Record<string, unknown>): Promise<OntologyEnvelope<SourceRecommendationVO>> {
    return this.requestEnvelope<SourceRecommendationVO>("/ontology/v2/semantic/source-recommendations", {
      method: "POST", body: req,
    })
  }

  semanticPackage(req: Record<string, unknown>): Promise<OntologyEnvelope<SemanticPackageVO>> {
    return this.requestEnvelope<SemanticPackageVO>("/ontology/v2/semantic/packages", {
      method: "POST", body: req,
    })
  }

  semanticNormalize(req: SemanticNormalizationRequestVO | Record<string, unknown>): Promise<OntologyEnvelope<SemanticNormalizationResponseVO>> {
    return this.requestEnvelope<SemanticNormalizationResponseVO>("/ontology/v2/semantic/normalize", {
      method: "POST", body: req,
    })
  }

  // ── 覆盖探查与审计统计 ─────────────────────────────────────────────

  registerCoverageProbe(contextId: string, req: Record<string, unknown>): Promise<CoverageProbeVO> {
    return this.request<CoverageProbeVO>(
      `/ontology/v2/sqlguard/probes/${encodeURIComponent(contextId)}`,
      { method: "POST", body: req },
    )
  }

  reportCoverageProbeResult(probeId: string, req: Record<string, unknown>): Promise<CoverageProbeVO> {
    return this.request<CoverageProbeVO>(
      `/ontology/v2/sqlguard/probes/${encodeURIComponent(probeId)}/result`,
      { method: "POST", body: req },
    )
  }

  queryStatisticsOverview(query?: Record<string, string | number | undefined>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/ontology/v2/sqlguard/statistics/overview", { query })
  }

  queryGapCandidates(query?: Record<string, string | number | undefined>): Promise<Array<Record<string, unknown>>> {
    return this.request<Array<Record<string, unknown>>>("/ontology/v2/sqlguard/statistics/gaps", { query })
  }

  queryExecutionAudit(executionId: string): Promise<Array<Record<string, unknown>>> {
    return this.request<Array<Record<string, unknown>>>(
      `/ontology/v2/sqlguard/executions/${encodeURIComponent(executionId)}`,
    )
  }

  /** 当前发布存储的推理引擎能力；调用方只对声明支持的意图发请求。 */
  async reasoningCapabilities(): Promise<ReasoningCapabilitiesVO> {
    return this.request<ReasoningCapabilitiesVO>("/ontology/v2/reasoning/capabilities")
  }

  /** 在不可变发布版上执行受控意图推理；不接受任意 SPARQL，也不回写本体。 */
  async inferReasoning(req: ReasoningRequestVO): Promise<OntologyEnvelope<ReasoningResultVO>> {
    return this.requestEnvelope<ReasoningResultVO>("/ontology/v2/reasoning/inferences", {
      method: "POST",
      body: req,
    })
  }

  /** SQL → 三类治理规则候选的只读解析与契约校验；不创建草稿、不写本体。 */
  async parseSqlRules(req: SqlRuleParseRequestVO): Promise<SqlRuleParseResultVO> {
    return this.request<SqlRuleParseResultVO>("/ontology/v2/sql/parse", { method: "POST", body: req })
  }

  /**
   * 执行 SQL（同步 /execute）。拒绝通道为业务码 409，不能按普通失败归一化，
   * 因此这里不做 code 校验，由调用方按 errorCode/issues 处理。
   */
  async executeSql(req: SqlExecutionRequestVO): Promise<OntologyEnvelope<SqlExecutionVO>> {
    const form = new FormData()
    form.append("request", new Blob([JSON.stringify(req)], { type: "application/json" }), "request.json")
    const { status, ok, parsed } = await this.send("/development/execution/execute", { method: "POST", formData: form })
    const env = (parsed ?? {}) as Envelope<SqlExecutionVO>
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (!ok) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST /development/execution/execute 失败：${env.message ?? env.msg ?? `HTTP ${status}`}`, { details: { httpStatus: status, raw: parsed } })
    }
    return {
      code: Number.isFinite(bizCode) ? bizCode : 0,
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

  precheck(): Promise<Record<string, unknown>> {
    return this.request("/ontology/v2/releases/precheck")
  }

  // ── 业务本体建模（v2 modeling）────────────────────────────────────

  /** 按 DDL 指纹读取建模表上下文；后端内存缓存过期时可能 404，调用方用记录兜底。 */
  modelingTableContext(digest: string): Promise<Record<string, unknown>> {
    return this.request(`/ontology/v2/modeling/table-contexts/${encodeURIComponent(digest)}`)
  }

  /** 读取建模记录（含 tableJson 与 ontologyJson）；agent 不写库，只读取当前记录做基线。 */
  modelingRecord(modelKey: string): Promise<Record<string, unknown>> {
    return this.request(`/ontology/v2/modeling/models/${encodeURIComponent(modelKey)}`)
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
