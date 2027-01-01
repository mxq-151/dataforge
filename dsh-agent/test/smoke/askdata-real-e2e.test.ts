/**
 * data-agent 真实后端端到端联调（默认 skip）：
 * 仅当 DF_REAL_BACKEND=1 且 DATAFORGE_AUTH_TOKEN（或 DF_DOCS_AGENT_TOKEN）存在时执行。
 *
 * 走真实 /api/semspec/ask-data/search（contract_version = v3：关键词组检索 → Top 表摘要 +
 * 排名第 1 表的 top_table_artifact）→ 按需 /api/semspec/ask-data/table-context →
 * /api/semspec/sql/validate（Result 信封）→ /api/development/execution/agent/sql（真实 SQL 执行）。
 *
 * 用法：
 *   DF_REAL_BACKEND=1 DATAFORGE_AUTH_TOKEN=<token> DATAFORGE_API_HOST=http://localhost:8082 \
 *     [DATAFORGE_PUBLISH_VERSION=4] npx vitest run test/smoke/askdata-real-e2e.test.ts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { createHost } from "../support/host"

const enabled = process.env.DF_REAL_BACKEND === "1"
const token = process.env.DATAFORGE_AUTH_TOKEN ?? process.env.DF_DOCS_AGENT_TOKEN ?? ""
const apiHost = (process.env.DATAFORGE_API_HOST ?? "http://localhost:8082").replace(/\/$/, "")
const DATASOURCE = { id: 2, name: "kyuubi_datasource", engineType: "hive" }
const PUBLISH_VERSION = Number(process.env.DATAFORGE_PUBLISH_VERSION ?? 2)

interface ToolCallResult {
  ok: boolean
  data?: Record<string, unknown>
  error?: { code?: string; message?: string; details?: unknown }
}
interface Call {
  url: string
  method: string
  body: unknown
}

const Q1_QUESTION = "2018上半年有效订单的商品数是多少"
const Q1_KEYWORDS = [["有效", "订单"], ["商品", "件数"]]
const Q1_TIME = { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "none" }

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Call[]
const originalFetch = globalThis.fetch
const realFetch = originalFetch.bind(globalThis)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function agentFor(id: string) {
  return { id, session: { header: { id, cwd: root } } }
}

function writeContext(acpSessionId: string, turnId = "turn-real-1"): void {
  fs.writeFileSync(
    path.join(contextDir, `s-${encodeURIComponent(acpSessionId)}.json`),
    `${JSON.stringify({
      schemaVersion: 3,
      acpSessionId,
      dataforgeSessionId: `df-${acpSessionId}`,
      turnId,
      mode: "data",
      workspace: root,
      taskProfile: "analysis",
      bridgeUrl: "http://bridge.test",
      datasource: DATASOURCE,
      publishVersion: PUBLISH_VERSION,
    }, null, 2)}\n`,
  )
}

function lastCall(fragment: string): Call {
  const found = calls.filter(call => call.url.includes(fragment))
  if (found.length === 0) throw new Error(`没有捕获到真实请求：${fragment}`)
  return found.at(-1) as Call
}

/** 真实 SQL：先故意引用不存在的字段（校验门禁应拒绝：UNVERIFIABLE / SQL_UNKNOWN_OBJECT），再改为正确 SQL（PASS）。 */
const BAD_SQL = `SELECT t.no_such_col AS x
FROM olist_dwd.dwd_olist_order_item_sales_d t
WHERE t.dt = '2018-10-01'
  AND t.order_purchase_timestamp >= '2018-01-01 00:00:00'
  AND t.order_purchase_timestamp < '2018-07-01 00:00:00'
  AND t.is_valid_order = 1`
const PASS_SQL = `WITH dedup AS (
  SELECT t.order_id AS order_id,
         t.order_item_id AS order_item_id,
         t.shipping_limit_date AS shipping_limit_date,
         t.order_purchase_timestamp AS order_purchase_timestamp,
         t.is_valid_order AS is_valid_order,
         t.order_status AS order_status,
         ROW_NUMBER() OVER (PARTITION BY t.order_id, t.order_item_id ORDER BY t.shipping_limit_date DESC) AS rn
  FROM olist_dwd.dwd_olist_order_item_sales_d t
  WHERE t.dt = '2018-10-01'
)
SELECT SUM(CASE WHEN d.is_valid_order = 1 THEN 1 ELSE 0 END) AS item_qty
FROM dedup d
WHERE d.rn = 1
  AND d.order_purchase_timestamp >= '2018-01-01 00:00:00'
  AND d.order_purchase_timestamp < '2018-07-01 00:00:00'`

