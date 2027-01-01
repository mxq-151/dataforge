/**
 * P1/P2：工具摘要 render 钩子、预算截断、data_get_detail 权限/分页/限额与提示词压缩。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { defineTool, objSchema } from "../../src/sdk/define-tool"
import {
  advanceRoundAfterValidationFailure,
  dataState,
  MAX_DETAIL_CALLS_PER_ROUND,
  MAX_DETAIL_CALLS_PER_SESSION,
} from "../../src/plugins/df-data-mode/state"
import {
  compactArtifact,
  jsonLength,
  renderJson,
  summarizeEtlSql,
  summarizeQualitySql,
  SUMMARY_BUDGETS,
  truncateText,
} from "../../src/plugins/df-data-mode/summary"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import type { DshToolDefinition } from "../../src/sdk/types"
import { createHost } from "../support/host"

interface ToolCallResult {
  ok: boolean
  data?: Record<string, unknown>
  error?: { code?: string; message?: string; details?: unknown }
}

interface MockReply {
  status?: number
  body: unknown
}

const ACP_ID = "sess-summary"
const DWS_TABLE_ID = "table:hive/olist_dws/dws_olist_order_d"
const DWS_TABLE = "olist_dws.dws_olist_order_d"
const EXECUTION_ID = "exec_summary_1"
const OPTIMIZED_SQL = "SELECT COUNT(DISTINCT t.order_item_id) AS item_qty FROM olist_dws.dws_olist_order_d t WHERE t.dt = '2018-06-30' AND t.valid_item_qty IS NOT NULL"

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let responder: (url: URL, init: RequestInit, body: unknown) => MockReply
const originalFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function agentFor(id: string) {
  return { id, session: { header: { id, cwd: root } } }
}

function writeContext(acpSessionId: string, datasource = { id: 7, name: "dw_hive_prod", engineType: "hive" }): void {
  fs.writeFileSync(
    path.join(contextDir, `s-${encodeURIComponent(acpSessionId)}.json`),
    `${JSON.stringify({
      schemaVersion: 3,
      acpSessionId,
      dataforgeSessionId: `df-${acpSessionId}`,
      turnId: "turn-1",
      mode: "data",
      workspace: root,
      taskProfile: "analysis",
      bridgeUrl: "http://bridge.test",
      datasource,
      publishVersion: 42,
    }, null, 2)}\n`,
  )
}

function metric(code: string, name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code,
    name,
    unit: "件",
    related_by: ["source_table", "field_source"],
    time: {
      field: "order_purchase_date",
      role: "order",
      grain: "day",
      timezone: "Asia/Shanghai",
      boundary: "start_inclusive_end_exclusive",
      required_filter: false,
    },
    drillable_dimensions: ["olist_dim.dim_olist_product.product_category_en"],
    required_cleaning: "cln_amount_invalid_nullify",
    materialized_tables: ["olist_dws.dws_olist_order_d"],
    preferred_plan: null,
    fallback_table: null,
    formula: `SUM(${code})`,
    from_fields: [code],
    ...overrides,
  }
}

function bigArtifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const etlLines = [
    "-- @entity: olist_dws.dws_olist_order_d",
    "-- @layer: DWS",
    "-- @metric: olist_m10_item_qty",
    "-- @cleaning: cln_amount_invalid_nullify",
    "-- @quality: q_order_pk",
    "INSERT OVERWRITE TABLE olist_dws.dws_olist_order_d PARTITION (dt = '${dt}')",
    "SELECT o.order_id, o.valid_item_qty FROM olist_dwd.dwd_olist_order_item_fact_d o",
  ]
  for (let i = 0; i < 160; i += 1) etlLines.push(`-- body line ${i}: ${"x".repeat(60)}`)
  return {
    asset_id: DWS_TABLE_ID,
    table: DWS_TABLE,
    layer: "dws",
    comment: "订单汇总表",
    engine: "hive",
    table_kind: "other",
    fields: [
      { name: "order_id", type: "string", comment: "订单ID" },
      { name: "valid_item_qty", type: "bigint", comment: "有效订单商品件数" },
      { name: "dt", type: "string", comment: "分区：调度批次日期" },
      { name: "extra_col", type: "string", comment: "c".repeat(120) },
    ],
    etl_sql: etlLines.join("\n"),
    quality_sql: Array.from({ length: 12 }, (_, index) => ({
      rule_code: `q_order_${index + 1}`,
      name: `质检规则${index + 1}`,
      severity: "warning",
      threshold: index + 1,
      action: "notify",
      sql: `-- @quality: q_order_${index + 1}\nSELECT ${index + 1}; ${"y".repeat(200)}`,
    })),
    constraints: {
      primary_key: ["order_id"],
      unique_keys: [{ fields: ["order_id"], enforced: false }],
      partition_field: "dt",
      query_requirements: {
        partition_filter_template: "dt = '${dt}'",
        required_filter: true,
        time_fields: ["order_purchase_date"],
      },
      data_profile: {
        partition_min: "2016-09-01",
        partition_max: "2018-10-31",
        row_count_band: "10M+",
        enum_samples: { order_status: ["delivered", "shipped"] },
      },
    },
    metrics: Array.from({ length: 9 }, (_, index) =>
      metric(`metric_${index + 1}`, index === 0 ? "商品件数" : `指标${index + 1}`)),
    warnings: [{ code: "W_ASKDATA_SQL_ARTIFACT_TRUNCATED", message: "示例告警" }],
    ...overrides,
  }
}

function candidatesFixture(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const [type, count] of [["field", 40], ["metric", 40], ["rule", 30], ["table", 20]] as const) {
    for (let i = 0; i < count; i += 1) {
      out.push({
        asset_id: `${type}:demo_${i}`,
        asset_type: type,
        name: `${type} 资源 ${i}`,
        matched_keywords: ["有效 订单"],
      })
    }
  }
  return out
}

function topTableFixture(relatedCount = 5): Record<string, unknown> {
  return {
    asset_id: DWS_TABLE_ID,
    table: DWS_TABLE,
    layer: "dws",
    comment: "订单汇总表",
    score: 9,
    matched_keywords: ["有效 订单"],
    related_tables: Array.from({ length: relatedCount }, (_, index) => ({
      asset_id: `table:hive/olist_dim/dim_${index}`,
      table: `olist_dim.dim_${index}`,
      layer: "dim",
      table_kind: "dim",
      comment: `维表${index}`,
      relation_types: index === relatedCount - 1 ? ["lineage"] : ["foreign_key"],
      join_keys: index === relatedCount - 1
        ? []
        : [{ local_fields: ["product_id"], related_fields: ["product_id"] }],
    })),
  }
}

function searchResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: "v3",
    publish_version: 42,
    top_tables: [topTableFixture(), {
      asset_id: "table:hive/olist_dwd/dwd_order_d",
      table: "olist_dwd.dwd_order_d",
      layer: "dwd",
      comment: "明细",
      score: 3,
      matched_keywords: ["订单"],
      related_tables: [],
    }],
    candidate_resources: candidatesFixture(),
    top_table_artifact: bigArtifact(),
    warnings: [{ code: "W_ASKDATA_SQL_SCOPE_FILTERED", message: "部分资源不可见" }],
    ...overrides,
  }
}

function tableContextResponse(): Record<string, unknown> {
  const tables = [bigArtifact(), bigArtifact({
    asset_id: "table:hive/olist_dwd/dwd_olist_order_item_fact_d",
    table: "olist_dwd.dwd_olist_order_item_fact_d",
    layer: "dwd",
  }), bigArtifact({
    asset_id: "table:hive/olist_dim/dim_olist_product",
    table: "olist_dim.dim_olist_product",
    layer: "dim",
  })]
  return { contract_version: "v3", publish_version: 42, tables, missing_table_ids: ["no_such.tbl"], warnings: [] }
}

function validateResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 200,
    message: "ok",
    data: {
      publishVersion: 42,
      verdict: "PASS",
      summary: { errors: 0, warnings: 0, unverifiable: 0, deterministicFixable: 0 },
      issues: [],
      checks: [{ dimension: "metric", status: "PASS", summary: "ok" }],
      targets: [{ metricId: "olist_m10_item_qty", verdict: "PASS" }],
      ...overrides,
    },
  }
}

function executionResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const rows = Array.from({ length: 50 }, (_, index) => [`order-${index}`, String(index)])
  return {
    code: 200,
    message: "ok",
    data: {
      success: true,
      executionId: EXECUTION_ID,
      status: "SUCCESS",
      columns: ["order_id", "item_qty"],
      rows,
      affectedRows: null,
      durationMs: 12,
      ...overrides,
    },
  }
}

function parseRender(tool: DshToolDefinition, args: unknown, canonical: unknown): Record<string, unknown> {
  const parts = tool.output.render(args, canonical)
  expect(parts.length).toBeGreaterThan(0)
  const text = parts[0]?.text
  expect(typeof text).toBe("string")
  expect(() => JSON.parse(text as string)).not.toThrow()
  return JSON.parse(text as string) as Record<string, unknown>
}

function toolOf(name: string): DshToolDefinition {
  const tool = host.toolsByName.get(name)
  if (!tool) throw new Error(`工具未注册: ${name}`)
  return tool
}

const resolveArgs = { question: "2018上半年有效订单的商品件数是多少", keywords: [["有效", "订单"], ["商品", "件数"]] }
const SQL = "SELECT COUNT(DISTINCT t.order_item_id) AS item_qty FROM olist_dws.dws_olist_order_d t WHERE t.dt = '2018-06-30'"

async function resolveSession(agent = agentFor(ACP_ID)): Promise<{ canonical: ToolCallResult; summary: Record<string, unknown> }> {
  const result = await host.call("data_resolve_metrics", resolveArgs, agent) as ToolCallResult
  expect(result.ok, JSON.stringify(result)).toBe(true)
  return { canonical: result, summary: parseRender(toolOf("data_resolve_metrics"), resolveArgs, result) }
}

async function runSqlSession(sql = SQL, agent = agentFor(ACP_ID), validateOverrides: Record<string, unknown> = {}): Promise<ToolCallResult> {
  const result = await host.call("data_run_sql", { sql }, agent) as ToolCallResult
  expect(result.ok, JSON.stringify(result)).toBe(true)
  return result
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-data-summary-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "test-bridge-token"
  host = createHost()
  plugin.apply(host, { workspaceRoot: root, apiHost: "http://backend.test" })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/run-context") return jsonResponse({ apiHost: "http://backend.test" })
    const raw = init?.body
    const body = typeof raw === "string" ? JSON.parse(raw) : undefined
    const reply = responder(url, init ?? {}, body)
    return jsonResponse(reply.body, reply.status ?? 200)
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  delete process.env.DATAFORGE_DSH_BRIDGE_TOKEN
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  writeContext(ACP_ID)
  releaseSession({ acpSessionId: ACP_ID, dataforgeSessionId: `df-${ACP_ID}` })
  responder = (url) => {
    if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: searchResponse() }
    if (url.pathname.endsWith("/semspec/ask-data/table-context")) return { body: tableContextResponse() }
    if (url.pathname.endsWith("/semspec/sql/validate")) return { body: validateResponse() }
    if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
    if (url.pathname.endsWith("/semspec/ask-data/query-hints")) {
      return { body: { publish_version: 42, related_words: Array.from({ length: 80 }, (_, i) => `业务词${i}`), warnings: [] } }
    }
    throw new Error(`unexpected path ${url.pathname}`)
  }
})

describe("defineTool render 钩子", () => {
  it("缺省 render 保持原 JSON 序列化行为，自定义 render 仅影响模型可见文本", async () => {
    const defaultTool = defineTool<{ x: number }>({
      name: "demo_default",
      description: "test",
      parameters: objSchema({}),
      execute: () => ({ ok: true, data: { x: 1 } }),
    })
    expect(defaultTool.output.render({}, { ok: true, data: { x: 1 } }))
      .toEqual([{ type: "text", text: JSON.stringify({ ok: true, data: { x: 1 } }) }])

    const customTool = defineTool<{ x: number }>({
      name: "demo_custom",
      description: "test",
      parameters: objSchema({}),
      execute: () => ({ ok: true, data: { x: 1 } }),
      render: (_args, value) => renderJson({ summary: true, value }),
    })
    const hostLocal = createHost()
    hostLocal.tools.register(customTool)
    const canonical = await hostLocal.call("demo_custom", { x: 1 })
    expect(canonical).toEqual({ ok: true, data: { x: 1 } })
    const rendered = customTool.output.render({ x: 1 }, canonical)
    expect(rendered).toEqual([{ type: "text", text: JSON.stringify({ summary: true, value: canonical }) }])
  })

  it("render 抛错/返回空/返回非法 JSON 时回退默认 JSON 并 warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const throwing = defineTool<Record<string, never>>({
        name: "demo_throw",
        description: "test",
        parameters: objSchema({}),
        execute: () => ({ ok: true }),
        render: () => { throw new Error("boom") },
      })
      expect(throwing.output.render({}, { ok: true })).toEqual([{ type: "text", text: JSON.stringify({ ok: true }) }])
      expect(warn).toHaveBeenCalled()

      const empty = defineTool<Record<string, never>>({
        name: "demo_empty",
        description: "test",
        parameters: objSchema({}),
        execute: () => ({ ok: true }),
        render: () => [],
      })
      expect(empty.output.render({}, { ok: true })).toEqual([{ type: "text", text: JSON.stringify({ ok: true }) }])

      const broken = defineTool<Record<string, never>>({
        name: "demo_broken",
        description: "test",
        parameters: objSchema({}),
        execute: () => ({ ok: true }),
        render: () => [{ type: "text", text: "{not json" }],
      })
      expect(broken.output.render({}, { ok: true })).toEqual([{ type: "text", text: JSON.stringify({ ok: true }) }])
    } finally {
      warn.mockRestore()
    }
  })

  it("摘要渲染输出合法 lossless JSON（undefined/NaN 不回传）", () => {
    const text = renderJson({ ok: true, data: { keep: 1, drop: undefined, nan: Number.NaN, inf: Number.POSITIVE_INFINITY } })[0].text as string
    expect(JSON.parse(text)).toEqual({ ok: true, data: { keep: 1, nan: null, inf: null } })
  })
})

describe("摘要公共工具", () => {
  it("truncateText 按字符预算裁剪并附截断标记", () => {
    expect(truncateText("abcdef", 10)).toBe("abcdef")
    const cut = truncateText("abcdefghij", 6, "…")
    expect(cut).toBe("abcde…")
    expect(cut.length).toBe(6)
  })

  it("etl_sql 摘要保留头部注释与锚点行并截断到 ≤2000 字符", () => {
    const full = bigArtifact().etl_sql as string
    expect(full.length).toBeGreaterThan(2000)
    const summary = summarizeEtlSql(full, 2000)
    expect(summary.truncated).toBe(true)
    expect(summary.text.length).toBeLessThanOrEqual(2000)
    for (const anchor of ["@entity", "@layer", "@metric", "@cleaning", "@quality"]) {
      expect(summary.text).toContain(anchor)
    }
    expect(summary.text).toContain("truncated")
    expect(summary.text).not.toContain("-- body line 159")
    const shortSql = "-- @entity: a.b\nSELECT 1"
    expect(summarizeEtlSql(shortSql, 2000)).toEqual({ text: shortSql, truncated: false, originalChars: shortSql.length })
  })

  it("quality_sql 摘要仅保留规则元信息且 JSON ≤1000 字符，不含完整 SQL", () => {
    const summary = summarizeQualitySql(bigArtifact().quality_sql, 1000)
    expect(summary.truncated).toBe(true)
    expect(jsonLength(summary.items)).toBeLessThanOrEqual(1000)
    expect(summary.total).toBe(12)
    expect(summary.items.length).toBeGreaterThan(0)
    const first = summary.items[0]
    expect(first.rule_code).toBe("q_order_1")
    expect(first.name).toBe("质检规则1")
    expect(first.severity).toBe("warning")
    expect(first.threshold).toBe(1)
    expect(first.action).toBe("notify")
    expect(first).not.toHaveProperty("sql")
    expect(summary.items.every(item => typeof item.sql_chars === "number")).toBe(true)
  })

  it("compactArtifact 保留 fields/constraints（含未知键透传）与相关 Top5 指标，裁剪 metrics/etl_sql/quality_sql", () => {
    const artifact = bigArtifact({
      fields: [
        { name: "order_id", type: "string", comment: "订单ID" },
        { name: "valid_item_qty", type: "bigint", comment: "有效订单商品件数" },
        { name: "dt", type: "string", comment: "分区" },
      ],
      metrics: [
        metric("metric_1", "指标1"),
        metric("metric_2", "指标2"),
        metric("olist_m10_item_qty", "商品件数"),
        metric("metric_4", "指标4"),
        metric("metric_5", "指标5"),
        metric("metric_6", "指标6"),
        metric("metric_7", "指标7"),
        metric("metric_8", "指标8"),
        metric("metric_9", "指标9"),
      ],
    })
    const compact = compactArtifact(artifact, {
      question: "有效订单商品件数",
      keywords: [["有效", "订单"], ["商品", "件数"]],
      sectionPrefix: "top_table_artifact",
    })
    const out = compact.artifact
    expect(out.asset_id).toBe(DWS_TABLE_ID)
    expect(out.fields).toEqual(artifact.fields)
    expect(out.constraints).toEqual(artifact.constraints)
    expect((out.constraints as Record<string, unknown>).query_requirements).toEqual(
      (artifact.constraints as Record<string, unknown>).query_requirements,
    )
    expect((out.constraints as Record<string, unknown>).data_profile).toEqual(
      (artifact.constraints as Record<string, unknown>).data_profile,
    )
    expect(out.warnings).toEqual(artifact.warnings)
    expect((out.metrics as unknown[]).length).toBe(1)
    expect((out.metrics as Array<Record<string, unknown>>)[0].code).toBe("olist_m10_item_qty")
    expect(out.metrics_total).toBe(9)
    expect((out.metric_codes as string[]).length).toBe(9)
    expect((out.etl_sql as string).length).toBeLessThanOrEqual(2000)
    expect(out.etl_sql_truncated).toBe(true)
    expect((out.quality_sql as unknown[]).length).toBeLessThanOrEqual(12)
    expect(jsonLength(out.quality_sql)).toBeLessThanOrEqual(1000)
    expect(compact.truncatedSections).toContain("top_table_artifact.metrics")
    expect(compact.truncatedSections).toContain("top_table_artifact.etl_sql")
    // 无关键词时取前 5 个指标
    const noKeywords = compactArtifact(artifact).artifact
    expect((noKeywords.metrics as Array<Record<string, unknown>>).map(item => item.code))
      .toEqual(["metric_1", "metric_2", "olist_m10_item_qty", "metric_4", "metric_5"])
  })

  it("compactArtifact 预算收敛：超限时继续裁剪并标记 budget", () => {
    const artifact = bigArtifact({
      fields: Array.from({ length: 120 }, (_, i) => ({ name: `field_${i}`, type: "string", comment: "c".repeat(100) })),
      metrics: Array.from({ length: 40 }, (_, i) => metric(`m_${i}`, `指标${i}`)),
    })
    const compact = compactArtifact(artifact, { budgetChars: 6000, sectionPrefix: "t" })
    expect(jsonLength(compact.artifact)).toBeLessThanOrEqual(6000)
    expect(compact.truncatedSections).toContain("t.budget")
  })
})

describe("data_resolve_metrics 模型可见摘要", () => {
  it("canonical 返回体保持完整，render 返回 ≤20KB 摘要（candidate 分组限量 + artifact 紧凑 + instruction 精简）", async () => {
    const { canonical, summary } = await resolveSession()
    const canonicalData = canonical.data as Record<string, unknown>
    expect((canonicalData.candidate_resources as unknown[]).length).toBe(130)
    expect((canonicalData.top_table_artifact as Record<string, unknown>).asset_id).toBe(DWS_TABLE_ID)

    const text = JSON.stringify(summary)
    expect(text.length).toBeLessThanOrEqual(SUMMARY_BUDGETS.resolve)
    expect(summary.ok).toBe(true)
    expect(summary.stage).toBe("resolve")

    // candidate_resources 改为 summary + TopN（每类 ≤25、总数 ≤100、原顺序）
    expect(summary.candidate_resources_summary).toEqual({
      total: 130,
      by_type: { field: 40, metric: 40, rule: 30, table: 20 },
    })
    const candidates = summary.candidate_resources as Array<Record<string, unknown>>
    expect(candidates.length).toBeLessThanOrEqual(100)
    expect(candidates.length).toBe(95)
    const counts = { field: 0, metric: 0, rule: 0, table: 0 } as Record<string, number>
    for (const item of candidates) counts[String(item.asset_type)] += 1
    expect(counts).toEqual({ field: 25, metric: 25, rule: 25, table: 20 })
    expect(candidates[0].asset_id).toBe("field:demo_0")

    const topTables = summary.top_tables as Array<Record<string, unknown>>
    expect(topTables).toHaveLength(2)
    expect((topTables[0].related_tables as unknown[]).length).toBe(3)
    expect(topTables[0].related_tables_total).toBe(5)

    const artifact = summary.top_table_artifact as Record<string, unknown>
    expect(artifact.asset_id).toBe(DWS_TABLE_ID)
    expect(artifact.table).toBe(DWS_TABLE)
    expect(artifact.engine).toBe("hive")
    expect(Array.isArray(artifact.fields)).toBe(true)
    expect(Array.isArray(artifact.constraints)).toBe(false)
    expect(artifact.constraints).toEqual((canonicalData.top_table_artifact as Record<string, unknown>).constraints)
    expect((artifact.metrics as unknown[]).length).toBe(1)
    expect(artifact.metrics_total).toBe(9)
    expect((artifact.metric_codes as string[]).length).toBe(9)
    expect((artifact.metrics as Array<Record<string, unknown>>)[0].code).toBe("metric_1")
    // 问题/关键词匹配商品件数指标（metric_1 名称也匹配? 关键词"商品","件数"仅匹配 olist_m10_item_qty）
    expect((artifact.metric_codes as string[])).toContain("metric_1")
    expect((artifact.etl_sql as string).length).toBeLessThanOrEqual(2000)
    expect(artifact.etl_sql).toContain("@entity")
    expect(artifact.etl_sql).toContain("@metric")
    expect(artifact.quality_sql_truncated).toBe(true)
    expect(jsonLength(artifact.quality_sql)).toBeLessThanOrEqual(1000)

    expect(typeof summary.instruction).toBe("string")
    expect((summary.instruction as string).length).toBeLessThanOrEqual(2000)
    expect(summary.instruction).toContain("top_table_artifact")
    expect(summary.instruction).not.toContain("查询 SQL 优化（硬性）")

    const truncated = summary.truncated as { sections: string[]; hint: string }
    expect(truncated.sections).toContain("candidate_resources")
    expect(truncated.sections).toContain("top_tables.related_tables")
    expect(truncated.sections).toContain("top_table_artifact.etl_sql")
    expect(truncated.sections).toContain("top_table_artifact.quality_sql")
    expect(truncated.hint).toContain("data_get_detail")
    expect(truncated.hint).toContain("candidates")
  })

  it("失败/限额等错误信封 render 保持完整控制信息", async () => {
    responder = (url) => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: searchResponse({ top_tables: [], candidate_resources: [], top_table_artifact: null }) }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs, agentFor(ACP_ID)) as ToolCallResult
    const summary = parseRender(toolOf("data_resolve_metrics"), resolveArgs, result)
    expect(summary.ok).toBe(true)
    expect(summary.top_tables).toEqual([])
    expect(summary.top_table_artifact).toBeNull()
    expect(String(summary.instruction)).toContain("未命中")
  })
})

describe("data_get_table_context 模型可见摘要", () => {
  it("单表 ≤6KB、单次总额 ≤18KB，保留控制字段与完整 canonical/state", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    const args = { table_asset_ids: [DWS_TABLE_ID, "table:hive/olist_dwd/dwd_olist_order_item_fact_d"], tables: ["olist_dim.dim_olist_product"] }
    const result = await host.call("data_get_table_context", args, agent) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const canonicalData = result.data as Record<string, unknown>
    const canonicalTables = canonicalData.tables as Array<Record<string, unknown>>
    expect(canonicalTables).toHaveLength(3)
    expect((canonicalTables[0].etl_sql as string).length).toBeGreaterThan(2000)

    const summary = parseRender(toolOf("data_get_table_context"), args, result)
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(SUMMARY_BUDGETS.tableContext)
    const tables = summary.tables as Array<Record<string, unknown>>
    expect(tables).toHaveLength(3)
    for (const table of tables) {
      expect(jsonLength(table)).toBeLessThanOrEqual(SUMMARY_BUDGETS.tableArtifact)
      expect(table.asset_id).toBeTruthy()
      expect(Array.isArray(table.fields)).toBe(true)
      expect(table.constraints).toBeTruthy()
      expect((table.etl_sql as string).length).toBeLessThanOrEqual(2000)
      expect(jsonLength(table.quality_sql)).toBeLessThanOrEqual(1000)
    }
    expect(summary.missing_table_ids).toEqual(["no_such.tbl"])
    expect(summary.warnings).toEqual([])
    expect(summary.remaining).toBe(1)
    expect(summary.cached_asset_ids).toContain(DWS_TABLE_ID)
    expect(summary.truncated).toBeTruthy()
    const sections = (summary.truncated as { sections: string[] }).sections
    expect(sections.some(section => section.includes("etl_sql"))).toBe(true)
    expect((summary.truncated as { hint: string }).hint).toContain("data_get_detail")

    const state = dataState(agent)
    expect(Object.keys(state.tableContext?.artifacts ?? {})).toHaveLength(3)
    expect((state.tableContext?.artifacts[DWS_TABLE_ID]?.etl_sql as string).length).toBe((canonicalTables[0].etl_sql as string).length)
  })
})

describe("data_run_sql / data_present_result / data_query_hints 模型可见摘要", () => {
  it("run_sql 摘要保留校验与 executedSql/columns，rows 仅前 20 行 preview 并标 truncated；完整 rows 进入 state 缓存", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    const result = await runSqlSession(SQL, agent)
    const canonicalData = result.data as Record<string, unknown>
    expect((canonicalData.execution as Record<string, unknown>).rows).toHaveLength(50)
    expect(canonicalData.submittedSql).toBe(SQL)

    const summary = parseRender(toolOf("data_run_sql"), { sql: SQL }, result)
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(SUMMARY_BUDGETS.runSql)
    const data = summary.data as Record<string, unknown>
    expect(data.ok).toBe(true)
    expect(data.stage).toBe("execute")
    expect(data.passed).toBe(true)
    expect(data.executedSql).toBe(SQL)
    expect(data.sqlOptimized).toBe(false)
    expect(data).not.toHaveProperty("submittedSql")
    expect((data.validation as Record<string, unknown>).verdict).toBe("PASS")
    const execution = data.execution as Record<string, unknown>
    expect(execution.executionId).toBe(EXECUTION_ID)
    expect(execution.success).toBe(true)
    expect(execution.status).toBe("SUCCESS")
    expect(execution.columns).toEqual(["order_id", "item_qty"])
    expect((execution.rows as unknown[]).length).toBe(20)
    expect(execution.rowCount).toBe(50)
    expect(execution.affectedRows).toBeNull()
    expect(execution.truncated).toEqual({ rows: true, previewRows: 20 })

    const cached = dataState(agent).executionResults.get(EXECUTION_ID)
    expect(cached?.rows).toHaveLength(50)
    expect(cached?.columns).toEqual(["order_id", "item_qty"])
    expect(cached?.sql).toBe(SQL)
  })

  it("optimizedSql 场景保留 optimizedSql/executedSql 与 submittedSql，并强制使用优化 SQL", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    responder = (url) => {
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: validateResponse({ optimizedSql: OPTIMIZED_SQL }) }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse({ rows: [["1"]], columns: ["item_qty"] }) }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await runSqlSession(SQL, agent)
    const canonicalData = result.data as Record<string, unknown>
    expect(canonicalData.executedSql).toBe(OPTIMIZED_SQL)
    const summary = parseRender(toolOf("data_run_sql"), { sql: SQL }, result)
    const data = summary.data as Record<string, unknown>
    expect(data.executedSql).toBe(OPTIMIZED_SQL)
    expect(data.optimizedSql).toBe(OPTIMIZED_SQL)
    expect(data.submittedSql).toBe(SQL)
    expect(data.sqlOptimized).toBe(true)
    expect(String(data.nextAction)).toContain("优化")
    const execution = data.execution as Record<string, unknown>
    expect(execution.rows).toEqual([["1"]])
    expect(execution.rowCount).toBe(1)
    expect(execution).not.toHaveProperty("truncated")
  })

  it("present 摘要仅含 ok/stage/viewCount/executionIds/title，canonical 保留完整 views", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    await runSqlSession(SQL, agent)
    const args = {
      title: "有效订单商品件数",
      views: [{ id: "kpi", type: "kpi", title: "商品件数", sql: SQL, layout: { x: 0, y: 0, w: 3, h: 2 }, encoding: { value: "item_qty" } }],
    }
    const result = await host.call("data_present_result", args, agent) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect((result.data?.views as unknown[]).length).toBe(1)
    const summary = parseRender(toolOf("data_present_result"), args, result)
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(SUMMARY_BUDGETS.present)
    expect(summary).toEqual({
      ok: true,
      data: {
        ok: true,
        stage: "present",
        viewCount: 1,
        executionIds: [EXECUTION_ID],
        title: "有效订单商品件数",
      },
    })
  })

  it("hints 摘要保留 keywords 回显且 related_words 截断到 Top30 加截断标记，canonical 保留完整列表", async () => {
    const result = await host.call("data_query_hints", { keywords: ["GMV", "有效订单"] }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect((result.data?.related_words as unknown[]).length).toBe(80)
    const summary = parseRender(toolOf("data_query_hints"), { keywords: ["GMV", "有效订单"] }, result)
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(SUMMARY_BUDGETS.hints)
    expect(summary.keywords).toEqual(["GMV", "有效订单"])
    expect((summary.related_words as string[]).length).toBe(30)
    expect(summary.related_words_total).toBe(80)
    expect((summary.truncated as { sections: string[] }).sections).toEqual(["related_words"])
  })
})

describe("data_get_detail 按需取明细", () => {
  it("candidates：按 type 过滤与分页，边界参数校验", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    const before = dataState(agent).resolution?.candidateResources.length
    const result = await host.call("data_get_detail", { kind: "candidates", type: "field", offset: 5, limit: 10 }, agent) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({ total: 40, offset: 5, limit: 10 })
    const items = result.data?.items as Array<Record<string, unknown>>
    expect(items).toHaveLength(10)
    expect(items.every(item => item.asset_type === "field")).toBe(true)
    expect(items[0].asset_id).toBe("field:demo_5")
    expect(dataState(agent).resolution?.candidateResources.length).toBe(before)

    for (const bad of [
      { kind: "candidates", limit: 101 },
      { kind: "candidates", limit: 0 },
      { kind: "candidates", offset: -1 },
      { kind: "candidates", type: "unknown" },
      { kind: "unknown" },
    ]) {
      const failed = await host.call("data_get_detail", bad, agent) as ToolCallResult
      expect(failed.ok, JSON.stringify(bad)).toBe(false)
      expect(failed.error?.code).toBe("E_ARGS")
    }
  })

  it("table_artifact：仅允许已返回表，支持 section 取全文，未获取表返回 E_ARGS", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    const summary = parseRender(toolOf("data_resolve_metrics"), resolveArgs, await host.call("data_resolve_metrics", resolveArgs, agent))
    expect(summary.top_table_artifact).toBeTruthy()

    // 未获取过的表直接拒绝
    const denied = await host.call("data_get_detail", { kind: "table_artifact", asset_id: "table:hive/secret/not_returned" }, agent) as ToolCallResult
    expect(denied.ok).toBe(false)
    expect(denied.error?.code).toBe("E_ARGS")
    expect(denied.error?.message).toContain("未获取该表上下文")

    // top-1 已写入 state.tableContext.artifacts
    const full = await host.call("data_get_detail", { kind: "table_artifact", asset_id: DWS_TABLE_ID }, agent) as ToolCallResult
    expect(full.ok).toBe(true)
    const fullArtifact = full.data?.artifact as Record<string, unknown>
    expect(fullArtifact.asset_id).toBe(DWS_TABLE_ID)
    expect((fullArtifact.etl_sql as string).length).toBeGreaterThan(2000)
    expect(fullArtifact.constraints).toBeTruthy()

    const section = await host.call("data_get_detail", { kind: "table_artifact", asset_id: DWS_TABLE_ID, section: "etl_sql" }, agent) as ToolCallResult
    expect(section.ok).toBe(true)
    expect(section.data?.value).toBe(fullArtifact.etl_sql)
    advanceRoundAfterValidationFailure(dataState(agent))
    const fields = await host.call("data_get_detail", { kind: "table_artifact", asset_id: DWS_TABLE_ID, section: "fields" }, agent) as ToolCallResult
    expect((fields.data?.value as unknown[]).length).toBe(4)

    const missingAsset = await host.call("data_get_detail", { kind: "table_artifact" }, agent) as ToolCallResult
    expect(missingAsset.error?.code).toBe("E_ARGS")
    const badSection = await host.call("data_get_detail", { kind: "table_artifact", asset_id: DWS_TABLE_ID, section: "bad" }, agent) as ToolCallResult
    expect(badSection.error?.code).toBe("E_ARGS")
  })

  it("execution_rows：优先读 state 缓存分页，缺失时回退后端 getExecutionResult，仍无则明确报错", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    await runSqlSession(SQL, agent)

    const page = await host.call("data_get_detail", { kind: "execution_rows", executionId: EXECUTION_ID, offset: 45, limit: 10 }, agent) as ToolCallResult
    expect(page.ok, JSON.stringify(page)).toBe(true)
    expect(page.data).toMatchObject({
      executionId: EXECUTION_ID,
      columns: ["order_id", "item_qty"],
      rowCount: 50,
      offset: 45,
      limit: 10,
    })
    expect((page.data?.rows as unknown[]).length).toBe(5)

    // 回退后端：exec_backend 不在 state 缓存中，由 GET /development/execution/result/{id} 返回
    advanceRoundAfterValidationFailure(dataState(agent))
    const backendRows = Array.from({ length: 30 }, (_, i) => [`row-${i}`, String(i)])
    responder = (url) => {
      if (url.pathname.endsWith("/development/execution/result/exec_backend")) {
        return { body: { code: 200, message: "ok", data: { success: true, executionId: "exec_backend", status: "SUCCESS", columns: ["c1", "c2"], rows: backendRows } } }
      }
      if (url.pathname.endsWith("/development/execution/result/exec_missing")) {
        return { body: { code: 500, message: "任务不存在或已过期", data: null } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const fallback = await host.call("data_get_detail", { kind: "execution_rows", executionId: "exec_backend", offset: 0, limit: 50 }, agent) as ToolCallResult
    expect(fallback.ok, JSON.stringify(fallback)).toBe(true)
    expect(fallback.data?.columns).toEqual(["c1", "c2"])
    expect(fallback.data?.rowCount).toBe(30)
    expect((fallback.data?.rows as unknown[]).length).toBe(30)

    const missing = await host.call("data_get_detail", { kind: "execution_rows", executionId: "exec_missing" }, agent) as ToolCallResult
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe("E_DETAIL_NOT_FOUND")
    expect(missing.error?.message).toContain("任务不存在或已过期")

    // 单次 rows ≤100
    advanceRoundAfterValidationFailure(dataState(agent))
    const capped = await host.call("data_get_detail", { kind: "execution_rows", executionId: EXECUTION_ID, limit: 100 }, agent) as ToolCallResult
    expect(capped.ok).toBe(true)
    expect((capped.data?.rows as unknown[]).length).toBe(50)
    const overLimit = await host.call("data_get_detail", { kind: "execution_rows", executionId: EXECUTION_ID, limit: 101 }, agent) as ToolCallResult
    expect(overLimit.ok).toBe(false)
    expect(overLimit.error?.code).toBe("E_ARGS")
  })

  it("调用限额：单轮 2 次、会话累计 6 次，超限 E_DETAIL_LIMIT；session release 清理状态", async () => {
    const agent = agentFor(ACP_ID)
    await resolveSession(agent)
    const call = () => host.call("data_get_detail", { kind: "candidates", limit: 1 }, agent) as Promise<ToolCallResult>
    expect((await call()).ok).toBe(true)
    expect((await call()).ok).toBe(true)
    const third = await call()
    expect(third.ok).toBe(false)
    expect(third.error?.code).toBe("E_DETAIL_LIMIT")

    const state = dataState(agent)
    expect(state.detailCallsInRound).toBe(MAX_DETAIL_CALLS_PER_ROUND)
    advanceRoundAfterValidationFailure(state) // round 1 → 2
    expect((await call()).ok).toBe(true)
    expect((await call()).ok).toBe(true)
    const round2Third = await call()
    expect(round2Third.error?.code).toBe("E_DETAIL_LIMIT")
    advanceRoundAfterValidationFailure(state) // round 2 → 3
    expect((await call()).ok).toBe(true)
    expect((await call()).ok).toBe(true)
    expect(state.detailCallsInSession).toBe(MAX_DETAIL_CALLS_PER_SESSION)
    advanceRoundAfterValidationFailure(state) // 已达最后一轮，重置轮内计数但保留会话累计
    const sessionLimited = await call()
    expect(sessionLimited.ok).toBe(false)
    expect(sessionLimited.error?.code).toBe("E_DETAIL_LIMIT")

    releaseSession({ acpSessionId: ACP_ID, dataforgeSessionId: `df-${ACP_ID}` })
    const fresh = dataState(agent)
    expect(fresh.detailCallsInSession).toBe(0)
    expect(fresh.detailCallsInRound).toBe(0)
    expect(fresh.executionResults.size).toBe(0)
  })
})

describe("系统提示词压缩与 P2 约束", () => {
  it("data 模式系统提示词 ≤9000 字符，保留核心硬约束并补充 data_get_detail 与 query_requirements/data_profile 用法", () => {
    const prompt = host.promptSections.find(section => section.name === "df-data-mode")?.text ?? ""
    expect(prompt.length).toBeGreaterThan(3000)
    expect(prompt.length).toBeLessThanOrEqual(9000)
    for (const term of [
      "# 角色",
      "1. **关键词检索语义规约资源（data_resolve_metrics）**",
      "5. **结果展示（data_present_result，硬性）**",
      "# 复合问题拆分检索（硬性）",
      "# 数仓分层选用优先级（硬性）",
      "禁止访问 ODS 层（硬性）",
      "降层证明（硬性，必须逐项完成并留存依据，缺一不可）",
      "# 查询 SQL 优化（硬性）",
      "## 可继续追问",
      "data_get_detail",
      "truncated",
      "E_DETAIL_LIMIT",
      "默认不调用",
      "query_requirements",
      "data_profile",
      "探查 SQL",
      "只在最终回答前提交一次",
    ]) {
      expect(prompt, term).toContain(term)
    }
  })
})
