/**
 * 工具结果分类（L0）。
 *
 * `ok` 只保留为兼容迁移字段：执行成功但业务检查不通过时，结果仍是
 * execution=succeeded + verdict=failed。网络/认证/超时/协议错误才是
 * execution=failed，不得写入审查 verdict 或消耗修复预算。
 */

export type ExecutionStatus = "succeeded" | "failed"
export type Verdict = "passed" | "failed" | "partial"
export type FailureKind = "transient" | "permanent" | "permission" | "protocol"

export interface ClassifiedToolResult {
  execution: ExecutionStatus
  verdict?: Verdict
  failureKind?: FailureKind
  code: string
  message: string
  retryable: boolean
  issues: unknown[]
  raw: Record<string, unknown>
}

export interface ClassifyOptions {
  /** 工具是否会产生业务 verdict；未声明时仅从显式 passed/verdict 推断。 */
  producesVerdict?: boolean
  /** 检查类工具：ok=false 且带 issues/errors 时按业务失败而非执行故障处理。 */
  check?: boolean
}

const EXECUTION_ERROR_CODES = new Set([
  "E_STATE_TOOL",
  "E_STATE_FACTS",
  "E_STATE_UNKNOWN",
  "E_LLM",
  "E_TIMEOUT",
  "E_HTTP_TIMEOUT",
  "E_NETWORK",
  "E_PROTOCOL",
  "E_JSON_PARSE",
  "E_UNAUTHENTICATED",
  "E_FORBIDDEN",
  "E_UNAVAILABLE",
  "E_PUBLISH_VERSION_MISSING",
  "E_PUBLISH_VERSION_NOT_FOUND",
  "API_UNAVAILABLE",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "TIMEOUT",
])

const BUSINESS_CHECK_CODES = new Set([
  "E_METRIC_FIELD",
  "E_METRIC_EMPTY",
  "E_CLEANING_FIELD",
  "E_CLEANING_EMPTY",
  "E_QA_FIELD",
  "E_CHAPTER_1",
  "E_CHAPTER_2",
  "E_CHAPTER_3",
  "E_CHAPTER_4",
  "E_CHAPTER_5",
  "E_CHAPTER_6",
  "E_CHAPTER_7",
  "E_CHAPTER_8",
  "E_CHAPTER_9",
  "E_DESIGN_LAYER",
  "E_PLAN_REPORT_MISSING",
  "E_PLAN_REPORT_INVALID",
])

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value !== "string") return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function failureKindOf(code: string, status: unknown): FailureKind {
  const upper = code.toUpperCase()
  if (upper.includes("AUTH") || upper.includes("PERMISSION") || upper.includes("FORBIDDEN") || status === 401 || status === 403) {
    return "permission"
  }
  if (upper.includes("TIMEOUT") || upper.includes("NETWORK") || upper.includes("UNAVAILABLE") || /(?:^|_)5\d\d(?:$|_)/.test(upper)) {
    return "transient"
  }
  if (upper.includes("PROTOCOL") || upper.includes("PARSE") || upper.includes("SCHEMA")) return "protocol"
  return "permanent"
}

function isExecutionError(raw: Record<string, unknown>, code: string): boolean {
  if (raw.execution === "failed") return true
  if (raw.execution === "succeeded") return false
  if (raw.retryable === true || raw.failureKind !== undefined) return true
  if (EXECUTION_ERROR_CODES.has(code) || EXECUTION_ERROR_CODES.has(code.toUpperCase())) return true
  const status = Number(raw.status ?? raw.httpStatus ?? 0)
  if (status === 401 || status === 403 || status >= 500) return true
  // 后端/HTTP 库错误码通常是 UNAUTHENTICATED / UNAVAILABLE / E_HTTP_*。
  if (/^(E_HTTP_|HTTP_|UNAUTHENTICATED|FORBIDDEN|UNAVAILABLE|TIMEOUT|ECONN|ENOTFOUND)/i.test(code)) return true
  return false
}

function issueArray(raw: Record<string, unknown>): unknown[] {
  for (const key of ["issues", "errors", "gaps"]) {
    if (Array.isArray(raw[key])) return raw[key] as unknown[]
  }
  return []
}

/** 解析工具返回；非 JSON 字符串视为成功的文本结果。 */
export function classifyToolResult(result: unknown, options: ClassifyOptions = {}): ClassifiedToolResult {
  const raw = asRecord(result) ?? {}
  const code = String(raw.code ?? "E_TOOL_FAILED")
  const message = String(raw.message ?? (raw.ok === false ? "工具执行失败" : ""))
  const explicitlyFailed = raw.ok === false || raw.success === false
  if (!explicitlyFailed || raw.execution === "succeeded") {
    const explicitVerdict = raw.verdict
    const passed = raw.passed
    const verdict: Verdict | undefined =
      explicitVerdict === "passed" || explicitVerdict === "failed" || explicitVerdict === "partial"
        ? explicitVerdict
        : options.producesVerdict || options.check || typeof passed === "boolean"
          ? passed === false || raw.ok === false
            ? "failed"
            : "passed"
          : undefined
    return {
      execution: "succeeded",
      verdict,
      code: String(raw.code ?? "OK"),
      message,
      retryable: false,
      issues: issueArray(raw),
      raw,
    }
  }

  const executionFailed = isExecutionError(raw, code)
  const issues = issueArray(raw)
  const businessCheck =
    !executionFailed &&
    (options.check ||
      options.producesVerdict ||
      raw.verdict !== undefined ||
      typeof raw.passed === "boolean" ||
      issues.length > 0 ||
      BUSINESS_CHECK_CODES.has(code))
  if (businessCheck) {
    return {
      execution: "succeeded",
      verdict: raw.verdict === "passed" ? "passed" : raw.verdict === "partial" ? "partial" : "failed",
      code,
      message,
      retryable: false,
      issues,
      raw,
    }
  }
  const failureKind = failureKindOf(code, raw.status ?? raw.httpStatus)
  return {
    execution: "failed",
    failureKind,
    code,
    message,
    retryable: raw.retryable === true || failureKind === "transient",
    issues,
    raw,
  }
}

export function isBusinessFailure(result: ClassifiedToolResult): boolean {
  return result.execution === "succeeded" && result.verdict === "failed"
}

/** 把分类字段附加到工具返回（不改变既有 ok/code/issues 字段）。 */
export function withResultEnvelope<T extends Record<string, unknown>>(
  payload: T,
  init: { execution: ExecutionStatus; verdict?: Verdict; failureKind?: FailureKind; retryable?: boolean },
): T {
  return { ...payload, ...init }
}
