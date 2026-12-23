/**
 * data-agent 真实后端端到端联调（默认 skip）：
 * 仅当 DF_REAL_BACKEND=1 且 DATAFORGE_AUTH_TOKEN（或 DF_DOCS_AGENT_TOKEN）存在时执行。
 *
 * 走真实 /api/asset-contract/ask-data/search（askdata-search/v2：query_slots 图谱约束检索 +
 * asset_definitions 命中定义）→ /api/asset-contract/sql/validate（Result 信封）→
 * /api/development/execution/agent/sql（真实 SQL 执行）。
 *
 * 用法：
 *   DF_REAL_BACKEND=1 DATAFORGE_AUTH_TOKEN=<token> DATAFORGE_API_HOST=http://localhost:8082 \
 *     npx vitest run test/smoke/askdata-real-e2e.test.ts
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
const PUBLISH_VERSION = 2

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

const Q1_SLOTS = {
  schema_version: "v1",
  measure: {
    raw: "有效订单商品数", head: "商品数", object: "商品",
    grain: "订单商品行", unit: "件", aggregation: "count",
    canonical_name: "商品件数",
  },
  filters: ["有效订单", "2018上半年"],
  time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "none" },
  dimensions: [],
  confidence: 0.95,
}
const Q2_SLOTS = {
  ...Q1_SLOTS,
  time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "day" },
}
const Q3_SLOTS = {
  schema_version: "v1",
  measure: {
    raw: "销售量", head: "销售量", object: "商品",
    grain: "订单商品行", unit: "件", aggregation: "count",
    canonical_name: "商品件数",
  },
  filters: ["2018上半年"],
  time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "month" },
  dimensions: ["商品品类"],
  confidence: 0.93,
}
const Q4_SLOTS = {
  schema_version: "v1",
  measure: { raw: "ROI", head: "ROI", object: "营销渠道", aggregation: "ratio" },
  filters: ["2018上半年"],
  time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "none" },
  dimensions: ["营销渠道"],
  confidence: 0.95,
}
const Q6_SLOTS = {
  schema_version: "v1",
  measure: { raw: "商品金额", head: "金额", object: "商品", unit: "元", aggregation: "other" },
  filters: ["负数", "清洗"],
  time: null,
  dimensions: [],
  confidence: 0.96,
}

const Q1_QUESTION = "2018上半年有效订单的商品数是多少"
const Q2_QUESTION = "2018上半年有效订单的商品数按日趋势"
const Q3_QUESTION = "2018上半年各商品品类的商品数（按月）"
const Q4_QUESTION = "2018上半年各营销渠道的ROI是多少"
const Q6_QUESTION = "清洗负数商品金额后的商品金额是多少"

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

/** 真实 SQL：先故意用未派生的 order_purchase_date（校验应 REVISE），再按派生规则修正（PASS）。 */
const BAD_SQL = `SELECT COUNT(t.order_item_id) AS item_qty
FROM olist_dwd.dwd_olist_order_item_fact_d t
WHERE t.order_purchase_date >= '2018-01-01' AND t.order_purchase_date < '2018-07-01'`
const PASS_SQL = `SELECT COUNT(t.order_item_id) AS item_qty
FROM olist_dwd.dwd_olist_order_item_fact_d t
WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01'
  AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01'
  AND CASE WHEN t.order_status NOT IN ('canceled', 'unavailable') THEN 1 ELSE 0 END = 1`

