/**
 * 本体客户端（四套 agentkit 共用）。
 *
 * 后端资产读面已整体切到 `/api/ontology/v2`：
 * - v2：`/assets`（清单/详情，业务域/术语/流程列表也走这里）、`/publish/current`（当前发布版）、
 *   `/retrieval/search`、`/publish/**`、`/business/**`、`/schema-releases/latest`、
 *   `/graph/query`、`/graph/validate`、`/requirements/**`；本文件不再调用 v1。
 * v1 的 dataset-snapshots / state-revisions 已下线，本文件不再暴露这些读函数。
 * 写侧：本文件只保留 G4 需求的创建（人工指令中继）与 v2 的全库发布，不得出现提案、签核与 apply
 * 写入口。
 *
 * 信封约定（2026-12-02 统一）：
 * - 所有 v2 接口统一返回 `{ code, message, data, meta? }`，成功 code=200；
 * - `meta` 承载发布版、告警等请求级信息，为空时不序列化；
 * - 不再有内层 `{ outcome, retryable, data, error, meta }` 信封。
 */
import { apiHost, authToken, buildQuery, hasApiAccess, type QueryValue } from "./http"

export type JsonObject = Record<string, unknown>

export type OntologyStatus =
  | "ok"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "bad_request"
  | "conflict"
  | "unavailable"
  | "not_implemented"
  | "internal"
  | "failed"

export type OntologyMeta = {
  /** v1 图/业务读面的实例版本。 */
  instanceVersion?: number
  semanticViewVersion?: number
  baselineVersion?: number
  releaseVersion?: string
  shapesGraph?: string
  enforced?: boolean
  closureEvaluated?: boolean
  /** v2：本次请求实际读取的发布版本与当前版本。 */
  publishVersion?: number | null
  currentPublishVersion?: number | null
  /** v2：钉定版本落后于当前版本（不会静默换版本）。 */
  stale?: boolean
  degraded?: boolean
  partial?: boolean
  warnings?: OntologyWarning[]
  elapsedMs?: number
}

export type OntologyError = { code: string; message: string }

export type OntologyWarning = { code: string; message: string }

export type OntologyResult<T> =
  | {
      status: "ok"
      data: T
      meta?: OntologyMeta
      warning?: OntologyError
      raw?: unknown
    }
  | {
      status: Exclude<OntologyStatus, "ok">
      code: string
      message: string
      retryable: boolean
      meta?: OntologyMeta
      raw?: unknown
    }

// ── 读面数据结构（与后端 VO 字段一一对应）────────────────────────────

export type EntityRelations = Record<string, string | string[]>

export type OntologyEntityVO = {
  entityId: string
  entityType: string
  scope?: string | null
  domainCode?: string | null
  name?: string | null
  shortName?: string | null
  status?: string | null
  revision?: number | null
  instanceVersion?: number | null
  updatedAt?: string | null
  payload?: JsonObject | null
  relations?: EntityRelations | null
}

export type SparqlResultVO = {
  kind: "select" | "ask" | string
  columns: string[]
  rows: Array<Record<string, string>>
  booleanValue?: boolean | null
  truncated: boolean
}

export type GraphValidationVO = {
  mode?: string | null
  resultState?: "ok" | "violations" | "unknown" | string
  violations?: Array<Record<string, unknown>>
  ruleViolations?: Array<Record<string, unknown>>
  requirements?: string[]
  notCovered?: string[]
}

// ── 读方上下文 / 术语解析（agent 对接计划 §3.1，2026-11-25）──

export type TermSummaryVO = {
  id?: number | null
  termCode?: string | null
  canonicalName?: string | null
  locale?: string | null
  domainCode?: string | null
  status?: string | null
  owner?: string | null
  ambiguityFlag?: boolean | null
}

/** status ∈ RESOLVED | TERM_AMBIGUOUS | TERM_UNRESOLVED；歧义/未命中时 candidates 非空或为空数组。 */
export type TermResolveVO = {
  query?: string | null
  locale?: string | null
  domainCode?: string | null
  status: "RESOLVED" | "TERM_AMBIGUOUS" | "TERM_UNRESOLVED" | string
  matchedBy?: string | null
  term?: TermSummaryVO | null
  candidates: TermSummaryVO[]
}

// ── 传输 ────────────────────────────────────────────────────────────

type RequestOptions = {
  method?: "GET" | "POST"
  query?: Record<string, QueryValue | QueryValue[]>
  body?: unknown
  timeoutMs?: number
}

const V2 = "/ontology/v2"
const PREFIXES = [V2]
const TIMEOUT_MS = 20_000

function statusOfHttp(status: number): Exclude<OntologyStatus, "ok"> {
  if (status === 401) return "unauthenticated"
  if (status === 403) return "forbidden"
  if (status === 404) return "not_found"
  if (status === 409) return "conflict"
  if (status === 400 || status === 422) return "bad_request"
  if (status === 429 || status === 502 || status === 503 || status === 504) return "unavailable"
  return "internal"
}

export function statusOfOntologyCode(code?: string): Exclude<OntologyStatus, "ok"> {
  switch (code) {
    case "E_CONFLICT_REVISION":
    case "E_CONFLICT_NAME":
    case "E_RELEASE_IMMUTABLE":
      return "conflict"
    case "E_ENTITY_NOT_FOUND":
    case "E_RELEASE_NOT_FOUND":
    case "E_ASSET_NOT_IN_VERSION":
    case "E_SNAPSHOT_NOT_FOUND":
    case "E_RUN_NOT_FOUND":
    case "E_BASELINE_NOT_FOUND":
    case "E_SEMANTIC_VIEW_NOT_FOUND":
      return "not_found"
    case "E_INVALID_REQUEST":
    case "E_INVALID_REVISION":
    case "E_RELATION_TARGET_MISSING":
    case "E_SEARCH_QUERY_EMPTY":
      return "bad_request"
    case "E_UNVERIFIABLE_PERMISSION":
      return "unavailable"
    case "E_INTERNAL":
      return "internal"
    case "E_NOT_IMPLEMENTED":
      return "not_implemented"
    default:
      return "failed"
  }
}

type TransportOutcome =
  | { ok: true; body: unknown; httpStatus: number }
  | { ok: false; result: Exclude<OntologyResult<never>, { status: "ok" }> }

