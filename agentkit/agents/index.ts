/**
 * agents 对宿主暴露的入口（由 Theia 后端动态加载）。
 *
 * 只提供代码智能体运行器与注册表；不监听端口、不引入第二套引擎。
 */
export { runCodedAgent } from "./shared/runner"
export type {
  AgentExecutionTrace,
  AgentStepTrace,
  AgentUsageTotal,
  CodedAgentResult,
  CodedEvent,
  LlmCompletion,
  LlmRequestMeta,
  LlmUsage,
  PromptSectionStats,
  RunCodedAgentInput,
} from "./shared/runner"
export { CODED_AGENTS, CODED_AGENT_IDS, configureAgentBackend, getCodedAgent } from "./shared/registry"
export type { CodedAgentSpec, CodedToolEntry } from "./shared/registry"
export { TASK_SUBAGENTS, TASK_SUBAGENT_FINALIZE_ARGS } from "./task-agent/task-subagents"
export type { TaskSubAgentSpec } from "./task-agent/task-subagents"
export { DOCS_SUBAGENTS } from "./docs-agent/doc-subagents"
export type { SubAgentSpec } from "./shared/subagent"
export { statesOfGuard, applyDispatch, loadStateRecord, markFinalized, resetStateForTest, assertStageReady, deleteSessionStateFiles } from "./shared/state-guard"
export type { GuardConfig } from "./shared/state-guard"
export { deleteAgentSession, deleteAgentState, loadAgentState } from "./shared/agentkit-store"
export { deleteSessionBriefs as deleteBriefSession } from "./shared/session-brief"
import { deleteAgentSession } from "./shared/agentkit-store"
import { deleteSessionBriefs } from "./shared/session-brief"
import { deleteSessionStateFiles } from "./shared/state-guard"
import { deleteLegacySubagentSession } from "./shared/subagent-context"
import { resetOntoSession } from "./onto-agent/lib/model-store"

/** 宿主删除会话：统一清理 A3 状态、新旧子 agent 台账、onto 会话态与 ResumeBrief。 */
export function deleteSessionData(sessionId: string): void {
  deleteAgentSession(sessionId)
  deleteLegacySubagentSession(sessionId)
  deleteSessionStateFiles(sessionId)
  deleteSessionBriefs(sessionId)
  resetOntoSession(sessionId)
}
export { classifyToolResult, isBusinessFailure } from "./shared/tool-result"
export type { ClassifiedToolResult, FailureKind, Verdict } from "./shared/tool-result"
export { recognizeIntent, applyIntentAnswer, parsePending } from "./shared/intent"
export type { IntentResult, IntentName, Disposition } from "./shared/intent"
export { outcomeStatus, outcomeToResult } from "./shared/turn-outcome"
export type { TurnOutcome, HandoffEnvelope } from "./shared/turn-outcome"
export {
  DEFAULT_RESUME_POLICY,
  recallCandidates,
  verifyCandidate,
  rebaseBrief,
  hardFilter,
  scoreBrief,
} from "./shared/recovery"
export type { ResumeCandidate, VerifiedBrief, RebaseResult } from "./shared/recovery"
export {
  saveSessionBrief,
  latestSessionBrief,
  queryBriefs,
  deleteSessionBriefs,
  compactBrief,
} from "./shared/session-brief"
export type { SessionBrief, BriefIssue, BriefArtifact } from "./shared/session-brief"
export {
  createReviewBudget,
  mergeBudgets,
  recordFailedReview,
  beginRepair,
  grantRecoveryRetry,
  remainingRepairs,
} from "./shared/review-budget"
export type { ReviewBudget } from "./shared/review-budget"
export {
  loadSubagentHistory,
  recordSubagentRun,
  renderSubagentHistory,
  resetSubagentContextForTest,
  subagentContextDbFile,
} from "./shared/subagent-context"
export type { SubagentRunRecord } from "./shared/subagent-context"
export { defaultContextManager, pickFields } from "./shared/context-manager"
export type { SubagentContextManager } from "./shared/context-manager"
export { BackendContext, sanitizeForLlm } from "./shared/lib/backend"
