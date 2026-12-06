/**
 * docs-agent 直连 DeepSeek 手动评测（默认跳过）。
 *
 * 运行：
 *   DATAFORGE_DEEPSEEK_LIVE=1 \
 *   DATAFORGE_DEEPSEEK_API_KEY=sk-xxx \
 *   npx vitest run --config vitest.dsh-kit.config.mts dsh-kit/agents/test/docs-deepseek-live.tmp.test.ts
 *
 * - 模型默认 deepseek-flash，思考强度 low；
 * - 默认离线：工具缺少服务端上下文时按 warning 降级；
 * - 传 DATAFORGE_DEEPSEEK_LIVE_BACKEND=1 时保留 DATAFORGE_API_HOST/AUTH_TOKEN，
 *   预先校验发布版、资产清单与契约，走真实本体；
 * - 每次 LLM 调用的 prompt/响应长度、token、耗时写入工作区 .llm-calls.jsonl。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { runCodedAgent } from "../../shared/runner"
import { createOpenAICompatibleLlmGateway } from "../../shared/lib/openai-compatible-llm-gateway"
import { docsGuard } from "../docs-agent/state"
import { loadStateRecord } from "../../shared/tools/state-guard"
import { deleteSessionData } from "../index"
import type { RunIdentity } from "../../shared/lib/run-identity"
import type { LlmCompletion, LlmGateway, LlmRequest } from "../../shared/lib/llm-gateway"
import {
  getPublishCurrent,
  getLatestSchemaRelease,
  listAssets,
  listBusinessDomains,
  listBusinessTerms,
} from "../../shared/lib/ontology"
import { discoverContextTool } from "../docs-agent/tools/discover-context"
import { ontologyRelationsTool } from "../docs-agent/tools/ontology-relations"
import { validateDocument } from "../docs-agent/tools/validate"

const ENABLED = process.env.DATAFORGE_DEEPSEEK_LIVE === "1"
const API_KEY = process.env.DATAFORGE_DEEPSEEK_API_KEY ?? ""
const MODEL = process.env.DATAFORGE_DEEPSEEK_MODEL ?? "deepseek-flash"
const BASE_URL = process.env.DATAFORGE_DEEPSEEK_BASE ?? "https://api.deepseek.com"
const EFFORT = (process.env.DATAFORGE_DEEPSEEK_EFFORT ?? "low") as "low" | "high" | "max"
const BACKEND = process.env.DATAFORGE_DEEPSEEK_LIVE_BACKEND === "1"

const SESSION = `docs-deepseek-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), "docs-deepseek-"))
const DOMAIN = BACKEND ? "order" : "sales"
const DOC_PATH = `docs/${DOMAIN}/${DOMAIN}_开发需求.md`
const LOG_DIR = path.join(WORKSPACE, ".llm-calls")
fs.mkdirSync(LOG_DIR, { recursive: true })
const CALL_LOG = path.join(LOG_DIR, "calls.jsonl")

function identity(): RunIdentity {
  const root = fs.realpathSync.native(WORKSPACE)
  return {
    hostKey: "deepseek-live-host",
    tenantId: "tenant-live",
    userKey: "live-user",
    projectCode: path.basename(root),
    projectRoot: root,
    directory: root,
    agentId: "docs-agent",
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
        const record = {
          at: new Date().toISOString(),
          agentId: request.meta.agentId,
          state: request.meta.state,
          step: request.meta.step,
          promptChars: request.prompt.length,
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - started,
        }
        calls.push(record)
        fs.appendFileSync(CALL_LOG, `${JSON.stringify(record)}\n`)
        throw error
      }
    },
  }
}

afterAll(() => {
  try {
    deleteSessionData(SESSION)
  } catch {
    // 清理失败不影响评测结论。
  }
})

describe.skipIf(!ENABLED || !API_KEY)("docs-agent 直连 DeepSeek 端到端", () => {
  it(
    "需求→审查→设计→设计审查→finalize",
    { timeout: 1_800_000 },
    async () => {
      const originalApiHost = process.env.DATAFORGE_API_HOST
      if (!BACKEND) delete process.env.DATAFORGE_API_HOST
      try {
        if (BACKEND) {
          const current = await getPublishCurrent()
          expect(current.status).toBe("ok")
          const publishVersion =
            current.status === "ok" ? Number(current.data.publishVersion ?? current.data.stateRevision) : undefined
          const [tables, domains, terms, contract, discover, relations] = await Promise.all([
            listAssets({ entityType: "SourceEntity", scope: "published", publishVersion, size: 20, includePayload: true }),
            listBusinessDomains({ publishVersion, size: 200 }),
            listBusinessTerms({ publishVersion, size: 200 }),
            getLatestSchemaRelease(),
            discoverContextTool.execute(
              { domain: DOMAIN },
              {
                sessionId: SESSION,
                runId: SESSION,
                agentId: "docs-agent",
                state: "intake",
                workspace: WORKSPACE,
                backend: {},
                publishVersion,
              } as never,
            ),
            ontologyRelationsTool.execute(
              { domain: DOMAIN },
              {
                sessionId: SESSION,
                runId: SESSION,
                agentId: "docs-agent",
                state: "intake",
                workspace: WORKSPACE,
                backend: {},
                publishVersion,
              } as never,
            ),
          ])
          const discoverRecord = discover as Record<string, unknown>
          const relationRecord = relations as Record<string, unknown>
          console.log(
            "[deepseek-live] backend",
            JSON.stringify(
              {
                publishVersion,
                tables: tables.status === "ok" ? tables.data.total : tables,
                domains: domains.status === "ok" ? domains.data.total : domains,
                terms: terms.status === "ok" ? terms.data.total : terms,
                schemaRelease: contract.status === "ok" ? "ok" : contract.status,
                discover: {
                  domain: discoverRecord.domain,
                  tables: Array.isArray(discoverRecord.tables) ? discoverRecord.tables.length : null,
                  fields: Array.isArray(discoverRecord.tables)
                    ? (discoverRecord.tables as Array<{ fields?: unknown[] }>).reduce(
                        (sum, table) => sum + (Array.isArray(table.fields) ? table.fields.length : 0),
                        0,
                      )
                    : null,
                  metrics: Array.isArray(discoverRecord.metrics) ? discoverRecord.metrics.length : null,
                  terms: Array.isArray(discoverRecord.terms) ? discoverRecord.terms.length : null,
                  warnings: discoverRecord.warnings,
                },
                relations: {
                  entities: Array.isArray(relationRecord.entities) ? relationRecord.entities.length : null,
                  relations: Array.isArray(relationRecord.relations) ? relationRecord.relations.length : null,
                  totals: relationRecord.totals,
                },
              },
              null,
              2,
            ),
          )
          expect(tables.status).toBe("ok")
          expect(domains.status).toBe("ok")
          expect(tables.status === "ok" ? tables.data.total : 0).toBeGreaterThan(0)
          expect(Array.isArray(discoverRecord.tables) ? discoverRecord.tables.length : 0).toBeGreaterThan(0)
          const discoverFields = Array.isArray(discoverRecord.tables)
            ? (discoverRecord.tables as Array<{ fields?: unknown[] }>).reduce(
                (sum, table) => sum + (Array.isArray(table.fields) ? table.fields.length : 0),
                0,
              )
            : 0
          expect(discoverFields).toBeGreaterThan(10)
          expect(Array.isArray(relationRecord.entities) ? relationRecord.entities.length : 0).toBeGreaterThan(0)
          expect(Array.isArray(relationRecord.relations) ? relationRecord.relations.length : 0).toBeGreaterThan(0)
        }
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
          agentId: "docs-agent",
          sessionId: SESSION,
          workspace: WORKSPACE,
          input: {
            requestText: BACKEND
              ? "为交易域生成开发需求与数仓设计：按日统计已支付订单的商品销售额，来源表 olist_orders（订单主表）、olist_order_items（订单明细）、olist_order_payments（支付），订单主键 order_id；要求包含指标、清洗、质检、分层设计与 DDL。"
              : "为销售域生成开发需求与数仓设计：按日统计支付成功订单的销售额，来源表 ods_orders，订单主键 order_id，分区字段 dt；要求包含指标、清洗、质检、分层设计与 DDL。",
            domain: DOMAIN,
            docPath: DOC_PATH,
          },
          gateway,
          noResume: true,
          identity: identity(),
          dataDir: path.join(WORKSPACE, "runs"),
        })

        const docFile = path.join(WORKSPACE, DOC_PATH)
        const docExists = fs.existsSync(docFile)
        const docText = docExists ? fs.readFileSync(docFile, "utf8") : ""
        const validation = docExists ? validateDocument(docText) : null
        const summary = {
          mode: process.env.DATAFORGE_METRIC_MINING ?? "autonomous",
          metricCount: validation?.metricCount ?? null,
          metricCodes: validation?.metricCodes ?? [],
          hasRelationAnalysis: docText.includes("关系度量"),
          status: result.status,
          outcome: result.outcome?.outcome ?? null,
          error: result.error ?? null,
          steps: result.steps,
          finalState: loadStateRecord(SESSION, docsGuard).state,
          llmCalls: gateway.calls.length,
          usage: result.trace?.usage ?? null,
          docPath: DOC_PATH,
          docExists,
          docBytes: docText.length,
        }
        const toolCounts: Record<string, number> = {}
        const walk = (trace: typeof result.trace): void => {
          if (!trace) return
          for (const step of trace.decisions) {
            if (step.tool) toolCounts[step.tool] = (toolCounts[step.tool] ?? 0) + 1
          }
          for (const child of trace.children) walk(child)
        }
        walk(result.trace)
        console.log("[deepseek-live] summary", JSON.stringify(summary, null, 2))
        console.log("[deepseek-live] tools", JSON.stringify(toolCounts))
        if (BACKEND) {
          const contract = result.trace?.context.contract
          console.log("[deepseek-live] contract", JSON.stringify(contract))
          expect(contract?.vocabularyKeys ?? 0).toBeGreaterThan(0)
          expect((contract?.warnings ?? []).some((item) => item.includes("读取失败"))).toBe(false)
          expect(docText).toMatch(/olist_orders|olist_order_items/)
          // 设计校验是 finalize 的硬闸门；能完成说明它确实通过了。
          expect(toolCounts["docs-design-validate"] ?? 0).toBeGreaterThan(0)
        }
        console.log(
          "[deepseek-live] decisions",
          JSON.stringify(
            result.trace?.decisions.map((step) => ({
              step: step.index,
              state: step.stateBefore,
              action: step.action ?? null,
              tool: step.tool ?? null,
              outcome: step.outcome,
              rejection: step.rejection ? step.rejection.slice(0, 200) : undefined,
            })) ?? [],
            null,
            2,
          ),
        )
        if (docExists) {
          console.log("[deepseek-live] doc-head\n" + docText.slice(0, 1500))
        }
        expect(result.steps).toBeGreaterThan(0)
        expect(gateway.calls.length).toBeGreaterThan(0)
      } finally {
        if (originalApiHost === undefined) delete process.env.DATAFORGE_API_HOST
        else process.env.DATAFORGE_API_HOST = originalApiHost
      }
    },
  )
})