async function transport(path: string, options: RequestOptions): Promise<TransportOutcome> {
  const { method = "GET", query, body, timeoutMs = TIMEOUT_MS } = options
  if (!PREFIXES.some((prefix) => path.startsWith(`${prefix}/`))) {
    return {
      ok: false,
      result: {
        status: "bad_request",
        code: "E_INVALID_REQUEST",
        message: `只允许访问 ${PREFIXES.join(" / ")} 读面：${path}`,
        retryable: false,
      },
    }
  }
  if (!hasApiAccess()) {
    return {
      ok: false,
      result: {
        status: "unavailable",
        code: "E_UNAVAILABLE",
        message: "未注入 DATAFORGE_API_HOST，当前会话拿不到本体服务",
        retryable: true,
      },
    }
  }

  // 后端 context-path 固定为 /api，这里统一拼一次，避免各套件各写一遍。
  const url = `${apiHost()}/api${path}${buildQuery(query)}`
  const headers: Record<string, string> = { Accept: "application/json" }
  const token = authToken()
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers["Content-Type"] = "application/json"

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (error) {
    const reason = controller.signal.aborted ? `请求超时（${timeoutMs}ms）` : "请求失败"
    return {
      ok: false,
      result: {
        status: "unavailable",
        code: controller.signal.aborted ? "E_TIMEOUT" : "E_UNAVAILABLE",
        message: `${reason}：${method} ${path}`,
        retryable: true,
      },
    }
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text().catch(() => "")
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!response.ok) {
    return { ok: false, result: httpFailure(method, path, response.status, parsed) }
  }
  return { ok: true, body: parsed, httpStatus: response.status }
}

function httpFailure(
  method: string,
  path: string,
  httpStatus: number,
  parsed: unknown,
): Exclude<OntologyResult<never>, { status: "ok" }> {
  const outer = (parsed && typeof parsed === "object" ? parsed : {}) as {
    code?: number
    message?: string
    msg?: string
  }
  const status = statusOfHttp(httpStatus)
  return {
    status,
    code: `E_HTTP_${httpStatus}`,
    message: `${method} ${path} 失败：${outer.message || outer.msg || `HTTP ${httpStatus}`}`,
    retryable: status === "unavailable",
    raw: parsed,
  }
}

type ResultBody<T> = {
  code?: number
  message?: string
  msg?: string
  data?: T
  meta?: OntologyMeta
}

type LegacyEnvelope<T> = {
  outcome: string
  retryable?: boolean
  data?: T | null
  meta?: OntologyMeta
  error?: OntologyError | null
}

/** 兼容滚动升级期间的旧内层信封；新服务端不再输出。 */
function isLegacyEnvelope<T>(value: unknown): value is LegacyEnvelope<T> {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as LegacyEnvelope<T>).outcome === "string" &&
      "data" in (value as object),
  )
}

/** 解统一 `Result<T>`：`{ code, message, data, meta? }`。 */
async function resultRequest<T>(path: string, options: RequestOptions = {}): Promise<OntologyResult<T>> {
  const sent = await transport(path, options)
  if (!sent.ok) return sent.result
  const outer = sent.body as ResultBody<T> | null
  if (!outer || typeof outer !== "object") {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `${options.method ?? "GET"} ${path} 响应不是 JSON 信封`,
      retryable: true,
    }
  }
  if (outer.code === undefined || outer.code === 200) {
    const raw = outer.data
    if (isLegacyEnvelope<T>(raw)) {
      if (raw.outcome === "ok") {
        return { status: "ok", data: (raw.data ?? null) as T, meta: raw.meta ?? outer.meta, raw }
      }
      const code = raw.error?.code ?? (raw.outcome === "not_implemented" ? "E_NOT_IMPLEMENTED" : "E_INTERNAL")
      return {
        status:
          raw.outcome === "not_implemented"
            ? "not_implemented"
            : raw.outcome === "unavailable"
              ? "unavailable"
              : statusOfOntologyCode(code),
        code,
        message: raw.error?.message || `${options.method ?? "GET"} ${path} 返回 ${raw.outcome}`,
        retryable: Boolean(raw.retryable),
        meta: raw.meta,
        raw,
      }
    }
    return { status: "ok", data: (raw ?? null) as T, meta: outer.meta, raw: outer }
  }
  const status = statusOfHttp(outer.code)
  return {
    status,
    code: `E_BUSINESS_${outer.code}`,
    message: `${options.method ?? "GET"} ${path} 业务失败：${outer.message || outer.msg || outer.code}`,
    retryable: status === "unavailable" || outer.code >= 500,
    raw: outer,
  }
}

/** 历史命名；v2 接口现已统一为 `Result<T>`。 */
function ontologyRequest<T>(path: string, options: RequestOptions = {}): Promise<OntologyResult<T>> {
  return resultRequest<T>(path, options)
}

// ── 只读图查询 ──────────────────────────────────────────────────────

const READ_ONLY_QUERY = /^\s*(?:PREFIX\b[\s\S]*?\bSELECT\b|\s*SELECT\b|\s*ASK\b)/i
const FORBIDDEN_QUERY = /\b(INSERT|DELETE|DROP|CLEAR|LOAD|CREATE|ADD|MOVE|COPY)\b/i

/** 只允许 SELECT / ASK；后端同样只接受这两类，这里提前拦住，错误信息更明确。 */
export function queryGraph(request: {
  projectKey?: string
  query: string
  limit?: number
  timeoutMs?: number
  /** 显式发布版锚点；缺省由后端取最近一次成功发布。 */
  publishVersion?: number
}): Promise<OntologyResult<SparqlResultVO>> {
  const query = request.query ?? ""
  if (!READ_ONLY_QUERY.test(query) || FORBIDDEN_QUERY.test(query)) {
    return Promise.resolve({
      status: "bad_request",
      code: "E_INVALID_REQUEST",
      message: "只读图查询仅接受 SELECT / ASK，不接受任何更新语句",
      retryable: false,
    })
  }
  return ontologyRequest<SparqlResultVO>(`${V2}/graph/query`, {
    method: "POST",
    body: {
      ...(request.projectKey ? { projectKey: request.projectKey } : {}),
      query,
      ...(request.limit ? { limit: request.limit } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.publishVersion !== undefined ? { publishVersion: request.publishVersion } : {}),
    },
  })
}

