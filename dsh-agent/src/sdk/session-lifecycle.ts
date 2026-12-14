/** 会话资源释放回调：避免 session-context 反向依赖 runtime 或具体插件。 */
export interface SessionReleaseIdentity {
  acpSessionId?: string
  dataforgeSessionId?: string
}

type SessionCleaner = (identity: SessionReleaseIdentity) => void

const cleaners = new Set<SessionCleaner>()

export function onSessionRelease(cleaner: SessionCleaner): () => void {
  cleaners.add(cleaner)
  return () => cleaners.delete(cleaner)
}

/** 幂等释放；单个清理器异常不阻止其余资源回收。 */
export function releaseSession(identity: SessionReleaseIdentity): void {
  for (const cleaner of cleaners) {
    try {
      cleaner(identity)
    } catch (error) {
      console.warn(`[session-lifecycle] 清理失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
