/**
 * 公共后端库：五个智能体唯一的查询/推理入口。
 *
 * 底层复用 agents/shared/lib（http / ontology / dataset），
 * 本文件补充 telemetry 读面与发布版钉定、LLM 脱敏。
 */
import {
  apiHost,
  authToken,
  getRequestBackendScope,
  hasApiAccess,
  httpRequestScope,
  requestJson,
  type QueryValue,
  type RequestBackendScope,
} from "./http"
import {
  getPublishCurrent,
  isPublishVersionUnavailableError,
  publishVersionUnavailableResult,
  type OntologyResult,
} from "./ontology"

export { apiHost, authToken, hasApiAccess, httpRequestScope, requestJson, runWithBackendScope } from "./http"
export type { RequestBackendScope } from "./http"
export * from "./ontology"
export * from "./dataset"

export interface BackendContextOptions {
  /** 旧参数名，继续兼容；与 host 同时传入时以 host 为准。 */
  apiHost?: string
  /** 显式后端地址；未传时沿用 apiHost、当前作用域或进程环境。 */
  host?: string
  authToken?: string
  projectKey?: string
  publishVersion?: number
  /**
   * 是否把显式 host/authToken 写入 process.env，默认 true（旧 opencode 行为）。
   * DSH 多会话传 false，并通过 httpRequestScope 隔离每次工具调用。
   */
  writeProcessEnv?: boolean
}

/**
 * 一次 run 的后端上下文。
 *
 * - 默认把地址/凭据写入进程环境，保持旧 opencode 行为；
 * - writeProcessEnv:false 不修改进程环境，显式配置只在本上下文解析发布版时使用；
 * - publishVersion 首次解析后钉定，后续所有查询复用之；
 * - sanitize 移除版本号、令牌、连接串，供提示词与工具返回使用。
 */
export class BackendContext {
  readonly projectKey?: string
  private pinned?: number
  private resolutionFailure?: Exclude<OntologyResult<never>, { status: "ok" }>
  private readonly requestScope?: RequestBackendScope

  constructor(options: BackendContextOptions = {}) {
    const host = (options.host?.trim() || options.apiHost?.trim())?.replace(/\/+$/, "")
    const token = options.authToken?.trim() || undefined

    if (options.writeProcessEnv !== false) {
      if (host) process.env.DATAFORGE_API_HOST = host
      if (token) process.env.DATAFORGE_AUTH_TOKEN = token
    } else {
      const parent = getRequestBackendScope()
      this.requestScope = {
        ...parent,
        // DSH 作用域是完整凭据边界：没有显式 host/token 时不能借用另一会话的 env。
        apiHost: host || parent?.apiHost || "",
        authToken: token ?? parent?.authToken,
      }
    }

    this.projectKey = options.projectKey
    this.pinned = options.publishVersion
  }

  get publishVersion(): number | undefined {
    return this.pinned
  }

  pinPublishVersion(version: number): void {
    this.pinned = version
  }

  lastPublishResolutionFailure(): Exclude<OntologyResult<never>, { status: "ok" }> | undefined {
    return this.resolutionFailure
  }

  async ensurePublishVersion(): Promise<number | undefined> {
    if (this.pinned !== undefined) return this.pinned
    const resolve = async (): Promise<number | undefined> => {
      this.resolutionFailure = undefined
      if (!hasApiAccess()) {
        this.resolutionFailure = {
          status: "unavailable",
          code: "E_UNAVAILABLE",
          message: "未注入 DATAFORGE_API_HOST，当前会话无法读取已发布资产",
          retryable: true,
        }
        return undefined
      }
      const result = await getPublishCurrent()
      if (result.status === "ok") {
        if (!result.data) return undefined
        const version = Number(result.data.publishVersion)
        if (Number.isFinite(version) && version > 0) {
          this.pinned = version
          return version
        }
        this.resolutionFailure = {
          status: "unavailable",
          code: "E_PUBLISH_CURRENT_INVALID",
          message: "当前发布版响应缺少有效版本",
          retryable: true,
        }
        return undefined
      }
      // current 的 404 是“尚未发布”，不是某个固定版本失效，也不是传输故障。
      if (result.status === "not_found") {
        return undefined
      }
      this.resolutionFailure = isPublishVersionUnavailableError(result)
        ? publishVersionUnavailableResult(result)
        : result
      return undefined
    }
    return this.requestScope ? httpRequestScope(this.requestScope, resolve) : resolve()
  }

