/**
 * OpenAI Chat Completions 兼容的直连模型网关。
 *
 * 只发送一个完整 prompt，不注册工具、不启用模型侧 Agent 循环；JSON 决策解析、
 * 工具执行与状态推进仍在 runner。适用于 DeepSeek、OpenAI、Ollama、LM Studio、
 * vLLM 等兼容 /chat/completions 的端点。
 */
import type { LlmCompletion, LlmGateway, LlmUsage } from "./llm-gateway"

export interface OpenAICompatibleLlmGatewayOptions {
  model: string
  /** API 根地址或完整 chat/completions URL。 */
  baseUrl: string
  apiKey?: string
  providerId?: string
  timeoutMs?: number
  temperature?: number
  maxTokens?: number
  /** 思考强度；off 表示不下发该字段，其余按 OpenAI 兼容字段透传。 */
  reasoningEffort?: "off" | "low" | "high" | "max"
  fetch?: typeof fetch
}

interface ChatCompletionResponse {
  id?: string
  model?: string
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null
    }
    text?: string
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_cache_hit_tokens?: number
    prompt_tokens_details?: {
      cached_tokens?: number
      cache_read_tokens?: number
      cache_write_tokens?: number
    }
    completion_tokens_details?: {
      reasoning_tokens?: number
    }
  }
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/** 接受根地址、版本化地址或完整端点；非标准代理可直接传完整 URL。 */
export function chatCompletionsUrl(baseUrl: string): string {
  const raw = baseUrl.trim()
  if (!raw) throw new Error("E_LLM_CONFIG: 直连模型网关缺少 baseUrl")
  const withoutSlash = raw.replace(/\/+$/, "")
  if (/\/chat\/completions$/i.test(withoutSlash)) return withoutSlash
  try {
    const url = new URL(withoutSlash)
    if (!/^https?:$/.test(url.protocol)) throw new Error("protocol")
    if (/\/v\d+$/i.test(url.pathname)) return `${withoutSlash}/chat/completions`
    return `${withoutSlash}/v1/chat/completions`
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("E_LLM_CONFIG")) throw error
    throw new Error("E_LLM_CONFIG: 直连模型 baseUrl 必须是有效的 http(s) 地址")
  }
}

type ChatChoice = NonNullable<ChatCompletionResponse["choices"]>[number]
type ChatContent = NonNullable<ChatChoice["message"]>["content"]

function responseText(content: ChatContent): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && part.type === "text" ? String(part.text ?? "") : ""))
      .join("")
  }
  return ""
}

function mapUsage(raw: NonNullable<ChatCompletionResponse["usage"]>, response: ChatCompletionResponse, options: OpenAICompatibleLlmGatewayOptions): Partial<LlmUsage> {
  const prompt = finiteNumber(raw.prompt_tokens)
  const completion = finiteNumber(raw.completion_tokens)
  const reasoning = finiteNumber(raw.completion_tokens_details?.reasoning_tokens)
  const cacheRead = finiteNumber(
    raw.prompt_tokens_details?.cached_tokens ??
      raw.prompt_tokens_details?.cache_read_tokens ??
      raw.prompt_cache_hit_tokens,
  )
  const cacheWrite = finiteNumber(raw.prompt_tokens_details?.cache_write_tokens)
  // OpenAI 兼容口径中 prompt_tokens 通常已包含缓存 token。这里拆成冷输入、
  // 缓存读、缓存写，避免汇总时把同一部分重复计入；reasoning 从输出中拆出。
  const input = Math.max(0, prompt - cacheRead - cacheWrite)
  const output = Math.max(0, completion - reasoning)
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: finiteNumber(raw.total_tokens) || prompt + completion,
    cost: 0,
    messages: 1,
    modelId: response.model ?? options.model,
    providerId: options.providerId ?? null,
    ...(response.id ? { messageIds: [response.id] } : {}),
  }
}

function errorMessageFromBody(body: string): string {
  if (!body) return ""
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown }
    if (typeof parsed.error === "string") return parsed.error
    if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return parsed.error.message
    }
    if (typeof parsed.message === "string") return parsed.message
  } catch {
    // 非 JSON 错误页只截取少量文本，避免把整页 HTML 带入 trace。
  }
  return body.replace(/\s+/g, " ").trim().slice(0, 300)
}

function scrubSecret(message: string, apiKey?: string): string {
  let result = message
  if (apiKey) result = result.split(apiKey).join("***")
  result = result.replace(/Bearer\s+[^\s,;]+/gi, "Bearer ***")
  return result.slice(0, 500)
}

export function createOpenAICompatibleLlmGateway(options: OpenAICompatibleLlmGatewayOptions): LlmGateway {
  if (!options.model?.trim()) throw new Error("E_LLM_CONFIG: 直连模型网关缺少 model")
  const endpoint = chatCompletionsUrl(options.baseUrl)
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== "function") throw new Error("E_LLM_CONFIG: 当前运行环境没有 fetch")

  return {
    id: "openai-compatible",
    async complete(request) {
      const controller = new AbortController()
      const timeoutMs = options.timeoutMs ?? 30 * 60_000
      const timer = setTimeout(() => controller.abort(new Error("E_LLM_TIMEOUT")), timeoutMs)
      const onAbort = (): void => controller.abort(request.signal?.reason)
      if (request.signal?.aborted) onAbort()
      else request.signal?.addEventListener("abort", onAbort, { once: true })

      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: options.model,
            messages: [{ role: "user", content: request.prompt }],
            stream: false,
            ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
            ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
            ...(options.reasoningEffort && options.reasoningEffort !== "off"
              ? { reasoning_effort: options.reasoningEffort }
              : {}),
          }),
          signal: controller.signal,
        })
        const body = await response.text()
        if (!response.ok) {
          const detail = scrubSecret(errorMessageFromBody(body), options.apiKey)
          throw new Error(`E_LLM_HTTP: 模型接口返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`)
        }
        let payload: ChatCompletionResponse
        try {
          payload = JSON.parse(body) as ChatCompletionResponse
        } catch {
          throw new Error("E_LLM_PROTOCOL: 模型接口返回的不是有效 JSON")
        }
        const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
        if (!choice) throw new Error("E_LLM_PROTOCOL: 模型响应缺少 choices")
        const text = responseText(choice.message?.content) || choice.text || ""
        const completion: LlmCompletion = { text }
        if (payload.usage && typeof payload.usage === "object") {
          completion.usage = mapUsage(payload.usage, payload, options)
        }
        return completion
      } catch (error) {
        if (request.signal?.aborted) throw error
        if (controller.signal.aborted) throw new Error(`E_LLM_TIMEOUT: 模型请求超过 ${timeoutMs}ms`)
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith("E_LLM_")) throw new Error(scrubSecret(message, options.apiKey))
        throw new Error(`E_LLM_TRANSPORT: 模型请求失败：${scrubSecret(message, options.apiKey)}`)
      } finally {
        clearTimeout(timer)
        request.signal?.removeEventListener("abort", onAbort)
      }
    },
  }
}