/** 建议性校验（不写库、不阻断）：仅用于把后端形状/规则违规转成文档与报告里的提示。 */
export function validateGraph(request: {
  projectKey?: string
  releaseVersion?: string
  entityIds?: string[]
  entityTypes?: string[]
  domainCode?: string
  includeShared?: boolean
}): Promise<OntologyResult<GraphValidationVO>> {
  const body: JsonObject = {}
  if (request.projectKey) body.projectKey = request.projectKey
  if (request.releaseVersion) body.releaseVersion = request.releaseVersion
  if (request.entityIds?.length) body.entityIds = request.entityIds
  if (request.entityTypes?.length) body.entityTypes = request.entityTypes
  if (request.domainCode) body.domainCode = request.domainCode
  if (request.includeShared !== undefined) body.includeShared = request.includeShared
  return ontologyRequest<GraphValidationVO>(`${V2}/graph/validate`, { method: "POST", body })
}

// ── L1 术语解析（实时通道）──────────────────────────────────────────

/**
 * 用户说法 → L1 术语。后端约定：命中 200；歧义 409 + data（含 candidates）；
 * 未命中 404 + data。歧义与未命中是**领域答案**不是传输失败——这里把它们
 * 还原成 `status=ok` 的 TermResolveVO，让调用方按 §2.3 转述，而不是当错误吞掉。
 */
export async function resolveTerm(params: {
  q: string
  locale?: string
  domainCode?: string
}): Promise<OntologyResult<TermResolveVO>> {
  const path = `${V2}/business/terms/resolve`
  const sent = await transport(path, {
    query: { q: params.q, locale: params.locale, domainCode: params.domainCode },
  })
  if (!sent.ok) return sent.result
  const outer = sent.body as { code?: number; message?: string; msg?: string; data?: unknown } | null
  if (!outer || typeof outer !== "object") {
    return { status: "unavailable", code: "E_UNAVAILABLE", message: `GET ${path} 响应不是 JSON 信封`, retryable: true }
  }
  // 后端返回 Result<VO>；兼容历史内层信封形态。
  const raw = outer.data
  const data =
    isTermResolveVO(raw) || !raw || typeof raw !== "object"
      ? raw
      : (raw as { data?: unknown }).data
  if (outer.code === undefined || outer.code === 200) {
    if (isTermResolveVO(data)) return { status: "ok", data, raw: outer }
    return { status: "unavailable", code: "E_UNAVAILABLE", message: `GET ${path} 缺少术语解析数据`, retryable: true }
  }
  // 409 TERM_AMBIGUOUS / 404 TERM_UNRESOLVED：data 里有完整 VO，视为成功语义。
  if ((outer.code === 409 || outer.code === 404) && isTermResolveVO(data)) {
    return { status: "ok", data, raw: outer }
  }
  const status = statusOfHttp(outer.code)
  return {
    status,
    code: `E_BUSINESS_${outer.code}`,
    message: `GET ${path} 业务失败：${outer.message || outer.msg || outer.code}`,
    retryable: status === "unavailable" || outer.code >= 500,
    raw: outer,
  }
}

function isTermResolveVO(value: unknown): value is TermResolveVO {
  return Boolean(value && typeof value === "object" && typeof (value as TermResolveVO).status === "string")
}

// ── confirmed 实例分页加载（影响面/清单类问题）──────────────────────

// ── 2026-11-26 模型改版读面（G1/G2/G3/G5/G6）与 G4 需求写面 ──────────
//
// 生成管线（snapshots/generations）已下线：读面改为「生命周期清单」口径——
// G1 /publish/current 钉 publishVersion，G3 /assets 按类型读发布版（库表也走 SourceEntity，
// 字段通过 relations.hasField 逐资产读），G2 业务域/业务过程/术语走关系表糖接口。这些端点与其余
// ontology 接口一致，统一返回 Result<T>（meta 可选）。
// G4 需求是本文件第二个写面：POST /requirements 收整份需求文档，后端异步生成
// 指标/清洗/质检 proposal（approval 待签核）；agent 只做「推送文档」的中继，
// 签核与生效由用户在平台完成，agent 不代为签核。

export type PageVO<T> = {
  records: T[]
  total: number
  current?: number
  size?: number
  pages?: number
}

export type AssetSummaryVO = {
  assetId: string
  entityType: string
  assetVersion: number
  /** published | draft | deleted */
  state: string
  contentHash?: string | null
  /** 0=未删除；1=墓碑（仅 scope=latest 会出现）。 */
  deleteTag?: number | null
  /** 该行所属发布版；工作行为 -1。 */
  publishVersion?: number | null
  /**
   * 仅 includePayload=true 时返回；形态为 {payload:{...}, relations:{...}} 双包
   * （2026-11-29 实测）。概况/注释/外键/口径都在内层 payload 里。
   */
  payload?: JsonObject | null
}

export type AssetFieldVO = {
  assetId: string
  entityType?: string | null
  assetVersion?: number | null
  state?: string | null
  contentHash?: string | null
  payload?: JsonObject | null
}

export type AssetDetailVO = {
  assetId: string
  entityType: string
  assetVersion: number
  state: string
  contentHash?: string | null
  deleteTag?: number | null
  publishVersion?: number | null
  payload?: JsonObject | null
  relations?: EntityRelations | null
  /** 表详情内联字段；后端一次返回，避免调用方逐字段点查。 */
  fields?: AssetFieldVO[] | null
}

export type ListAssetsParams = {
  entityType: string
  /** published=发布版快照（缺省）；latest=当前头（含草稿/墓碑）。 */
  scope?: "latest" | "published"
  /** published 口径的发布版本；缺省由后端解析当前发布版。 */
  publishVersion?: number
  includeDeleted?: boolean
  /** true=清单行内联 payload（表注释/外键/指标口径；行体变大，概况类工具用）。 */
  includePayload?: boolean
  current?: number
  /** 后端单页上限 500。 */
  size?: number
}

/** v2：按资源类型分页读资产摘要（详情走 getAsset）。 */
export function listAssets(params: ListAssetsParams): Promise<OntologyResult<PageVO<AssetSummaryVO>>> {
  return ontologyRequest<PageVO<AssetSummaryVO>>(`${V2}/assets`, {
    query: {
      entityType: params.entityType,
      scope: params.scope,
      publishVersion: params.publishVersion,
      includeDeleted: params.includeDeleted,
      includePayload: params.includePayload,
      current: params.current,
      size: params.size,
    },
  })
}

/** v2：单资产详情（payload + relations + 内联 fields）。不在发布版 → 404。 */
export function getAsset(assetId: string, publishVersion?: number): Promise<OntologyResult<AssetDetailVO>> {
  return ontologyRequest<AssetDetailVO>(`${V2}/assets`, {
    query: { assetId, publishVersion },
  })
}

// ── 统一检索（v2：PG 全文召回；query 必填）──────────────────────────

export type SearchHitVO = {
  assetId: string
  assetVersion: number
  entityType: string
  name?: string | null
  score: number
}