  sanitize(value: unknown): unknown {
    return sanitizeForLlm(value)
  }
}

const SECRET_KEYS = new Set([
  "publishVersion",
  "publicVersion",
  "currentPublishVersion",
  "stateRevision",
  "baselineVersion",
  "instanceVersion",
  "semanticViewVersion",
])

const SENSITIVE_KEY = /(?:(?:^|[_-])(?:token|secret|password|passwd|authorization|credential|credentials|api[_-]?key|access[_-]?key|private[_-]?key|connection[_-]?string|jdbc[_-]?url)(?:$|[_-])|(?:token|secret|password|passwd|authorization|credential|credentials|apikey|accesskey|privatekey|connectionstring|jdbcurl)$)/i

function redactSecretsInText(input: string): string {
  return input
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ***")
    .replace(/\b([a-z][a-z0-9+.-]*(?::[a-z0-9+.-]+)?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/\b(?:jdbc:(?:[a-z0-9]+:)?\/\/|mongodb(?:\+srv)?:\/\/|mysql:\/\/|postgres(?:ql)?:\/\/|redis:\/\/|amqp:\/\/)[^\s"'\\]+/gi, "[connection-redacted]")
    .replace(/\b((?:access[_-]?token|refresh[_-]?token|password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*)([^\s,;"'}]+)/gi, "$1***")
    .replace(/(\/(?:publish\/versions|releases)\/)\d+/gi, "$1[redacted]")
    .replace(/\bpublish-\d+\b/gi, "publish-[redacted]")
    .replace(/\b(?:publishVersion|publicVersion|currentPublishVersion|stateRevision|baselineVersion|instanceVersion)\s*[=:：]\s*v?\d+(?:\.\d+)*/gi, "[internal-version-redacted]")
    .replace(/\bpublish(?:\s+version)?\s*#?\s*v?\d+(?:\.\d+)*\b/gi, "[internal-version-redacted]")
    .replace(/((?:发布版|发布版本|固定发布版本|当前发布版)(?:号)?\s*[:：#=]?\s*)v?\d+(?:\.\d+)*/g, "$1[redacted]")
}

/** 递归移除版本号与凭据；字符串里的 token/连接串样式也做替换。 */
export function sanitizeForLlm(value: unknown, key?: string): unknown {
  if (key && SENSITIVE_KEY.test(key)) return "[redacted]"
  if (typeof value === "string") return redactSecretsInText(value)
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForLlm(item))
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEYS.has(key)) continue
      out[key] = sanitizeForLlm(item, key)
    }
    return out
  }
  return value
}

// ── telemetry 读面（任务诊断的公共入口）──────────────────────────────

export type TelemetryQueryBody = Record<string, unknown>

export function telemetryQuery<T>(
  resource: "logs" | "metrics" | "metadata" | "exceptions" | "instances" | "task-definition" | "lineage",
  body: TelemetryQueryBody,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const path =
    resource === "instances"
      ? "/api/telemetry/v1/schedule/instances/query"
      : resource === "task-definition"
        ? "/api/telemetry/v1/schedule/task-definition/query"
        : `/api/telemetry/v1/${resource}/query`
  return requestJson<T>(path, {
    method: "POST",
    body,
    timeoutMs: options.timeoutMs ?? 20_000,
  })
}

export function telemetryGet<T>(
  resource: "targets" | "config",
  query: Record<string, QueryValue>,
): Promise<T> {
  const path = resource === "targets" ? "/api/telemetry/v1/metadata/query" : "/api/telemetry/v1/metadata/query"
  return requestJson<T>(path, { query })
}
