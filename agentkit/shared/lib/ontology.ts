/**
 * 本体客户端（四套 agentkit 共用）。
 *
 * 后端资产读面已整体切到 `/api/ontology/v2`：
 * - v2：`/assets`（清单/详情）、`/state/current`（当前发布版）、`/retrieval/search`、`/publish/**`；
 * - v1：`/graph/query`、`/graph/validate`、`/business-*`、`/business-terms/resolve`、
 *   `/requirements`、`/schema-releases/latest`。
 * v1 的 dataset-snapshots / state-revisions 已下线，本文件不再暴露这些读函数。
 * 写侧：本文件只保留 G4 需求的创建（人工指令中继）与 v2 的全库发布，不得出现提案、签核与 apply
 * 写入口。
 *
 * 信封约定：
 * - 外层 `Result`：`{ code, message, data }`，成功 code=200；
 * - `OntologyResponse`：`{ outcome, retryable, data, error, meta }`。
 * `/assets`、`/retrieval/search`、`/schema-releases/latest` 带内层信封；
 * `/state/current`、`/publish/**`、`/business-terms/resolve` 直接返回外层 `Result`。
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
  warnings?: string[]
  elapsedMs?: number
}

export type OntologyError = { code: string; message: string }

export type OntologyEnvelope<T> = {
  outcome: "ok" | "unavailable" | "not_implemented" | "failed"
  retryable: boolean
  data: T | null
  error?: OntologyError | null
  meta?: OntologyMeta
}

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

const V1 = "/ontology/v1"
const V2 = "/ontology/v2"
const PREFIXES = [V1, V2]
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
    data?: OntologyEnvelope<unknown>
  }
  const inner = outer.data
  if (inner?.error?.code) {
    return {
      status: statusOfOntologyCode(inner.error.code),
      code: inner.error.code,
      message: inner.error.message || `HTTP ${httpStatus}`,
      retryable: Boolean(inner.retryable),
      meta: inner.meta,
      raw: inner,
    }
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

/** 解内层 `OntologyResponse` 信封。 */
async function ontologyRequest<T>(path: string, options: RequestOptions = {}): Promise<OntologyResult<T>> {
  const sent = await transport(path, options)
  if (!sent.ok) return sent.result

  const outer = sent.body as { code?: number; message?: string; msg?: string; data?: OntologyEnvelope<T> } | null
  if (!outer || typeof outer !== "object") {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `${options.method ?? "GET"} ${path} 响应不是 JSON 信封`,
      retryable: true,
    }
  }
  if (outer.code !== undefined && outer.code !== 200) {
    const inner = outer.data
    if (inner?.error?.code) {
      return {
        status: statusOfOntologyCode(inner.error.code),
        code: inner.error.code,
        message: inner.error.message || outer.message || `业务失败 ${outer.code}`,
        retryable: Boolean(inner.retryable),
        meta: inner.meta,
        raw: inner,
      }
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

  const inner = outer.data
  if (!inner || typeof inner !== "object" || typeof inner.outcome !== "string") {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `${options.method ?? "GET"} ${path} 缺少 OntologyResponse 外壳`,
      retryable: true,
    }
  }
  if (inner.outcome === "ok") {
    return { status: "ok", data: (inner.data ?? null) as T, meta: inner.meta, warning: inner.error ?? undefined, raw: inner }
  }
  const code = inner.error?.code ?? (inner.outcome === "not_implemented" ? "E_NOT_IMPLEMENTED" : "E_INTERNAL")
  const status: Exclude<OntologyStatus, "ok"> =
    inner.outcome === "not_implemented"
      ? "not_implemented"
      : inner.outcome === "unavailable"
        ? "unavailable"
        : statusOfOntologyCode(code)
  return {
    status,
    code,
    message: inner.error?.message || `${options.method ?? "GET"} ${path} 返回 ${inner.outcome}`,
    retryable: Boolean(inner.retryable),
    meta: inner.meta,
    raw: inner,
  }
}