export type SearchResultVO = {
  publishVersion: number
  query: string
  hits: SearchHitVO[]
  /** AND 无结果时降级为 OR 才命中。 */
  relaxed: boolean
}

export type SearchParams = {
  /** 自然语言/业务短语；后端按空格切分并做 AND→OR 降级。 */
  query: string
  /** 目标发布版；缺省由后端解析当前发布版。 */
  publishVersion?: number
  /** 限定实体类型（如 SourceEntity / Metric / SourceField）。 */
  entityType?: string
  limit?: number
  offset?: number
}

/** v2 统一检索：只回命中摘要与打分，不读全。 */
export function searchResources(params: SearchParams): Promise<OntologyResult<SearchResultVO>> {
  return ontologyRequest<SearchResultVO>(`${V2}/retrieval/search`, {
    method: "POST",
    body: {
      ...(params.publishVersion !== undefined ? { publishVersion: params.publishVersion } : {}),
      query: params.query,
      ...(params.entityType ? { entityType: params.entityType } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.offset !== undefined ? { offset: params.offset } : {}),
    },
  })
}

// ── v2 推理（后端存储自带的推理引擎；agent 只消费结论与依据）──────────

export type ReasoningIntent =
  | "relation-path"
  | "impact-analysis"
  | "metric-lineage"
  | "constraint-closure"
  /** 问数扩展（N5）：实体 → 承载表 / 子类闭包。 */
  | "class-hierarchy"
  /** 问数扩展（N5）：维度字面值 → 枚举个体。 */
  | "value-resolution"

export type ReasoningInferenceVO = {
  /** 实体 id（与 /assets 的 assetId 同形）。 */
  subject: string
  /** 关系本地名（如 fromField），或 path:a>b。 */
  predicate: string
  object: string
  subjectType?: string | null
  objectType?: string | null
  confidence: number
  /** rule=确定性推理；llm=语义模型建议（agent 侧必须降级为候选）。 */
  origin: "rule" | "llm" | string
  /** 规则名：RELATION_PATH / RDFS_RANGE / DANGLING_REFERENCE 等。 */
  rule: string
  /** 支撑依据（实体 id），至少 1 条。 */
  basis: string[]
  explanation: string
}

export type ReasoningResultVO = {
  inferences: ReasoningInferenceVO[]
  truncated: boolean
  unsupported: string[]
  unknownSeeds: string[]
  scannedTriples: number
}

export type ReasoningCapabilitiesVO = {
  engine: string
  reasoner?: string | null
  profile?: string | null
  intents: string[]
  maxDepth: number
  maxLimit: number
}

export type ReasoningParams = {
  /** run 固定的发布版；只允许 agent 内部传入。 */
  publishVersion: number
  intent: ReasoningIntent
  seeds: string[]
  relations?: string[]
  depth?: number
  limit?: number
  minConfidence?: number
}

export function getReasoningCapabilities(): Promise<OntologyResult<ReasoningCapabilitiesVO>> {
  return ontologyRequest<ReasoningCapabilitiesVO>(`${V2}/reasoning/capabilities`)
}

/** 在指定发布版上执行推理；只读，不回写本体。 */
export function inferOntology(params: ReasoningParams): Promise<OntologyResult<ReasoningResultVO>> {
  return ontologyRequest<ReasoningResultVO>(`${V2}/reasoning/infer`, {
    method: "POST",
    body: {
      publishVersion: params.publishVersion,
      intent: params.intent,
      seeds: params.seeds,
      ...(params.relations?.length ? { relations: params.relations } : {}),
      ...(params.depth !== undefined ? { depth: params.depth } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.minConfidence !== undefined ? { minConfidence: params.minConfidence } : {}),
    },
  })
}

// ── v2 发布（面板发布与智能体读面的一致性来源）──────────────────────

export type PublishVersionVO = {
  publishVersion: number
  status: string
  /** `/publish/current` 返回的 stateRevision 兼容别名（与 publishVersion 同值）。 */
  stateRevision?: number
  assetCount: number
  contentHash?: string | null
  schemaRelease?: string | null
  projectionState?: string | null
  publishedAt?: string | null
  publishedBy?: number | null
  graphRetained?: boolean
  assetDataRetained?: boolean
}

export type PublishPrecheckVO = {
  publishVersion?: number | null
  assetCount?: number
  drafts?: unknown[]
  brokenLinks?: unknown[]
  violations?: unknown[]
  [key: string]: unknown
}

export type PublishOutcomeVO = {
  publishVersion: number
  unchanged: boolean
  assetCount: number
  contentHash?: string | null
}

export type PublishViolationVO = { code: string; message: string; assetId?: string | null; [key: string]: unknown }

export function getPublishCurrent(): Promise<OntologyResult<PublishVersionVO>> {
  return resultRequest<PublishVersionVO>(`${V2}/publish/current`)
}

export function listPublishVersions(limit = 10): Promise<OntologyResult<PublishVersionVO[]>> {
  return resultRequest<PublishVersionVO[]>(`${V2}/publish/versions`, { query: { limit } })
}

export function getPublishVersion(publishVersion: number): Promise<OntologyResult<PublishVersionVO>> {
  return resultRequest<PublishVersionVO>(`${V2}/publish/versions/${encodeURIComponent(String(publishVersion))}`)
}

export function getPublishPrecheck(): Promise<OntologyResult<PublishPrecheckVO>> {
  return resultRequest<PublishPrecheckVO>(`${V2}/publish/precheck`)
}

/** 全库发布；门禁拒绝时后端返回 200 + 业务码 409，data 为违规列表。 */
export async function publishAll(options: { actor?: number } = {}): Promise<OntologyResult<PublishOutcomeVO>> {
  const path = `${V2}/publish`
  const sent = await transport(path, {
    method: "POST",
    body: options.actor !== undefined ? { actor: options.actor } : {},
  })
  if (!sent.ok) return sent.result
  const outer = sent.body as
    | { code?: number; message?: string; msg?: string; data?: PublishOutcomeVO | PublishViolationVO[] }
    | null
  if (!outer || typeof outer !== "object") {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `POST ${path} 响应不是 JSON 信封`,
      retryable: true,
    }
  }
  if (outer.code === undefined || outer.code === 200) {
    return { status: "ok", data: outer.data as PublishOutcomeVO, raw: outer }
  }
  return {
    status: outer.code === 409 ? "conflict" : statusOfHttp(outer.code),
    code: `E_BUSINESS_${outer.code}`,
    message: outer.message || outer.msg || `发布被拒绝（${outer.code}）`,
    retryable: false,
    raw: outer,
  }
}

