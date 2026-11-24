/**
 * `/ontology/v1` 统一客户端。
 *
 * 后端所有本体接口都套两层信封：
 * - 外层 `Result`：`{ code, message, data }`；
 * - 内层 `OntologyResponse`：`{ outcome, retryable, data, error, meta }`。
 *
 * 这里只做「请求构造 + 信封解包 + 错误码保留」，不做业务规则判定。
 * 关键约束：
 * - `outcome=failed` 时原样保留后端 `error.code`，不改成笼统的失败；
 * - HTTP 层失败映射到既有 unauthenticated/forbidden/not_found/conflict/bad_request/unavailable；
 * - `outcome=ok` 但带 `error`（如 `E_VIEW_STALE`）时保留为 `warning`，不丢提示。
 */
import {
  apiHost,
  authToken,
  buildQuery,
  hasApiAccess,
  type QueryValue,
} from "../../shared/lib/http"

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

export type EntityCommit = {
  entityId: string
  entityType: string
  scope?: string
  domainCode?: string
  name?: string
  shortName?: string
  status: string
  expectedRevision?: number
  entityRevision?: number
  payload?: JsonObject
  relations?: JsonObject
}

export type InvalidateItem = { entityId: string; expectedRevision?: number }

export type InstanceLoadRequest = {
  projectKey: string
  entityIds?: string[]
  entityTypes?: string[]
  domainCode?: string
  includeShared?: boolean
  status?: string
  limit?: number
  offset?: number
}

export type GraphValidationRequest = {
  projectKey?: string
  releaseVersion?: string
  entityIds?: string[]
  entityTypes?: string[]
  domainCode?: string
  includeShared?: boolean
  entities?: EntityCommit[]
}

export type CommitEntityResult = {
  entityId: string
  outcome: "applied" | "idempotent" | "forked" | "rejected" | "invalidated" | string
  revision?: number
  errorCode?: string
  message?: string
  conflictDetectorId?: string
}

export type CommitResult = {
  instanceVersion?: number
  results?: CommitEntityResult[]
  committed?: number
  rejected?: number
}

export type GraphValidationResult = {
  mode?: "stored" | "payload" | string
  resultState?: "ok" | "violations" | "unknown" | string
  violations?: Array<{
    shapeId?: string
    focusNode?: string
    path?: string
    severity?: string
    message?: string
    sourceConstraintComponent?: string
    value?: string
  }>
  requirements?: string[]
  notCovered?: string[]
}

export type RunDiffResult = {
  diffStatus?: "ok" | "unknown" | string
  baselineVersion?: number
  baselineSnapshotId?: string
  instanceVersion?: number
  findings?: unknown[]
  summary?: unknown
}

type RequestOptions = {
  method?: "GET" | "POST"
  query?: Record<string, QueryValue | QueryValue[]>
  body?: unknown
  timeoutMs?: number
}

const TIMEOUT_MS = 15_000

