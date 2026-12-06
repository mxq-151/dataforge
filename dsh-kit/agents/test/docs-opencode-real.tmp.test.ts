/**
 * docs-agent 经 opencode 的端到端测试（手动触发，默认跳过）。
 *
 * 两种模式：
 *   1) 真实模型：DATAFORGE_REAL_OPENCODE=1
 *      OpencodeAdapter → CodeAgentHost → agents-core → 隐藏 opencode 会话
 *      → 本地 OpenAI 兼容 LLM（默认 http://192.168.1.181:8000）。
 *   2) 脚本化 LLM：DATAFORGE_REAL_OPENCODE=1 DATAFORGE_REAL_OPENCODE_SCRIPT=1
 *      同一 opencode 链路，只把模型换成确定性的 OpenAI 兼容脚本服务，
 *      用于验证适配器/状态机/工具链本身能完整跑通。
 *
 * 取证：
 * - 独立端口启动 opencode sidecar，不触碰用户已在运行的 4099 实例；
 * - 进程内 fetch 只允许本机 opencode 与 LLM 服务，杜绝后端调用；
 * - 真实模式通过代理原样转发，不修改模型输出；提示词/回复/用量写入
 *   工作区 .opencode-real/llm-calls.jsonl，用于区分链路失败与模型不守协议。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { OpencodeAdapter } from "../../../theia-ext/src/node/agent/adapters/opencode"
import { TranscriptStore } from "../../../theia-ext/src/node/agent/store"
import { opencodeConfigContent } from "../../../theia-ext/src/node/agent/engines/opencode-spec"
import type { EngineRuntimeConfig } from "../../../theia-ext/src/common/agent/engine"
import type { AgentEvent, AgentMessage } from "../../../theia-ext/src/common/agent/domain"
import { docsGuard } from "../docs-agent/state"
import { loadStateRecord } from "../../shared/tools/state-guard"

const ENABLED = process.env.DATAFORGE_REAL_OPENCODE === "1"
const SCRIPTED = process.env.DATAFORGE_REAL_OPENCODE_SCRIPT === "1"
const REPO_ROOT = process.cwd()
const OC_BIN =
  process.env.DATAFORGE_OPENCODE_BIN ??
  path.join(REPO_ROOT, "electron-app", "resources", "binaries", "opencode-darwin-arm64")
const OC_PORT = Number(process.env.DATAFORGE_REAL_OPENCODE_PORT ?? 4103)
const LLM_BASE = (process.env.DATAFORGE_REAL_LLM_BASE ?? "http://192.168.1.181:8000").replace(/\/+$/, "")
const LLM_MODEL = process.env.DATAFORGE_REAL_LLM_MODEL ?? "qwen2.5-7b"

// 工作区在 runFlow 内按需创建：默认跳过时不在系统临时目录留下垃圾。
let WORKSPACE = ""
let LOG_DIR = ""

const DOC_PATH = "docs/sales/sales_开发需求.md"
const DDL_PATH = "ddls/hive/ddl_orders.sql"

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

let callSeq = 0
let scriptedCount = 0

function appendJsonl(file: string, value: unknown): void {
  fs.appendFileSync(path.join(LOG_DIR, file), `${JSON.stringify(value)}\n`)
}

function messageText(content: unknown): string {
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

/**
 * 原样转发到真实 LLM 的取证代理。响应字节直接回给 opencode，不做任何改写；
 * 只在响应结束后解析一份副本用于落盘。
 */