export function projectPublish(publishVersion: number): Promise<OntologyResult<unknown>> {
  return resultRequest<unknown>(`${V2}/publish/${encodeURIComponent(String(publishVersion))}/project`, {
    method: "POST",
  })
}

// ── 模式版本（v1 保留；用于枚举已发布 entityClasses）────────────────

export type SchemaEntityClassVO = { name: string; label?: string; relations?: string[]; abstract?: boolean }

export type SchemaReleaseVO = {
  releaseVersion: string
  checksumSha256?: string | null
  entityClassCount?: number | null
  relationCount?: number | null
  status?: string | null
  publishedAt?: string | null
  vocabulary?: {
    releaseVersion?: string
    entityClasses?: SchemaEntityClassVO[]
    relations?: Array<{ name: string; domain?: string; domains?: string[]; range?: string; multiValued?: boolean }>
    vocabularies?: JsonObject
  } | null
  constraints?: unknown
}

/** 最新已发布的模式版本（与 v1 同构）。 */
export function getLatestSchemaRelease(): Promise<OntologyResult<SchemaReleaseVO>> {
  return ontologyRequest<SchemaReleaseVO>(`${V2}/schema-releases/latest`)
}

// ── G2 业务建模糖接口（关系表存储；只读分页够用，写面走平台页面）────────

export type BusinessDomainVO = {
  id?: string
  domainCode?: string
  name?: string
  locale?: string | null
  description?: string | null
  status?: string | null
  owner?: string | null
  termCount?: number
  processCount?: number
  state?: string
  versionNo?: number
  contentHash?: string | null
  modelVersion?: number | null
  warnings?: string[]
}

export type BusinessProcessVO = {
  id?: string
  processCode?: string
  name?: string
  locale?: string | null
  description?: string | null
  participantRoles?: string[]
  domainCodes?: string[]
  status?: string | null
  owner?: string | null
  termAnchors?: string[]
  producesMetrics?: string[]
  state?: string
  versionNo?: number
  contentHash?: string | null
  modelVersion?: number | null
  warnings?: string[]
}

export type BusinessTermSummaryVO = {
  id?: number | string
  termCode?: string
  canonicalName?: string
  locale?: string | null
  domainCode?: string | null
  status?: string | null
  owner?: string | null
  ambiguityFlag?: boolean
  state?: string
  versionNo?: number
  contentHash?: string | null
  modelVersion?: number | null
}

export type ListBusinessParams = {
  current?: number
  size?: number
  keyword?: string
  status?: string
  domainCode?: string
  locale?: string
  /**
   * 按指定发布版快照读取（agent run 钉定版本时必带，保证同一 run 内业务域/过程/术语不漂移）；
   * 缺省读当前头（latest，含草稿），供平台实时浏览用。
   */
  publishVersion?: number
}

// 业务读面已切到 v2 资产：清单行只有 assetId，需按 assetId 展开详情后映射回原结构。
const V2_ASSETS = `${V2}/assets`
const BUSINESS_ASSET_PAGE_SIZE = 500
const BUSINESS_DETAIL_CONCURRENCY = 6
const businessDetailCache = new Map<string, AssetDetailVO>()

const asObject = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const textOf = (source: JsonObject, key: string): string =>
  typeof source[key] === "string" ? (source[key] as string) : ""

const relationValues = (relations: JsonObject, key: string): string[] => {
  const value = relations[key]
  if (typeof value === "string") return [value]
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

const stripDomainRef = (value: string): string =>
  value.startsWith("bdomain:") ? value.slice("bdomain:".length) : value

const codeOfAsset = (assetId: string, prefix: string): string =>
  assetId.startsWith(prefix) ? assetId.slice(prefix.length) : assetId

const businessStatus = (payload: JsonObject, state: string): string => {
  const status = textOf(payload, "status")
  if (status) return status
  if (state === "published") return "active"
  return state === "deleted" ? "retired" : "draft"
}

/** 解出内容根里的业务 payload 与 relations（兼容内层直接是 payload 的旧形态）。 */
const contentOf = (detail: AssetDetailVO): { payload: JsonObject; relations: JsonObject } => {
  const root = asObject(detail.payload)
  const inner = asObject(root.payload)
  const payload = Object.keys(inner).length > 0 ? inner : root
  const relations =
    Object.keys(asObject(root.relations)).length > 0 ? asObject(root.relations) : asObject(detail.relations)
  return { payload, relations }
}

const keywordMatches = (values: Array<string | null | undefined>, keyword?: string): boolean => {
  const needle = keyword?.trim().toLowerCase()
  if (!needle) return true
  return values.some((value) => (value ?? "").toLowerCase().includes(needle))
}

const pageOf = <T>(items: T[], params: ListBusinessParams): PageVO<T> => {
  const current = Math.max(params.current ?? 1, 1)
  const size = Math.max(params.size ?? 20, 1)
  const from = (current - 1) * size
  return {
    records: items.slice(from, from + size),
    total: items.length,
    current,
    size,
    pages: Math.ceil(items.length / size),
  }
}

const toDomainVO = (detail: AssetDetailVO): BusinessDomainVO => {
  const { payload } = contentOf(detail)
  const domainCode = textOf(payload, "domainCode") || codeOfAsset(detail.assetId, "bdomain:")
  return {
    id: domainCode,
    domainCode,
    name: textOf(payload, "name"),
    locale: textOf(payload, "locale") || null,
    description: textOf(payload, "description") || null,
    status: businessStatus(payload, detail.state),
    owner: textOf(payload, "owner") || null,
    state: detail.state,
    versionNo: detail.assetVersion,
    contentHash: detail.contentHash,
  }
}

const toProcessVO = (detail: AssetDetailVO): BusinessProcessVO => {
  const { payload, relations } = contentOf(detail)
  const processCode = textOf(payload, "processCode") || codeOfAsset(detail.assetId, "process:")
  return {
    id: detail.assetId,
    processCode,
    name: textOf(payload, "name"),
    locale: textOf(payload, "locale") || null,
    description: textOf(payload, "description") || null,
    participantRoles: asArray(payload.participantRoles).filter(
      (item): item is string => typeof item === "string",
    ),
    domainCodes: relationValues(relations, "participatesInBusinessDomain").map(stripDomainRef),
    status: businessStatus(payload, detail.state),
    owner: textOf(payload, "owner") || null,
    termAnchors: relationValues(relations, "hasTermAnchor"),
    producesMetrics: relationValues(relations, "producesMetric"),
    state: detail.state,
    versionNo: detail.assetVersion,
    contentHash: detail.contentHash,
  }
}

const toTermSummaryVO = (detail: AssetDetailVO): BusinessTermSummaryVO => {
  const { payload, relations } = contentOf(detail)
  const termCode = textOf(payload, "termCode") || codeOfAsset(detail.assetId, "term:")
  const domainRelation = relationValues(relations, "inBusinessDomain")[0]
  return {
    id: detail.assetId,
    termCode,
    canonicalName: textOf(payload, "canonicalName"),
    locale: textOf(payload, "locale") || null,
    domainCode: stripDomainRef(domainRelation || textOf(payload, "domainCode")),
    status: businessStatus(payload, detail.state),
    owner: textOf(payload, "owner") || null,
    ambiguityFlag: Boolean(payload.ambiguityFlag),
    state: detail.state,
    versionNo: detail.assetVersion,
    contentHash: detail.contentHash,
  }
}

async function listBusinessAssetSummaries(
  entityType: string,
  publishVersion?: number,
): Promise<OntologyResult<AssetSummaryVO[]>> {
  const records: AssetSummaryVO[] = []
  let current = 1
  let pages = 1
  const scope = publishVersion !== undefined ? "published" : "latest"
  do {
    const result = await ontologyRequest<PageVO<AssetSummaryVO>>(V2_ASSETS, {
      query: {
        entityType,
        scope,
        publishVersion,
        current,
        size: BUSINESS_ASSET_PAGE_SIZE,
      },
    })
    if (result.status !== "ok") return result
    records.push(...(result.data.records ?? []))
    pages = result.data.pages ?? Math.ceil((result.data.total ?? 0) / BUSINESS_ASSET_PAGE_SIZE)
    current += 1
  } while (current <= Math.max(pages, 1))
  return { status: "ok", data: records }
}

/** 缓存键带发布版：同一资产在不同发布版的 payload 不同，只按 assetId 缓存会跨版本串数据。 */
function businessCacheKey(assetId: string, publishVersion?: number): string {
  return `${publishVersion ?? "latest"}:${assetId}`
}

async function getBusinessAssetDetail(
  assetId: string,
  publishVersion?: number,
): Promise<OntologyResult<AssetDetailVO>> {
  const key = businessCacheKey(assetId, publishVersion)
  const cached = businessDetailCache.get(key)
  if (cached) return { status: "ok", data: cached }
  const result = await ontologyRequest<AssetDetailVO>(V2_ASSETS, {
    query: { assetId, scope: publishVersion !== undefined ? "published" : "latest", publishVersion },
  })
  if (result.status !== "ok") return result
  if (!result.data) {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `业务资产详情为空：${assetId}`,
      retryable: true,
    }
  }
  businessDetailCache.set(key, result.data)
  return { status: "ok", data: result.data }
}

