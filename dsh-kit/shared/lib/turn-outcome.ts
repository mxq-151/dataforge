/**
 * 统一控制面结果（仅测试 harness 使用）：clarify/answer/handoff/unsupported
 * 不是业务 completed。生产链路的 outcome 由 DSH 插件直接写入运行库。
 */
export type TurnOutcome =
  | { outcome: "completed"; output: unknown; finalizedRunId: string }
  | { outcome: "needs_input"; question: string; pendingIntent?: unknown; resumeToken?: string; candidates?: unknown[] }
  | { outcome: "answered"; answer: string; evidenceRefs?: string[]; output?: unknown }
  | { outcome: "handed_off"; handoff: HandoffEnvelope }
  | { outcome: "unsupported"; reason: string; missingCapability: string; retryable?: boolean }
  | { outcome: "blocked"; errorCode: string; state: string; unresolvedIssues?: unknown[]; reason?: string }
  | { outcome: "failed"; error: { code: string; message: string } }
  | { outcome: "cancelled" }

export interface HandoffEnvelope {
  fromAgentId: string
  toAgentId: string
  objective: string
  scope: Record<string, unknown>
  artifactRefs: string[]
  sourceSessionId: string
}

export function outcomeStatus(outcome: TurnOutcome): "completed" | "blocked" | "failed" | "needs_input" | "answered" | "handed_off" | "unsupported" | "cancelled" {
  return outcome.outcome
}

export function outcomeToResult(outcome: TurnOutcome): {
  status: "completed" | "blocked" | "failed"
  output?: unknown
  error?: { code: string; message: string }
  outcome: TurnOutcome
} {
  switch (outcome.outcome) {
    case "completed":
      return { status: "completed", output: outcome.output, outcome }
    case "blocked":
      return { status: "blocked", error: { code: outcome.errorCode, message: outcome.errorCode }, output: outcome.unresolvedIssues, outcome }
    case "failed":
      return { status: "failed", error: outcome.error, outcome }
    case "cancelled":
      return { status: "blocked", error: { code: "E_CANCELLED", message: "运行已取消" }, outcome }
    case "needs_input":
      return { status: "blocked", output: { kind: "needs_input", question: outcome.question, candidates: outcome.candidates }, outcome }
    case "answered":
      return { status: "completed", output: { kind: "answered", answer: outcome.answer, evidenceRefs: outcome.evidenceRefs ?? [] }, outcome }
    case "handed_off":
      return { status: "completed", output: { kind: "handed_off", handoff: outcome.handoff }, outcome }
    case "unsupported":
      return {
        status: "failed",
        error: { code: "E_UNSUPPORTED", message: outcome.reason },
        output: { kind: "unsupported", missingCapability: outcome.missingCapability, retryable: outcome.retryable ?? false },
        outcome,
      }
  }
}
