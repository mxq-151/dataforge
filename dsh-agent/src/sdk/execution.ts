/** 工具执行的 Agent 上下文传播；使深层服务解析无需逐层修改业务函数签名。 */
import { AsyncLocalStorage } from "node:async_hooks"

export interface AgentLike {
  id?: string
  name?: string
  session?: { id?: string; header?: { id?: string; cwd?: string } }
}

const storage = new AsyncLocalStorage<AgentLike | undefined>()

export function runWithAgent<T>(agent: AgentLike | undefined, fn: () => Promise<T>): Promise<T> {
  return storage.run(agent, fn)
}

export function currentAgent(): AgentLike | undefined {
  return storage.getStore()
}

/** ACP 根 Agent 的稳定身份是 session id；名称只用于旧测试/独立宿主兼容。 */
export function agentSessionId(agent: AgentLike | undefined): string {
  return String(agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? "")
}

export function agentCwd(agent: AgentLike | undefined): string | undefined {
  return agent?.session?.header?.cwd
}
