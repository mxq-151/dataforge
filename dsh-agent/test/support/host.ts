/** 测试宿主：内存 DshContext（工具注册捕获 + 事件捕获）。 */
import type { DshContext, DshToolDefinition } from "../../src/sdk/types"

export interface TestHost extends DshContext {
  /** 已注册工具（name → definition）。 */
  toolsByName: Map<string, DshToolDefinition>
  registrationOptions: Map<string, { when?: (context: { agent?: { name?: string; id?: string; session?: { id?: string; header?: { id?: string; cwd?: string } } }; signal: AbortSignal }) => boolean | Promise<boolean> }>
  /** 捕获的事件（type → payloads）。 */
  events: Array<{ type: string; payload: unknown }>
  /** systemPrompt.section 注册的段（df-docs-mode 等注入）。 */
  promptSections: Array<{ name: string; text: string }>
  /** 调用工具（走 defineTool 包裹后的 execute，错误归一化生效）。 */
  call(name: string, args: unknown, agent?: { id?: string; name?: string; session?: { id?: string; header?: { id?: string; cwd?: string } } }): Promise<unknown>
}

export function createHost(): TestHost {
  const toolsByName = new Map<string, DshToolDefinition>()
  const events: TestHost["events"] = []
  const promptSections: TestHost["promptSections"] = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const host: TestHost = {
    toolsByName,
    registrationOptions: new Map(),
    events,
    promptSections,
    tools: {
      register(definition, options) {
        toolsByName.set(definition.name, definition)
        if (options?.when) host.registrationOptions.set(definition.name, { when: options.when as never })
      },
    },
    emit(type, ...args) {
      events.push({ type, payload: args[0] })
      for (const listener of listeners.get(type) ?? []) {
        try {
          listener(...args)
        } catch {
          // 监听方异常不阻断
        }
      }
    },
    on(type, listener) {
      const list = listeners.get(String(type)) ?? []
      list.push(listener)
      listeners.set(String(type), list)
      return () => {
        const idx = list.indexOf(listener)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    systemPrompt: {
      section(input: { name: string; order?: number; text: string | ((context: { agent?: { name?: string } }) => string) }) {
        const agentName = input.name.includes("docs")
          ? "docs-agent"
          : input.name.includes("data")
            ? "data-agent"
            : input.name.includes("review")
              ? "review-agent"
              : "code-agent"
        const text = typeof input.text === "function"
          ? input.text({ agent: { name: agentName } })
          : input.text
        promptSections.push({ name: input.name, text })
      },
      getSectionOrder(): number | undefined {
        return undefined
      },
    },
    async call(name, args, agent?: { id?: string; name?: string; session?: { id?: string; header?: { id?: string; cwd?: string } } }) {
      const tool = toolsByName.get(name)
      if (!tool) throw new Error(`工具未注册: ${name}`)
      return tool.execute(args, {
        callId: `call-${name}`,
        name,
        arguments: args,
        ...(agent ? { agent } : {}),
        signal: new AbortController().signal,
      })
    },
  }
  return host
}
