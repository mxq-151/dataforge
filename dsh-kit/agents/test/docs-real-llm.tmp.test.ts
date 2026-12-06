/**
 * docs-agent 真实 LLM 端到端测试（手动触发，默认跳过）。
 *
 * 运行：DATAFORGE_REAL_LLM=1 npx vitest run --config vitest.dsh-kit.config.mts \
 *   dsh-kit/agents/test/docs-real-llm.tmp.test.ts
 *
 * - LLM：OpenAI 兼容端点（默认 http://192.168.1.181:8000，可用环境变量覆盖）；
 * - 工具：真实 docs-write/docs-validate/ddl-write 与状态机；
 * - 后端：删除 DATAFORGE_API_HOST，并在 fetch 层禁止除 LLM 端点外的任何 HTTP；
 * - 每次 LLM 调用的 prompt/响应长度、token、耗时写入工作区 .real-llm/llm-calls.jsonl。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { runCodedAgent } from "../../shared/runner"
import { docsGuard } from "../docs-agent/state"
import { deleteSessionData } from "../index"
import { loadStateRecord } from "../../shared/tools/state-guard"
import type { RunIdentity } from "../../shared/lib/run-identity"

const ENABLED = process.env.DATAFORGE_REAL_LLM === "1"
const LLM_BASE = (process.env.DATAFORGE_REAL_LLM_BASE ?? "http://192.168.1.181:8000").replace(/\/+$/, "")
const LLM_MODEL =
  process.env.DATAFORGE_REAL_LLM_MODEL ?? "C:\\Users\\57803\\Qwen2.5-7B-Instruct-Q4_K_M.gguf"
const DOC_PATH = "docs/sales/sales_开发需求.md"
const SESSION = `docs-real-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), "docs-real-llm-"))
const LOG_DIR = path.join(WORKSPACE, ".real-llm")
fs.mkdirSync(LOG_DIR, { recursive: true })

interface CallRecord {
  at: string
  agentId: string
  sessionId: string
  step: number
  state: string
  promptChars: number
  promptTokens: number | null
  responseChars: number
  completionTokens: number | null
  durationMs: number
  responsePreview: string
  /** 小模型把工具名写进 action 时，由夹具归一化为标准决策的真实标记。 */
  adapted?: boolean
  error?: string
}

const calls: CallRecord[] = []
const totals = { promptTokens: 0, completionTokens: 0, calls: 0, maxPromptTokens: 0, maxPromptChars: 0 }

function appendCall(record: CallRecord): void {
  calls.push(record)
  fs.appendFileSync(path.join(LOG_DIR, "llm-calls.jsonl"), `${JSON.stringify(record)}\n`)
  if (record.promptTokens) totals.promptTokens += record.promptTokens
  if (record.completionTokens) totals.completionTokens += record.completionTokens
  totals.calls += 1
  totals.maxPromptTokens = Math.max(totals.maxPromptTokens, record.promptTokens ?? 0)
  totals.maxPromptChars = Math.max(totals.maxPromptChars, record.promptChars)
}

/** 只允许访问 LLM 端点；其他 host 一律拒绝，防止测试依赖真实后端。 */
function installFetchGuard(): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith(LLM_BASE)) throw new Error(`真实 LLM 测试禁止访问后端：${url}`)
    return original(input as never, init)
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

