import { afterEach, describe, expect, it, vi } from "vitest"
import { chatCompletionsUrl, createOpenAICompatibleLlmGateway } from "../../shared/lib/openai-compatible-llm-gateway"
import { runCodedAgent } from "../../shared/runner"
import { resetStateForTest } from "../../shared/tools/state-guard"
import { taskGuard } from "../../shared/registry"

const sessionId = `llm-gateway-test-${Date.now()}`

afterEach(() => {
  resetStateForTest(sessionId, taskGuard)
  vi.restoreAllMocks()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const request = {
  prompt: "只返回结构化决策",
  meta: {
    runId: "run_test",
    agentId: "task-agent",
    sessionId,
    step: 1,
    state: "triage",
  },
}

describe("OpenAI 兼容模型网关", () => {
  it("归一化根地址、版本地址和完整端点", () => {
    expect(chatCompletionsUrl("https://api.deepseek.com")).toBe("https://api.deepseek.com/v1/chat/completions")
    expect(chatCompletionsUrl("https://api.deepseek.com/v1/")).toBe("https://api.deepseek.com/v1/chat/completions")
    expect(chatCompletionsUrl("http://127.0.0.1:8000/v1/chat/completions")).toBe(
      "http://127.0.0.1:8000/v1/chat/completions",
    )
    expect(() => chatCompletionsUrl("not-a-url")).toThrow(/E_LLM_CONFIG/)
  })

  it("发送单 prompt、不启用工具循环，并映射缓存与 reasoning usage", async () => {
    const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) =>
      jsonResponse({
        id: "chatcmpl_1",
        model: "deepseek-test",
        choices: [{ message: { content: "{\"action\":\"finish\"}" } }],
        usage: {
          prompt_tokens: 1100,
          completion_tokens: 80,
          total_tokens: 1180,
          prompt_cache_hit_tokens: 900,
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      }),
    )
    const gateway = createOpenAICompatibleLlmGateway({
      model: "deepseek-test",
      baseUrl: "https://example.test/v1",
      apiKey: "sk-secret",
      providerId: "deepseek",
      temperature: 0.2,
      maxTokens: 4096,
      fetch: fetchMock,
    })

    const completion = await gateway.complete(request)
    expect(completion.text).toBe('{"action":"finish"}')
    expect(completion.usage).toMatchObject({
      input: 200,
      output: 60,
      reasoning: 20,
      cacheRead: 900,
      cacheWrite: 0,
      total: 1180,
      messages: 1,
      modelId: "deepseek-test",
      providerId: "deepseek",
      messageIds: ["chatcmpl_1"],
    })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe("https://example.test/v1/chat/completions")
    expect(init?.headers).toMatchObject({ Authorization: "Bearer sk-secret" })
    const body = JSON.parse(String(init?.body))
    expect(body).toEqual({
      model: "deepseek-test",
      messages: [{ role: "user", content: request.prompt }],
      stream: false,
      temperature: 0.2,
      max_tokens: 4096,
    })
    expect(body.tools).toBeUndefined()
  })

  it("优先读取 OpenAI cached_tokens，并对 HTTP 错误中的密钥脱敏", async () => {
    const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) =>
      jsonResponse({ error: { message: "bad key sk-secret" } }, 401),
    )
    const gateway = createOpenAICompatibleLlmGateway({
      model: "m",
      baseUrl: "http://localhost:1234/v1",
      apiKey: "sk-secret",
      fetch: fetchMock,
    })
    await expect(gateway.complete(request)).rejects.toThrow(/E_LLM_HTTP.*401/)
    await expect(gateway.complete(request)).rejects.not.toThrow(/sk-secret/)
  })
})

describe("runner 模型网关注入", () => {
  it("使用 gateway.complete 并传递 meta/signal，兼容旧 llm 类型", async () => {
    const controller = new AbortController()
    const complete = vi.fn(async (input: typeof request & { signal?: AbortSignal }) => {
      expect(input.signal).toBe(controller.signal)
      return {
        text: JSON.stringify({
          action: "tool",
          tool: "task-finalize",
          input: { kind: "chat", summary: "hi", reply: "hello" },
        }),
        usage: { input: 10, output: 5, total: 15 },
      }
    })
    const legacyLlm = vi.fn(async () => "should-not-be-called")
    const result = await runCodedAgent({
      agentId: "task-agent",
      sessionId,
      workspace: "/tmp",
      input: { text: "你好" },
      gateway: { id: "test-gateway", complete },
      llm: legacyLlm,
      signal: controller.signal,
    })

    expect(result.status).toBe("completed")
    expect(complete).toHaveBeenCalledOnce()
    expect(complete.mock.calls[0][0].meta).toMatchObject({
      runId: expect.any(String),
      agentId: "task-agent",
      sessionId,
      step: 1,
      state: "triage",
    })
    expect(legacyLlm).not.toHaveBeenCalled()
    expect(result.trace?.usage).toMatchObject({ input: 10, output: 5, total: 15, available: true })
  })

  it("未提供 gateway/llm 时返回明确错误", async () => {
    const result = await runCodedAgent({
      agentId: "task-agent",
      sessionId,
      workspace: "/tmp",
      input: { text: "你好" },
    })
    expect(result.status).toBe("failed")
    expect(result.error?.code).toBe("E_LLM_GATEWAY_REQUIRED")
  })
})