function startLlmProxy(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const started = Date.now()
    const seq = ++callSeq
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
      const target = new URL(LLM_BASE)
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
            appendJsonl("llm-calls.jsonl", record)
          })
        }
      )
      upstream.on("error", error => {
        appendJsonl("llm-calls.jsonl", {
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
  return listen(server)
}

function listen(server: http.Server): Promise<{ port: number; close: () => Promise<void> }> {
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

// ---------------------------------------------------------------------------
// 脚本化 LLM：与 docs-full-flow.mock 相同的 17 步决策，经 opencode 下发。
// ---------------------------------------------------------------------------

const CHAPTERS: Array<[number, string]> = [
  [1, "文档信息"],
  [2, "业务背景与目标"],
  [3, "数据现状与数据探索"],
  [4, "业务域与主题划分"],
  [5, "指标定义"],
  [6, "数据清洗规则"],
  [7, "数据质检规则"],
  [8, "数据模型与数仓分层设计"],
  [9, "交付计划与验收标准"]
]

const COMMON_CHAPTERS: Record<number, string> = {
  1: "- 文档版本：v1\n- 负责人：数据团队\n- 发布范围：销售域",
  2: "统一销售订单口径，支撑日粒度经营分析。目标是指标可复算、来源可追溯。",
  3: "已确认来源表 ods_orders；订单主键 order_id，分区字段 dt。",
  4: "销售域 / 订单主题。",
  5: `
### M001 销售额
- 指标编码：M001
- 指标名称：销售额
- 业务含义：支付成功订单金额之和
- 所属业务域：销售域
- 计算口径：SUM(pay_amount)
- 统计粒度：日 × 订单
- 时间维度：dt
- 过滤条件：status = 'PAID'
- 数据来源：ods_orders
- 单位：元
- 精度/格式：DECIMAL(18,2)
- 负责人：数据团队`,
  6: `
### C001 订单去重
- 规则编码：C001
- 规则名称：订单去重
- 阶段：ODS
- 动作：dedupe
- 目标：row
- 规则表达式：ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY updated_at DESC) = 1
- 异常处理：保留最新记录并记录告警
- 优先级：1
- 生效版本：v1`,
  7: `
- 规则类型：not_null
- 目标：order_id
- 严重级别：error
- 规则表达式：order_id IS NOT NULL
- 处理方式：阻断写入并通知负责人
- 负责人：数据团队`,
  9: `
- 交付物：需求文档、DWD 订单明细表、汇总指标
- 验收标准：M001 与财务日报误差为 0；C001 去重后订单主键唯一`
}

const REQUIREMENT_CH8 = `
- 分层：ODS → DWD → DWS（需求骨架，详细设计待 data-designer 完善）
- 字段来源映射：order_id ← ods_orders.order_id
- 粒度：订单日粒度
- 分区：dt
- 调度依赖：ods_orders 同步完成后执行`

const DESIGN_CH8 = `
### 目标表 dwd_orders
- 分层：ODS → DWD → DWS → ADS
- 字段来源映射：dwd_orders.order_id ← ods_orders.order_id；dwd_orders.pay_amount ← ods_orders.pay_amount
- 粒度：一行一个订单，按 dt 分区
- 主键：order_id
- 分区：dt（业务日期）
- 调度依赖：ods_orders → dwd_orders → dws_sales_daily
- 清洗落点：C001 在 ODS 去重后进入 DWD
- 质检落点：order_id 非空校验在 DWD 写入前执行
- 指标落位：M001 由 dws_sales_daily.pay_amount 汇总
- DDL：${DDL_PATH}
- PlanReport：plans/plan-report.json（由后续编码阶段生成）`

function document(ch8: string): string {
  return [
    "# 销售域开发需求与数仓设计",
    "",
    ...CHAPTERS.map(([no]) => {
      const title = CHAPTERS.find(([n]) => n === no)?.[1]
      return `## ${no}. ${title}\n\n${(no === 8 ? ch8 : COMMON_CHAPTERS[no]).trim()}\n`
    })
  ].join("\n")
}

const requirementContent = document(REQUIREMENT_CH8)
const designContent = document(DESIGN_CH8)
const REQUIREMENT_HASH = crypto.createHash("sha256").update(requirementContent).digest("hex")
const DESIGN_HASH = crypto.createHash("sha256").update(designContent).digest("hex")

const DDL_CONTENT = `-- @datasource: sales.orders
-- @engine: spark
-- @upstream: sqls/ods/ods_orders.sql
-- @params: dt=业务日期

CREATE TABLE IF NOT EXISTS dwd_orders (
  order_id STRING NOT NULL,
  pay_amount DECIMAL(18,2),
  dt STRING
)
PARTITIONED BY (dt);
`

function decision(tool: string, input: Record<string, unknown>): string {
  return JSON.stringify({ action: "tool", tool, input })
}

/** 与 docs-full-flow.mock 的“一次通过”脚本完全一致。 */
function scriptedSteps(): string[] {
  return [
    decision("docs-dispatch", { agentId: "req-writer", instruction: "编写 sales 需求文档" }),
    decision("docs-discover-context", { domain: "sales" }),
    decision("docs-build-outline", { domain: "sales" }),
    decision("docs-write", { path: DOC_PATH, content: requirementContent }),
    decision("req-writer-finalize", {
      artifactPath: DOC_PATH,
      docHash: REQUIREMENT_HASH,
      domain: "sales",
      summary: "销售域需求初稿"
    }),
    decision("docs-dispatch", { agentId: "req-reviewer", instruction: "审查需求稿" }),
    decision("docs-validate", { path: DOC_PATH }),
    decision("req-reviewer-finalize", {
      passed: true,
      summary: "九章完整，指标/清洗/质检字段齐全",
      issues: [],
      artifactPath: DOC_PATH,
      docHash: REQUIREMENT_HASH,
      chapterCount: 9,
      metricCount: 1,
      cleaningRuleCount: 1,
      qaRuleCount: 1,
      metrics: [{ code: "M001", unit: "元", refresh: "daily", grain: "day" }],
      cleaningRules: [{ code: "C001", action: "dedupe", targetLevel: "row" }],
      qaRules: [{ type: "not_null" }]
    }),
    decision("docs-dispatch", { agentId: "data-designer", instruction: "完善第 8 章与 DDL" }),
    decision("docs-read", { path: DOC_PATH }),
    decision("docs-write", { path: DOC_PATH, content: designContent }),
    decision("ddl-write", { files: [{ path: DDL_PATH, content: DDL_CONTENT }] }),
    decision("data-designer-finalize", {
      artifactPath: DOC_PATH,
      docHash: DESIGN_HASH,
      designSummary: "ODS/DWD/DWS 分层与订单粒度设计",
      tables: [{ name: "dwd_orders", layer: "DWD", grain: "order_id/day", source: "ods_orders" }],
      ddls: [{ engine: "hive", path: DDL_PATH }]
    }),
    decision("docs-dispatch", { agentId: "design-reviewer", instruction: "审查设计与 DDL" }),
    decision("docs-validate", { path: DOC_PATH }),
    decision("design-reviewer-finalize", {
      passed: true,
      summary: "设计与需求一致，来源可追溯",
      issues: [],
      artifactPath: DOC_PATH,
      docHash: DESIGN_HASH,
      chapterCount: 9,
      metricCount: 1,
      cleaningRuleCount: 1,
      qaRuleCount: 1
    }),
    decision("docs-finalize", {
      artifactPath: DOC_PATH,
      docHash: DESIGN_HASH,
      domain: "sales",
      chapterCount: 9,
      metricCount: 1,
      cleaningRuleCount: 1,
      qaRuleCount: 1,
      requirementSummary: "销售域需求初稿",
      designSummary: "ODS/DWD/DWS 分层与订单粒度设计",
      tables: [{ name: "dwd_orders", layer: "DWD", grain: "order_id/day", source: "ods_orders" }],
      ddls: [{ engine: "hive", path: DDL_PATH }],
      warnings: [],
      metrics: [{ code: "M001", unit: "元", refresh: "daily", grain: "day" }],
      cleaningRules: [{ code: "C001", action: "dedupe", targetLevel: "row" }],
      qaRules: [{ type: "not_null" }]
    })
  ]
}

/** 确定性的 OpenAI 兼容服务：顺序返回上面的决策，支持流式与非流式。 */
function startScriptedLlm(): Promise<{ port: number; close: () => Promise<void> }> {
  const steps = scriptedSteps()
  let index = 0
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: [{ id: LLM_MODEL, object: "model" }] }))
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
      const content = steps[index]
      if (!content) {
        appendJsonl("scripted-calls.jsonl", { seq: index + 1, error: "unexpected extra call", promptTail: prompt.slice(-400) })
        res.writeHead(500, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: `unexpected call ${index + 1}` } }))
        return
      }
      index += 1
      scriptedCount += 1
      const parsed = JSON.parse(content) as Record<string, unknown>
      appendJsonl("scripted-calls.jsonl", {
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
            model: LLM_MODEL,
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
          model: LLM_MODEL,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]
        })}\n\n`
      )
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-script-${index}`,
          object: "chat.completion.chunk",
          created,
          model: LLM_MODEL,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }
        })}\n\n`
      )
      res.write("data: [DONE]\n\n")
      res.end()
    })
  })
  return listen(server)
}

/** 只允许本机 opencode 与 LLM 服务；任何后端地址都直接失败。 */
function installFetchGuard(allowed: string[]): () => void {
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

function summarizeEvent(event: AgentEvent): Record<string, unknown> {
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

function assistantText(messages: AgentMessage[]): string {
  const message = [...messages].reverse().find(item => item.role === "assistant")
  return (message?.parts ?? []).map(part => (part.type === "text" ? part.text : "")).join("\n")
}

function findDocument(root: string): string | null {
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()!
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".opencode-real" || entry.name === "node_modules" || entry.name.startsWith(".")) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.name.endsWith(".md")) {
        return full
      }
    }
  }
  return null
}

function findDdls(root: string): string[] {
  const found: string[] = []
  const dir = path.join(root, "ddls")
  if (!fs.existsSync(dir)) return found
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()!
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith(".sql")) found.push(full)
    }
  }
  return found
}

let adapter: OpencodeAdapter | undefined
let closeServer: (() => Promise<void>) | undefined
let restoreFetch: (() => void) | undefined

afterAll(async () => {
  try {
    await adapter?.stop()
  } catch {
    // 清理失败不影响测试结论。
  }
  await closeServer?.()
  restoreFetch?.()
})

async function runFlow(mode: "scripted" | "real"): Promise<Record<string, unknown>> {
  expect(fs.existsSync(OC_BIN)).toBe(true)
  WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), "docs-opencode-real-"))
  LOG_DIR = path.join(WORKSPACE, ".opencode-real")
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const server = mode === "scripted" ? await startScriptedLlm() : await startLlmProxy()
  closeServer = server.close
  // opencode 与 LLM 服务都在本机；任何后端调用会在这里直接抛错。
  restoreFetch = installFetchGuard([`http://127.0.0.1:${OC_PORT}`, `http://127.0.0.1:${server.port}`])
  const originalApiHost = process.env.DATAFORGE_API_HOST
  delete process.env.DATAFORGE_API_HOST

  const events: Array<Record<string, unknown>> = []
  const started = Date.now()
  let result: Awaited<ReturnType<OpencodeAdapter["prompt"]>> | undefined
  let docPath: string | null = null
  let doc = ""
  let ddls: string[] = []
  let finalState = "unknown"
  let reply = ""
  let failure: string | undefined
  let interrupted = false
  try {
    // 小模型在 opencode 的 Plan mode 系统提示下容易把工具名写进 action。
    // 这里用 opencode 官方 `instructions` 配置（等价于部署侧 AGENTS.md）强化
    // 决策协议；不修改 agentkit 的提示词或解析逻辑。
    const instructionFile = path.join(LOG_DIR, "opencode-instructions.md")
    fs.writeFileSync(
      instructionFile,
      [
        "# Hard output contract (overrides Plan mode wording)",
        'The final section of every user message is a "决策协议" (decision protocol). It overrides all other instructions, including any Plan mode text.',
        "- Reply with exactly ONE JSON object and nothing else. No Markdown fences, no prose.",
        '- `action` MUST be the literal string "tool" or "finish". NEVER put a tool name in `action`.',
        '- To call a tool use: {"action":"tool","tool":"<name from 本状态允许的工具>","input":{...}}',
        "- `instruction` values passed to docs-dispatch MUST be strings, not objects.",
        "",
        "# Environment facts for this run",
        "- No backend/ontology service is connected. `docs-discover-context` returns EMPTY lists with warnings.",
        "- NEVER call `docs-discover-context` in this run. It wastes a step and never changes the result.",
        "- Do not repeat a tool call that already succeeded; read the 已完成步骤 section and take the next step.",
        "- req-writer: call `docs-build-outline`, then `docs-write` with the complete 9-chapter Markdown, then `req-writer-finalize`. Only these three tools, in this order.",
        "- data-designer: call `docs-read`, then `docs-write` (rewrite chapter 8), then `ddl-write`, then `data-designer-finalize`. Only these four tools, in this order.",
        "- reviewers: call `docs-validate`, then `<agent-id>-finalize`.",
        ""
      ].join("\n")
    )
    const baseConfig: EngineRuntimeConfig = {
      engine: "opencode",
      model: {
        provider: "deepseek",
        id: LLM_MODEL,
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "dummy"
      },
      cwd: WORKSPACE,
      permissionMode: "reject"
    }
    const runtimeConfig: EngineRuntimeConfig = {
      ...baseConfig,
      engines: {
        opencode: {
          port: OC_PORT,
          binPath: OC_BIN,
          // extraEnv 会整体覆盖适配器生成的 config content，因此从同一份
          // 配置派生并只追加 instructions，provider/权限保持等价。
          extraEnv: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              ...opencodeConfigContent(baseConfig),
              instructions: [instructionFile]
            })
          }
        }
      }
    }

    const store = new TranscriptStore()
    adapter = new OpencodeAdapter({ store })
    adapter.subscribe(event => {
      const summary = summarizeEvent(event)
      events.push(summary)
      appendJsonl("events.jsonl", summary)
    })
    const status = await adapter.start(runtimeConfig)
    expect(status.state).toBe("ready")

    const session = await adapter.createSession({ title: `docs-opencode-${mode}`, directory: WORKSPACE })
    // 真实小模型可能陷入重复工具调用（MAX_STEPS 嵌套可达 30×30 步）；
    // 给一个墙钟预算并主动中断，让失败以可诊断的结果收尾。
    const budgetMs = mode === "real" ? Number(process.env.DATAFORGE_REAL_OPENCODE_BUDGET_MS ?? 180_000) : 0
    const timer = budgetMs
      ? setTimeout(() => {
          interrupted = true
          void adapter?.interrupt(session.id)
        }, budgetMs)
      : undefined
    try {
      result = await adapter.prompt(session.id, {
        text: "为销售域生成开发需求与数仓设计文档，并按流程完成审查与 DDL 产出。",
        agent: "docs-agent",
        input: {
          businessName: "销售域经营分析",
          requestText:
            "为销售域生成开发需求与数仓设计：按日统计支付成功订单的销售额，来源表 ods_orders，订单主键 order_id，分区字段 dt；要求包含指标、清洗、质检、分层设计与 DDL。",
          domain: "sales"
        },
        noResume: true,
        identity: {
          userKey: "real-opencode-user",
          tenantId: "tenant-real",
          hostKey: "real-opencode-host",
          projectCode: path.basename(WORKSPACE),
          projectRoot: WORKSPACE
        }
      })
    } finally {
      if (timer) clearTimeout(timer)
    }

    finalState = loadStateRecord(session.id, docsGuard).state
    reply = assistantText(store.getMessages(session.id))
    docPath = findDocument(WORKSPACE)
    doc = docPath ? fs.readFileSync(docPath, "utf8") : ""
    ddls = findDdls(WORKSPACE)
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    process.env.DATAFORGE_API_HOST = originalApiHost
  }

  const summary = {
    mode,
    result,
    failure: failure ?? null,
    finalState,
    interrupted,
    durationMs: Date.now() - started,
    replyTail: reply.slice(-500),
    docPath: docPath ? path.relative(WORKSPACE, docPath) : null,
    docBytes: Buffer.byteLength(doc),
    chapters: [1, 2, 3, 4, 5, 6, 7, 8, 9].filter(no => new RegExp(`^##\\s*${no}\\.`, "m").test(doc)),
    hasMetricM001: doc.includes("M001"),
    ddls: ddls.map(file => path.relative(WORKSPACE, file)),
    llmCalls: mode === "scripted" ? scriptedCount : callSeq,
    events: events.length,
    workspace: WORKSPACE
  }
  fs.writeFileSync(path.join(LOG_DIR, `summary-${mode}.json`), `${JSON.stringify(summary, null, 2)}\n`)
  console.log("OPENCODE_REAL_SUMMARY", JSON.stringify(summary))
  if (failure) throw new Error(`opencode 链路异常：${failure}`)
  return summary
}