function statusOfHttp(status: number): Exclude<OntologyStatus, "ok"> {
  if (status === 401) return "unauthenticated"
  if (status === 403) return "forbidden"
  if (status === 404) return "not_found"
  if (status === 409) return "conflict"
  if (status === 400 || status === 422) return "bad_request"
  if (status === 502 || status === 503 || status === 504) return "unavailable"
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

async function ontologyRequest<T>(path: string, options: RequestOptions = {}): Promise<OntologyResult<T>> {
  const { method = "GET", query, body, timeoutMs = TIMEOUT_MS } = options
  if (!path.startsWith("/ontology/v1/")) {
    return {
      status: "bad_request",
      code: "E_INVALID_REQUEST",
      message: `拒绝访问非 /ontology/v1 路径：${path}`,
      retryable: false,
    }
  }
  if (!hasApiAccess()) {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: "未注入 DATAFORGE_API_HOST，当前会话拿不到本体服务",
      retryable: true,
    }
  }

  const url = `${apiHost()}${path}${buildQuery(query)}`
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
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `${reason}：${method} ${path}`,
      retryable: true,
    }
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text().catch(() => "")
  let parsed: { code?: number; message?: string; msg?: string; data?: OntologyEnvelope<T> } | null = null
  try {
    parsed = text ? (JSON.parse(text) as typeof parsed) : null
  } catch {
    parsed = null
  }

  const inner = parsed?.data
  if (!response.ok) {
    if (inner?.error?.code) {
      const status = statusOfOntologyCode(inner.error.code)
      return {
        status,
        code: inner.error.code,
        message: inner.error.message || `HTTP ${response.status}`,
        retryable: Boolean(inner.retryable),
        meta: inner.meta,
        raw: inner,
      }
    }
    const businessCode = parsed?.code
    const status = statusOfHttp(response.status)
    return {
      status,
      code: `E_HTTP_${response.status}`,
      message: `${method} ${path} 失败：${parsed?.message || parsed?.msg || `HTTP ${response.status}`}`,
      retryable: status === "unavailable" || (businessCode !== undefined && businessCode >= 500),
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `${method} ${path} 响应不是 JSON 信封`,
      retryable: true,
    }
  }

  if (parsed.code !== undefined && parsed.code !== 200) {
    if (inner?.error?.code) {
      const status = statusOfOntologyCode(inner.error.code)
      return {
        status,
        code: inner.error.code,
        message: inner.error.message || parsed.message || parsed.msg || `业务失败 ${parsed.code}`,
        retryable: Boolean(inner.retryable),
        meta: inner.meta,
        raw: inner,
      }
    }
    const status = statusOfHttp(parsed.code)
    return {
      status,
      code: `E_BUSINESS_${parsed.code}`,
      message: `${method} ${path} 业务失败：${parsed.message || parsed.msg || parsed.code}`,
      retryable: status === "unavailable" || parsed.code >= 500,
    }
  }

  if (!inner || typeof inner !== "object" || typeof inner.outcome !== "string") {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `${method} ${path} 缺少 OntologyResponse 外壳`,
      retryable: true,
    }
  }

  if (inner.outcome === "ok") {
    return {
      status: "ok",
      data: inner.data as T,
      meta: inner.meta,
      warning: inner.error ?? undefined,
      raw: inner,
    }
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
    message: inner.error?.message || `${method} ${path} 返回 ${inner.outcome}`,
    retryable: Boolean(inner.retryable),
    meta: inner.meta,
    raw: inner,
  }
}

// ── 实例 ────────────────────────────────────────────────────────────

export function commitInstances(
  projectKey: string,
  entities: EntityCommit[],
  options: { runId?: string; invalidate?: InvalidateItem[] } = {},
): Promise<OntologyResult<CommitResult>> {
  return ontologyRequest<CommitResult>("/ontology/v1/instances/commit", {
    method: "POST",
    body: {
      projectKey,
      ...(options.runId ? { runId: options.runId } : {}),
      entities,
      invalidate: options.invalidate ?? [],
    },
  })
}

export function loadInstances(request: InstanceLoadRequest): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/instances/load", { method: "POST", body: request })
}

export function entityRevisions(
  projectKey: string,
  entityId: string,
): Promise<OntologyResult<unknown[]>> {
  return ontologyRequest<unknown[]>("/ontology/v1/instances/revisions", {
    query: { projectKey, entityId },
  })
}

// ── 快照 ────────────────────────────────────────────────────────────

export function createSnapshot(request: {
  projectKey: string
  purpose?: string
  label?: string
}): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/snapshots", { method: "POST", body: request })
}

export function getSnapshot(snapshotId: string): Promise<OntologyResult<unknown>> {
  return ontologyRequest(`/ontology/v1/snapshots/${encodeURIComponent(snapshotId)}`)
}

// ── 语义视图 ────────────────────────────────────────────────────────

export function buildSemanticView(request: {
  label?: string
  providerId?: string
} = {}): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/semantic-views/build", { method: "POST", body: request })
}

export function latestSemanticView(params: {
  database?: string
  table?: string
  includeFields?: boolean
  maxTables?: number
} = {}): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/semantic-views/latest", { query: params })
}

export function getSemanticView(
  viewVersion: number,
  params: {
    database?: string
    table?: string
    includeFields?: boolean
    maxTables?: number
  } = {},
): Promise<OntologyResult<unknown>> {
  return ontologyRequest(`/ontology/v1/semantic-views/${viewVersion}`, { query: params })
}

