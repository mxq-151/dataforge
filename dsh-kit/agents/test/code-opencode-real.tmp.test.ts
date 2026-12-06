/**
 * code-agent 经 opencode 的端到端测试（手动触发，默认跳过）。
 *
 * 两种模式：
 *   1) 脚本化 LLM：DATAFORGE_REAL_OPENCODE=1 DATAFORGE_REAL_OPENCODE_SCRIPT=1
 *      确定性验收：OpencodeAdapter → CodeAgentHost → agents-core → 隐藏 opencode
 *      会话，完整走完 intake → planning → coding → app-design → review → finalize。
 *   2) 真实模型：DATAFORGE_REAL_OPENCODE=1
 *      同一链路接本地 OpenAI 兼容 LLM，记录协议遵从情况与阻断点。
 *
 * 运行：
 *   DATAFORGE_REAL_OPENCODE=1 DATAFORGE_REAL_OPENCODE_SCRIPT=1 \
 *     npx vitest run --config vitest.dsh-kit.config.mts \
 *     dsh-kit/agents/test/code-opencode-real.tmp.test.ts --reporter=verbose
 *
 * 隔离：独立 opencode 端口（默认 4104），进程内 fetch 只允许本机 opencode 与
 * LLM 服务，不触达后端；不干扰用户已在运行的 4099 实例。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { OpencodeAdapter } from "../../../theia-ext/src/node/agent/adapters/opencode"
import { TranscriptStore } from "../../../theia-ext/src/node/agent/store"
import { opencodeConfigContent } from "../../../theia-ext/src/node/agent/engines/opencode-spec"
import type { EngineRuntimeConfig } from "../../../theia-ext/src/common/agent/engine"
import type { AgentEvent } from "../../../theia-ext/src/common/agent/domain"
import { codeGuard } from "../code-agent/state"
import { loadStateRecord } from "../../shared/tools/state-guard"
import { sha256 } from "../../shared/lib/util"
import {
  appendJsonl,
  assistantText,
  installFetchGuard,
  scriptedDecision,
  startLlmProxy,
  startScriptedLlm,
  summarizeEvent,
  type LlmServerHandle
} from "./opencode-e2e"

const ENABLED = process.env.DATAFORGE_REAL_OPENCODE === "1"
const SCRIPTED = process.env.DATAFORGE_REAL_OPENCODE_SCRIPT === "1"
const REPO_ROOT = process.cwd()
const OC_BIN =
  process.env.DATAFORGE_OPENCODE_BIN ??
  path.join(REPO_ROOT, "electron-app", "resources", "binaries", "opencode-darwin-arm64")
const OC_PORT = Number(process.env.DATAFORGE_REAL_OPENCODE_PORT ?? 4104)
const LLM_BASE = (process.env.DATAFORGE_REAL_LLM_BASE ?? "http://192.168.1.181:8000").replace(/\/+$/, "")
const LLM_MODEL = process.env.DATAFORGE_REAL_LLM_MODEL ?? "qwen2.5-7b"

const DOC_PATH = "docs/sales/sales_开发需求.md"
const SQL_PATH = "sqls/dwd/dwd_orders.sql"
const PY_PATH = "python/ods/job.py"
const PLAN_REPORT_PATH = "plans/plan-report.json"

const SQL_HEADER = "-- @datasource: sales.orders\n-- @engine: spark\n-- @upstream: ods_sync_daily\n-- @params: dt=业务日期"
const PY_HEADER = "# @datasource: sales.orders\n# @engine: flink\n# @upstream: ods_sync_daily\n# @params: dt=业务日期"

const DOC_CONTENT = "## 5. 指标定义\n指标编码：M001\n指标名称：销售额"
const PLAN_REPORT = JSON.stringify({ tables: ["dwd_orders"], joins: [], outputs: [] })

const SQL_FILES = [{ path: SQL_PATH, content: `${SQL_HEADER}\nSELECT id FROM dwd_orders WHERE dt='20260101';` }]
const PY_FILES = [{ path: PY_PATH, content: `${PY_HEADER}\nprint('etl')` }]
const CHECK_OK = { ok: true, issues: [] as Array<{ code: string; message: string; severity: string }> }

/** 与 code-orchestrator.test.ts 的“一次通过”脚本一致（14 步）。 */
function scriptedSteps(docHash: string): string[] {
  return [
    scriptedDecision("code-load-doc", { docPath: DOC_PATH, domain: "sales" }),
    scriptedDecision("code-context", { domain: "sales" }),
    scriptedDecision("code-plan", {
      tables: ["dwd_orders"],
      metrics: ["M001"],
      steps: ["实现 dwd_orders 日汇总"]
    }),
    scriptedDecision("code-dispatch", { agentId: "sql-developer", instruction: "实现 dwd_orders 日汇总 SQL" }),
    scriptedDecision("code-write", { files: SQL_FILES }),
    scriptedDecision("code-check", { files: [{ path: SQL_PATH }] }),
    scriptedDecision("sql-developer-finalize", {
      files: [{ path: SQL_PATH, hash: "h1", bytes: 64 }],
      check: CHECK_OK,
      summary: "SQL 完成"
    }),
    scriptedDecision("code-dispatch", { agentId: "job-developer", instruction: "实现 python 作业骨架" }),
    scriptedDecision("code-write", { files: PY_FILES }),
    scriptedDecision("code-check", { files: [{ path: PY_PATH }] }),
    scriptedDecision("job-developer-finalize", {
      files: [{ path: PY_PATH, hash: "h2", bytes: 32 }],
      planReport: true,
      summary: "作业骨架完成"
    }),
    scriptedDecision("code-check", { files: [{ path: SQL_PATH }, { path: PY_PATH }] }),
    scriptedDecision("code-plan-validate", {}),
    scriptedDecision("code-finalize", {
      docPath: DOC_PATH,
      docHash,
      domain: "sales",
      plan: { tables: ["dwd_orders"], metrics: ["M001"], steps: ["实现 dwd_orders 日汇总"] },
      files: [
        { path: SQL_PATH, hash: "h1", bytes: 64 },
        { path: PY_PATH, hash: "h2", bytes: 32 }
      ],
      check: CHECK_OK,
      written: true
    })
  ]
}