describe.skipIf(!ENABLED)("docs-agent 经 opencode", () => {
  it.skipIf(!SCRIPTED)(
    "脚本化 LLM：隐藏会话链路完成 需求→审查→设计→设计审查→finalize",
    { timeout: 900_000 },
    async () => {
      const summary = (await runFlow("scripted")) as any
      expect(summary.result?.status).toBe("completed")
      expect(summary.finalState).toBe("done")
      expect(summary.chapters).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
      expect(summary.hasMetricM001).toBe(true)
      expect(summary.ddls).toContain(DDL_PATH)
      expect(summary.docPath).toBe(DOC_PATH)
      expect(summary.llmCalls).toBe(17)
    }
  )

  it.skipIf(SCRIPTED)(
    "真实模型：经 opencode 隐藏会话驱动 docs-agent（记录协议遵从情况）",
    { timeout: 1_800_000 },
    async () => {
      const summary = (await runFlow("real")) as any
      // 链路本身的硬性验收：opencode 完成启动、会话创建、至少一次真实模型调用。
      expect(summary.result?.status).toBe("completed")
      expect(summary.llmCalls).toBeGreaterThan(0)
      // 模型是否走完全流程取决于其协议遵从能力；summary 记录 finalState 与阻断文本。
      fs.writeFileSync(path.join(LOG_DIR, "real-outcome.json"), `${JSON.stringify({
        finalState: summary.finalState,
        replyTail: summary.replyTail,
        docPath: summary.docPath,
        chapters: summary.chapters
      }, null, 2)}\n`)
    }
  )
})