describe.skipIf(!enabled || !token)("真实后端端到端：data-agent 问数图谱约束检索 → 校验 → 执行", () => {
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
    for (const id of ["real-q1", "real-q2", "real-q3", "real-q4", "real-q6", "real-validate", "real-hints"]) {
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

    const hintCall = lastCall("/asset-contract/ask-data/query-hints")
    expect(hintCall.method).toBe("POST")
    expect(hintCall.body).toMatchObject({ keywords, publish_version: PUBLISH_VERSION })
    expect(calls.some(call => call.url.includes("/business-terms"))).toBe(false)

    const q6 = await host.call("data_query_hints", {
      keywords: ["商品金额", "金额非法", "负数"],
    }, agent) as ToolCallResult
    expect(q6.ok, JSON.stringify(q6)).toBe(true)
    const q6Words = q6.data?.related_words as string[]
    expect(q6Words.length).toBeLessThanOrEqual(100)
    expect(q6Words).toContain("金额")
    expect(q6Words).toContain("非法")
    expect(q6Words).not.toContain("金额非法值与精度处理")
  }, 30000)

  it("Q1：query_slots 图谱检索命中 Tier1 商品件数，并从 asset_definitions 展开定义证据", async () => {
    const result = await host.call("data_resolve_metrics", {
      question: Q1_QUESTION,
      query_slots: Q1_SLOTS,
    }, agentFor("real-q1")) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      publishVersion: PUBLISH_VERSION,
      outcome: { status: "ok" },
      decision: {
        mode: "metric",
        reason_code: "EXACT_METRIC",
        metric_asset_id: "metric:olist_m10_item_qty",
      },
      retrieval: { mode: expect.stringMatching(/^graph/) },
      datasource: "kyuubi_datasource",
    })
    expect(result.data?.resolution).toMatchObject({
      applied: true,
      metric: {
        status: "RESOLVED",
        asset_id: "metric:olist_m10_item_qty",
        tier: 1,
      },
      unresolved_terms: [],
      filters: [expect.objectContaining({
        term: "有效订单",
        status: "BOUND",
        metric_asset_id: "metric:olist_m10_item_qty",
        predicate_id: "pred_is_valid_order",
        rule_asset_id: "cleaning:hive/olist_dwd/dwd_olist_order_item_fact_d/rs_olist/v1/cln_item_is_valid_order_derive",
        rule_code: "cln_item_is_valid_order_derive",
      })],
      predicates: expect.arrayContaining([
        expect.objectContaining({
          id: "pred_is_valid_order",
          scope: "row_filter",
          kind: "derive_flag_equals",
          required: true,
          required_when: "filter_term",
          matched_terms: ["有效订单"],
          target_field: "table:hive/olist_dwd/dwd_olist_order_item_fact_d/is_valid_order",
          expected_value: 1,
          expression: expect.stringContaining("CASE WHEN"),
          rule_code: "cln_item_is_valid_order_derive",
        }),
        expect.objectContaining({
          id: "pred_order_purchase_date_derive",
          scope: "time_binding",
          kind: "derive_expression",
          required: true,
          required_when: "always",
          expression: "DATE_FORMAT(i.order_purchase_ts, 'yyyy-MM-dd')",
          rule_code: "cln_item_purchase_date_derive",
        }),
      ]),
    })
    expect(result.data?.keywords).toMatchObject({
      source: "slots",
      effective: expect.arrayContaining(["有效订单商品数"]),
    })
    const candidates = result.data?.candidate_metrics as Array<Record<string, unknown>>
    expect(candidates.length).toBeGreaterThanOrEqual(1)
    expect(candidates[0]).toMatchObject({
      asset_id: "metric:olist_m10_item_qty",
      asset_type: "metric",
      name: "商品件数",
      source: "graph",
      role: "metric",
      score: { basis: "graph_confidence", graph_confidence: expect.any(Number) },
    })
    const evidence = candidates[0].evidence as Record<string, unknown>
    expect(evidence).toMatchObject({
      name: "商品件数",
      grain: "订单商品行",
      unit: "件",
      computation: { kind: "agg", fn: "count" },
      computation_basis: "COUNT(t.order_item_id)",
      source_table: "dwd_olist_order_item_fact_d",
      time_binding: { event_time_field: "table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date" },
    })
    expect(evidence.uses_cleaning).toContain("cleaning:hive/olist_ods/olist_orders/rs_olist/v4/cln_status_time_consistency")
    expect(evidence.sliceable_by).toContain("table:hive/olist_dim/dim_olist_product/product_category_en")
    expect(evidence.from_fields).toContain("table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_item_id")

    const definitions = result.data?.asset_definitions as Record<string, Record<string, unknown>>
    expect(definitions["metric:olist_m10_item_qty"]).toMatchObject({
      asset_type: "metric",
      name: "商品件数",
      source_table: "dwd_olist_order_item_fact_d",
    })

    // 真实请求契约：传 question/query_slots/top_k/publish_version（不传 query/keywords，槽位不含 intent）；命中定义随检索响应返回
    const searchBody = lastCall("/asset-contract/ask-data/search").body as Record<string, unknown>
    expect(searchBody).toMatchObject({
      publish_version: PUBLISH_VERSION,
      top_k: 10,
      question: Q1_QUESTION,
      query_slots: { schema_version: "v1" },
    })
    expect(searchBody).not.toHaveProperty("query")
    expect(searchBody).not.toHaveProperty("keywords")
    expect(searchBody.query_slots).not.toHaveProperty("intent")
    expect(calls.some(call => call.url.includes("/assets/published"))).toBe(false)

    // 命中按角色槽位返回：Tier1 指标 + measure_field(valid_item_qty)
    const hits = result.data?.hits as Array<Record<string, unknown>>
    expect(hits[0]).toMatchObject({
      asset_id: "metric:olist_m10_item_qty",
      asset_type: "metric",
      source: "graph",
      role: "metric",
      score: { basis: "graph_confidence", graph_confidence: expect.any(Number) },
    })
    expect(hits.some(hit => hit.asset_id === "table:hive/olist_dws/dws_olist_order_d/valid_item_qty")).toBe(true)
    expect(String(result.data?.instruction)).toContain("decision.mode=metric")
    expect(String(result.data?.instruction)).toContain("candidate_metrics")
    expect(String(result.data?.instruction)).toContain("resolution.predicates")
  }, 30000)

  it("Q2/Q3：按日查询解析 day 时间字段，品类查询提升为标准品类维度", async () => {
    const q2 = await host.call("data_resolve_metrics", {
      question: Q2_QUESTION,
      query_slots: Q2_SLOTS,
    }, agentFor("real-q2")) as ToolCallResult
    expect(q2.ok, JSON.stringify(q2)).toBe(true)
    expect(q2.data?.decision).toMatchObject({ mode: "metric", reason_code: "EXACT_METRIC" })
    expect(q2.data?.resolution).toMatchObject({
      metric: { status: "RESOLVED", asset_id: "metric:olist_m10_item_qty" },
      time_field: { asset_id: "table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date" },
      filters: [expect.objectContaining({
        term: "有效订单",
        status: "BOUND",
        predicate_id: "pred_is_valid_order",
      })],
      predicates: expect.arrayContaining([
        expect.objectContaining({ id: "pred_is_valid_order", scope: "row_filter" }),
        expect.objectContaining({ id: "pred_order_purchase_date_derive", scope: "time_binding" }),
      ]),
    })
    const q2Hits = q2.data?.hits as Array<Record<string, unknown>>
    expect(q2Hits.some(hit => hit.role === "time_field")).toBe(true)

    const q3 = await host.call("data_resolve_metrics", {
      question: Q3_QUESTION,
      query_slots: Q3_SLOTS,
    }, agentFor("real-q3")) as ToolCallResult
    expect(q3.ok, JSON.stringify(q3)).toBe(true)
    expect(q3.data?.decision).toMatchObject({ mode: "metric", reason_code: "EXACT_METRIC" })
    expect(q3.data?.resolution).toMatchObject({
      metric: { status: "RESOLVED", asset_id: "metric:olist_m10_item_qty" },
      dimensions: [expect.objectContaining({ asset_id: "table:hive/olist_dim/dim_olist_product/product_category_en" })],
      filters: [],
      predicates: expect.arrayContaining([expect.objectContaining({
        id: "pred_order_purchase_date_derive",
        scope: "time_binding",
      })]),
    })
    const q3Hits = q3.data?.hits as Array<Record<string, unknown>>
    expect(q3Hits.some(hit => hit.asset_id === "table:hive/olist_dim/dim_olist_product/product_category_en")).toBe(true)
    expect(q3Hits.some(hit => hit.asset_id === "table:hive/olist_dim/dim_olist_product/product_category_name")).toBe(false)
  }, 40000)

  it("Q4：严格模式无精确指标返回 denied + E_ASKDATA_NO_EXACT_METRIC，不捏造候选", async () => {
    const result = await host.call("data_resolve_metrics", {
      question: Q4_QUESTION,
      query_slots: Q4_SLOTS,
    }, agentFor("real-q4")) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      publishVersion: PUBLISH_VERSION,
      outcome: { status: "denied", code: "E_ASKDATA_NO_EXACT_METRIC" },
      decision: { mode: "clarify", reason_code: "NO_EXACT_METRIC" },
    })
    expect(String((result.data?.outcome as Record<string, unknown>)?.message)).toMatch(/measure=ROI/)
    expect((result.data?.retrieval as Record<string, unknown>)?.mode).toBeUndefined()
    expect(result.data?.warnings as Array<Record<string, unknown>>).toContainEqual(expect.objectContaining({
      code: "W_ASKDATA_NO_EXACT_METRIC",
    }))
    expect(result.data?.hits).toEqual([])
    expect(result.data?.candidate_metrics).toEqual([])
    expect(result.data?.candidate_cleanings).toEqual([])
    expect(result.data?.resolution).toMatchObject({
      metric: { status: "NO_EXACT", candidates: [] },
      filters: [],
      predicates: [],
      unresolved_terms: [],
    })
    expect(String(result.data?.instruction)).toContain("E_ASKDATA_NO_EXACT_METRIC")
    expect(String(result.data?.instruction)).toContain("不得用")
  }, 30000)

  it("Q6：清洗查询命中规则槽，并从 asset_definitions 展开规则 sql 证据", async () => {
    const result = await host.call("data_resolve_metrics", {
      question: Q6_QUESTION,
      query_slots: Q6_SLOTS,
    }, agentFor("real-q6")) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data?.outcome).toMatchObject({ status: "ok" })
    expect(result.data?.decision).toMatchObject({ mode: "adhoc", reason_code: "CLEANING_RULE_QUERY" })
    expect(result.data?.resolution).toMatchObject({
      rule: { asset_id: expect.stringContaining("cln_amount_invalid_nullify") },
    })
    expect((result.data?.resolution as Record<string, unknown>).metric).toBeUndefined()
    const cleanings = result.data?.candidate_cleanings as Array<Record<string, unknown>>
    expect(cleanings.length).toBeGreaterThanOrEqual(1)
    expect(cleanings[0].asset_id).toContain("cln_amount_invalid_nullify")
    const evidence = cleanings[0].evidence as Record<string, unknown>
    expect(evidence).toMatchObject({
      sql: expect.stringContaining("CASE WHEN"),
    })
    expect(String(evidence.sql)).toContain("100000")
    expect(String(result.data?.instruction)).toContain("decision.mode=adhoc")
    expect(String(result.data?.instruction)).toContain("未匹配标准指标")
  }, 30000)

  it("校验失败→按修复提示修正 SQL 重新校验→PASS→真实执行 SQL", async () => {
    const agent = agentFor("real-validate")
    const resolved = await host.call("data_resolve_metrics", {
      question: Q1_QUESTION,
      query_slots: Q1_SLOTS,
    }, agent) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)

    const failed = await host.call("data_validate_sql", {
      sql: BAD_SQL,
      metricAssetIds: ["metric:olist_m10_item_qty"],
    }, agent) as ToolCallResult
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(failed.data).toMatchObject({
      stage: "validate",
      passed: false,
      verdict: "REVISE",
      round: 1,
      nextRound: 2,
    })
    const issues = failed.data?.issues as Array<Record<string, unknown>>
    expect(issues.some(issue => issue.code === "CL_DERIVE_MISMATCH")).toBe(true)
    expect(JSON.stringify(issues)).toContain("cln_item_purchase_date_derive")
    // 真实 /sql/validate 以 Result 信封返回；请求体固定 publishVersion/context/strict
    const validateBody = lastCall("/asset-contract/sql/validate").body as Record<string, unknown>
    expect(validateBody).toMatchObject({
      publishVersion: PUBLISH_VERSION,
      metricAssetIds: ["metric:olist_m10_item_qty"],
      context: { sessionId: "df-real-validate", datasource: "kyuubi_datasource" },
      options: { mode: "metric", strict: true, returnPatches: true },
    })

    // 校验失败后保留本轮候选与表本体快照：直接按 issues/patch 修正 SQL 后重新校验（进入第 2 轮）。
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: ["metric:olist_m10_item_qty"],
    }, agent) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(validated.data).toMatchObject({
      ok: true,
      stage: "validate",
      passed: true,
      verdict: "PASS",
      publishVersion: PUBLISH_VERSION,
      round: 2,
    })

    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agent) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(ran.data).toMatchObject({
      ok: true,
      stage: "execute",
      datasource: "kyuubi_datasource",
      engineType: "hive",
      publishVersion: PUBLISH_VERSION,
    })
    const execution = ran.data?.execution as Record<string, unknown>
    expect(execution.success).toBe(true)
    expect(execution.columns).toEqual(["item_qty"])
    expect(Array.isArray(execution.rows)).toBe(true)
    expect(lastCall("/development/execution/agent/sql").body).toEqual({
      sql: PASS_SQL,
      datasource: "kyuubi_datasource",
    })
  }, 60000)
})
