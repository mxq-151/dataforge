/**
 * `/api/ontology/v1` 本体客户端（四套 agentkit 共用）。
 *
 * 2026-11-26 模型改版后读面分两代并存：
 * - 新读面（G1/G2/G3/G5/G6 + G4 需求，见文末）：生命周期清单口径，`/model/current` 钉
 *   modelVersion，`/assets`、`/business-*` 读发布版。
 * - 旧快照读面（snapshots）：读方按 snapshotId 钉版本；生成历史接口已随 ingest 下线。
 * 写侧：本文件只保留 G4 需求的创建（人工指令中继），不得出现提案、签核与 apply
 * 写入口。
 *
 * 信封约定（两层，必须都解）：
 * - 外层 `Result`：`{ code, message, data }`，成功 code=200；
 * - 内层 `OntologyResponse`：`{ outcome, retryable, data, error, meta }`。
 * 例外：`/business-terms/resolve`、G1~G6 新端点直接返回外层 `Result`，没有内层信封。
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

/** 快照目录头（GET /snapshots 列表项；entities 恒空，完整实体走 getSnapshot 的 SnapshotVO）。 */
export type SnapshotHeaderVO = {
  snapshotId: string
  projectKey: string
  purpose?: string | null
  label?: string | null
  instanceVersion?: number | null
  entityCount?: number | null
  createdAt?: string | null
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

/** 解外层 `Result` 信封（G1~G6、requirements 这类没有内层壳的接口）。 */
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

// ── 快照目录（读方发现可用数据集）────────────────────────────────────

/**
 * 快照目录（按创建时间倒序，只回头信息）。
 *
 * 未显式给 snapshotId 时，这是发现可用数据集的唯一入口（面板发布 / POST /snapshots）。
 */
export function listSnapshots(projectKey: string, limit = 5): Promise<OntologyResult<SnapshotHeaderVO[]>> {
  return ontologyRequest<SnapshotVO[]>(`${PREFIX}/snapshots`, {
    query: { projectKey, limit },
  })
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
  const path = `${PREFIX}/business-terms/resolve`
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
// G1 /model/current 钉 modelVersion，G3 /assets 按类型读发布版（库表也走 SourceEntity，
// 字段通过 relations.hasField 逐资产读），G2 业务域/业务过程/术语走关系表糖接口。这些端点全部直接
// 返回外层 Result<T>（没有内层 OntologyResponse 壳），统一走 plainRequest。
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

export type ModelVersionVO = {
  modelVersion: number
  parent?: number | null
  txId?: string | null
  triggerAsset?: string | null
  triggerVersion?: number | null
  manifestHash?: string | null
  entryCount?: number
  createdAt?: string | null
  createdBy?: number | null
  publishedAt?: string | null
  publishedBy?: number | null
  externalPins?: JsonObject | null
  reproducible?: boolean
}

/** G1：当前模型版本摘要（读面钉版本的入口）。 */
export function getModelCurrent(): Promise<OntologyResult<ModelVersionVO>> {
  return plainRequest<ModelVersionVO>(`${PREFIX}/model/current`)
}

export type AssetSummaryVO = {
  assetId: string
  entityType: string
  versionNo: number
  /** draft | published | deleted */
  state: string
  contentHash?: string | null
  deletedAt?: string | null
  reason?: string | null
  lastPublishedVersion?: number | null
}

export type AssetFieldVO = {
  assetId: string
  entityType?: string | null
  versionNo?: number | null
  state?: string | null
  contentHash?: string | null
  payload?: JsonObject | null
}

export type AssetDetailVO = {
  assetId: string
  entityType: string
  versionNo: number
  state: string
  contentHash?: string | null
  modelVersion?: number | null
  deprecated?: boolean
  replacedBy?: unknown
  deprecationNote?: string | null
  payload?: JsonObject | null
  relations?: EntityRelations | null
  /** 表详情内联字段；后端一次返回，避免调用方逐字段点查。 */
  fields?: AssetFieldVO[] | null
}

export type ListAssetsParams = {
  entityType: string
  /** latest=每资产 editHead（含草稿标注）；published=清单口径（缺省 latest）。 */
  scope?: "latest" | "published"
  /** published 口径可指定历史清单；缺省最新。 */
  modelVersion?: number
  includeDeleted?: boolean
  current?: number
  /** 后端单页上限 500。 */
  size?: number
}

/** G3：按资源类型分页读资产摘要（详情走 getAsset）。 */
export function listAssets(params: ListAssetsParams): Promise<OntologyResult<PageVO<AssetSummaryVO>>> {
  return plainRequest<PageVO<AssetSummaryVO>>(`${PREFIX}/assets`, {
    query: {
      entityType: params.entityType,
      scope: params.scope,
      modelVersion: params.modelVersion,
      includeDeleted: params.includeDeleted,
      current: params.current,
      size: params.size,
    },
  })
}

/** G3：单资产详情（payload + relations）。deleted → 410；不在清单 → 404。 */
export function getAsset(assetId: string, modelVersion?: number): Promise<OntologyResult<AssetDetailVO>> {
  return plainRequest<AssetDetailVO>(`${PREFIX}/assets`, {
    query: { assetId, modelVersion },
  })
}

// ── 统一检索（2026-11-27 检索 P0；方案 §6.1）────────────────────────
//
// 「召回 + 证据」专用：只回摘要/打分/缺口，读全仍走 /assets?assetId。
// 检索层做权限 fail-close、硬过滤与五态判定；调用方必须按 status 处理：
// RESOLVED / AMBIGUOUS（不得自选）/ PARTIAL（转述 gaps）/ UNMAPPED / NOT_FOUND。

export type RetrievalKind = "table" | "field" | "metric" | "term" | "scene" | "cleaning" | "task" | string

export type RetrievalItemVO = {
  kind: RetrievalKind
  assetId: string
  /** 人类可读名；后端约定不得回 assetId 充数，缺失时按 assetId 末段降级。 */
  displayName?: string | null
  score: number
  /** name / alias / code / definition / comment / rule / relation / id */
  matchedBy?: string | null
  state?: string | null
  deprecated?: boolean
  source?: string | null
  gaps?: string[] | null
  evidence?: {
    field?: string | null
    snippet?: string | null
    path?: string[] | null
  } | null
}

export type RetrievalTriedVO = { layer: string; hits: number; reason?: string | null }

export type RetrievalAppliedFiltersVO = {
  env?: string | null
  layers?: string[] | null
  domains?: string[] | null
  datasources?: string[] | null
  state?: string[] | null
}

export type RetrievalSearchVO = {
  /** RESOLVED | AMBIGUOUS | PARTIAL | UNMAPPED | NOT_FOUND */
  status: string
  items: RetrievalItemVO[]
  candidates?: RetrievalItemVO[] | null
  relaxed?: string[] | null
  tried?: RetrievalTriedVO[] | null
  gaps?: string[] | null
  next?: string[] | null
  truncated: boolean
  scanCapped: boolean
  modelVersion?: number | null
  indexVersion?: number | null
  /** 索引落后于当前模型版本（结果可能不是最新发布版）。 */
  stale: boolean
  permissionFiltered?: boolean
  backend?: string | null
  mode?: string | null
  appliedFilters?: RetrievalAppliedFiltersVO | null
}

export type RetrievalSearchParams = {
  /** 自然语言/业务短语；与 keywords 同时给时 keywords 优先。 */
  query?: string
  keywords?: string[]
  /** 缺省 [table, metric]。 */
  kinds?: RetrievalKind[]
  filters?: {
    env?: string
    layers?: string[]
    domains?: string[]
    datasources?: string[]
    /** 只能等于当前模型版本（P0 不为历史版本建索引）。 */
    modelVersion?: number
    /** 缺省 [published]。 */
    state?: string[]
  }
  /** fast=L0–L2（缺省），deep=加 L3 关系一跳。 */
  mode?: "fast" | "deep"
  limit?: number
  explain?: boolean
  /** eventual（缺省）/ strict：strict 等待索引追平，追不上 503 INDEX_LAGGING。 */
  consistency?: "eventual" | "strict"
}

/** 统一检索：只回候选与证据，不读全。 */
export function searchResources(params: RetrievalSearchParams = {}): Promise<OntologyResult<RetrievalSearchVO>> {
  return plainRequest<RetrievalSearchVO>(`${PREFIX}/retrieval/search`, {
    method: "POST",
    body: {
      ...(params.query ? { query: params.query } : {}),
      ...(params.keywords?.length ? { keywords: params.keywords } : {}),
      ...(params.kinds?.length ? { kinds: params.kinds } : {}),
      ...(params.filters ? { filters: params.filters } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
      ...(params.explain !== undefined ? { explain: params.explain } : {}),
      ...(params.consistency ? { consistency: params.consistency } : {}),
    },
  })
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
  return plainRequest<PageVO<BusinessDomainVO>>(`${PREFIX}/business-domains`, {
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
  return plainRequest<PageVO<BusinessProcessVO>>(`${PREFIX}/business-processes`, {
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
  return plainRequest<PageVO<BusinessTermSummaryVO>>(`${PREFIX}/business-terms`, {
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
  return plainRequest<RequirementVO>(`${PREFIX}/requirements`, {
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
  return plainRequest<RequirementVO>(`${PREFIX}/requirements/${encodeURIComponent(String(id))}`)
}

/** 生成产物清单（三类 proposal approval 的定位信息，可在平台签核页追踪）。 */
export function listRequirementArtifacts(id: number): Promise<OntologyResult<RequirementArtifactVO[]>> {
  return plainRequest<RequirementArtifactVO[]>(`${PREFIX}/requirements/${encodeURIComponent(String(id))}/artifacts`)
}
