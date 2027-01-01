/** 工具可见性：DataForge 受管工具白名单与按会话模式隐藏未授权工具。
 *
 * 真实 DSH 的 ctx.tools.register(definition, options) 忽略第二参数 when（工具 schema 仍进入模型请求），
 * 因此 mode 级隔离需通过 harness 的 per-agent 限制实现：在 agent 作用域（agent.ctx.tools）上
 * restrict({ deny }) 隐藏当前会话无权使用的工具，保持 schema、lookup 与执行三层一致。
 */
import type { DshContext } from "./types"
import { sessionContextForAgent } from "./session-context"

export const MANAGED_TOOL_PREFIXES = ["df-", "vds_", "docs_", "code_", "onto_", "data_", "sandbox_", "semspec_", "compile_", "struct_", "watcher_", "orchestrator_", "analyzer_", "workspace_"]

/** data_* 为 df-data-mode 注册的受管工具（data-agent/data 模式），与 vds 前缀、df 前缀同等放行；
 * 其执行层仍由 requiresMode="data" 复查，不会泄漏到 docs/code/onto 会话。 */
export function isManagedTool(name: string): boolean {
  return MANAGED_TOOL_PREFIXES.some(prefix => name.startsWith(prefix))
}

interface AgentToolScope {
  getAll?: () => Array<{ name?: unknown }>
  restrict?: (filter: { deny?: string[]; allow?: string[] }) => unknown
}

export interface RestrictableAgent {
  id?: string
  name?: string
  session?: { id?: string; header?: { id?: string; cwd?: string } }
  ctx?: { tools?: AgentToolScope }
}

const DATA_MODE_TOOL_PREFIX = "data_"

/** data 模式只允许 data_* 问数工具；docs/code/review 等模式的受管工具 schema 必须对模型隐藏。 */
export function dataModeDeniedTools(visibleToolNames: readonly string[]): string[] {
  return [...new Set(visibleToolNames)].filter(name =>
    typeof name === "string" && isManagedTool(name) && !name.startsWith(DATA_MODE_TOOL_PREFIX))
}

/**
 * 监听 agent 生命周期，在会话进入第一个模型步骤前按绑定模式限制工具可见性。
 *  - agent/created 发生在 session/new（上下文文件可能尚未写入），此时可能读不到 mode；
 *  - session/event 的 turn/start 在 AgentLoop 捕获 ToolStep 之前同步触发，此时 DataForge 会话上下文已就绪，
 *    可读取 mode=data 并立即在 agent.ctx.tools 上应用 deny 限制；
 *  - agent/disposed 时释放限制。
 */
export function installModeToolRestrictions(ctx: DshContext): void {
  if (typeof ctx.on !== "function") return
  const on = ctx.on.bind(ctx) as (
    name: string,
    listener: (...args: unknown[]) => unknown,
    options?: { global?: boolean },
  ) => () => void
  const masks = new Map<RestrictableAgent, () => void>()
  const agentsById = new Map<string, RestrictableAgent>()

  const agentIdOf = (agent: RestrictableAgent | undefined): string =>
    String(agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id ?? "")

  const applyForAgent = (agent: RestrictableAgent | undefined): void => {
    if (!agent || masks.has(agent)) return
    let mode: string | undefined
    try {
      mode = sessionContextForAgent(agent as never)?.mode
    } catch {
      return
    }
    if (mode !== "data") return
    const tools = agent.ctx?.tools
    if (!tools || typeof tools.getAll !== "function" || typeof tools.restrict !== "function") return
    let names: string[] = []
    try {
      names = tools.getAll()
        .map(tool => tool?.name)
        .filter((name): name is string => typeof name === "string")
    } catch {
      return
    }
    const deny = dataModeDeniedTools(names)
    if (deny.length === 0) return
    try {
      const dispose = tools.restrict({ deny })
      if (typeof dispose === "function") masks.set(agent, dispose as () => void)
    } catch (error) {
      ctx.logger?.warn?.("[df-vds] 按会话模式隐藏未授权工具失败", error)
    }
  }

  on("agent/created", (payload: unknown) => {
    const agent = (payload as { agent?: RestrictableAgent } | undefined)?.agent
    if (!agent) return undefined
    const id = agentIdOf(agent)
    if (id) agentsById.set(id, agent)
    applyForAgent(agent)
    return undefined
  }, { global: true })

  on("session/event", (...args: unknown[]) => {
    const session = args[0] as { id?: string } | undefined
    const event = args[1] as { type?: string } | undefined
    if (event?.type !== "turn/start") return
    const id = String(session?.id ?? "")
    if (!id) return
    applyForAgent(agentsById.get(id))
  }, { global: true })

  on("agent/disposed", (payload: unknown) => {
    const agent = (payload as { agent?: RestrictableAgent } | undefined)?.agent
    if (!agent) return
    const id = agentIdOf(agent)
    if (id) agentsById.delete(id)
    const dispose = masks.get(agent)
    masks.delete(agent)
    try {
      dispose?.()
    } catch {
      // 清理失败不阻塞会话销毁
    }
  }, { global: true })
}
