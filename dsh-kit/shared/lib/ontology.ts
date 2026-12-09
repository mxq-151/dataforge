/**
 * 本体客户端（四套 agentkit 共用）。
 *
 * 后端资产读面已整体切到 `/api/ontology/v2`：
 * - v2：`/releases/assets`（清单/详情，业务域/术语/流程列表也走这里）、`/releases/current`（当前发布版）、
 *   `/search/resources`、`/releases/**`、`/business/**`、`/releases/schema/latest`、
 *   `/graph/sparql`、`/graph/validation`、`/requirements/records/**`、`/requirements/proposals/**`；
 *   本文件不再调用 v1。
 * v1 的 dataset-snapshots / state-revisions 已下线，本文件不再暴露这些读函数。
 * 写侧：需求记录按 open/draft/validation/removal-impact/publish/proposals-submit 新流程提交；
 * 不提供审批、拒绝或 apply 入口。
 *
 * 信封约定（2026-12-02 统一）：
 * - 所有 v2 接口统一返回 `{ code, message, data, meta? }`，成功 code=200；
 * - `meta` 承载发布版、告警等请求级信息，为空时不序列化；
 * - 不再有内层 `{ outcome, retryable, data, error, meta }` 信封。
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { apiHost, authToken, buildQuery, getRequestBackendScope, hasApiAccess, type QueryValue } from "./http"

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

export const PUBLISH_VERSION_NOT_FOUND_CODE = "E_PUBLISH_VERSION_NOT_FOUND"
export const PUBLISH_VERSION_MISSING_CODE = "E_PUBLISH_VERSION_MISSING"
export const PUBLISH_VERSION_UNAVAILABLE_MESSAGE =
  "固定发布版本已不可用；服务端仅保留最近 10 个发布版本。请恢复可用版本，或新建任务并重新固定发布版。"
export const PUBLISH_VERSION_MISSING_MESSAGE =
  "当前 run 尚未钉定可用发布版；请先发布本体，或新建任务并重新固定发布版。"

const VERSION_UNAVAILABLE_CODES = new Set([
  PUBLISH_VERSION_NOT_FOUND_CODE,
  "E_PUBLISH_VERSION_UNAVAILABLE",
  "E_PUBLISH_VERSION_EXPIRED",
  "E_STATE_REVISION_NOT_FOUND",
])

/** 只识别明确指向“发布版本本身”的错误，避免把单个资产不存在误判为版本失效。 */
export function isPublishVersionUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const record = error as Record<string, unknown>
  const raw = record.raw && typeof record.raw === "object" ? record.raw as Record<string, unknown> : {}
  const code = String(record.code ?? raw.code ?? "")
  if (VERSION_UNAVAILABLE_CODES.has(code)) return true
  const summary = String(record.message ?? "")
  if (record.status === "not_found" && /\/publish\/versions\/[^/\s]+/.test(summary)) return true
  const message = [record.message, record.msg, raw.message, raw.msg, raw.error]
    .flatMap(value => value && typeof value === "object" ? [
      (value as Record<string, unknown>).code,
      (value as Record<string, unknown>).message,
    ] : [value])
    .filter(value => typeof value === "string")
    .join("\n")
  if (/(?:E_PUBLISH_VERSION_(?:NOT_FOUND|UNAVAILABLE|EXPIRED)|E_STATE_REVISION_NOT_FOUND)/i.test(message)) return true
  return /(?:发布(?:版|版本)(?:号)?\s*(?:[:：#=]?\s*v?\d+(?:\.\d+)*\s*)?(?:已)?(?:不存在|不可用|已失效|已过期|未保留|已清理|被删除)|publish(?:ed)?[\s_-]*version\s*(?:[:：#=]?\s*v?\d+(?:\.\d+)*\s*)?(?:was\s+)?(?:not\s+found|unavailable|expired|removed|not\s+retained)|state\s*revision\s*(?:[:：#=]?\s*\d+\s*)?(?:was\s+)?(?:not\s+found|unavailable))/i.test(message)
    || /(?:not\s+found|unavailable|expired|retained)[\s\S]{0,80}publish(?:ed)?[\s_-]*versions?/i.test(message)
}

export function publishVersionUnavailableResult<T>(
  result: Exclude<OntologyResult<T>, { status: "ok" }>,
): Exclude<OntologyResult<T>, { status: "ok" }> {
  return {
    ...result,
    status: result.status === "unauthenticated" || result.status === "forbidden" ? result.status : "not_found",
    code: PUBLISH_VERSION_NOT_FOUND_CODE,
    message: PUBLISH_VERSION_UNAVAILABLE_MESSAGE,
    retryable: false,
    // 原始响应可能含版本号；统一错误不再把它带回模型/事件出口。
    meta: undefined,
    raw: undefined,
  }
}

export function missingPublishVersionResult<T = never>(): Exclude<OntologyResult<T>, { status: "ok" }> {
  return {
    status: "not_found",
    code: PUBLISH_VERSION_MISSING_CODE,
    message: PUBLISH_VERSION_MISSING_MESSAGE,
    retryable: false,
  }
}

export type PublishVersionPinPolicy = {
  version?: number
  /** 首次解析 current 失败时保留底层原因；已确定无版本时为 undefined。 */
  resolutionError?: Exclude<OntologyResult<never>, { status: "ok" }>
}

const publishVersionPinStorage = new AsyncLocalStorage<PublishVersionPinPolicy>()

/** DSH 工具作用域：已钉定时强制所有版本读面复用，缺钉定时禁止省略版本回落到 current。 */
export function withPublishVersionPin<T>(policy: PublishVersionPinPolicy, run: () => T): T {
  return publishVersionPinStorage.run(policy, run)
}

export function activePublishVersionPin(): PublishVersionPinPolicy | undefined {
  return publishVersionPinStorage.getStore()
}

function versionedReadKind(path: string): "assets" | "search" | "infer" | "graph" | null {
  if (path === `${V2_RELEASES}/assets`) return "assets"
  if (path === `${V2}/search/resources`) return "search"
  if (path === `${V2}/reasoning/inferences`) return "infer"
  if (path === `${V2}/graph/sparql`) return "graph"
  return null
}

function enforcePublishVersionPin(
  path: string,
  options: RequestOptions,
): { options: RequestOptions; error?: Exclude<OntologyResult<never>, { status: "ok" }> } {
  const kind = versionedReadKind(path)
  const policy = publishVersionPinStorage.getStore()
  if (!kind || !policy) return { options }
  if (!policy.version || policy.version <= 0) {
    return { options, error: policy.resolutionError ?? missingPublishVersionResult() }
  }
  if (kind === "assets") {
    return {
      options: {
        ...options,
        query: { ...(options.query ?? {}), publishVersion: policy.version },
      },
    }
  }
  const body = options.body && typeof options.body === "object" && !Array.isArray(options.body)
    ? { ...(options.body as Record<string, unknown>), publishVersion: policy.version }
    : { publishVersion: policy.version }
  return { options: { ...options, body } }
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

const V2 = "/ontology/v2"
const V2_RELEASES = `${V2}/releases`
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
  const pinned = enforcePublishVersionPin(path, options)
  if (pinned.error) return pinned.error
  const sent = await transport(path, pinned.options)
  if (!sent.ok) {
    return isPublishVersionUnavailableError(sent.result) ? publishVersionUnavailableResult(sent.result) : sent.result
  }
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
      const failure: Exclude<OntologyResult<T>, { status: "ok" }> = {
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
      return isPublishVersionUnavailableError(failure) ? publishVersionUnavailableResult(failure) : failure
    }
    return { status: "ok", data: (raw ?? null) as T, meta: outer.meta, raw: outer }
  }
  const status = statusOfHttp(outer.code)
  const failure: Exclude<OntologyResult<T>, { status: "ok" }> = {
    status,
    code: `E_BUSINESS_${outer.code}`,
    message: `${options.method ?? "GET"} ${path} 业务失败：${outer.message || outer.msg || outer.code}`,
    retryable: status === "unavailable" || outer.code >= 500,
    raw: outer,
  }
  return isPublishVersionUnavailableError(failure) ? publishVersionUnavailableResult(failure) : failure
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
  return ontologyRequest<SparqlResultVO>(`${V2}/graph/sparql`, {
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

/**
 * 建议性校验（不写库、不阻断）：校验已发布图谱/实例数据。
 *
 * - 输入是 releaseVersion + entityIds/entityTypes/domainCode，作用于已物化的图；
 * - 不是建模草稿 ModelSpec 校验，不能检查未发布的实体/属性/关系或 sourceFieldId；
 * - 建模草稿校验见 validateModelingRevision（/modeling/revisions/validate）。
 */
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
  return ontologyRequest<GraphValidationVO>(`${V2}/graph/validation`, { method: "POST", body })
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

// ── 2026-11-26 模型改版读面（G1/G2/G3/G5/G6）与需求记录写面 ──────────
//
// 生成管线（snapshots/generations）已下线：读面改为「生命周期清单」口径——
// G1 /releases/current 钉 publishVersion，G3 /releases/assets 按类型读发布版（库表也走 SourceEntity，
// 字段通过 relations.hasField 逐资产读），G2 业务域/业务过程/术语走关系表糖接口。这些端点与其余
// ontology 接口一致，统一返回 Result<T>（meta 可选）。
// 需求写面使用 records + proposals 新契约：agent 推送五段式条目并提交 proposed 项，
// 签核与物化由用户在平台完成，agent 不代为审批。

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
  /** true=抓取该类型全部记录（不受 size 上限约束，用于按需检索后接受全部结果）。 */
  all?: boolean
}

/**
 * 已发布资产读面：后端只保留 `/releases/assets`（offset/limit 分页，行内自带 payload）。
 * 旧 `/assets` 已下线；这里同时兼容测试里的 `records` 旧形态。
 */
const V2_RELEASE_ASSETS = `${V2_RELEASES}/assets`
const PUBLISH_ASSET_LIMIT = 100

type PublishedAssetsPageData = PageVO<AssetSummaryVO> & {
  publishVersion?: number
  entityType?: string
  assets?: AssetSummaryVO[]
}

const ASSET_TYPE_BY_PREFIX: Record<string, string> = {
  "table:": "SourceEntity",
  "field:": "SourceField",
  "metric:": "Metric",
  "dimension:": "Dimension",
  "bdomain:": "BusinessDomain",
  "term:": "BusinessTerm",
  "process:": "BusinessProcess",
  "bentity:": "BusinessEntity",
  "brelation:": "BusinessRelation",
  "cleaning:": "CleaningRule",
  "cleaningVersion:": "CleaningVersion",
  "quality:": "QualityRule",
}

function publishedRowsOf(data: PublishedAssetsPageData): AssetSummaryVO[] {
  return data.assets ?? data.records ?? []
}

function entityTypeOfAsset(assetId: string): string | null {
  const index = assetId.indexOf(":")
  if (index < 0) return null
  return ASSET_TYPE_BY_PREFIX[assetId.slice(0, index + 1)] ?? null
}

function rowToDetail(row: AssetSummaryVO): AssetDetailVO {
  return {
    assetId: row.assetId,
    entityType: row.entityType,
    assetVersion: row.assetVersion,
    state: row.state ?? "published",
    contentHash: row.contentHash ?? null,
    publishVersion: row.publishVersion ?? null,
    payload: row.payload ?? null,
    relations: null,
    fields: null,
  }
}

/** 按资源类型分页读发布版资产；size>100 时自动跨页合并，all=true 抓取全部。 */
export async function listAssets(params: ListAssetsParams): Promise<OntologyResult<PageVO<AssetSummaryVO>>> {
  const requestedSize = params.all ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(params.size ?? 20, 500))
  const current = Math.max(params.current ?? 1, 1)
  const initialOffset = (current - 1) * (params.all ? 0 : requestedSize)
  let cursor = initialOffset
  const records: AssetSummaryVO[] = []
  let total = 0
  while (records.length < requestedSize) {
    const limit = Math.min(PUBLISH_ASSET_LIMIT, requestedSize - records.length)
    const result = await ontologyRequest<PublishedAssetsPageData>(V2_RELEASE_ASSETS, {
      query: {
        entityType: params.entityType,
        scope: params.scope,
        publishVersion: params.publishVersion,
        offset: cursor,
        limit,
        includePayload: params.includePayload,
      },
    })
    if (result.status !== "ok") return result
    const page = publishedRowsOf(result.data)
    total = Number(result.data.total ?? page.length)
    const accepted = page.slice(0, limit)
    records.push(...accepted)
    cursor += page.length
    if (page.length === 0 || cursor >= total) break
  }
  const effectiveSize = params.all ? Math.max(total, records.length) : requestedSize
  return {
    status: "ok",
    data: {
      records,
      total,
      current,
      size: effectiveSize,
      pages: params.all ? 1 : Math.ceil(total / requestedSize),
    },
  }
}

/** 单资产详情：按 assetId 前缀推断类型，再在发布版清单中定位。 */
export async function getAsset(assetId: string, publishVersion?: number): Promise<OntologyResult<AssetDetailVO>> {
  const inferred = entityTypeOfAsset(assetId)
  const types = inferred ? [inferred] : [...new Set(Object.values(ASSET_TYPE_BY_PREFIX))]
  for (const entityType of types) {
    let offset = 0
    for (;;) {
      const result = await ontologyRequest<PublishedAssetsPageData & AssetDetailVO>(V2_RELEASE_ASSETS, {
        query: { entityType, assetId, publishVersion, offset, limit: PUBLISH_ASSET_LIMIT },
      })
      if (result.status !== "ok") return result
      const assets = result.data.assets
      // 兼容旧后端/测试直接返回详情对象的形态。
      if (!Array.isArray(assets)) return { status: "ok", data: result.data as AssetDetailVO }
      const hit = assets.find((row) => row.assetId === assetId)
      if (hit) return { status: "ok", data: rowToDetail(hit) }
      offset += assets.length
      if (assets.length === 0 || offset >= Number(result.data.total ?? 0)) break
    }
  }
  return {
    status: "not_found",
    code: "E_ASSET_NOT_FOUND",
    message: `发布版中不存在资产：${assetId}`,
    retryable: false,
  }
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
  return ontologyRequest<SearchResultVO>(`${V2}/search/resources`, {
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
  return ontologyRequest<ReasoningResultVO>(`${V2}/reasoning/inferences`, {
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
  /** `/releases/current` 返回的 stateRevision 兼容别名（与 publishVersion 同值）。 */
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

export function getPublishCurrent(): Promise<OntologyResult<PublishVersionVO>> {
  return resultRequest<PublishVersionVO>(`${V2_RELEASES}/current`)
}

export function listPublishVersions(limit = 10): Promise<OntologyResult<PublishVersionVO[]>> {
  return resultRequest<PublishVersionVO[]>(V2_RELEASES, { query: { limit } })
}

export function getPublishVersion(publishVersion: number): Promise<OntologyResult<PublishVersionVO>> {
  return resultRequest<PublishVersionVO>(`${V2_RELEASES}/${encodeURIComponent(String(publishVersion))}`)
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
  return ontologyRequest<SchemaReleaseVO>(`${V2_RELEASES}/schema/latest`)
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

// 业务读面同样走 /releases/assets：清单行已带 payload，按 assetId 定位后映射回原结构。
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
  let offset = 0
  for (;;) {
    const result = await ontologyRequest<PublishedAssetsPageData>(V2_RELEASE_ASSETS, {
      query: { entityType, publishVersion, offset, limit: PUBLISH_ASSET_LIMIT },
    })
    if (result.status !== "ok") return result
    const page = publishedRowsOf(result.data)
    records.push(...page)
    offset += page.length
    if (page.length === 0 || offset >= Number(result.data.total ?? records.length)) break
  }
  return { status: "ok", data: records }
}

/** 缓存键带后端身份与发布版，禁止跨 host/user/project/version 复用资产。 */
function businessCacheKey(assetId: string, publishVersion?: number): string {
  const scope = getRequestBackendScope()
  const identity = scope
    ? `${scope.hostKey ?? scope.apiHost}|${scope.userKey ?? ""}|${scope.projectRoot ?? ""}`
    : "env"
  return `${identity}:${publishVersion ?? "latest"}:${assetId}`
}

async function getBusinessAssetDetail(
  assetId: string,
  publishVersion?: number,
): Promise<OntologyResult<AssetDetailVO>> {
  const key = businessCacheKey(assetId, publishVersion)
  const cached = businessDetailCache.get(key)
  if (cached) return { status: "ok", data: cached }
  const entityType = entityTypeOfAsset(assetId)
  if (!entityType) {
    return {
      status: "not_found",
      code: "E_ASSET_NOT_FOUND",
      message: `无法从 assetId 推断资产类型：${assetId}`,
      retryable: false,
    }
  }
  const result = await ontologyRequest<PublishedAssetsPageData & AssetDetailVO>(V2_RELEASE_ASSETS, {
    query: { entityType, assetId, publishVersion, offset: 0, limit: PUBLISH_ASSET_LIMIT },
  })
  if (result.status !== "ok") return result
  const assets = result.data.assets
  const detail = Array.isArray(assets)
    ? (() => {
        const hit = assets.find((row) => row.assetId === assetId)
        return hit ? rowToDetail(hit) : undefined
      })()
    : (result.data as AssetDetailVO)
  if (!detail) {
    return {
      status: "not_found",
      code: "E_ASSET_NOT_FOUND",
      message: `发布版中不存在资产：${assetId}`,
      retryable: false,
    }
  }
  businessDetailCache.set(key, detail)
  return { status: "ok", data: detail }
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

// ── 需求记录与提案（新五段式格式；agent 只提交，不代为审批）──────────────

const REQUIREMENTS = `${V2}/requirements`
const REQUIREMENT_RECORDS = `${REQUIREMENTS}/records`
const REQUIREMENT_PROPOSALS = `${REQUIREMENTS}/proposals`

export type {
  RequirementItemCollection,
  RequirementRecord,
  RequirementRecordSaveResult,
  RequirementRecordPayload,
  RequirementValidation,
  RequirementIssue,
  RemovalImpact,
  RemovalCandidate,
  RequirementProposal,
} from "../../../theia-ext/src/common/requirement-submission/requirement-record-types"

import type {
  RequirementRecord,
  RequirementRecordSaveResult,
  RequirementRecordPayload,
  RequirementValidation,
  RemovalImpact,
  RequirementProposal,
} from "../../../theia-ext/src/common/requirement-submission/requirement-record-types"

/** filePath 是稳定身份，只放 body/query，不进入路径变量。 */
export function openRequirementRecord(
  input: RequirementRecordPayload,
): Promise<OntologyResult<RequirementRecordSaveResult>> {
  return ontologyRequest<RequirementRecordSaveResult>(`${REQUIREMENT_RECORDS}/open`, {
    method: "POST",
    body: input,
  })
}

export function saveRequirementDraft(
  input: RequirementRecordPayload,
): Promise<OntologyResult<RequirementRecordSaveResult>> {
  return ontologyRequest<RequirementRecordSaveResult>(`${REQUIREMENT_RECORDS}/drafts`, {
    method: "POST",
    body: input,
  })
}

export function validateRequirementRecord(filePath: string): Promise<OntologyResult<RequirementValidation>> {
  return ontologyRequest<RequirementValidation>(`${REQUIREMENT_RECORDS}/validation`, {
    method: "POST",
    body: { filePath },
  })
}

export function requirementRemovalImpact(filePath: string): Promise<OntologyResult<RemovalImpact>> {
  return ontologyRequest<RemovalImpact>(`${REQUIREMENT_RECORDS}/removal-impact`, {
    method: "POST",
    body: { filePath },
  })
}

export function publishRequirementRecord(input: {
  filePath: string
  expectedVersion?: number
  removalConfirmationToken?: string
}): Promise<OntologyResult<RequirementRecord>> {
  return ontologyRequest<RequirementRecord>(`${REQUIREMENT_RECORDS}/publish`, {
    method: "POST",
    body: input,
  })
}

export function submitRequirementProposals(
  filePath: string,
  reqVersion?: number,
): Promise<OntologyResult<RequirementProposal[]>> {
  return ontologyRequest<RequirementProposal[]>(`${REQUIREMENT_PROPOSALS}/submit`, {
    method: "POST",
    body: { filePath, ...(reqVersion === undefined ? {} : { reqVersion }) },
  })
}

export function getRequirementRecord(filePath: string): Promise<OntologyResult<RequirementRecord>> {
  return ontologyRequest<RequirementRecord>(`${REQUIREMENT_RECORDS}/detail`, {
    query: { filePath },
  })
}

export function listRequirementProposals(
  filePath: string,
  reqVersion?: number,
): Promise<OntologyResult<RequirementProposal[]>> {
  return ontologyRequest<RequirementProposal[]>(REQUIREMENT_PROPOSALS, {
    query: { filePath, reqVersion },
  })
}

// ── 建模修订读面（onto-agent）：草稿加载与服务端校验 ──────────────────
//
// 设计稿 §7.3 要求建模前能读取「已发布本体 + 当前草稿」，§4.5 要求
// 校验由服务端权威执行。下面两个接口是 onto-agent 的读面契约；
// 后端未实现时返回 404/not_implemented，调用方降级为本地确定性检查，
// 不把缺失接口伪装成校验通过。

export type ModelingValidationIssueVO = {
  code: string
  severity?: "error" | "warning" | string | null
  path?: string | null
  message: string
  entityCode?: string | null
  /** entities / attributes / relations；用于把问题路由回修复阶段。 */
  stage?: string | null
}

export type ModelingValidationVO = {
  ok: boolean
  issues?: ModelingValidationIssueVO[]
  summary?: { errors?: number; warnings?: number }
  modelHash?: string | null
}

export type ModelingDraftVO = {
  revisionId?: string | number | null
  modelHash?: string | null
  /** ModelSpec JSON；后端可能以对象或 JSON 字符串返回。 */
  model?: unknown
  /** 当前模型记录接口使用 ontologyJson/contentMd5/bmVersion。 */
  ontologyJson?: unknown
  contentMd5?: string | null
  bmVersion?: number | null
  updatedAt?: string | null
  publishVersion?: number | null
}

/** 按稳定 modelKey 读取当前建模记录；未提供 key 时不猜测项目默认模型。 */
export function getModelingDraft(modelKey?: string): Promise<OntologyResult<ModelingDraftVO>> {
  if (!modelKey) {
    return Promise.resolve({
      status: "bad_request",
      code: "E_MODEL_KEY_REQUIRED",
      message: "缺少 modelKey，无法读取当前建模记录",
      retryable: false,
    })
  }
  return ontologyRequest<ModelingDraftVO>(`${V2}/modeling/models/${encodeURIComponent(modelKey)}`)
}

/** 服务端权威校验 ModelSpec（不落库）；ok=false 是业务结论，不是传输失败。 */
export function validateModelingRevision(input: {
  model: unknown
  projectKey?: string
}): Promise<OntologyResult<ModelingValidationVO>> {
  return ontologyRequest<ModelingValidationVO>(`${V2}/modeling/revisions/validate`, {
    method: "POST",
    body: {
      ...(input.projectKey ? { projectKey: input.projectKey } : {}),
      model: input.model,
    },
  })
}
