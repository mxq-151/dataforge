import { AsyncLocalStorage } from "node:async_hooks"

/**
 * 跨 kit 的唯一 HTTP 出口（L0 基础原语）。
 *
 * 约束：
 * - 只允许访问 `/api/**`；不直连任何集群；
 * - 凭据优先从当前请求作用域读取，再回退进程环境，永不写日志、永不回显；
 * - 统一超时；超时不重试（幂等 GET 是否重试由调用方决定）；
 * - 服务端成功信封固定为 `{ code: 200, message|msg, data }`；
 * - 失败抛出 HttpError，并用 `kind` 给出与领域无关的分类：
 *   unauthenticated（401）/ forbidden（403）/ not_found / conflict / bad_request / unavailable。
 *   `auth` 保留为「认证类失败」的兼容聚合值，不再由分类函数产出；
 *   各 kit 判断 auth 语义时应使用 `isAuthFailure`，而不是与 `"auth"` 做等值比较。
 *   各 kit 再把 kind 映射成自己的错误码，不在此处硬编码 D/A/E/W 段。
 */
export const SUCCESS_CODE = 200

export type HttpFailureKind =
  | "unauthenticated"
  | "forbidden"
  /** 兼容值：仅用于历史落盘数据或外部调用方，表示「未区分 401/403 的认证类失败」。 */
  | "auth"
  | "not_found"
  | "conflict"
  | "bad_request"
  | "unavailable"

export type HttpErrorDetail = {
  status?: number
  businessCode?: number
  [key: string]: unknown
}

export class HttpError extends Error {
  readonly kind: HttpFailureKind
  readonly status?: number
  readonly businessCode?: number
  readonly detail?: unknown

  constructor(kind: HttpFailureKind, message: string, detail?: HttpErrorDetail) {
    super(message)
    this.name = "HttpError"
    this.kind = kind
    this.status = detail?.status
    this.businessCode = detail?.businessCode
    this.detail = detail
  }
}

/** 业务 code 优先于 HTTP status；服务端业务错误可能仍是 HTTP 200。 */
export function classifyHttpFailure(status?: number, businessCode?: number): HttpFailureKind {
  if (status === 401 || businessCode === 401) return "unauthenticated"
  if (status === 403 || businessCode === 403) return "forbidden"
  if (status === 404 || businessCode === 404) return "not_found"
  if (status === 409 || businessCode === 409) return "conflict"
  if (status === 400 || businessCode === 400) return "bad_request"
  return "unavailable"
}

/**
 * auth 语义的兼容判断：401（unauthenticated）、403（forbidden）与历史值 auth 都算认证类失败。
 * 既有按 `kind === "auth"` 分支的调用方应改用本函数，才能同时覆盖新分类。
 */
export function isAuthFailure(kind: HttpFailureKind): boolean {
  return kind === "auth" || kind === "unauthenticated" || kind === "forbidden"
}

export function httpError(kind: HttpFailureKind, message: string, detail?: HttpErrorDetail): HttpError {
  return new HttpError(kind, message, detail)
}

/**
 * 单次工具调用的后端隔离信息。
 *
 * 只有 apiHost/authToken 参与 HTTP；userKey/hostKey/projectRoot 是后续缓存
 * 隔离可用的身份维度，当前传输层不读取。未传时仍可只使用 host/token。
 */
export interface RequestBackendScope {
  apiHost: string
  authToken?: string
  userKey?: string
  hostKey?: string
  projectRoot?: string
}

const requestBackendScope = new AsyncLocalStorage<RequestBackendScope>()

/**
 * 在当前异步调用链中绑定后端凭据。Promise、setTimeout 与 fetch 都会继承，
 * 但同一进程内的其他并发调用链不会看到该作用域。
 *
 * 当前作用域优先于进程环境；authToken 缺省时回退 env，显式空 token 表示
 * 匿名请求。没有作用域时完全保持原有 env 行为。
 */
export function httpRequestScope<T>(scope: RequestBackendScope, run: () => T): T {
  return requestBackendScope.run(scope, run)
}

/** 与 httpRequestScope 等价的显式命名，方便调用方按语义选择。 */
export const runWithBackendScope = httpRequestScope

