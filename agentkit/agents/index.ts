/**
 * agents 对宿主暴露的入口（由 Theia 后端动态加载）。
 *
 * 只提供代码智能体运行器与注册表；不监听端口、不引入第二套引擎。
 */
export { runCodedAgent } from "./shared/runner"
export type { CodedAgentResult, CodedEvent, RunCodedAgentInput } from "./shared/runner"
export { CODED_AGENTS, CODED_AGENT_IDS, getCodedAgent } from "./shared/registry"
export type { CodedAgentSpec, CodedToolEntry } from "./shared/registry"
export { TASK_SUBAGENTS, TASK_SUBAGENT_FINALIZE_ARGS } from "./task-agent/task-subagents"
export type { TaskSubAgentSpec } from "./task-agent/task-subagents"
export { DOCS_SUBAGENTS } from "./docs-agent/doc-subagents"
export type { SubAgentSpec } from "./shared/subagent"
export { statesOfGuard, applyDispatch, loadStateRecord, markFinalized, resetStateForTest } from "./shared/state-guard"
export type { GuardConfig } from "./shared/state-guard"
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
