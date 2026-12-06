/**
 * code-agent 直连 DeepSeek 端到端评测（默认跳过）。
 *
 * 运行：
 *   DATAFORGE_CODE_LIVE=1 \
 *   DATAFORGE_DEEPSEEK_API_KEY=sk-xxx \
 *   DATAFORGE_API_HOST=http://localhost:8082 \
 *   DATAFORGE_AUTH_TOKEN=... \
 *   DATAFORGE_CODE_DOC=/tmp/.../order_开发需求.md \
 *   npx vitest run --config vitest.dsh-kit.config.mts dsh-kit/agents/test/code-deepseek-live.tmp.test.ts
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { runCodedAgent } from "../../shared/runner"
import { createOpenAICompatibleLlmGateway } from "../../shared/lib/openai-compatible-llm-gateway"
import { codeGuard } from "../code-agent/state"
import { loadStateRecord } from "../../shared/tools/state-guard"
import { deleteSessionData } from "../index"
import type { RunIdentity } from "../../shared/lib/run-identity"
import type { LlmCompletion, LlmGateway, LlmRequest } from "../../shared/lib/llm-gateway"
import { getPublishCurrent, listAssets } from "../../shared/lib/ontology"
import { isAllowedPlanPath } from "../code-agent/lib/code-structure"

const ENABLED = process.env.DATAFORGE_CODE_LIVE === "1"
const API_KEY = process.env.DATAFORGE_DEEPSEEK_API_KEY ?? ""
const MODEL = process.env.DATAFORGE_DEEPSEEK_MODEL ?? "deepseek-flash"
const BASE_URL = process.env.DATAFORGE_DEEPSEEK_BASE ?? "https://api.deepseek.com"
const EFFORT = (process.env.DATAFORGE_DEEPSEEK_EFFORT ?? "high") as "low" | "high" | "max"
const SOURCE_DOC = process.env.DATAFORGE_CODE_DOC ?? "/tmp/df-docs-live2/docs-deepseek-0WbikI/docs/order/order_开发需求.md"

const SESSION =
  process.env.DATAFORGE_CODE_SESSION ?? `code-deepseek-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
const WORKSPACE = process.env.DATAFORGE_CODE_WORKSPACE ?? fs.mkdtempSync(path.join(os.tmpdir(), "code-deepseek-"))
const RESUME = process.env.DATAFORGE_CODE_RESUME === "1"
const KEEP_SESSION = process.env.DATAFORGE_CODE_KEEP_SESSION === "1"
const DOC_PATH = "docs/order/order_开发需求.md"
const LOG_DIR = path.join(WORKSPACE, ".llm-calls")
fs.mkdirSync(LOG_DIR, { recursive: true })
const CALL_LOG = path.join(LOG_DIR, "calls.jsonl")

function identity(): RunIdentity {
  const root = fs.realpathSync.native(WORKSPACE)
  return {
    hostKey: "code-live-host",
    tenantId: "tenant-live",
    userKey: "live-user",
    projectCode: path.basename(root),
    projectRoot: root,
    directory: root,
    agentId: "code-agent",
    sessionId: SESSION,
    parentRunId: null,
    runId: `run_${SESSION}`,
  }
}

function loggingGateway(inner: LlmGateway): LlmGateway & { calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = []
  return {
    id: inner.id,
    calls,
    async complete(request: LlmRequest): Promise<LlmCompletion> {
      const started = Date.now()
      try {
        const result = await inner.complete(request)
        const record = {
          at: new Date().toISOString(),
          agentId: request.meta.agentId,
          state: request.meta.state,
          step: request.meta.step,
          promptChars: request.prompt.length,
          textChars: result.text.length,
          textPreview: result.text.slice(0, 200).replace(/\s+/g, " "),
          usage: result.usage ?? null,
          durationMs: Date.now() - started,
        }
        calls.push(record)
        fs.appendFileSync(CALL_LOG, `${JSON.stringify(record)}\n`)
        return result
      } catch (error) {
        fs.appendFileSync(
          CALL_LOG,
          `${JSON.stringify({
            at: new Date().toISOString(),
            agentId: request.meta.agentId,
            state: request.meta.state,
            step: request.meta.step,
            error: error instanceof Error ? error.message : String(error),
            durationMs: Date.now() - started,
          })}\n`,
        )
        throw error
      }
    },
  }
}

/** 第 8.1 章目标表白名单（ODS/DWD/DWS/ADS/DIM）。 */
function targetTablesOf(document: string): string[] {
  const start = document.indexOf("## 8.")
  const end = document.indexOf("## 9.")
  const chapter = start >= 0 ? document.slice(start, end > start ? end : undefined) : ""
  const tables = new Set<string>()
  for (const line of chapter.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("|")) continue
    const cells = trimmed.split("|").slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 3) continue
    if (!/^(ODS|DWD|DWS|ADS|DIM)$/i.test(cells[0])) continue
    if (cells[1]) tables.add(cells[1])
  }
  return [...tables]
}

function listFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".llm-calls" || entry.name === "runs") continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(path.relative(root, full))
    }
  }
  walk(root)
  return out.sort()
}

afterAll(() => {
  if (KEEP_SESSION) return
  try {
    deleteSessionData(SESSION)
  } catch {
    // 清理失败不影响评测结论。
  }
})

