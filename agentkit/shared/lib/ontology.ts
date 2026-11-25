/**
 * `/api/ontology/v1` 只读客户端（四套 agentkit 共用）。
 *
 * 后端已把「本体生成管线」定为唯一写入口（docs/ontology-data-generation-plan.md §5.0）：
 * 读方禁止调用 `commit` / `invalidate` / 建快照 / 发布 / 审批。因此这里**只导出读接口**，
 * 任何写入口都不得在本文件出现，避免各套件再各自造一套写通道。
 *
 * 信封约定（两层，必须都解）：
 * - 外层 `Result`：`{ code, message, data }`，成功 code=200；
 * - 内层 `OntologyResponse`：`{ outcome, retryable, data, error, meta }`。
 * 例外：`/ingest/generations*` 直接返回 `Result<List<Map>>`，没有内层信封。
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
  instanceVersion?: number
  semanticViewVersion?: number
  baselineVersion?: number
  releaseVersion?: string
  shapesGraph?: string
  enforced?: boolean
  closureEvaluated?: boolean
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
      raw: OntologyEnvelope<T>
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

export type SnapshotVO = {
  snapshotId: string
  projectKey: string
  purpose?: string | null
  label?: string | null
  instanceVersion?: number | null
  entityCount?: number | null
  createdAt?: string | null
  entities: OntologyEntityVO[]
}

export type GenerationVO = {
  generationId: string
  projectKey: string
  status: "running" | "succeeded" | "failed" | string
  releaseVersion?: string | null
  instanceVersion?: number | null
  snapshotId?: string | null
  triggerType?: string | null
  startedAt?: string | null
  finishedAt?: string | null
  errorMessage?: string | null
}

export type GenerationDetailVO = GenerationVO & {
  manifest?: JsonObject | null
  gate?: JsonObject | null
}

export type ReleaseDetailVO = {
  releaseVersion: string
  checksumSha256?: string | null
  entityClassCount?: number | null
  relationCount?: number | null
  status?: string | null
  signature?: string | null
  signatureAlg?: string | null
  publishedAt?: string | null
  vocabulary?: JsonObject | null
  constraints?: JsonObject | null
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

export type ViewColumnVO = {
  name: string
  type?: string | null
  comment?: string | null
  partition?: boolean
  primaryKey?: boolean
  ordinal?: number | null
}

export type SemanticViewTableVO = {
  datasourceId?: number | null
  datasourceName?: string | null
  clusterName?: string | null
  catalogName?: string | null
  databaseName?: string | null
  tableName?: string | null
  tableComment?: string | null
  tableKind?: string | null
  tableKindSource?: string | null
  columnCount?: number | null
  authStatus?: string | null
  displayColumns?: ViewColumnVO[]
  fullColumnIndex?: ViewColumnVO[]
}

export type SemanticViewVO = {
  viewVersion?: number | null
  configVersion?: string | null
  fingerprint?: string | null
  builtAt?: string | null
  sourceProviderId?: string | null
  tables: SemanticViewTableVO[]
  truncated?: boolean
}

export type BaselineVO = {
  baselineVersion?: number | null
  snapshotId?: string | null
  label?: string | null
  instanceVersion?: number | null
  createdAt?: string | null
}

// ── 传输 ────────────────────────────────────────────────────────────

type RequestOptions = {
  method?: "GET" | "POST"
  query?: Record<string, QueryValue | QueryValue[]>
  body?: unknown
  timeoutMs?: number
}

const PREFIX = "/ontology/v1"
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
    case "E_SNAPSHOT_NOT_FOUND":
    case "E_RUN_NOT_FOUND":
    case "E_BASELINE_NOT_FOUND":
    case "E_SEMANTIC_VIEW_NOT_FOUND":
      return "not_found"
    case "E_INVALID_REQUEST":
    case "E_INVALID_REVISION":
    case "E_RELATION_TARGET_MISSING":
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
  if (!path.startsWith(`${PREFIX}/`)) {
    return {
      ok: false,
      result: {
        status: "bad_request",
        code: "E_INVALID_REQUEST",
        message: `只允许访问 ${PREFIX} 读面：${path}`,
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

/** 解外层 `Result` 信封（`/ingest/generations*` 这类没有内层壳的接口）。 */
async function plainRequest<T>(path: string, options: RequestOptions = {}): Promise<OntologyResult<T>> {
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
  if (outer.code !== undefined && outer.code !== 200) {
    const status = statusOfHttp(outer.code)
    return {
      status,
      code: `E_BUSINESS_${outer.code}`,
      message: `${options.method ?? "GET"} ${path} 业务失败：${outer.message || outer.msg || outer.code}`,
      retryable: status === "unavailable" || outer.code >= 500,
      raw: outer,
    }
  }
  return { status: "ok", data: (outer.data ?? null) as T, raw: outer as never }
}

// ── 快照（唯一实体读面）─────────────────────────────────────────────

export function getSnapshot(snapshotId: string): Promise<OntologyResult<SnapshotVO>> {
  return ontologyRequest<SnapshotVO>(`${PREFIX}/snapshots/${encodeURIComponent(snapshotId)}`)
}

// ── 生成历史（只读发现 snapshotId + manifest）────────────────────────

export function listGenerations(
  projectKey: string,
  limit = 20,
): Promise<OntologyResult<GenerationVO[]>> {
  return plainRequest<GenerationVO[]>(`${PREFIX}/ingest/generations`, {
    query: { projectKey, limit },
  })
}

export function getGeneration(generationId: string): Promise<OntologyResult<GenerationDetailVO>> {
  return plainRequest<GenerationDetailVO>(`${PREFIX}/ingest/generations/${encodeURIComponent(generationId)}`)
}

// ── 词汇与约束 ──────────────────────────────────────────────────────

export function latestRelease(): Promise<OntologyResult<ReleaseDetailVO>> {
  return ontologyRequest<ReleaseDetailVO>(`${PREFIX}/releases/latest`)
}

export function getRelease(version: string): Promise<OntologyResult<ReleaseDetailVO>> {
  return ontologyRequest<ReleaseDetailVO>(`${PREFIX}/releases/${encodeURIComponent(version)}`)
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
  return ontologyRequest<SparqlResultVO>(`${PREFIX}/graph/query`, {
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
  return ontologyRequest<GraphValidationVO>(`${PREFIX}/graph/validate`, { method: "POST", body })
}

// ── 语义视图（仅展示/一致性提示，不作权威）─────────────────────────

export function latestSemanticView(params: {
  database?: string
  table?: string
  includeFields?: boolean
  maxTables?: number
} = {}): Promise<OntologyResult<SemanticViewVO>> {
  return ontologyRequest<SemanticViewVO>(`${PREFIX}/semantic-views/latest`, { query: params })
}

// ── 基线（历史对照）─────────────────────────────────────────────────

export function latestBaseline(): Promise<OntologyResult<BaselineVO>> {
  return ontologyRequest<BaselineVO>(`${PREFIX}/baselines/latest`)
}
