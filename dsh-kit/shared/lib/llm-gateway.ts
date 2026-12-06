/**
 * 模型网关：runner 只依赖“输入完整 prompt，返回文本与真实 usage”的补全能力。
 *
 * 不在这里定义 tools / ReAct / 多轮消息循环；工具选择、执行、状态推进仍由
 * runner 与 state-guard 负责。宿主可以注入 opencode、OpenAI 兼容接口或其他实现。
 */
export interface LlmUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  cost: number
  /** 一次 runner 决策对应的模型消息数；网关内部可聚合多条提供方消息。 */
  messages: number
  modelId?: string | null
  providerId?: string | null
  messageIds?: string[]
}

export interface LlmCompletion {
  text: string
  usage?: Partial<LlmUsage>
}

export interface LlmRequestMeta {
  runId: string
  agentId: string
  sessionId: string
  step: number
  state: string
}

export interface LlmRequest {
  prompt: string
  meta: LlmRequestMeta
  signal?: AbortSignal
}

export interface LlmGateway {
  readonly id: string
  complete(request: LlmRequest): Promise<LlmCompletion>
}

/** 兼容既有调用方的函数形式；新代码优先使用 LlmGateway。 */
export type LlmPromptFunction = (
  prompt: string,
  meta: LlmRequestMeta,
  signal?: AbortSignal,
) => Promise<string | LlmCompletion>
