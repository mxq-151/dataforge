import { runtimeFor, sessionGateway } from "../../runtime/session-runtime"
import type { AgentLike } from "../../sdk/execution"
import { dataState } from "./state"

/** 每次工具调用按当前 agent 解析会话状态，禁止跨 ACP/DataForge 会话复用。 */
export function dataToolContext(config: Record<string, unknown> | undefined, agent: AgentLike | undefined) {
  const state = dataState(agent)
  const runtime = runtimeFor(config)
  const gateway = sessionGateway(config)
  return { state, runtime, gateway }
}