/** 读取当前异步调用链的作用域；主要供 BackendContext 合并嵌套上下文。 */
export function getRequestBackendScope(): RequestBackendScope | undefined {
  return requestBackendScope.getStore()
}

function currentApiHostRaw(): string {
  const scope = requestBackendScope.getStore()
  const raw = scope?.apiHost ?? process.env.DATAFORGE_API_HOST ?? ""
  return raw.trim()
}

/** 服务端地址；未注入时直接失败，不做任何默认端口猜测。 */
export function apiHost(): string {
  const raw = currentApiHostRaw()
  if (!raw) throw httpError("unavailable", "未注入 DATAFORGE_API_HOST，无法访问 dataforge-server")
  return raw.replace(/\/+$/, "")
}

export function authToken(): string | null {
  const scope = requestBackendScope.getStore()
  // 作用域存在时是完整凭据边界：未提供 token 即匿名，绝不回退其他会话/全局 token。
  const raw = (scope ? scope.authToken ?? "" : process.env.DATAFORGE_AUTH_TOKEN ?? "").trim()
  return raw ? raw : null
}

export function hasApiAccess(): boolean {
  return Boolean(currentApiHostRaw())
}

export type QueryValue = string | number | boolean | undefined | null

export function buildQuery(params?: Record<string, QueryValue | QueryValue[]>): string {
  if (!params) return ""
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null || item === "") continue
        search.append(key, String(item))
      }
    } else {
      search.append(key, String(value))
    }
  }
  const text = search.toString()
  return text ? `?${text}` : ""
}

export type RequestOptions = {
  method?: "GET" | "POST"
  query?: Record<string, QueryValue | QueryValue[]>
  body?: unknown
  timeoutMs?: number
}

type Envelope<T> = { code?: number; message?: string; msg?: string; data?: T }

/**
 * 发起请求并解包 `data`。失败一律抛 HttpError。
 * 签名固定为 `(path, options)`，避免「只传 {} 就静默打到错误地址」。
 */
export async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", query, body, timeoutMs = 8_000 } = options
  if (typeof path !== "string" || !path.startsWith("/api/")) {
    throw httpError("bad_request", `拒绝访问非 /api 路径：${String(path)}`)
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
    throw httpError("unavailable", `${reason}：${method} ${path}`, { cause: String(error) })
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text().catch(() => "")
  let parsed: Envelope<T> | null = null
  try {
    parsed = text ? (JSON.parse(text) as Envelope<T>) : null
  } catch {
    parsed = null
  }

  if (!response.ok) {
    const message = parsed?.message || parsed?.msg || `HTTP ${response.status}`
    const kind = classifyHttpFailure(response.status, parsed?.code)
    throw httpError(kind, `${method} ${path} 失败：${message}`, {
      status: response.status,
      businessCode: parsed?.code,
    })
  }

  if (!parsed || typeof parsed !== "object") {
    throw httpError("unavailable", `${method} ${path} 响应不是 JSON 信封`, { status: response.status })
  }

  if (parsed.code !== undefined && parsed.code !== SUCCESS_CODE) {
    const kind = classifyHttpFailure(response.status, parsed.code)
    throw httpError(kind, `${method} ${path} 业务失败：${parsed.message || parsed.msg || parsed.code}`, {
      status: response.status,
      businessCode: parsed.code,
    })
  }

  return parsed.data as T
}

// ── 工具返回信封（所有工具共用）────────────────────────────────────────
export const TOOL_RETURN_BYTES = 8 * 1024

export type ToolResultOptions = {
  /** 按工具覆盖收窄上限；默认 8KB。 */
  maxBytes?: number
  /** 收窄时优先保留的字段（如 issues/summary）；缺省用 COMMON_PRIORITY_KEYS。 */
  priority?: string[]
}

/**
 * 截断兜底时必须尽力保留的字段：模型下一步动作取决于 issues/expected/gaps 这类
 * 「可行动的错误信息」。实测教训（req-20261203-123655）：req-align 返回体超限被
 * 收窄成纯计数摘要，issues 全部丢失，模型只能去读套件源码反推 schema。
 * 逐字段 shrinkStrings 后仍放不下才退到纯 note。
 */
