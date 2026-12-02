/**
 * 问数工具的错误码（与 docs/qa-agent-design.md §6.1 一一对应）。
 *
 * 纪律：后端码原样透传；agent 侧码只在本地判定（预算、版本、歧义、空结果等）
 * 时使用。答案里统一翻译成中文可操作提示，不暴露堆栈。
 */
export const QA_ERROR = {
  NO_PUBLISH: "E_QA_NO_PUBLISH",
  PROJECTING: "E_QA_PROJECTING",
  VERSION_EXPIRED: "E_PINNED_VERSION_EXPIRED",
  NO_CANDIDATE: "E_QA_NO_CANDIDATE",
  AMBIGUOUS_TERM: "E_QA_AMBIGUOUS_TERM",
  METRIC_UNDEFINED: "E_QA_METRIC_UNDEFINED",
  METRIC_CONFLICT: "E_QA_METRIC_CONFLICT",
  JOIN_UNRESOLVED: "E_QA_JOIN_UNRESOLVED",
  JOIN_ILLEGAL: "E_QA_JOIN_ILLEGAL",
  TIME_WINDOW_MISSING: "E_QA_TIME_WINDOW_MISSING",
  SQL_INVALID: "E_QA_SQL_INVALID",
  SQL_NOT_READONLY: "E_QA_SQL_NOT_READONLY",
  PERMISSION_DENIED: "E_QA_PERMISSION_DENIED",
  SENSITIVE_COLUMN: "E_QA_SENSITIVE_COLUMN",
  TIMEOUT: "E_QA_TIMEOUT",
  EMPTY_RESULT: "E_QA_EMPTY_RESULT",
  RESULT_ANOMALY: "E_QA_RESULT_ANOMALY",
  BUDGET_EXCEEDED: "E_QA_BUDGET_EXCEEDED",
  REASONING_UNAVAILABLE: "E_QA_REASONING_UNAVAILABLE",
  REASONING_TOO_LARGE: "E_QA_REASONING_TOO_LARGE",
  REASONING_UNSUPPORTED: "E_QA_REASONING_UNSUPPORTED",
  UPSTREAM: "E_QA_UPSTREAM",
  RUN_NOT_FOUND: "E_RUN_NOT_FOUND",
  INVALID_REQUEST: "E_INVALID_REQUEST",
} as const

export type QaErrorCode = (typeof QA_ERROR)[keyof typeof QA_ERROR]

/** 后端版本类错误 → 统一的「钉定版本过期」提示。 */
export function isVersionGone(code: string | undefined | null): boolean {
  return (
    code === "E_PUBLISH_VERSION_GRAPH_EVICTED" ||
    code === "E_PUBLISH_VERSION_NOT_FOUND" ||
    code === "E_ASSET_NOT_IN_VERSION" ||
    code === "E_PINNED_VERSION_EXPIRED"
  )
}

export function isProjecting(code: string | undefined | null): boolean {
  return code === "E_PUBLISH_PROJECTING" || code === "E_QA_PROJECTING"
}

export const VERSION_EXPIRED_MESSAGE =
  "本次运行钉定的发布版或其中资产已不在服务端保留范围（图投影被淘汰）。为可解释与可对账，不静默切换到当前版本，请新建一次运行。"

export const PROJECTING_MESSAGE = "该发布版的图投影仍在构建中，请稍后重试；或在指标/表投影完成后重新运行。"