async function loadBusinessDetails(
  entityType: string,
  publishVersion?: number,
): Promise<OntologyResult<AssetDetailVO[]>> {
  const summaries = await listBusinessAssetSummaries(entityType, publishVersion)
  if (summaries.status !== "ok") return summaries

  const list = summaries.data
  const details: AssetDetailVO[] = new Array(list.length)
  let cursor = 0
  let failure: Exclude<OntologyResult<never>, { status: "ok" }> | undefined
  const worker = async (): Promise<void> => {
    while (!failure && cursor < list.length) {
      const index = cursor
      cursor += 1
      const result = await getBusinessAssetDetail(list[index].assetId, publishVersion)
      if (result.status !== "ok") {
        failure = result
        return
      }
      details[index] = result.data
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(BUSINESS_DETAIL_CONCURRENCY, list.length) }, () => worker()),
  )
  if (failure) return failure
  return { status: "ok", data: details }
}

export async function listBusinessDomains(
  params: ListBusinessParams = {},
): Promise<OntologyResult<PageVO<BusinessDomainVO>>> {
  const loaded = await loadBusinessDetails("BusinessDomain", params.publishVersion)
  if (loaded.status !== "ok") return loaded
  const filtered = loaded.data
    .map(toDomainVO)
    .filter(
      (domain) =>
        keywordMatches([domain.domainCode, domain.name, domain.description], params.keyword) &&
        (!params.status || domain.status === params.status) &&
        (!params.domainCode || domain.domainCode === params.domainCode) &&
        (!params.locale || domain.locale === params.locale),
    )
    .sort((left, right) => (left.domainCode ?? "").localeCompare(right.domainCode ?? ""))
  return { status: "ok", data: pageOf(filtered, params) }
}

export async function listBusinessProcesses(
  params: ListBusinessParams = {},
): Promise<OntologyResult<PageVO<BusinessProcessVO>>> {
  const loaded = await loadBusinessDetails("BusinessProcess", params.publishVersion)
  if (loaded.status !== "ok") return loaded
  const filtered = loaded.data
    .map(toProcessVO)
    .filter(
      (process) =>
        keywordMatches(
          [process.processCode, process.name, process.description, ...(process.termAnchors ?? [])],
          params.keyword,
        ) &&
        (!params.status || process.status === params.status) &&
        (!params.domainCode || (process.domainCodes ?? []).includes(params.domainCode)) &&
        (!params.locale || process.locale === params.locale),
    )
    .sort((left, right) => (left.processCode ?? "").localeCompare(right.processCode ?? ""))
  return { status: "ok", data: pageOf(filtered, params) }
}

export async function listBusinessTerms(
  params: ListBusinessParams = {},
): Promise<OntologyResult<PageVO<BusinessTermSummaryVO>>> {
  const loaded = await loadBusinessDetails("BusinessTerm", params.publishVersion)
  if (loaded.status !== "ok") return loaded
  const filtered = loaded.data
    .map((detail) => {
      const { payload } = contentOf(detail)
      const aliases = asArray(payload.aliases).map((item) => textOf(asObject(item), "alias"))
      return { vo: toTermSummaryVO(detail), aliases }
    })
    .filter(
      ({ vo, aliases }) =>
        keywordMatches([vo.termCode, vo.canonicalName, ...aliases], params.keyword) &&
        (!params.status || vo.status === params.status) &&
        (!params.domainCode || vo.domainCode === params.domainCode) &&
        (!params.locale || vo.locale === params.locale),
    )
    .map(({ vo }) => vo)
    .sort((left, right) => (left.termCode ?? "").localeCompare(right.termCode ?? ""))
  return { status: "ok", data: pageOf(filtered, params) }
}

