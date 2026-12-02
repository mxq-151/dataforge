/**
 * dw-dev 错误码（与 docs/dw-dev-agent-design.md §10.2 一一对应）。
 *
 * agent 侧只产生本地可判定的码；后端码原样透传。错误信息不得泄露发布版号，
 * 需要用户提供版本时用 E_HANDOFF_PUBLISH_VERSION_MISSING 明确索要。
 */
export const DW_ERROR = {
  HANDOFF_NOT_FOUND: "E_HANDOFF_NOT_FOUND",
  HANDOFF_VERSION_UNSUPPORTED: "E_HANDOFF_VERSION_UNSUPPORTED",
  HANDOFF_SPEC_MISSING: "E_HANDOFF_SPEC_MISSING",
  HANDOFF_PROPOSALS_GAP: "E_HANDOFF_PROPOSALS_GAP",
  HANDOFF_NOT_READY: "E_HANDOFF_NOT_READY",
  HANDOFF_PUBLISH_VERSION_MISSING: "E_HANDOFF_PUBLISH_VERSION_MISSING",
  REQ_SPEC_DRIFT: "E_REQ_SPEC_DRIFT",
  REQ_SCHEMA_UNSUPPORTED: "E_REQ_SCHEMA_UNSUPPORTED",
  REQ_BLOCKING_QUESTION: "E_REQ_BLOCKING_QUESTION",
  PINNED_VERSION_EXPIRED: "E_PINNED_VERSION_EXPIRED",
  SOURCE_FIELD_MISSING: "E_SOURCE_FIELD_MISSING",
  METRIC_BINDING_AMBIGUOUS: "E_METRIC_BINDING_AMBIGUOUS",
  JOIN_UNRESOLVED: "E_JOIN_UNRESOLVED",
  ENUM_NOT_MEMBER: "E_ENUM_NOT_MEMBER",
  FRESHNESS_INFEASIBLE: "E_FRESHNESS_INFEASIBLE",
  CONTRACT_COVERAGE_GAP: "E_CONTRACT_COVERAGE_GAP",
  RULEID_UNBOUND: "E_RULEID_UNBOUND",
  CONTRACT_ORPHAN: "E_CONTRACT_ORPHAN",
  CONTRACT_FROZEN_EDIT: "E_CONTRACT_FROZEN_EDIT",
  DDL_SYNTAX: "E_DDL_SYNTAX",
  DDL_DRIFT: "E_DDL_DRIFT",
  DDL_EXTRA_COLUMN: "E_DDL_EXTRA_COLUMN",
  CODE_HEADER: "E_CODE_HEADER",
  CODE_DRIFT: "E_CODE_DRIFT",
  CODE_EXTRA_REF: "E_CODE_EXTRA_REF",
  TEST_FAILED: "E_TEST_FAILED",
  ONTOLOGY_SEMANTIC: "E_ONTOLOGY_SEMANTIC",
  WRITEBACK_DENIED: "E_WRITEBACK_DENIED",
  WRITEBACK_SCHEMA: "E_WRITEBACK_SCHEMA",
  WRITEBACK_RELATION: "E_WRITEBACK_RELATION",
  WRITEBACK_SEMANTIC: "E_WRITEBACK_SEMANTIC",
  WRITEBACK_CONFLICT: "E_WRITEBACK_CONFLICT",
  WRITEBACK_PARTIAL: "E_WRITEBACK_PARTIAL",
  WRITEBACK_PRECHECK: "E_WRITEBACK_PRECHECK",
  REASONING_UNAVAILABLE: "E_REASONING_UNAVAILABLE",
  RUN_NOT_FOUND: "E_RUN_NOT_FOUND",
  INVALID_REQUEST: "E_INVALID_REQUEST",
  UPSTREAM: "E_UPSTREAM",
} as const

export type DwErrorCode = (typeof DW_ERROR)[keyof typeof DW_ERROR]

export type DwIssue = {
  code: string
  message: string
  severity: "blocker" | "warning"
  ref?: string
  detail?: unknown
}

export function blocker(code: string, message: string, ref?: string, detail?: unknown): DwIssue {
  return { code, message, severity: "blocker", ...(ref ? { ref } : {}), ...(detail === undefined ? {} : { detail }) }
}

export function warning(code: string, message: string, ref?: string, detail?: unknown): DwIssue {
  return { code, message, severity: "warning", ...(ref ? { ref } : {}), ...(detail === undefined ? {} : { detail }) }
}

export function hasBlockers(issues: DwIssue[]): boolean {
  return issues.some((issue) => issue.severity === "blocker")
}

export function isVersionGone(code?: string | null): boolean {
  return (
    code === "E_PUBLISH_VERSION_GRAPH_EVICTED" ||
    code === "E_PUBLISH_VERSION_NOT_FOUND" ||
    code === "E_ASSET_NOT_IN_VERSION" ||
    code === "E_PINNED_VERSION_EXPIRED"
  )
}

export const VERSION_EXPIRED_MESSAGE =
  "本次运行钉定的发布版或其中资产已不在服务端保留范围。为可解释与可对账，不静默切换到当前版本，请新建一次 req-doc run 后重跑。"

export const PUBLISH_VERSION_MISSING_MESSAGE =
  "handoff 未提供可用的 publishVersion（binding.publishVersionRef=run，且 req-doc run 状态中也未解析到固定版本）。"
  + "请提供版本：在 handoff 中写入 publishVersion，或先完成 req-doc run 的版本钉定。"
  + "dw-dev 不会静默回落到当前成功发布版。"