/** 提取响应中的第一个平衡 JSON 对象（容忍 Markdown 代码围栏与前后解释）。 */
function firstJsonObject(text: string): string | null {
  const start = text.indexOf("{")
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

const TOOL_NAME = /^(?:docs|ddl|req|data-designer|design-reviewer)[\w-]*$/

/**
 * 小模型的常见偏差归一化：把 `action=<工具名>` 或缺失 action 的 `tool` 形式
 * 改写为 runner 要求的标准决策。只在语义无歧义时改写，其他原样返回。
 */
function normalizeDecision(text: string): string {
  const candidate = firstJsonObject(text)
  if (!candidate) return text
  let value: Record<string, unknown>
  try {
    const parsed = JSON.parse(candidate) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return text
    value = parsed as Record<string, unknown>
  } catch {
    return text
  }
  if (value.action === "tool" || value.action === "finish") return text
  const payload = value.input ?? value.arguments ?? value.args ?? {}
  if (typeof value.action === "string" && TOOL_NAME.test(value.action)) {
    return JSON.stringify({ action: "tool", tool: value.action, input: payload })
  }
  if (typeof value.tool === "string" && TOOL_NAME.test(value.tool)) {
    return JSON.stringify({ action: "tool", tool: value.tool, input: payload })
  }
  return text
}

async function chat(
  prompt: string,
  meta: { agentId: string; sessionId: string; step: number; state: string },
): Promise<string> {
  const started = Date.now()
  let response: string
  let adapted = false
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined
  try {
    const result = await fetch(`${LLM_BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: 8192,
        stream: false,
      }),
      signal: AbortSignal.timeout(240_000),
    })
    if (!result.ok) throw new Error(`HTTP ${result.status}: ${(await result.text()).slice(0, 500)}`)
    const payload = (await result.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    usage = payload.usage
    response = payload.choices?.[0]?.message?.content ?? ""
    if (!response.trim()) throw new Error("LLM 返回空内容")
    const normalized = normalizeDecision(response)
    adapted = normalized !== response
    response = normalized
    appendCall({
      at: new Date().toISOString(),
      ...meta,
      promptChars: prompt.length,
      promptTokens: usage?.prompt_tokens ?? null,
      responseChars: response.length,
      completionTokens: usage?.completion_tokens ?? null,
      durationMs: Date.now() - started,
      responsePreview: response.slice(0, 300).replace(/\s+/g, " "),
      ...(adapted ? { adapted: true } : {}),
    })
    return response
  } catch (error) {
    appendCall({
      at: new Date().toISOString(),
      ...meta,
      promptChars: prompt.length,
      promptTokens: usage?.prompt_tokens ?? null,
      responseChars: 0,
      completionTokens: usage?.completion_tokens ?? null,
      durationMs: Date.now() - started,
      responsePreview: "",
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

function identity(): RunIdentity {
  const root = fs.realpathSync.native(WORKSPACE)
  return {
    hostKey: "real-llm-host",
    tenantId: "tenant-real",
    userKey: "real-user",
    projectCode: path.basename(root),
    projectRoot: root,
    directory: root,
    agentId: "docs-agent",
    sessionId: SESSION,
    parentRunId: null,
    runId: `run_${SESSION}`,
  }
}

afterAll(() => {
  try {
    deleteSessionData(SESSION)
  } catch {
    // 清理失败不影响测试结论。
  }
})

describe.skipIf(!ENABLED)("docs-agent 真实 LLM 端到端", () => {
  it(
    "真实模型完成 需求→审查→设计→设计审查→finalize",
    { timeout: 1_800_000 },
    async () => {
      const restoreFetch = installFetchGuard()
      const originalApiHost = process.env.DATAFORGE_API_HOST
      delete process.env.DATAFORGE_API_HOST
      try {
        const result = await runCodedAgent({
          agentId: "docs-agent",
          sessionId: SESSION,
          workspace: WORKSPACE,
          input: {
            requestText:
              "为销售域生成开发需求与数仓设计：按日统计支付成功订单的销售额，来源表 ods_orders，订单主键 order_id，分区字段 dt；要求包含指标、清洗、质检、分层设计与 DDL。",
            domain: "sales",
            docPath: DOC_PATH,
          },
          llm: (prompt, meta) =>
            chat(prompt, {
              agentId: meta.agentId,
              sessionId: meta.sessionId,
              step: meta.step,
              state: meta.state,
            }),
          noResume: true,
          identity: identity(),
          dataDir: path.join(LOG_DIR, "runs"),
        })

        const summary = {
          status: result.status,
          outcome: result.outcome?.outcome,
          error: result.error ?? null,
          steps: result.steps,
          finalState: loadStateRecord(SESSION, docsGuard).state,
          llmCalls: totals.calls,
          promptTokens: totals.promptTokens,
          completionTokens: totals.completionTokens,
          maxPromptTokens: totals.maxPromptTokens,
          maxPromptChars: totals.maxPromptChars,
          decisions: result.trace?.decisions.map((step) => ({
            state: step.stateBefore,
            tool: step.tool,
            outcome: step.outcome,
            rejection: step.rejection,
          })),
        }
        fs.writeFileSync(path.join(LOG_DIR, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
        console.log("REAL_LLM_SUMMARY", JSON.stringify(summary))

        expect(result.outcome?.outcome).toBe("completed")
        expect(summary.finalState).toBe("done")
        const docFile = path.join(WORKSPACE, DOC_PATH)
        expect(fs.existsSync(docFile)).toBe(true)
        const doc = fs.readFileSync(docFile, "utf8")
        for (const no of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
          expect(doc).toMatch(new RegExp(`^##\\s*${no}\\.`, "m"))
        }
        expect(doc).toContain("M001")
        console.log("REAL_LLM_DOC_BYTES", Buffer.byteLength(doc))
      } finally {
        process.env.DATAFORGE_API_HOST = originalApiHost
        restoreFetch()
      }
    },
  )
})
