/**
 * 公共后端库：五个智能体唯一的查询/推理入口。
 *
 * 底层复用 agents/shared/lib（http / ontology / dataset），
 * 本文件补充 telemetry 读面与发布版钉定、LLM 脱敏。
 */
import { apiHost, authToken, hasApiAccess, requestJson, type QueryValue } from "./http"
import { getPublishCurrent } from "./ontology"

export { apiHost, authToken, hasApiAccess, requestJson }
export * from "./ontology"
export * from "./dataset"

export interface BackendContextOptions {
  apiHost?: string
  authToken?: string
  projectKey?: string
  publishVersion?: number
}

/**
 * 一次 run 的后端上下文。
 *
 * - 地址/凭据写入进程环境，复用 shared/lib/http 的单一真源；
 * - publishVersion 首次解析后钉定，后续所有查询复用之；
 * - sanitize 移除版本号、令牌、连接串，供提示词与工具返回使用。
 */
export class BackendContext {
  readonly projectKey?: string
  private pinned?: number

  constructor(options: BackendContextOptions = {}) {
    if (options.apiHost?.trim()) {
      process.env.DATAFORGE_API_HOST = options.apiHost.trim().replace(/\/+$/, "")
    }
    if (options.authToken?.trim()) {
      process.env.DATAFORGE_AUTH_TOKEN = options.authToken.trim()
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

  async ensurePublishVersion(): Promise<number | undefined> {
    if (this.pinned !== undefined) return this.pinned
    if (!hasApiAccess()) return undefined
    const result = await getPublishCurrent()
    if (result.status !== "ok" || !result.data) return undefined
    const version = Number(result.data.publishVersion)
    if (!Number.isFinite(version) || version <= 0) return undefined
    this.pinned = version
    return version
  }

  sanitize(value: unknown): unknown {
    return sanitizeForLlm(value)
  }
}

const SECRET_KEYS = new Set([
  "publishVersion",
  "currentPublishVersion",
  "stateRevision",
  "baselineVersion",
  "instanceVersion",
  "semanticViewVersion",
])

const SENSITIVE_KEY = /(?:^|[_-])(?:token|secret|password|passwd|authorization|credential|credentials|api[_-]?key|access[_-]?key|private[_-]?key|connection[_-]?string|jdbc[_-]?url)(?:$|[_-])/i

function redactSecretsInText(input: string): string {
  return input
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ***")
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***:***@")
    .replace(/\b(?:jdbc|mongodb(?:\+srv)?|mysql|postgres(?:ql)?|redis|amqp):\/\/[^\s"'\\]+/gi, "[connection-redacted]")
    .replace(/\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*)([^\s,;"'}]+)/gi, "$1***")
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
