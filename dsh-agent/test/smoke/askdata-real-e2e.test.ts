/**
 * data-agent 真实后端端到端联调（默认 skip）：
 * 仅当 DF_REAL_BACKEND=1 且 DATAFORGE_AUTH_TOKEN（或 DF_DOCS_AGENT_TOKEN）存在时执行。
 *
 * 走真实 /api/ontology/v2/ask-data/search（askdata-search/v2：query_slots 图谱约束检索 +
 * asset_definitions 命中定义）→ /api/ontology/v2/sql/validate（Result 信封）→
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
  intent: "metric_query",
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
  intent: "metric_query",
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
  intent: "metric_query",
  measure: { raw: "ROI", head: "ROI", object: "营销渠道", aggregation: "ratio" },
  filters: ["2018上半年"],
  time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "none" },
  dimensions: ["营销渠道"],
  confidence: 0.95,
}
const Q6_SLOTS = {
  schema_version: "v1",
  intent: "cleaning_query",
  measure: { raw: "商品金额", head: "金额", object: "商品", unit: "元", aggregation: "other" },
  filters: ["负数", "清洗"],
  time: null,
  dimensions: [],
  confidence: 0.96,
}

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

  it("data_query_hints：真实接口按问题返回相关术语、意图候选与建议槽位", async () => {
    const agent = agentFor("real-hints")
    const q3 = await host.call("data_query_hints", {
      query: "2018年上半年销售最多的商品品类，并给出各品类销售量",
    }, agent) as ToolCallResult
    expect(q3.ok, JSON.stringify(q3)).toBe(true)
    expect(q3.data).toMatchObject({ ok: true, stage: "hints", publishVersion: PUBLISH_VERSION })
    expect((q3.data?.intent_candidates as Array<Record<string, unknown>>)[0]).toMatchObject({
      intent: "metric_query",
    })
    const terms = q3.data?.term_matches as Array<Record<string, unknown>>
    expect(terms.length).toBeLessThanOrEqual(20)
    expect(terms.some(term => term.category === "metric"
      && term.canonical === "商品件数"
      && term.asset_id === "metric:olist_m10_item_qty"
      && term.unit === "件"
      && term.grain === "订单商品行")).toBe(true)
    expect(terms.some(term => term.category === "dimension" && term.canonical === "商品品类")).toBe(true)
    expect(terms.some(term => term.category === "time_range"
      && term.canonical === "2018上半年"
      && (term.normalized_time as Record<string, unknown>)?.start === "2018-01-01")).toBe(true)
    expect(q3.data?.suggested_slots).toMatchObject({
      intent: "metric_query",
      measure: {
        canonical_name: "商品件数",
        object: "商品",
        grain: "订单商品行",
        unit: "件",
      },
      dimensions: ["商品品类"],
    })
    expect(String(q3.data?.nextAction)).toContain("data_resolve_metrics")

    const hintCall = lastCall("/ontology/v2/ask-data/query-hints")
    expect(hintCall.method).toBe("POST")
    expect(hintCall.body).toMatchObject({
      query: "2018年上半年销售最多的商品品类，并给出各品类销售量",
      publish_version: PUBLISH_VERSION,
    })
    expect(calls.some(call => call.url.includes("/business-terms"))).toBe(false)

    const q6 = await host.call("data_query_hints", {
      query: "商品金额出现负数怎么清洗",
    }, agent) as ToolCallResult
    expect((q6.data?.intent_candidates as Array<Record<string, unknown>>)[0]).toMatchObject({
      intent: "cleaning_query",
    })
    expect((q6.data?.suggested_slots as Record<string, unknown>).filters).toEqual(
      expect.arrayContaining(["负数", "清洗"]),
    )
  }, 30000)

  it("Q1：query_slots 图谱检索命中 Tier1 商品件数，并从 asset_definitions 展开定义证据", async () => {
    const result = await host.call("data_resolve_metrics", {
      query: "2018上半年有效订单商品数怎么算",
      query_slots: Q1_SLOTS,
    }, agentFor("real-q1")) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      publishVersion: PUBLISH_VERSION,
      outcome: { status: "ok" },
      retrieval: { mode: expect.stringMatching(/^graph/) },
      datasource: "kyuubi_datasource",
    })
    expect(result.data?.resolution).toMatchObject({
      applied: true,
      intent: "metric_query",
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

    // 真实请求契约：query_slots 必填且不传 keywords；命中定义随检索响应返回，不再额外请求 /assets/published
    const searchBody = lastCall("/ontology/v2/ask-data/search").body as Record<string, unknown>
    expect(searchBody).toMatchObject({
      query: "2018上半年有效订单商品数怎么算",
      publish_version: PUBLISH_VERSION,
      top_k: 5,
      query_slots: { schema_version: "v1", intent: "metric_query" },
    })
    expect(searchBody).not.toHaveProperty("keywords")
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
    expect(String(result.data?.instruction)).toContain("candidate_metrics")
    expect(String(result.data?.instruction)).toContain("resolution.predicates")
  }, 30000)

  it("Q2/Q3：按日查询解析 day 时间字段，品类查询提升为标准品类维度", async () => {
    const q2 = await host.call("data_resolve_metrics", {
      query: "按日统计2018上半年有效订单商品数",
      query_slots: Q2_SLOTS,
    }, agentFor("real-q2")) as ToolCallResult
    expect(q2.ok, JSON.stringify(q2)).toBe(true)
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
      query: "2018年上半年销售最多的商品品类，并给出各品类销售量",
      query_slots: Q3_SLOTS,
    }, agentFor("real-q3")) as ToolCallResult
    expect(q3.ok, JSON.stringify(q3)).toBe(true)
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
      query: "计算2018年上半年各营销渠道的ROI",
      query_slots: Q4_SLOTS,
    }, agentFor("real-q4")) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      publishVersion: PUBLISH_VERSION,
      outcome: { status: "denied", code: "E_ASKDATA_NO_EXACT_METRIC" },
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
      query: "商品金额出现负数怎么清洗",
      query_slots: Q6_SLOTS,
    }, agentFor("real-q6")) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data?.outcome).toMatchObject({ status: "ok" })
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
    expect(String(result.data?.instruction)).toContain("未匹配标准指标")
  }, 30000)

  it("校验失败→重新检索→按派生规则修正→PASS→真实执行 SQL", async () => {
    const agent = agentFor("real-validate")
    const resolved = await host.call("data_resolve_metrics", {
      query: "2018上半年有效订单商品数怎么算",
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
    const validateBody = lastCall("/ontology/v2/sql/validate").body as Record<string, unknown>
    expect(validateBody).toMatchObject({
      publishVersion: PUBLISH_VERSION,
      metricAssetIds: ["metric:olist_m10_item_qty"],
      context: { sessionId: "df-real-validate", datasource: "kyuubi_datasource" },
      options: { mode: "metric", strict: true, returnPatches: true },
    })

    // 校验失败后必须从第 1 步重新检索（进入第 2 轮）。
    const stale = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: ["metric:olist_m10_item_qty"],
    }, agent) as ToolCallResult
    expect(stale.ok).toBe(false)
    expect(stale.error?.message).toContain("E_RESOLVE_REQUIRED")

    const reResolved = await host.call("data_resolve_metrics", {
      query: "2018上半年有效订单商品数怎么算",
      query_slots: Q1_SLOTS,
    }, agent) as ToolCallResult
    expect(reResolved.ok, JSON.stringify(reResolved)).toBe(true)
    expect(reResolved.data).toMatchObject({ round: 2, resolveAttempt: 1 })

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
