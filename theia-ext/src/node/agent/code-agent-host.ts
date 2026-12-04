/**
 * 代码智能体宿主：在 opencode 适配器内部运行 agents-core。
 *
 * LLM 调用走注入的 opencode client 回调；工具执行、状态推进、run 记录由
 * agents-core 代码完成。这里只负责消息/事件映射与生命周期。
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import type { AgentEvent, AgentMessage, AgentPart, AgentSession } from "../../common/agent/domain.js"
import type { PromptResult } from "../../common/agent/engine.js"
import type { TranscriptStore } from "./store.js"
import { findRepoRoot, moduleDir } from "../repo-root.js"

interface CodedEvent {
  type: string
  data: Record<string, unknown>
}

interface CodedResult {
  status: "completed" | "blocked" | "failed"
  output?: unknown
  error?: { code: string; message: string }
}

interface CodedBundle {
  CODED_AGENT_IDS: string[]
  runCodedAgent(input: {
    agentId: string
    sessionId: string
    workspace: string
    input: unknown
    llm: (prompt: string) => Promise<string>
    signal?: AbortSignal
    onEvent?: (event: CodedEvent) => void
    dataDir?: string
  }): Promise<CodedResult>
}

export interface CodeAgentHostOptions {
  store: TranscriptStore
  emit: (event: AgentEvent) => void
  createHiddenSession: (session: AgentSession) => Promise<string>
  promptHidden: (engineSessionId: string, prompt: string, signal?: AbortSignal) => Promise<string>
  deleteHiddenSession: (engineSessionId: string) => Promise<void>
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

export class CodeAgentHost {
  private bundle?: CodedBundle
  private readonly controllers = new Map<string, AbortController>()

  constructor(private readonly options: CodeAgentHostOptions) {}

  interrupt(sessionId: string): void {
    this.controllers.get(sessionId)?.abort()
  }

  async load(): Promise<void> {
    if (this.bundle) return
    const entry = resolveBundleEntry()
    if (!entry) {
      throw new Error("未找到 resources/agent-core/index.mjs；请先执行 npm run build:agents-core")
    }
    this.bundle = (await import(pathToFileURL(entry).href)) as CodedBundle
  }

  has(agentId: string | undefined): boolean {
    return Boolean(agentId && this.bundle?.CODED_AGENT_IDS.includes(agentId))
  }

  async run(input: {
    session: AgentSession
    agentId: string
    input: unknown
    text: string
    model?: { provider: string; id: string }
    signal?: AbortSignal
  }): Promise<PromptResult> {
    await this.load()
    const bundle = this.bundle
    if (!bundle) {
      throw new Error("代码智能体运行时未加载")
    }
    const { store, emit } = this.options
    const now = Date.now()
    const user: AgentMessage = {
      id: newId("msg"),
      sessionId: input.session.id,
      role: "user",
      createdAt: now,
      status: "completed",
      parts: [{ type: "text", id: newId("prt"), sessionId: input.session.id, messageId: "", text: input.text }],
    }
    user.parts[0].messageId = user.id
    const assistant: AgentMessage = {
      id: newId("msg"),
      sessionId: input.session.id,
      role: "assistant",
      createdAt: now,
      status: "streaming",
      model: input.model,
      parts: [],
    }
    store.appendMessage(user)
    store.appendMessage(assistant)
    emit({ type: "message.created", message: clone(user) })
    emit({ type: "message.created", message: clone(assistant) })

    input.session.status = "busy"
    store.upsertSession(input.session)
    emit({ type: "session.status", sessionId: input.session.id, status: "busy" })

    let hidden = ""
    const toolParts = new Map<string, AgentPart & { type: "tool" }>()
    const controller = new AbortController()
    this.controllers.set(input.session.id, controller)
    const signal = input.signal ?? controller.signal
    try {
      const result = await bundle.runCodedAgent({
        agentId: input.agentId,
        sessionId: input.session.id,
        workspace: input.session.directory,
        input: input.input,
        signal,
        dataDir: path.join(os.homedir(), ".dataforge", "agent-runtime"),
        // 每一步使用独立的隐藏会话：避免上一轮 prompt 叠加造成上下文重复。
        llm: async (prompt) => {
          hidden = await this.options.createHiddenSession(input.session)
          try {
            return await this.options.promptHidden(hidden, prompt, signal)
          } finally {
            await this.options.deleteHiddenSession(hidden).catch(() => undefined)
            hidden = ""
          }
        },
        onEvent: (event) => this.applyEvent(input.session, assistant, event, toolParts),
      })

      if (result.status === "completed") {
        const text =
          typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? null, null, 2)
        const part: AgentPart = {
          type: "text",
          id: newId("prt"),
          sessionId: input.session.id,
          messageId: assistant.id,
          text,
        }
        assistant.parts.push(part)
        emit({ type: "part.updated", part: clone(part) })
        assistant.status = "completed"
        assistant.completedAt = Date.now()
        emit({ type: "message.updated", message: clone(assistant) })
        return { messageId: assistant.id, status: "completed" }
      }

      const message = result.error?.message ?? `代码智能体运行结束：${result.status}`
      this.fail(input.session, assistant, message)
      return {
        messageId: assistant.id,
        status: "error",
        error: { code: result.error?.code ?? "CODED_AGENT_FAILED", message },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.fail(input.session, assistant, message)
      return { messageId: assistant.id, status: "error", error: { code: "CODED_AGENT_FAILED", message } }
    } finally {
      this.controllers.delete(input.session.id)
      if (hidden) {
        await this.options.deleteHiddenSession(hidden).catch(() => undefined)
      }
      input.session.status = "idle"
      input.session.updatedAt = Date.now()
      store.upsertSession(input.session)
      store.touchMessage(input.session.id)
      emit({ type: "session.status", sessionId: input.session.id, status: "idle" })
    }
  }

  private applyEvent(
    session: AgentSession,
    assistant: AgentMessage,
    event: CodedEvent,
    toolParts: Map<string, AgentPart & { type: "tool" }>,
  ): void {
    const emit = this.options.emit
    const data = event.data
    if (event.type === "subagent.started") {
      const callId = String(data.callId ?? newId("subagent"))
      const part: AgentPart = {
        type: "tool",
        id: newId("prt"),
        sessionId: session.id,
        messageId: assistant.id,
        callId,
        name: "subagent",
        input: { agentId: data.agentId, state: data.state },
        status: "running",
        title: `子智能体 ${String(data.agentId ?? "")}`,
        startedAt: Date.now(),
      }
      assistant.parts.push(part)
      toolParts.set(callId, part)
      emit({ type: "part.updated", part: clone(part) })
      return
    }
    if (event.type === "subagent.completed") {
      const callId = String(data.callId ?? "")
      const part = toolParts.get(callId)
      if (!part) return
      part.status = data.status === "completed" ? "completed" : "error"
      part.output = String(data.output ?? "")
      part.error = part.status === "error" ? String(data.output ?? "子智能体失败") : undefined
      part.endedAt = Date.now()
      emit({ type: "part.updated", part: clone(part) })
      return
    }
    if (event.type === "state.entered") {
      const state = String(data.state ?? "")
      const part: AgentPart = {
        type: "tool",
        id: newId("prt"),
        sessionId: session.id,
        messageId: assistant.id,
        callId: `state:${newId("state")}`,
        name: "state",
        input: { state, from: data.from },
        status: "completed",
        title: state,
        output: state,
        startedAt: Date.now(),
        endedAt: Date.now(),
      }
      assistant.parts.push(part)
      emit({ type: "part.updated", part: clone(part) })
      return
    }
    if (event.type === "tool.started") {
      const callId = String(data.callId ?? newId("call"))
      const part: AgentPart = {
        type: "tool",
        id: newId("prt"),
        sessionId: session.id,
        messageId: assistant.id,
        callId,
        name: String(data.tool ?? "tool"),
        input: (data.input as Record<string, unknown>) ?? {},
        status: "running",
        title: String(data.tool ?? "tool"),
        startedAt: Date.now(),
      }
      assistant.parts.push(part)
      toolParts.set(callId, part)
      emit({ type: "part.updated", part: clone(part) })
      return
    }
    if (event.type === "tool.succeeded" || event.type === "tool.failed") {
      const callId = String(data.callId ?? "")
      const part = toolParts.get(callId)
      if (!part) return
      const failed = event.type === "tool.failed"
      part.status = failed ? "error" : "completed"
      part.output = failed ? String(data.error ?? "工具执行失败") : String(data.output ?? "")
      part.error = failed ? part.output : undefined
      part.endedAt = Date.now()
      emit({ type: "part.updated", part: clone(part) })
    }
  }

  private fail(session: AgentSession, assistant: AgentMessage, message: string): void {
    const part: AgentPart = {
      type: "error",
      id: newId("prt"),
      sessionId: session.id,
      messageId: assistant.id,
      message,
    }
    assistant.parts.push(part)
    assistant.status = "error"
    assistant.completedAt = Date.now()
    this.options.emit({ type: "part.updated", part: clone(part) })
    this.options.emit({ type: "message.updated", message: clone(assistant) })
  }
}

function resolveBundleEntry(): string | null {
  const repo = findRepoRoot(moduleDir(import.meta.url) ?? process.cwd())
  const candidates = [
    process.env.DATAFORGE_RESOURCES_DIR
      ? path.join(process.env.DATAFORGE_RESOURCES_DIR, "agent-core", "index.mjs")
      : "",
    process.resourcesPath ? path.join(process.resourcesPath, "agent-core", "index.mjs") : "",
    repo ? path.join(repo, "resources", "agent-core", "index.mjs") : "",
  ].filter((item): item is string => Boolean(item))
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null
}