export function listSemanticViews(limit?: number): Promise<OntologyResult<unknown[]>> {
  return ontologyRequest<unknown[]>("/ontology/v1/semantic-views", { query: { limit } })
}

// ── run / 冲突 / diff ──────────────────────────────────────────────

export function createRun(request: {
  runId?: string
  projectKey: string
  kitVersion?: string
  ontologyVersion?: string
  semanticViewVersion?: number
  baselineVersion?: number
  notShared?: boolean
}): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/runs", { method: "POST", body: request })
}

export function getRun(runId: string): Promise<OntologyResult<unknown>> {
  return ontologyRequest(`/ontology/v1/runs/${encodeURIComponent(runId)}`)
}

export function finishRun(runId: string, status: string): Promise<OntologyResult<unknown>> {
  return ontologyRequest(`/ontology/v1/runs/${encodeURIComponent(runId)}/finish`, {
    method: "POST",
    body: { status },
  })
}

export function runCommits(runId: string): Promise<OntologyResult<unknown[]>> {
  return ontologyRequest<unknown[]>(`/ontology/v1/runs/${encodeURIComponent(runId)}/commits`)
}

export function runConflicts(runId: string): Promise<OntologyResult<unknown[]>> {
  return ontologyRequest<unknown[]>(`/ontology/v1/runs/${encodeURIComponent(runId)}/conflicts`)
}

export function diffRun(runId: string): Promise<OntologyResult<RunDiffResult>> {
  return ontologyRequest<RunDiffResult>(`/ontology/v1/runs/${encodeURIComponent(runId)}/diff`, {
    method: "POST",
  })
}

export function listConflicts(params: {
  projectKey?: string
  status?: string
  limit?: number
} = {}): Promise<OntologyResult<unknown[]>> {
  return ontologyRequest<unknown[]>("/ontology/v1/conflicts", { query: params })
}

// ── 发布版本 ────────────────────────────────────────────────────────

export function publishRelease(request: {
  releaseVersion: string
  vocabulary?: unknown
  constraints?: unknown
  signature?: string
  signatureAlg?: string
  entityClassCount?: number
  relationCount?: number
}): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/releases", { method: "POST", body: request })
}

export function latestRelease(): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/releases/latest")
}

export function getRelease(version: string): Promise<OntologyResult<unknown>> {
  return ontologyRequest(`/ontology/v1/releases/${encodeURIComponent(version)}`)
}

export function listReleases(limit?: number, offset?: number): Promise<OntologyResult<unknown[]>> {
  return ontologyRequest<unknown[]>("/ontology/v1/releases", { query: { limit, offset } })
}

export function revokeRelease(version: string): Promise<OntologyResult<unknown>> {
  return ontologyRequest(`/ontology/v1/releases/${encodeURIComponent(version)}/revoke`, {
    method: "POST",
  })
}

// ── 图 / SHACL ─────────────────────────────────────────────────────

export function validateGraph(request: GraphValidationRequest): Promise<OntologyResult<GraphValidationResult>> {
  return ontologyRequest<GraphValidationResult>("/ontology/v1/graph/validate", {
    method: "POST",
    body: request,
  })
}

export function exportGraphEntity(
  projectKey: string,
  entityId: string,
  format?: string,
): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/graph/entities", {
    query: { projectKey, entityId, format },
  })
}

export function sparqlQuery(request: {
  projectKey?: string
  query: string
  limit?: number
  timeoutMs?: number
}): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/graph/query", { method: "POST", body: request })
}

export function graphShapes(releaseVersion: string): Promise<OntologyResult<unknown>> {
  return ontologyRequest(`/ontology/v1/graph/shapes/${encodeURIComponent(releaseVersion)}`)
}

export function graphList(): Promise<OntologyResult<unknown[]>> {
  return ontologyRequest<unknown[]>("/ontology/v1/graph/graphs")
}

// ── 基线（run 必需）────────────────────────────────────────────────

export function latestBaseline(): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/baselines/latest")
}

export function createBaseline(label?: string): Promise<OntologyResult<unknown>> {
  return ontologyRequest("/ontology/v1/baselines", { method: "POST", body: { label } })
}
