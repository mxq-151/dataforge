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

export interface HiddenLlmUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  cost: number
  messages: number
  modelId?: string | null
  providerId?: string | null
  messageIds?: string[]
}

export interface HiddenLlmCompletion {
  text: string
  usage?: HiddenLlmUsage
}

interface CodedResult {
  status: "completed" | "blocked" | "failed"
  output?: unknown
  error?: { code: string; message: string }
}

interface CodedBundle {
  CODED_AGENT_IDS: string[]
  configureAgentBackend?(options: { apiHost?: string; authToken?: string }): void
  runCodedAgent(input: {
    agentId: string
    sessionId: string
    workspace: string
    input: unknown
    llm: (prompt: string, meta: { runId: string; agentId: string; step: number; state: string }) => Promise<string | HiddenLlmCompletion>
    signal?: AbortSignal
    onEvent?: (event: CodedEvent) => void
    dataDir?: string
    parentRunId?: string
    depth?: number
    userKey?: string
    tenantId?: string
    hostKey?: string
    projectCode?: string
    projectRoot?: string
    directory?: string
    noResume?: boolean
    tombstonedSessionIds?: string[]
  }): Promise<CodedResult & {
    outcome?: {
      outcome: string
      question?: string
      answer?: string
      reason?: string
      missingCapability?: string
      handoff?: unknown
      errorCode?: string
      state?: string
      unresolvedIssues?: unknown[]
    }
    recovery?: { kind: string; sessionId?: string; stale?: boolean; score?: number }
  }>
  deleteSessionData?(sessionId: string): void
}

export interface CodeAgentHostOptions {
  store: TranscriptStore
  emit: (event: AgentEvent) => void
  createHiddenSession: (session: AgentSession) => Promise<string>
  promptHidden: (engineSessionId: string, prompt: string, signal?: AbortSignal) => Promise<string | HiddenLlmCompletion>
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

  deleteSessionData(sessionId: string): void {
    try {
      this.bundle?.deleteSessionData?.(sessionId)
    } catch {
      // 清理失败不影响会话删除。
    }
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
    backend?: { host?: string; authToken?: string }
    identity?: {
      userKey?: string
      tenantId?: string
      hostKey?: string
      projectCode?: string
      projectRoot?: string
    }
    noResume?: boolean
    tombstonedSessionIds?: string[]
    signal?: AbortSignal
  }): Promise<PromptResult> {
    await this.load()
    const bundle = this.bundle
    if (!bundle) {
      throw new Error("代码智能体运行时未加载")
    }
    // 每次运行同步最新登录令牌；configure 只改进程内公共库，不写盘、不进提示词。
    bundle.configureAgentBackend?.({
      apiHost: input.backend?.host,
      authToken: input.backend?.authToken,
    })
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
        userKey: input.identity?.userKey,
        tenantId: input.identity?.tenantId,
        hostKey: input.identity?.hostKey ?? input.backend?.host,
        projectCode: input.identity?.projectCode,
        projectRoot: input.identity?.projectRoot ?? input.session.directory,
        directory: input.session.directory,
        noResume: input.noResume,
        tombstonedSessionIds: input.tombstonedSessionIds,
        // 每一步使用独立的隐藏会话：避免上一轮 prompt 叠加造成上下文重复。
        llm: async (prompt) => {
          hidden = await this.options.createHiddenSession(input.session)
          try {
            return await this.options.promptHidden(hidden, prompt, signal)
          } finally {
            // promptHidden 已读完消息与 token；这里删除的是一次性隐藏会话，
            // 不会影响外层会话的时间线，也不会中断 usage 归属。
            await this.options.deleteHiddenSession(hidden).catch(() => undefined)
            hidden = ""
          }
        },
        onEvent: (event) => this.applyEvent(input.session, assistant, event, toolParts),
      })

      const controlText = formatControlOutcome(result.outcome, result.recovery)
      if (controlText && result.outcome?.outcome !== "completed") {
        const part: AgentPart = {
          type: "text",
          id: newId("prt"),
          sessionId: input.session.id,
          messageId: assistant.id,
          text: controlText,
        }
        assistant.parts.push(part)
        emit({ type: "part.updated", part: clone(part) })
        assistant.status = "completed"
        assistant.completedAt = Date.now()
        emit({ type: "message.updated", message: clone(assistant) })
        if (result.status === "failed") {
          return {
            messageId: assistant.id,
            status: "error" as const,
            error: { code: result.error?.code ?? "CODED_AGENT_FAILED", message: controlText },
          }
        }
        return { messageId: assistant.id, status: "completed" as const }
      }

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

export function formatControlOutcome(
  outcome: {
    outcome: string
    question?: string
    answer?: string
    reason?: string
    missingCapability?: string
    handoff?: unknown
    errorCode?: string
    unresolvedIssues?: unknown[]
  } | undefined,
  recovery?: { kind: string; sessionId?: string; stale?: boolean; score?: number },
): string {
  const recoveryPrefix = recovery?.sessionId
    ? `> 已${recovery.kind === "clarify" ? "找到候选上次会话" : "恢复上次进度"}：${recovery.sessionId}${recovery.stale ? "（部分产物已失效，需重新校验）" : ""}\n\n`
    : ""
  if (!outcome) return ""
  switch (outcome.outcome) {
    case "needs_input":
      return `${recoveryPrefix}${outcome.question ?? "需要补充信息后才能继续。"}`
    case "answered":
      return `${recoveryPrefix}${outcome.answer ?? "已完成只读检查。"}`
    case "handed_off":
      return `${recoveryPrefix}建议移交：${JSON.stringify(outcome.handoff, null, 2)}`
    case "unsupported":
      return `当前能力不可用：${outcome.reason ?? outcome.missingCapability ?? "缺少必要接口"}`
    case "blocked": {
      const issues = Array.isArray(outcome.unresolvedIssues)
        ? outcome.unresolvedIssues.slice(0, 8).map((issue) => {
            const item = issue as Record<string, unknown>
            return `- ${String(item.code ?? "ISSUE")}: ${String(item.message ?? "")}`
          }).join("\n")
        : ""
      return `${recoveryPrefix}任务已阻断（${outcome.errorCode ?? "E_BLOCKED"}）${issues ? `\n${issues}` : ""}`
    }
    case "cancelled":
      return "运行已取消，已保留当前产物与恢复点。"
    default:
      return ""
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