/** 解只有外层 `Result` 的端点（v2 state/current、publish/**、business-terms/resolve）。 */
async function resultRequest<T>(path: string, options: RequestOptions = {}): Promise<OntologyResult<T>> {
  const sent = await transport(path, options)
  if (!sent.ok) return sent.result
  const outer = sent.body as { code?: number; message?: string; msg?: string; data?: T } | null
  if (!outer || typeof outer !== "object") {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `${options.method ?? "GET"} ${path} 响应不是 JSON 信封`,
      retryable: true,
    }
  }
  if (outer.code === undefined || outer.code === 200) {
    return { status: "ok", data: (outer.data ?? null) as T, raw: outer }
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

// ── 只读图查询 ──────────────────────────────────────────────────────

const READ_ONLY_QUERY = /^\s*(?:PREFIX\b[\s\S]*?\bSELECT\b|\s*SELECT\b|\s*ASK\b)/i
const FORBIDDEN_QUERY = /\b(INSERT|DELETE|DROP|CLEAR|LOAD|CREATE|ADD|MOVE|COPY)\b/i

/** 只允许 SELECT / ASK；后端同样只接受这两类，这里提前拦住，错误信息更明确。 */
export function queryGraph(request: {
  projectKey?: string
  query: string
  limit?: number
  timeoutMs?: number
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
  return ontologyRequest<SparqlResultVO>(`${V1}/graph/query`, {
    method: "POST",
    body: {
      ...(request.projectKey ? { projectKey: request.projectKey } : {}),
      query,
      ...(request.limit ? { limit: request.limit } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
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
  return ontologyRequest<GraphValidationVO>(`${V1}/graph/validate`, { method: "POST", body })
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
  const path = `${V1}/business-terms/resolve`
  const sent = await transport(path, {
    query: { q: params.q, locale: params.locale, domainCode: params.domainCode },
  })
  if (!sent.ok) return sent.result
  const outer = sent.body as { code?: number; message?: string; msg?: string; data?: unknown } | null
  if (!outer || typeof outer !== "object") {
    return { status: "unavailable", code: "E_UNAVAILABLE", message: `GET ${path} 响应不是 JSON 信封`, retryable: true }
  }
  const data = outer.data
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
// G1 /state/current 钉 stateRevision，G3 /assets 按类型读发布版（库表也走 SourceEntity，
// 字段通过 relations.hasField 逐资产读），G2 业务域/业务过程/术语走关系表糖接口。这些端点与其余
// ontology 接口一致，统一返回 Result<OntologyResponse<T>>，走 ontologyRequest 解内层信封。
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

/** v2 当前发布状态（`stateRevision` 恒等于 `publishVersion`）。 */
export type PublishStateVO = {
  stateRevision: number
  publishVersion: number
  assetCount: number
  contentHash?: string | null
  schemaRelease?: string | null
  projectionState?: string | null
  publishedAt?: string | null
  publishedBy?: number | null
}

/** v2：当前发布版摘要（读面钉版本的入口）。 */
export function getStateCurrent(): Promise<OntologyResult<PublishStateVO>> {
  return resultRequest<PublishStateVO>(`${V2}/state/current`)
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
  tokenizerVersion: number
  rankingVersion: number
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

// ── v2 发布（面板发布与智能体读面的一致性来源）──────────────────────

export type PublishVersionVO = {
  publishVersion: number
  status: string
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

/** 最新已发布的模式版本（v1 只读端点）。 */
export function getLatestSchemaRelease(): Promise<OntologyResult<SchemaReleaseVO>> {
  return ontologyRequest<SchemaReleaseVO>(`${V1}/schema-releases/latest`)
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
}

export function listBusinessDomains(params: ListBusinessParams = {}): Promise<OntologyResult<PageVO<BusinessDomainVO>>> {
  return ontologyRequest<PageVO<BusinessDomainVO>>(`${V1}/business-domains`, {
    query: {
      current: params.current,
      size: params.size,
      keyword: params.keyword,
      status: params.status,
      domainCode: params.domainCode,
      locale: params.locale,
    },
  })
}

export function listBusinessProcesses(params: ListBusinessParams = {}): Promise<OntologyResult<PageVO<BusinessProcessVO>>> {
  return ontologyRequest<PageVO<BusinessProcessVO>>(`${V1}/business-processes`, {
    query: {
      current: params.current,
      size: params.size,
      keyword: params.keyword,
      status: params.status,
      domainCode: params.domainCode,
      locale: params.locale,
    },
  })
}

export function listBusinessTerms(params: ListBusinessParams = {}): Promise<OntologyResult<PageVO<BusinessTermSummaryVO>>> {
  return ontologyRequest<PageVO<BusinessTermSummaryVO>>(`${V1}/business-terms`, {
    query: {
      current: params.current,
      size: params.size,
      keyword: params.keyword,
      status: params.status,
      domainCode: params.domainCode,
      locale: params.locale,
    },
  })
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
  return ontologyRequest<RequirementVO>(`${V1}/requirements`, {
    method: "POST",
    body: {
      title: input.title,
      document: input.document,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
    },
  })
}

export function getRequirement(id: number): Promise<OntologyResult<RequirementVO>> {
  return ontologyRequest<RequirementVO>(`${V1}/requirements/${encodeURIComponent(String(id))}`)
}

/** 生成产物清单（三类 proposal approval 的定位信息，可在平台签核页追踪）。 */
export function listRequirementArtifacts(id: number): Promise<OntologyResult<RequirementArtifactVO[]>> {
  return ontologyRequest<RequirementArtifactVO[]>(`${V1}/requirements/${encodeURIComponent(String(id))}/artifacts`)
}
