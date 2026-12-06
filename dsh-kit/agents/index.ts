/**
 * agents 对宿主与 DSH 插件暴露的业务入口。
 *
 * DSH 负责模型与 agent 循环；这里只保留状态机、角色规格、子 agent 目录、
 * 恢复台账和业务上下文策略，不包含第二套 coded runner。
 */
export { CODED_AGENT_IDS, getDshAgentSpec, getDshDocsAgentSpec } from "../shared/dsh-agent-spec"
export type { DshAgentSpec, DshToolSpec } from "../shared/dsh-agent-spec"
export { TASK_SUBAGENTS, TASK_SUBAGENT_FINALIZE_ARGS } from "./task-agent/task-subagents"
export type { TaskSubAgentSpec } from "./task-agent/task-subagents"
export { DOCS_SUBAGENTS } from "./docs-agent/doc-subagents"
export type { SubAgentSpec } from "../shared/subagent"
export { statesOfGuard, applyDispatch, loadStateRecord, markFinalized, resetStateForTest, assertStageReady, deleteSessionStateFiles } from "../shared/tools/state-guard"
export type { GuardConfig } from "../shared/tools/state-guard"
export { deleteAgentSession, deleteAgentState, loadAgentState } from "../shared/lib/agentkit-store"
export { deleteSessionBriefs as deleteBriefSession } from "../shared/lib/session-brief"
export { deleteSessionData } from "./host-api"
export { classifyToolResult, isBusinessFailure } from "../shared/tools/tool-result"
export type { ClassifiedToolResult, FailureKind, Verdict } from "../shared/tools/tool-result"
export { recognizeIntent, applyIntentAnswer, parsePending } from "../shared/lib/intent"
export type { IntentResult, IntentName, Disposition } from "../shared/lib/intent"
export {
  DEFAULT_RESUME_POLICY,
  recallCandidates,
  verifyCandidate,
  rebaseBrief,
  hardFilter,
  scoreBrief,
} from "../shared/recovery"
export type { ResumeCandidate, VerifiedBrief, RebaseResult } from "../shared/recovery"
export {
  saveSessionBrief,
  latestSessionBrief,
  queryBriefs,
  deleteSessionBriefs,
  compactBrief,
} from "../shared/lib/session-brief"
export type { SessionBrief, BriefIssue, BriefArtifact } from "../shared/lib/session-brief"
export {
  createReviewBudget,
  mergeBudgets,
  recordFailedReview,
  beginRepair,
  grantRecoveryRetry,
  remainingRepairs,
} from "../shared/lib/review-budget"
export {
  beginDshDocsRun,
  recoveryOutcome,
  persistDshDocsBrief,
} from "../shared/dsh-recovery"
export type {
  BeginDshDocsRunInput,
  BeginDshDocsRunResult,
  DshDocsRecoveryAction,
} from "../shared/dsh-recovery"
export {
  reconcileDshDispatches,
  verifyCapturedArtifact,
  acknowledgeDshRecoveryTarget,
} from "../shared/dsh-dispatch"
export type { DshRecoveryReport } from "../shared/dsh-dispatch"
export {
  acquireDshRunLock,
  getDshRunLock,
  rebindDshRootSession,
  renewDshRunLock,
  updateDshRunLockActivity,
  getDshSessionMark,
  markDshSessionWrite,
  releaseDshRunLock,
  listDshRecoveryBlocks,
  getDshRunOutcome,
} from "../shared/lib/dsh-run-store"
export type { DshRunLock, DshRecoveryBlock } from "../shared/lib/dsh-run-store"
export type { ReviewBudget } from "../shared/lib/review-budget"
export {
  loadSubagentHistory,
  recordSubagentRun,
  renderSubagentHistory,
  resetSubagentContextForTest,
  subagentContextDbFile,
} from "../shared/lib/subagent-context"
export type { SubagentRunRecord } from "../shared/lib/subagent-context"
export { defaultContextManager, pickFields } from "../shared/context-manager"
export type { SubagentContextManager } from "../shared/context-manager"
export { BackendContext, sanitizeForLlm } from "../shared/lib/backend"