// ── G4 需求（流程域工作项；本文件的第二个写面，agent 只做用户指令的中继）──

export type RequirementVO = {
  id: number
  title?: string | null
  document?: string | null
  attachments?: string[] | null
  /** draft → generating → generated → applied，另有 closed（流程状态，非资产状态）。 */
  status?: string | null
  acceptanceCriteria?: JsonObject | null
  artifactApprovals?: number[] | null
  /** 文档编辑后产物脱钩（true = 需重新 generate）。 */
  artifactStale?: boolean | null
  generateNote?: string | null
  errorMessage?: string | null
  createdBy?: number | null
  createTime?: string | null
  updateTime?: string | null
}

export type RequirementArtifactVO = {
  approvalId?: number
  kind?: string | null
  subjectKey?: string | null
  decision?: string | null
  promptVersion?: string | null
}

export type CreateRequirementInput = {
  title: string
  /** markdown 原文；后端 generate 会把整份文档喂给 LLM 生成提案。 */
  document: string
  attachments?: string[]
  /** 验收标准（结构化 JSON，随需求存，不进本体）。 */
  acceptanceCriteria?: JsonObject
  /** req-doc 直推提案（metric / cleaning / governance 三通道）。 */
  proposals?: JsonObject
  /** 提案来源，固定 req-doc@{kitVersion}。 */
  source?: string
  /** 幂等三键与内容指纹（后端只透传，用于覆盖与漂移检测）。 */
  projectName?: string
  docName?: string
  docVersion?: string
  docHash?: string
  specHash?: string
}

/** 创建需求（收需求文档）。返回 id/status=draft。 */
export function createRequirement(input: CreateRequirementInput): Promise<OntologyResult<RequirementVO>> {
  if (!input.title?.trim() || !input.document?.trim()) {
    return Promise.resolve({
      status: "bad_request",
      code: "E_INVALID_REQUEST",
      message: "title 与 document 必填（document 为需求文档 markdown 原文）",
      retryable: false,
    })
  }
  return ontologyRequest<RequirementVO>(`${V2}/requirements`, {
    method: "POST",
    body: {
      title: input.title,
      document: input.document,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
      ...(input.proposals ? { proposals: input.proposals } : {}),
      ...(input.source ? { source: input.source } : {}),
      ...(input.projectName ? { projectName: input.projectName } : {}),
      ...(input.docName ? { docName: input.docName } : {}),
      ...(input.docVersion ? { docVersion: input.docVersion } : {}),
      ...(input.docHash ? { docHash: input.docHash } : {}),
      ...(input.specHash ? { specHash: input.specHash } : {}),
    },
  })
}

export function getRequirement(id: number): Promise<OntologyResult<RequirementVO>> {
  return ontologyRequest<RequirementVO>(`${V2}/requirements/${encodeURIComponent(String(id))}`)
}

/** 生成产物清单（三类 proposal approval 的定位信息，可在平台签核页追踪）。 */
export function listRequirementArtifacts(id: number): Promise<OntologyResult<RequirementArtifactVO[]>> {
  return ontologyRequest<RequirementArtifactVO[]>(`${V2}/requirements/${encodeURIComponent(String(id))}/artifacts`)
}

// ── 问数（agentkit/qa）：语义上下文 / 只读查询面 / 业务 Schema 头 ───────
//
// 契约见 dataforge-server/docs/qa-agent-design.md：
// - N1 semantic/context：一次取回指标口径 + 实体物理表/属性/枚举 + 关系 join；
// - N2 query/targets：当前用户可见的数据源与表（含 permitted/denyReason）；
// - N3 query/validate：静态校验（不执行）；N4 query/run：只读执行。
// 所有接口统一 Result<T>；调用方按 status/code 决定是否继续。

export type SemanticComputationVO = {
  /** agg=单列聚合；derived/expr=表达式；unknown=口径缺失。 */
  kind: "agg" | "derived" | "expr" | "unknown" | string
  /** kind=agg 的聚合函数（payload.computation.fn，不是 agg）。 */
  fn?: string | null
  formula?: string | null
  operands?: JsonObject | null
  /** agg 叶子的内联来源字段；缺省回落到 relations.fromField。 */
  fromField?: string[] | string | null
  /** expr 跨表关联路径（结构化或自由文本）。 */
  joinPath?: JsonObject | string | null
  /** 除法除零语义。 */
  nullHandling?: string | null
}

export type SemanticTimeBindingVO = {
  eventTimeField?: string | null
  grain?: string | null
  timeFieldSource?: string | null
  timezone?: string | null
  window?: JsonObject | null
  /** 由 eventTimeField 推导的分区字段；无法判定时为 null。 */
  partitionField?: string | null
  [key: string]: unknown
}

export type SemanticMetricVO = {
  assetId: string
  metricCode: string
  name: string
  /** 口径原文，禁止改写。 */
  caliber: string
  unit?: string | null
  indicatorKind?: string | null
  additivity?: string | null
  computation: SemanticComputationVO
  timeBinding: SemanticTimeBindingVO
  /** cluster.db.table */
  sourceTables: string[]
  sourceFields: Array<{ table: string; column: string; fieldAssetId?: string }>
  dimensionCodes: string[]
}

export type SemanticEntityAttributeVO = {
  code?: string
  name?: string
  type?: string | null
  required?: boolean
  source?: { database?: string | null; table?: string | null; column?: string | null }
}

export type SemanticEntityVO = {
  entityCode: string
  name?: string | null
  abstract?: boolean
  subClassOf?: string[]
  enumIndividuals?: Array<{ code?: string; label?: string; aliases?: string[]; [key: string]: unknown }>
  domainCodes?: string[]
  physical: { tables: string[]; primaryKey?: string[] }
  attributes?: SemanticEntityAttributeVO[]
}

export type SemanticJoinVO = {
  status: "RESOLVED" | "UNRESOLVED" | string
  issue?: "NO_EVIDENCE" | "NO_FK_METADATA" | "AMBIGUOUS_TARGET" | string
  fromTable?: string
  fromColumns?: string[]
  toTable?: string
  toColumns?: string[]
}

export type SemanticRelationVO = {
  relationCode: string
  fromEntity?: string | null
  toEntity?: string | null
  cardinality?: string | null
  inverseOf?: string | null
  optional?: boolean
  join: SemanticJoinVO
}