function filesUnder(root: string, dir: string, ext: string): string[] {
  const base = path.join(root, dir)
  if (!fs.existsSync(base)) return []
  const found: string[] = []
  const stack = [base]
  while (stack.length) {
    const current = stack.pop()!
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith(ext)) found.push(path.relative(root, full))
    }
  }
  return found.sort()
}

function prepareWorkspace(): { workspace: string; logDir: string; docHash: string } {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-opencode-real-"))
  fs.mkdirSync(path.join(workspace, "docs/sales"), { recursive: true })
  fs.writeFileSync(path.join(workspace, DOC_PATH), DOC_CONTENT)
  fs.mkdirSync(path.join(workspace, "plans"), { recursive: true })
  fs.writeFileSync(path.join(workspace, PLAN_REPORT_PATH), PLAN_REPORT)
  const logDir = path.join(workspace, ".opencode-real")
  fs.mkdirSync(logDir, { recursive: true })
  return { workspace, logDir, docHash: sha256(DOC_CONTENT) }
}

/** 小模型在 opencode Plan mode 下容易把工具名写进 action；用配置强化协议。 */
const INSTRUCTIONS = [
  "# Hard output contract (overrides Plan mode wording)",
  'The final section of every user message is a "决策协议" (decision protocol). It overrides all other instructions, including any Plan mode text.',
  "- Reply with exactly ONE JSON object and nothing else. No Markdown fences, no prose.",
  '- `action` MUST be the literal string "tool" or "finish". NEVER put a tool name in `action`.',
  '- To call a tool use: {"action":"tool","tool":"<name from 本状态允许的工具>","input":{...}}',
  "- `instruction` values passed to code-dispatch MUST be strings, not objects.",
  "",
  "# Environment facts for this run",
  "- No backend/ontology service is connected. `code-context` FAILS permanently (not a transient error).",
  "- Call `code-context` at most ONCE; if it errors, continue with `code-plan` immediately.",
  "- NEVER repeat a tool call that already failed or succeeded; read the 已完成步骤 section and take the next step.",
  "- Omit `expectedDocHash` when it is unknown; do not send the string \"null\".",
  "- `code-check` input is a path list: {\"files\":[{\"path\":\"sqls/dwd/x.sql\"}]}.",
  "- Code header uses colon separators, exactly four lines at the top:",
  "  -- @datasource: sales.orders",
  "  -- @engine: spark",
  "  -- @upstream: ods_sync_daily",
  "  -- @params: dt=业务日期",
  "  (Python uses # instead of --.)",
  "- code-agent order: `code-load-doc` → `code-context` → `code-plan` → `code-dispatch(sql-developer)` → `code-dispatch(job-developer)` → `code-check` + `code-plan-validate` → `code-finalize`.",
  ""
].join("\n")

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
  const { workspace, logDir, docHash } = prepareWorkspace()
  let server: LlmServerHandle
  if (mode === "scripted") {
    server = await startScriptedLlm({ steps: scriptedSteps(docHash), logDir, modelId: LLM_MODEL })
  } else {
    server = await startLlmProxy({ targetBase: LLM_BASE, logDir })
  }
  closeServer = server.close
  restoreFetch = installFetchGuard([`http://127.0.0.1:${OC_PORT}`, `http://127.0.0.1:${server.port}`])
  const originalApiHost = process.env.DATAFORGE_API_HOST
  delete process.env.DATAFORGE_API_HOST

  const events: Array<Record<string, unknown>> = []
  const started = Date.now()
  let result: Awaited<ReturnType<OpencodeAdapter["prompt"]>> | undefined
  let finalState = "unknown"
  let reply = ""
  let failure: string | undefined
  let interrupted = false
  try {
    const instructionFile = path.join(logDir, "opencode-instructions.md")
    fs.writeFileSync(instructionFile, INSTRUCTIONS)
    const baseConfig: EngineRuntimeConfig = {
      engine: "opencode",
      model: {
        provider: "deepseek",
        id: LLM_MODEL,
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "dummy"
      },
      cwd: workspace,
      permissionMode: "reject"
    }
    const runtimeConfig: EngineRuntimeConfig = {
      ...baseConfig,
      engines: {
        opencode: {
          port: OC_PORT,
          binPath: OC_BIN,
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
    adapter.subscribe((event: AgentEvent) => {
      const summary = summarizeEvent(event)
      events.push(summary)
      appendJsonl(logDir, "events.jsonl", summary)
    })
    const status = await adapter.start(runtimeConfig)
    expect(status.state).toBe("ready")

    const session = await adapter.createSession({ title: `code-opencode-${mode}`, directory: workspace })
    const budgetMs = mode === "real" ? Number(process.env.DATAFORGE_REAL_OPENCODE_BUDGET_MS ?? 180_000) : 0
    const timer = budgetMs
      ? setTimeout(() => {
          interrupted = true
          void adapter?.interrupt(session.id)
        }, budgetMs)
      : undefined
    try {
      result = await adapter.prompt(session.id, {
        text: "根据需求文档实现 dwd_orders 的 SQL 与作业程序。",
        agent: "code-agent",
        input: {
          docPath: DOC_PATH,
          domain: "sales",
          expectedTables: ["dwd_orders"]
        },
        noResume: true,
        identity: {
          userKey: "real-opencode-user",
          tenantId: "tenant-real",
          hostKey: "real-opencode-host",
          projectCode: path.basename(workspace),
          projectRoot: workspace
        }
      })
    } finally {
      if (timer) clearTimeout(timer)
    }

    finalState = loadStateRecord(session.id, codeGuard).state
    reply = assistantText(store.getMessages(session.id))
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    process.env.DATAFORGE_API_HOST = originalApiHost
  }

  const exists = (relative: string): boolean => fs.existsSync(path.join(workspace, relative))
  const sqlPaths = filesUnder(workspace, "sqls", ".sql")
  const pyPaths = filesUnder(workspace, "python", ".py")
  const subagents = events
    .filter(event => (event as any).part?.name === "subagent" && (event as any).part?.status === "completed")
    .map(event => String((event as any).part.input?.agentId ?? ""))
    .filter(Boolean)
  const summary = {
    mode,
    result,
    failure: failure ?? null,
    finalState,
    interrupted,
    durationMs: Date.now() - started,
    replyTail: reply.slice(-500),
    files: { doc: exists(DOC_PATH), sql: sqlPaths.length > 0, python: pyPaths.length > 0, planReport: exists(PLAN_REPORT_PATH) },
    sqlPaths,
    pyPaths,
    subagents,
    llmCalls: server.calls(),
    events: events.length,
    workspace
  }
  fs.writeFileSync(path.join(logDir, `summary-${mode}.json`), `${JSON.stringify(summary, null, 2)}\n`)
  console.log("OPENCODE_REAL_SUMMARY", JSON.stringify(summary))
  if (failure) throw new Error(`opencode 链路异常：${failure}`)
  return summary
}

describe.skipIf(!ENABLED)("code-agent 经 opencode", () => {
  it.skipIf(!SCRIPTED)(
    "脚本化 LLM：隐藏会话链路完成 intake→编码→作业→审查→finalize",
    { timeout: 900_000 },
    async () => {
      const summary = (await runFlow("scripted")) as any
      expect(summary.result?.status).toBe("completed")
      expect(summary.finalState).toBe("done")
      expect(summary.files).toEqual({ doc: true, sql: true, python: true, planReport: true })
      expect(summary.sqlPaths).toContain(SQL_PATH)
      expect(summary.pyPaths).toContain(PY_PATH)
      expect(summary.subagents).toEqual(["sql-developer", "job-developer"])
      expect(summary.llmCalls).toBe(14)
    }
  )

  it.skipIf(SCRIPTED)(
    "真实模型：经 opencode 隐藏会话驱动 code-agent（记录协议遵从情况）",
    { timeout: 1_800_000 },
    async () => {
      const summary = (await runFlow("real")) as any
      // 链路硬性验收：opencode 启动、会话创建、至少一次真实模型调用。
      expect(summary.result?.status).toBe("completed")
      expect(summary.llmCalls).toBeGreaterThan(0)
      fs.writeFileSync(
        path.join(String(summary.workspace), ".opencode-real", "real-outcome.json"),
        `${JSON.stringify(
          {
            finalState: summary.finalState,
            interrupted: summary.interrupted,
            replyTail: summary.replyTail,
            files: summary.files
          },
          null,
          2
        )}\n`
      )
    }
  )
})
