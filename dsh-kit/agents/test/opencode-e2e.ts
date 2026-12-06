/**
 * opencode 端到端测试的共享夹具（仅供手动触发的 *.tmp.test.ts 使用）。
 *
 * - startLlmProxy：原样转发到真实 LLM，响应字节不改写，只落盘取证；
 * - startScriptedLlm：确定性的 OpenAI 兼容服务，按顺序返回决策；
 * - installFetchGuard：进程内只允许本机 opencode 与 LLM 服务，杜绝后端调用。
 */
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import type { AgentEvent, AgentMessage } from "../../../theia-ext/src/common/agent/domain"

export interface LlmServerHandle {
  port: number
  close: () => Promise<void>
  calls: () => number
}

interface LlmCallLog {
  seq: number
  at: string
  path: string
  model?: string
  stream?: boolean
  status: number
  durationMs: number
  promptChars: number
  messages?: Array<{ role: string; chars: number; text: string }>
  responseText: string
  promptTokens?: number
  completionTokens?: number
  error?: string
}

export function appendJsonl(logDir: string, file: string, value: unknown): void {
  fs.appendFileSync(path.join(logDir, file), `${JSON.stringify(value)}\n`)
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part: any) => (part?.type === "text" ? String(part.text ?? "") : ""))
    .join("")
}

/** SSE 流式响应里逐块累积 assistant 文本，仅用于日志。 */
function collectSseText(raw: string, state: { text: string; usage?: any }): void {
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    try {
      const chunk = JSON.parse(payload) as any
      const delta = chunk?.choices?.[0]?.delta?.content
      if (typeof delta === "string") state.text += delta
      if (chunk?.usage) state.usage = chunk.usage
    } catch {
      // 非 JSON 心跳行忽略。
    }
  }
}

export function listen(server: http.Server): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      resolve({
        port,
        close: () => new Promise<void>(done => server.close(() => done()))
      })
    })
  })
}

/** 原样转发到真实 LLM；只在响应结束后解析副本落盘。 */
export async function startLlmProxy(options: {
  targetBase: string
  logDir: string
}): Promise<LlmServerHandle> {
  let calls = 0
  const target = new URL(options.targetBase)
  const server = http.createServer((req, res) => {
    const started = Date.now()
    const seq = ++calls
    const chunks: Buffer[] = []
    req.on("data", chunk => chunks.push(chunk))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      let request: any
      try {
        request = JSON.parse(body.toString("utf8"))
      } catch {
        request = undefined
      }
      const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: target.host }
      // 日志需要明文：不透传压缩协商。
      delete headers["accept-encoding"]
      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: `${target.pathname.replace(/\/+$/, "")}${req.url ?? "/"}`,
          method: req.method,
          headers
        },
        response => {
          res.writeHead(response.statusCode ?? 502, response.headers)
          const contentType = String(response.headers["content-type"] ?? "")
          const isStream = contentType.includes("text/event-stream")
          const collected: Buffer[] = []
          const sse = { text: "", usage: undefined as any }
          response.on("data", chunk => {
            collected.push(chunk)
            if (isStream) collectSseText(chunk.toString("utf8"), sse)
            res.write(chunk)
          })
          response.on("end", () => {
            res.end()
            const raw = Buffer.concat(collected).toString("utf8")
            let responseText = sse.text
            let usage = sse.usage
            if (!isStream) {
              try {
                const payload = JSON.parse(raw) as any
                responseText = String(payload?.choices?.[0]?.message?.content ?? "")
                usage = payload?.usage
              } catch {
                responseText = ""
              }
            }
            const messages = Array.isArray(request?.messages)
              ? request.messages.map((message: any) => {
                  const text = messageText(message?.content)
                  return { role: String(message?.role ?? ""), chars: text.length, text: text.slice(0, 4000) }
                })
              : undefined
            const record: LlmCallLog = {
              seq,
              at: new Date(started).toISOString(),
              path: String(req.url ?? ""),
              model: request?.model,
              stream: request?.stream === true,
              status: response.statusCode ?? 0,
              durationMs: Date.now() - started,
              promptChars: messages?.reduce((sum, item) => sum + item.chars, 0) ?? 0,
              messages,
              responseText: responseText.slice(0, 4000),
              ...(usage?.prompt_tokens !== undefined ? { promptTokens: usage.prompt_tokens } : {}),
              ...(usage?.completion_tokens !== undefined ? { completionTokens: usage.completion_tokens } : {})
            }
            appendJsonl(options.logDir, "llm-calls.jsonl", record)
          })
        }
      )
      upstream.on("error", error => {
        appendJsonl(options.logDir, "llm-calls.jsonl", {
          seq,
          at: new Date(started).toISOString(),
          path: String(req.url ?? ""),
          status: 0,
          durationMs: Date.now() - started,
          promptChars: body.length,
          responseText: "",
          error: error.message
        } satisfies LlmCallLog)
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" })
        res.end(`proxy error: ${error.message}`)
      })
      upstream.end(body)
    })
  })
  const handle = await listen(server)
  return { ...handle, calls: () => calls }
}