export const COMMON_PRIORITY_KEYS = [
  "ok",
  "code",
  "message",
  "summary",
  "issues",
  "gaps",
  "blockers",
  "errors",
  "warnings",
  "expected",
  "requirements",
  "hint",
  "next",
  "evidencePath",
  "specHash",
  "specVersion",
] as const

function shrinkStrings(value: unknown): unknown {
  if (typeof value === "string") return value.length > 200 ? `${value.slice(0, 200)}…` : value
  if (Array.isArray(value)) return value.slice(0, 5).map(shrinkStrings)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = shrinkStrings(item)
    return out
  }
  return value
}

/**
 * 截断保留版收缩：字符串截到 160 字符，数组按 maxItems 逐级递减——
 * issues 每条都很短，数十条也能装进几 KB；普通大字段（items 明细）整体丢弃。
 */
function shrinkForPriority(value: unknown, maxItems: number, depth = 0): unknown {
  if (typeof value === "string") return value.length > 160 ? `${value.slice(0, 160)}…` : value
  if (Array.isArray(value)) {
    if (depth >= 3) return `[${value.length} 项]`
    return value.slice(0, maxItems).map((item) => shrinkForPriority(item, maxItems, depth + 1))
  }
  if (value && typeof value === "object") {
    if (depth >= 4) return "{…}"
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = shrinkForPriority(item, maxItems, depth + 1)
    return out
  }
  return value
}

function serialize(payload: unknown, options: ToolResultOptions = {}): string {
  const maxBytes = Math.max(1024, Math.trunc(options.maxBytes ?? TOOL_RETURN_BYTES))
  const source = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {}
  const text = JSON.stringify(payload)
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const shrunk = JSON.stringify({ ...(shrinkStrings(payload) as Record<string, unknown>), truncated: true })
  if (Buffer.byteLength(shrunk, "utf8") <= maxBytes) return shrunk

  // 优先字段保留版：只装 ok + priority 命中的字段，普通大数组（items 明细）丢弃。
  // 数组上限逐级递减（40→20→10→5）：issues 多到连收窄版都装不下时，宁可少留几条，
  // 也不能像旧实现那样整块丢掉——模型没有 issues 就会去读套件源码反推契约。
  const priorityKeys = [...(options.priority ?? []), ...COMMON_PRIORITY_KEYS]
  for (const maxItems of [40, 20, 10, 5]) {
    const kept: Record<string, unknown> = { ok: source.ok ?? false }
    const dropped: string[] = []
    for (const [key, value] of Object.entries(source)) {
      if (key === "ok" || key === "truncated") continue
      if (priorityKeys.includes(key)) {
        kept[key] = shrinkForPriority(value, maxItems)
      } else {
        dropped.push(key)
      }
    }
    const compact = JSON.stringify({
      ...kept,
      truncated: true,
      droppedKeys: dropped.slice(0, 12),
      note: `返回体超过 ${maxBytes} 字节，已收窄；保留 issues/summary 等关键字段，明细请缩小参数范围或读取落盘文件（droppedKeys 列出被省略的字段）。`,
    })
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) return compact
  }
  return JSON.stringify({
    ok: source.ok ?? false,
    truncated: true,
    note: `返回体超过 ${maxBytes} 字节，已收窄；请缩小参数范围或读取落盘文件。`,
  })
}

/** 允许调用方自带 `ok`（例如 partial 仍算成功但需要标记），只做收窄。 */
export function toolResult(payload: Record<string, unknown>, options?: ToolResultOptions): string {
  return serialize(payload, options)
}

/** 统一成功信封：`{ok:true, ...data}`。可选 `requirements` 放在 data 中。 */
export function toolOk(data: Record<string, unknown>, options?: ToolResultOptions): string {
  return serialize({ ok: true, ...data }, options)
}

/** 统一失败信封：`{ok:false, code, message, ...extra}`；`expected`/`requirements` 走 extra。 */
export function toolFail(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
  options?: ToolResultOptions,
): string {
  return serialize({ ok: false, code, message, ...(extra ?? {}) }, options)
}

export function toolError(error: unknown, options?: ToolResultOptions): string {
  if (error instanceof HttpError) {
    return toolFail(error.kind.toUpperCase(), error.message, { detail: error.detail }, options)
  }
  return toolFail("API_UNAVAILABLE", error instanceof Error ? error.message : String(error), undefined, options)
}