describe.skipIf(!ENABLED || !API_KEY)("code-agent 直连 DeepSeek 端到端", () => {
  it(
    "已定稿需求 → 计划 → SQL/作业 → 自检 → finalize",
    { timeout: 3_600_000 },
    async () => {
      expect(fs.existsSync(SOURCE_DOC)).toBe(true)
      const source = fs.readFileSync(SOURCE_DOC, "utf8")
      const workspaceDoc = path.join(WORKSPACE, DOC_PATH)
      // 续跑复用第三轮工作区：已存在的文档不覆盖，避免 docHash 与历史 facts 不一致。
      if (!fs.existsSync(workspaceDoc)) {
        fs.mkdirSync(path.dirname(workspaceDoc), { recursive: true })
        fs.writeFileSync(workspaceDoc, source)
      }
      const document = fs.readFileSync(workspaceDoc, "utf8")
      const docHash = crypto.createHash("sha256").update(document).digest("hex")
      const expectedTables = targetTablesOf(document)
      expect(expectedTables.length).toBeGreaterThan(0)

      const current = await getPublishCurrent()
      expect(current.status).toBe("ok")
      const publishVersion =
        current.status === "ok" ? Number(current.data.publishVersion ?? current.data.stateRevision) : undefined
      const tables = await listAssets({
        entityType: "SourceEntity",
        scope: "published",
        publishVersion,
        all: true,
        includePayload: true,
      })
      expect(tables.status).toBe("ok")

      const inner = createOpenAICompatibleLlmGateway({
        model: MODEL,
        baseUrl: BASE_URL,
        apiKey: API_KEY,
        providerId: "deepseek",
        reasoningEffort: EFFORT,
        maxTokens: 32_768,
        timeoutMs: 600_000,
      })
      const gateway = loggingGateway(inner)
      const result = await runCodedAgent({
        agentId: "code-agent",
        sessionId: SESSION,
        workspace: WORKSPACE,
        input: {
          docPath: DOC_PATH,
          expectedDocHash: docHash,
          domain: "order",
          expectedTables,
          processingMode: "spark-sql",
          workloadType: "batch",
          instruction: [
            "基于该已定稿开发需求文档实现数仓代码（首次实现）。",
            "按第 8 章分层设计生成 sqls/ods、sqls/dwd、sqls/dws、sqls/ads 的 SQL；",
            "需要作业的部分生成 python/ 或 spark-app 作业，并生成 plans/plan-report.json。",
            "plan.tables 使用第 8 章目标表；plan.metrics 使用第 5 章全部 9 个指标编码；",
            "所有代码文件必须带 @datasource/@engine/@upstream/@params 头注释；不得写 DDL（ddls/ 归 docs-agent）。",
          ].join(""),
        },
        gateway,
        noResume: true,
        identity: identity(),
        dataDir: path.join(WORKSPACE, "runs"),
      })

      const facts = loadStateRecord(SESSION, codeGuard).facts as Record<string, unknown>
      const files = listFiles(WORKSPACE)
      const toolCounts: Record<string, number> = {}
      const walk = (trace: typeof result.trace): void => {
        if (!trace) return
        for (const step of trace.decisions) {
          if (step.tool) toolCounts[step.tool] = (toolCounts[step.tool] ?? 0) + 1
        }
        for (const child of trace.children) walk(child)
      }
      walk(result.trace)
      const summary = {
        status: result.status,
        outcome: result.outcome?.outcome ?? null,
        error: result.error ?? null,
        steps: result.steps,
        finalState: loadStateRecord(SESSION, codeGuard).state,
        resume: RESUME,
        llmCalls: gateway.calls.length,
        usage: result.trace?.usage ?? null,
        expectedTables,
        plan: facts.plan,
        metricChanges: facts.metricChanges,
        invalidPlannedFiles: facts.invalidPlannedFiles ?? [],
        jobFiles: facts.jobFiles ?? [],
        incremental: (result.output as { incremental?: unknown })?.incremental ?? null,
        files,
        toolCounts,
      }
      console.log("[code-live] summary", JSON.stringify(summary, null, 2))
      console.log(
        "[code-live] decisions",
        JSON.stringify(
          result.trace?.decisions.map((step) => ({
            step: step.index,
            state: step.stateBefore,
            tool: step.tool ?? null,
            outcome: step.outcome,
            rejection: step.rejection ? step.rejection.slice(0, 300) : undefined,
          })) ?? [],
          null,
          2,
        ),
      )

      expect(result.status).toBe("completed")
      expect(files.some((file) => /^sqls\/(ods|dwd|dws|ads)\/.+\.sql$/.test(file))).toBe(true)
      expect(files.some((file) => /^(python|spark-app|flink-app)\//.test(file))).toBe(true)
      expect(files.includes("plans/plan-report.json")).toBe(true)
      expect(Array.isArray((facts.plan as { metrics?: unknown })?.metrics)).toBe(true)
      expect((facts.plan as { metrics?: string[] }).metrics?.length ?? 0).toBe(9)
      expect(gateway.calls.length).toBeGreaterThan(0)
      // 续跑时计划里不可写的路径（python/ 根目录、sqls/dim）必须被剔除，不能留在最终覆盖范围。
      const requiredFiles = (facts.reviewPlan as { requiredFiles?: string[] } | undefined)?.requiredFiles ?? []
      expect(requiredFiles.filter((file) => !isAllowedPlanPath(file))).toEqual([])
    },
  )
})
