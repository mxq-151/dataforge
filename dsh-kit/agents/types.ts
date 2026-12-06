/**
 * agents 的公共类型。
 *
 * 这里只放「运行时契约」：智能体、状态机、工具调用。
 * 不出现任何 opencode / Theia 类型，保证 core 可以独立打包与测试。
 */
import type { z } from "zod"

export const AGENT_IDS = [
  "docs-agent",
  "code-agent",
  "onto-agent",
  "task-agent",
  "data-agent",
  "general-agent",
] as const

export type AgentId = (typeof AGENT_IDS)[number]

export type RunStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "blocked"
  | "failed"
  | "cancelled"

export type ToolCallStatus = "pending" | "running" | "succeeded" | "failed" | "skipped"

export type LlmAttemptStatus = "ok" | "parse_error" | "schema_error" | "transport_error"

export interface Clock {
  now(): number
}

export interface IdGenerator {
  next(prefix: string): string
}

export interface RuntimeEvent {
  /** 单调递增，用于 SSE replay（同一 session 内）。 */
  seq: number
  id: string
  type: string
  at: number
  sessionId: string
  runId: string
  agentId: AgentId | string
  data: Record<string, unknown>
}

export interface ToolCallRecord {
  id: string
  tool: string
  state: string
  status: ToolCallStatus
  attempt: number
  input: unknown
  output?: unknown
  error?: { code: string; message: string }
  startedAt?: number
  endedAt?: number
}

export interface LlmAttemptRecord {
  attempt: number
  label: string
  status: LlmAttemptStatus
  startedAt: number
  endedAt: number
  /** 解析/校验错误；transport_error 时为传输错误。 */
  errors: string[]
  /** 原始响应摘要（截断，不含密钥）。 */
  responsePreview?: string
}

export interface StateTransitionRecord {
  from: string
  to: string
  at: number
  reason?: string
}

export interface RunRecord {
  id: string
  sessionId: string
  agentId: AgentId | string
  status: RunStatus
  state: string
  input: unknown
  output?: unknown
  error?: { code: string; message: string; detail?: unknown }
  /** run 级钉定的发布版；不得进入提示词或对外产物。 */
  publishVersion?: number
  steps: number
  maxSteps: number
  createdAt: number
  updatedAt: number
  completedAt?: number
  transitions: StateTransitionRecord[]
  toolCalls: ToolCallRecord[]
  llmAttempts: LlmAttemptRecord[]
  events: RuntimeEvent[]
  pendingQuestion?: string
  handoff?: { toAgent: string; input: unknown }
}

export interface AgentSessionRecord {
  id: string
  agentId: AgentId | string
  title: string
  workspace: string
  model?: ModelConfig
  /** 所属发布版；创建会话时钉定。 */
  publishVersion?: number
  createdAt: number
  updatedAt: number
  runs: string[]
  messages: Array<{ role: "user" | "assistant"; text: string; at: number; runId?: string }>
}

export interface ModelConfig {
  provider?: string
  id: string
  apiKey?: string
  baseUrl?: string
  temperature?: number
  maxTokens?: number
}

export interface StateDefinition {
  name: string
  /** 本状态允许调用的工具名；省略表示不限制（仍受 agent.tools 约束）。 */
  allowedTools?: string[]
  /** 进入本状态前必须已成功的工具（按 run 历史判断）。 */
  requireToolSuccess?: string[]
  /** 允许转移到的状态。空数组表示终止态。 */
  transitions: string[]
  terminal?: boolean
}

export interface ToolContext {
  sessionId: string
  runId: string
  agentId: AgentId | string
  state: string
  workspace: string
  backend: unknown
  /** 本轮 run 的原始输入；工具可用它读取调用方交接的上下文（如 expectedTables）。 */
  input?: unknown
  /** guard 已加载的当前 facts（只读快照）。 */
  guardFacts?: Record<string, unknown>
  signal?: AbortSignal
  publishVersion?: number
}

export interface ToolDefinition<TInput = unknown, TOutput = unknown> {
  name: string
  description: string
  inputSchema: z.ZodType<TInput>
  /** 输出 schema；继承工具返回形态不固定时可用 z.unknown()。 */
  outputSchema?: z.ZodType<TOutput>
  execute(input: TInput, ctx: ToolContext): Promise<TOutput> | TOutput
  timeoutMs?: number
  /** 仅对抛异常/超时重试；业务 ok=false 不自动重试。 */
  retry?: number
  /** 失败后直接终止 run 的错误码（例如交接指纹不一致）。 */
  fatalCodes?: string[]
  /**
   * 工具结果序列化字节上限；默认 8KB。
   * 读取大正文的工具必须放宽，否则统一信封会把长字符串收窄成 200 字符。
   */
  maxResultBytes?: number
  /** 写入下一步提示词时工具结果的最大字符数；默认 8,000。 */
  maxResultChars?: number
}

export interface AgentDefinition<TInput = unknown, TOutput = unknown> {
  id: AgentId
  name: string
  description: string
  inputSchema: z.ZodType<TInput>
  outputSchema: z.ZodType<TOutput>
  initialState: string
  states: Record<string, StateDefinition>
  tools: ToolDefinition[]
  /** 系统提示词；可引用状态机与工具清单。 */
  systemPrompt: (context: { agent: AgentDefinition<TInput, TOutput>; state: string }) => string
  buildUserMessage?: (input: TInput, context: { agent: AgentDefinition<TInput, TOutput> }) => string
  maxSteps?: number
  timeoutMs?: number
  /**
   * 完全确定性的执行入口（如 onto-agent 的 unit 循环）。
   * 返回时 engine 直接校验 outputSchema，不再走 LLM 决策循环。
   */
  run?: (context: DeterministicRunContext<TInput>) => Promise<TOutput>
}

export interface DeterministicRunContext<TInput> {
  input: TInput
  sessionId: string
  runId: string
  workspace: string
  publishVersion?: number
  backend: unknown
  /** 记录状态转移（写 run + 发事件）。 */
  enter(state: string, reason?: string): Promise<void>
  /** 调用本智能体注册的工具（同样走 ToolRuntime 状态流转）。 */
  callTool<T = unknown>(name: string, input: unknown): Promise<T>
  /** 请求结构化 LLM（带修复重试）。 */
  askLlm<T>(schema: z.ZodType<T>, request: { label: string; system?: string; messages: Array<{ role: "system" | "user" | "assistant"; content: string }> }): Promise<T>
  signal?: AbortSignal
}
