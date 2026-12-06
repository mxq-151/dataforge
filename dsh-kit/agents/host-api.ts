/**
 * agents-core 的宿主入口：只导出 Theia 后端需要的 DSH 运行锁、恢复台账、
 * 会话绑定与会话清理 API。
 *
 * coded runner、registry 与 LLM gateway 仅供测试 harness 使用，不从这里导出，
 * 避免把整套直连模型运行时打进宿主 bundle。
 */
import { deleteAgentSession } from "../shared/lib/agentkit-store"
import { deleteSessionBriefs } from "../shared/lib/session-brief"
import { deleteSessionStateFiles } from "../shared/tools/state-guard"
import { deleteLegacySubagentSession } from "../shared/lib/subagent-context"
import { resetOntoSession } from "./onto-agent/lib/model-store"
import { deleteDshSessionData } from "../shared/lib/dsh-run-store"

/** 宿主删除会话：统一清理 A3 状态、新旧子 agent 台账、onto 会话态与 ResumeBrief。 */
export function deleteSessionData(sessionId: string): void {
  deleteAgentSession(sessionId)
  deleteLegacySubagentSession(sessionId)
  deleteSessionStateFiles(sessionId)
  deleteSessionBriefs(sessionId)
  resetOntoSession(sessionId)
  try {
    deleteDshSessionData(sessionId)
  } catch {
    // DSH 运行库不可用不应阻断会话删除；旧状态清理仍必须完成。
  }
}

export {
  acquireDshRunLock,
  renewDshRunLock,
  updateDshRunLockActivity,
  releaseDshRunLock,
  getDshRunLock,
  getDshSessionMark,
  markDshSessionWrite,
  getDshRootBinding,
  rebindDshRootSession,
  getDshRunOutcome,
  listDshRecoveryBlocks,
} from "../shared/lib/dsh-run-store"
export type { DshRunLock, DshRecoveryBlock } from "../shared/lib/dsh-run-store"
export { acknowledgeDshRecoveryTarget } from "../shared/dsh-dispatch"