describe.skipIf(!enabled || !token)("真实后端端到端：data-agent 问数 v3 检索 → 表上下文 → 校验 → 执行", () => {
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "df-real-e2e-"))
    contextDir = path.join(root, "contexts")
    fs.mkdirSync(contextDir, { recursive: true })
    process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
    process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "real-e2e-bridge-token"
    host = createHost()
    plugin.apply(host, { workspaceRoot: root, apiHost })
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === "/v1/run-context") {
        return jsonResponse({ apiHost, authToken: token, publishVersion: PUBLISH_VERSION })
      }
      const raw = init?.body
      let body: unknown
      if (typeof raw === "string") {
        try { body = JSON.parse(raw) } catch { body = raw }
      }
      calls.push({ url: url.toString(), method: init?.method ?? "GET", body })
      return realFetch(input as string | URL | Request, init)
    }) as typeof fetch
  })

  afterAll(() => {
    globalThis.fetch = originalFetch
    delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
    delete process.env.DATAFORGE_DSH_BRIDGE_TOKEN
    fs.rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    calls = []
    for (const id of ["real-q1", "real-context", "real-validate", "real-hints"]) {
      releaseSession({ acpSessionId: id, dataforgeSessionId: `df-${id}` })
      writeContext(id)
    }
  })

  it("data_query_hints：真实接口按关键词返回 related_words 规范词汇", async () => {
    const agent = agentFor("real-hints")
    const keywords = ["商品品类", "销量", "2018上半年"]
    const q3 = await host.call("data_query_hints", { keywords }, agent) as ToolCallResult
    expect(q3.ok, JSON.stringify(q3)).toBe(true)
    expect(q3.data).toMatchObject({ ok: true, stage: "hints", publishVersion: PUBLISH_VERSION, keywords })
    const related = q3.data?.related_words as string[]
    expect(Array.isArray(related)).toBe(true)
    expect(related.length).toBeLessThanOrEqual(100)
    expect(related).toContain("商品品类")
    expect(related).toContain("品类")
    expect(related).not.toContain("product_category_en")
    expect(related).not.toContain("交易总额（GMV）")
    expect(q3.data?.term_matches).toBeUndefined()
    expect(q3.data?.intent_candidates).toBeUndefined()
    expect(q3.data?.suggested_slots).toBeUndefined()
    expect(q3.data?.unresolved_terms).toBeUndefined()
    expect(String(q3.data?.nextAction)).toContain("data_resolve_metrics")

    const hintCall = lastCall("/semspec/ask-data/query-hints")
    expect(hintCall.method).toBe("POST")
    expect(hintCall.body).toMatchObject({ keywords, publish_version: PUBLISH_VERSION })
    expect(calls.some(call => call.url.includes("/business-terms"))).toBe(false)
  }, 30000)

  it("Q1：v3 检索返回 Top 表摘要 + 内嵌 top_table_artifact（asset_id 与 top_tables[0] 一致）", async () => {
    const result = await host.call("data_resolve_metrics", {
      question: Q1_QUESTION,
      keywords: Q1_KEYWORDS,
      time: Q1_TIME,
      top_k_tables: 5,
    }, agentFor("real-q1")) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      stage: "resolve",
      publishVersion: PUBLISH_VERSION,
      datasource: "kyuubi_datasource",
      has_top_table_artifact: true,
      round: 1,
    })
    const topTables = result.data?.top_tables as Array<Record<string, unknown>>
    expect(Array.isArray(topTables)).toBe(true)
    expect(topTables.length).toBeGreaterThanOrEqual(1)
    expect(topTables.length).toBeLessThanOrEqual(5)
    for (const table of topTables) {
      expect(typeof table.asset_id).toBe("string")
      expect(typeof table.table).toBe("string")
      expect(table.table).toContain(".")
      expect(Array.isArray(table.matched_keywords)).toBe(true)
      expect(Array.isArray(table.related_tables)).toBe(true)
      for (const related of table.related_tables as Array<Record<string, unknown>>) {
        expect(typeof related.asset_id).toBe("string")
        expect(typeof related.table).toBe("string")
        expect(Array.isArray(related.relation_types)).toBe(true)
        expect(Array.isArray(related.join_keys)).toBe(true)
      }
      expect(table).not.toHaveProperty("table_name")
    }
    const artifact = result.data?.top_table_artifact as Record<string, unknown>
    expect(artifact).toBeTruthy()
    expect(artifact.asset_id).toBe(topTables[0].asset_id)
    expect(Array.isArray(artifact.fields)).toBe(true)
    expect(Array.isArray(artifact.quality_sql)).toBe(true)
    expect(Array.isArray(artifact.metrics)).toBe(true)
    expect(typeof artifact.etl_sql).toBe("string")
    expect(artifact.constraints).toBeTruthy()
    expect(String(result.data?.instruction)).toContain("top_table_artifact")
    expect(String(result.data?.instruction)).toContain("禁止再调用 data_get_table_context")

    const searchBody = lastCall("/semspec/ask-data/search").body as Record<string, unknown>
    expect(searchBody).toMatchObject({
      publish_version: PUBLISH_VERSION,
      question: Q1_QUESTION,
      keywords: Q1_KEYWORDS,
      top_k_tables: 5,
    })
    expect(calls.some(call => call.url.includes("/semspec/ask-data/table-context"))).toBe(false)
  }, 40000)

  it("data_get_table_context：按库.表或 asset_id 拉取第 2 张表 / 上游表上下文", async () => {
    const agent = agentFor("real-context")
    const resolved = await host.call("data_resolve_metrics", {
      question: Q1_QUESTION,
      keywords: Q1_KEYWORDS,
      time: Q1_TIME,
      top_k_tables: 5,
    }, agent) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
    const topTables = resolved.data?.top_tables as Array<Record<string, unknown>>
    const second = topTables[1]
    const args = second
      ? { table_asset_ids: [second.asset_id] }
      : { tables: ["olist_ods.olist_order_items"] }
    const fetched = await host.call("data_get_table_context", args, agent) as ToolCallResult
    expect(fetched.ok, JSON.stringify(fetched)).toBe(true)
    expect(fetched.data).toMatchObject({
      ok: true,
      stage: "table_context",
      publishVersion: PUBLISH_VERSION,
      datasource: "kyuubi_datasource",
      tableContextAttempt: 1,
      maxTableContextAttempts: 2,
    })
    expect(Array.isArray(fetched.data?.tables)).toBe(true)
    expect(Array.isArray(fetched.data?.missing_table_ids)).toBe(true)
    expect(Array.isArray(fetched.data?.warnings)).toBe(true)
    const contextBody = lastCall("/semspec/ask-data/table-context").body as Record<string, unknown>
    expect(contextBody.publish_version).toBe(PUBLISH_VERSION)
    if (second) {
      expect(contextBody).toMatchObject({ table_asset_ids: [second.asset_id] })
    } else {
      expect(contextBody).toMatchObject({ tables: ["olist_ods.olist_order_items"] })
    }
  }, 40000)

  it("校验门禁失败→按修复提示修正 SQL 重新调用 data_run_sql→门禁通过并真实执行（有 optimizedSql 时强制使用优化后 SQL）", async () => {
    const agent = agentFor("real-validate")
    const resolved = await host.call("data_resolve_metrics", {
      question: Q1_QUESTION,
      keywords: Q1_KEYWORDS,
      time: Q1_TIME,
      top_k_tables: 5,
    }, agent) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)

    const failed = await host.call("data_run_sql", {
      sql: BAD_SQL,
    }, agent) as ToolCallResult
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(failed.data).toMatchObject({
      stage: "validate",
      passed: false,
      round: 1,
      nextRound: 2,
      sql: BAD_SQL,
      validationParams: { publishVersion: PUBLISH_VERSION, dialect: "hive", expectations: {} },
      validation: { verdict: "UNVERIFIABLE" },
    })
    const validation = failed.data?.validation as Record<string, unknown>
    const issues = validation.issues as Array<Record<string, unknown>>
    expect(issues.some(issue => issue.code === "SQL_UNKNOWN_OBJECT")).toBe(true)
    expect(calls.some(call => call.url.includes("/development/execution/agent/sql"))).toBe(false)
    // 真实 /sql/validate 以 Result 信封返回；请求体固定 publishVersion/方言/context/strict，不再传资产 ID
    const validateBody = lastCall("/semspec/sql/validate").body as Record<string, unknown>
    expect(validateBody).toMatchObject({
      publishVersion: PUBLISH_VERSION,
      dialect: "hive",
      context: { sessionId: "df-real-validate", datasource: "kyuubi_datasource" },
      options: { strict: true, returnPatches: true, askData: true },
    })
    expect(validateBody).not.toHaveProperty("metricAssetIds")

    // 校验门禁失败后保留本轮表上下文快照：按 issues/patch 修正 SQL 后重新调用 data_run_sql（进入第 2 轮，自动重校验并执行）。
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agent) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(ran.data).toMatchObject({
      ok: true,
      stage: "execute",
      datasource: "kyuubi_datasource",
      engineType: "hive",
      publishVersion: PUBLISH_VERSION,
      submittedSql: PASS_SQL,
      validationParams: { publishVersion: PUBLISH_VERSION, dialect: "hive", expectations: {} },
      validation: { verdict: "PASS", publishVersion: PUBLISH_VERSION },
    })
    const ranValidation = ran.data?.validation as Record<string, unknown>
    const optimizedSql = typeof ranValidation.optimizedSql === "string" && ranValidation.optimizedSql.trim()
      ? ranValidation.optimizedSql.trim()
      : undefined
    const expectedExecutedSql = optimizedSql && optimizedSql !== PASS_SQL ? optimizedSql : PASS_SQL
    expect(ran.data?.executedSql).toBe(expectedExecutedSql)
    expect(ran.data?.sqlOptimized).toBe(Boolean(optimizedSql && optimizedSql !== PASS_SQL))
    if (optimizedSql && optimizedSql !== PASS_SQL) {
      expect(ran.data?.optimizedSql).toBe(optimizedSql)
      expect(String(ran.data?.nextAction)).toContain("强制使用优化后的 SQL")
    }
    const execution = ran.data?.execution as Record<string, unknown>
    expect(execution.success).toBe(true)
    expect(execution.columns).toEqual(["item_qty"])
    expect(Array.isArray(execution.rows)).toBe(true)
    expect(lastCall("/development/execution/agent/sql").body).toEqual({
      sql: expectedExecutedSql,
      datasource: "kyuubi_datasource",
    })
  }, 60000)
})
