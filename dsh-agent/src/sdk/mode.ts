/** 运行模式判定。DataForge v3 以 ACP session 绑定为准，名称仅用于独立测试宿主。 */
import { hasDataForgeRuntime, sessionContextForAgent } from "./session-context"
import { agentSessionId } from "./execution"

/** 工具 execute 内部复查：独立测试/CLI 无 Agent 时允许，DataForge 中必须明确 docs 业务轮次。 */
export function canExecuteDocs(agent?: Parameters<typeof sessionContextForAgent>[0]): boolean {
  if (!agentSessionId(agent) && !hasDataForgeRuntime()) return true
  return isDocsAgent({ agent })
}

export function canExecuteCode(agent?: Parameters<typeof sessionContextForAgent>[0]): boolean {
  if (!agentSessionId(agent) && !hasDataForgeRuntime()) return true
  return isCodeAgent({ agent })
}

/**
 * 只有 docs 模式的业务轮次（taskProfile=req-doc）才拥有文档工具与工作流提示；
 * 元问题（generic）即使跟随 docs 模式，也不能启动文档工作流。
 */
export function isDocsAgent(context: { agent?: Parameters<typeof sessionContextForAgent>[0] }): boolean {
  const bound = sessionContextForAgent(context.agent)
  if (bound) {
    return bound.mode === "docs" && (bound.taskProfile === "req-doc" || !bound.taskProfile)
  }
  if (bound === null) return false
  const name = context.agent?.name ?? ""
  return /(^|[-_])docs([-_]|$)/.test(name)
}

/**
 * 只有 code 模式的数仓编码轮次（taskProfile=dw-dev）才拥有代码工具与工作流提示；
 * 数据探索/任务诊断运行在 code 模式但 profile 为 analysis/diag，不拿编码写面工具。
 */
export function isCodeAgent(context: { agent?: Parameters<typeof sessionContextForAgent>[0] }): boolean {
  const bound = sessionContextForAgent(context.agent)
  if (bound) return bound.mode === "code" && bound.taskProfile === "dw-dev"
  if (bound === null) return false
  const name = context.agent?.name ?? ""
  return /(^|[-_])code([-_]|$)/.test(name)
}

/**
 * data 模式：数据探索/问数（自然语言 → SQL → 语义规约校验 → 执行）。
 * 与 code 模式的 analysis profile 同源，但拥有 data_* 工具；code 轮次不受影响。
 */
export function isDataAgent(context: { agent?: Parameters<typeof sessionContextForAgent>[0] }): boolean {
  const bound = sessionContextForAgent(context.agent)
  if (bound) {
    return bound.mode === "data"
  }
  if (bound === null) return false
  const name = context.agent?.name ?? ""
  return /(^|[-_])data([-_]|$)/.test(name)
}

/**
 * review 模式：变更一致性审查只读会话（git diff + 智能体判定），不持有写工具，
 * 与 docs/code/data 的业务工具物理隔离。
 */
export function isReviewAgent(context: { agent?: Parameters<typeof sessionContextForAgent>[0] }): boolean {
  const bound = sessionContextForAgent(context.agent)
  if (bound) return bound.mode === "review"
  if (bound === null) return false
  const name = context.agent?.name ?? ""
  return /(^|[-_])review([-_]|$)/.test(name)
}