export type SemanticContextVO = {
  publishVersion: number
  schemaVersion: string
  checksum?: string
  metrics: SemanticMetricVO[]
  entities: SemanticEntityVO[]
  relations: SemanticRelationVO[]
  /** 必须显式登记「指标未登记 / join 未解析 / 枚举缺失」。 */
  warnings: string[]
}

export type SemanticContextParams = {
  publishVersion: number
  metricCodes?: string[]
  entityCodes?: string[]
  /** 用户原词；只做命中提示，不替代检索。 */
  terms?: string[]
  include?: Array<"metric" | "entity" | "relation" | "enum">
  limit?: number
}

/** N1：问数上下文包（指标口径 + 实体 + 关系 + 枚举）。 */
export function semanticContext(params: SemanticContextParams): Promise<OntologyResult<SemanticContextVO>> {
  return ontologyRequest<SemanticContextVO>(`${V2}/semantic/context`, {
    method: "POST",
    body: {
      publishVersion: params.publishVersion,
      ...(params.metricCodes?.length ? { metricCodes: params.metricCodes } : {}),
      ...(params.entityCodes?.length ? { entityCodes: params.entityCodes } : {}),
      ...(params.terms?.length ? { terms: params.terms } : {}),
      ...(params.include?.length ? { include: params.include } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    },
  })
}

export type QueryTargetTableVO = {
  /** cluster.db.table */
  physicalId: string
  assetId: string
  permitted: boolean
  sensitivityLevel?: string | null
  denyReason?: string | null
}

export type QueryTargetVO = {
  datasourceId: number
  name: string
  /** MYSQL / HIVE 等 */
  type: string
  dialect?: string | null
  tables: QueryTargetTableVO[]
}

export type QueryTargetsVO = {
  targets: QueryTargetVO[]
}

/** N2：可查询数据源与表（权限过滤；不返回连接串/账号）。 */
export function queryTargets(params: {
  publishVersion: number
  datasourceId?: number
}): Promise<OntologyResult<QueryTargetsVO>> {
  return ontologyRequest<QueryTargetsVO>(`${V2}/query/targets`, {
    query: {
      publishVersion: params.publishVersion,
      datasourceId: params.datasourceId,
    },
  })
}

export type QueryValidationErrorVO = {
  code: string
  message: string
  position?: number | null
}

export type QueryValidationVO = {
  valid: boolean
  /** 非 SELECT/WITH 时为 false，且 valid=false。 */
  readOnly: boolean
  normalizedSql?: string | null
  errors: QueryValidationErrorVO[]
  warnings: string[]
  referencedTables: string[]
  referencedColumns: string[]
}

/** N3：SQL 静态校验（不执行、不建连接）。 */
export function validateQuery(params: {
  publishVersion: number
  datasourceId: number
  sql: string
  dialect?: string | null
  maxRows?: number
}): Promise<OntologyResult<QueryValidationVO>> {
  return ontologyRequest<QueryValidationVO>(`${V2}/query/validate`, {
    method: "POST",
    body: {
      publishVersion: params.publishVersion,
      datasourceId: params.datasourceId,
      sql: params.sql,
      ...(params.dialect ? { dialect: params.dialect } : {}),
      ...(params.maxRows !== undefined ? { maxRows: params.maxRows } : {}),
    },
  })
}

export type QueryResultColumnVO = {
  name: string
  type?: string | null
  /** 敏感列是否已掩码。 */
  masked?: boolean
}

export type QueryResultVO = {
  queryId: string
  datasourceId: number
  columns: QueryResultColumnVO[]
  rows: Array<Record<string, unknown>>
  rowCount: number
  /** true=达到 maxRows 被截断。 */
  truncated: boolean
  elapsedMs: number
  executedAt?: string
  warnings?: string[]
}

/** N4：只读执行（行数/超时/敏感列/审计由后端强制）。 */
export function runQuery(params: {
  publishVersion: number
  datasourceId: number
  sql: string
  maxRows?: number
  timeoutMs?: number
  queryId?: string | null
  traceId?: string | null
}): Promise<OntologyResult<QueryResultVO>> {
  return ontologyRequest<QueryResultVO>(`${V2}/query/run`, {
    method: "POST",
    body: {
      publishVersion: params.publishVersion,
      datasourceId: params.datasourceId,
      sql: params.sql,
      ...(params.maxRows !== undefined ? { maxRows: params.maxRows } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      ...(params.queryId ? { queryId: params.queryId } : {}),
      ...(params.traceId ? { traceId: params.traceId } : {}),
    },
  })
}

// ── R6/R9：业务 Schema 头信息与 SHACL 基数校验（qa-scope 预检）──────────

export type BusinessSchemaRelationVO = {
  relationCode: string
  fromEntity?: string | null
  toEntity?: string | null
  cardinality?: string | null
  join: SemanticJoinVO
}

export type BusinessSchemaVO = {
  schemaVersion?: string
  sourcePublishVersion?: number
  domains?: Array<{ domainCode?: string; name?: string }>
  entities?: Array<{
    entityCode: string
    name?: string
    physical?: { tables?: string[]; primaryKey?: string[] }
  }>
  relations?: BusinessSchemaRelationVO[]
}

export type BusinessSchemaReleaseVO = {
  schemaVersion: string
  sourcePublishVersion: number
  builderVersion?: string
  checksum?: string
  status: "READY" | "FAILED" | string
  errorMessage?: string | null
  generatedAt?: string | null
  /** 列表接口为 null。 */
  schema?: BusinessSchemaVO | null
}

/** R6：指定发布版的业务 Schema（qa-scope 只读头信息）。 */
export function getBusinessSchemaRelease(
  publishVersion: number,
): Promise<OntologyResult<BusinessSchemaReleaseVO>> {
  return ontologyRequest<BusinessSchemaReleaseVO>(
    `${V2}/business-schema/releases/${encodeURIComponent(String(publishVersion))}`,
  )
}

export type BusinessSchemaCardinalityVO = {
  schemaVersion: string
  publishVersion: number
  entityCount: number
  relationCount: number
  violationCount: number
  violations: Array<{
    shapeId: string
    focusNode: string
    path?: string | null
    severity?: string | null
    message: string
    sourceConstraintComponent?: string | null
    value?: string | null
  }>
}

/** R9：SHACL 基数校验（违规只作预检 warning，不阻断问数）。 */
export function getBusinessSchemaCardinality(
  publishVersion: number,
): Promise<OntologyResult<BusinessSchemaCardinalityVO>> {
  return ontologyRequest<BusinessSchemaCardinalityVO>(
    `${V2}/business-schema/releases/${encodeURIComponent(String(publishVersion))}/cardinality-check`,
  )
}