/** 确定性的 OpenAI 兼容服务：顺序返回决策，支持流式与非流式。 */
export async function startScriptedLlm(options: {
  steps: string[]
  logDir: string
  modelId: string
}): Promise<LlmServerHandle> {
  let index = 0
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: [{ id: options.modelId, object: "model" }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on("data", chunk => chunks.push(chunk))
    req.on("end", () => {
      let body: any = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {
        body = {}
      }
      const prompt = messageText(body?.messages?.at(-1)?.content)
      const content = options.steps[index]
      if (!content) {
        appendJsonl(options.logDir, "scripted-calls.jsonl", {
          seq: index + 1,
          error: "unexpected extra call",
          promptTail: prompt.slice(-400)
        })
        res.writeHead(500, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: `unexpected call ${index + 1}` } }))
        return
      }
      index += 1
      const parsed = JSON.parse(content) as Record<string, unknown>
      appendJsonl(options.logDir, "scripted-calls.jsonl", {
        seq: index,
        action: parsed.action,
        tool: parsed.tool,
        promptChars: prompt.length,
        promptTail: prompt.slice(-200)
      })
      const created = Math.floor(Date.now() / 1000)
      if (body.stream === false) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: `chatcmpl-script-${index}`,
            object: "chat.completion",
            created,
            model: options.modelId,
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }
          })
        )
        return
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive"
      })
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-script-${index}`,
          object: "chat.completion.chunk",
          created,
          model: options.modelId,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]
        })}\n\n`
      )
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-script-${index}`,
          object: "chat.completion.chunk",
          created,
          model: options.modelId,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }
        })}\n\n`
      )
      res.write("data: [DONE]\n\n")
      res.end()
    })
  })
  const handle = await listen(server)
  return { ...handle, calls: () => index }
}

/** 只允许本机 opencode 与 LLM 服务；任何后端地址都直接失败。 */
export function installFetchGuard(allowed: string[]): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (!allowed.some(prefix => url.startsWith(prefix))) {
      throw new Error(`opencode 真实测试禁止访问后端：${url}`)
    }
    return original(input as never, init)
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

export function summarizeEvent(event: AgentEvent): Record<string, unknown> {
  if (event.type === "part.updated") {
    const part = event.part
    if (part.type === "tool") {
      return {
        type: event.type,
        part: {
          name: part.name,
          title: part.title,
          status: part.status,
          input: part.input,
          output: String(part.output ?? "").slice(0, 300),
          error: part.error
        }
      }
    }
    return { type: event.type, part: { type: part.type, text: String((part as any).text ?? "").slice(0, 300) } }
  }
  if (event.type === "session.status") return { type: event.type, status: event.status }
  if (event.type === "engine.error") return { type: event.type, error: event.error }
  return { type: event.type }
}

export function assistantText(messages: AgentMessage[]): string {
  const message = [...messages].reverse().find(item => item.role === "assistant")
  return (message?.parts ?? []).map(part => (part.type === "text" ? part.text : "")).join("\n")
}

export function scriptedDecision(tool: string, input: Record<string, unknown>): string {
  return JSON.stringify({ action: "tool", tool, input })
}
