/**
 * df-data-mode：按关键词检索契约对接
 * （/semspec/ask-data/search：keywords → top_tables 完整表语义规约 + candidate_resources；
 * 生成 SQL → /semspec/sql/validate → 执行）。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { dataState } from "../../src/plugins/df-data-mode/state"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { createHost } from "../support/host"

interface Call {
  url: string
  method: string
  body: unknown
}

interface ToolCallResult {
  ok: boolean
  data?: Record<string, unknown>
  error?: { code?: string; message?: string; details?: unknown }
}

interface MockReply {
  status?: number
  body: unknown
}

const ACP_ID = "sess-data"
const UNPINNED_ID = "sess-unpinned"
const NO_DATASOURCE_ID = "sess-no-datasource"

const DWS_TABLE_ID = "table:hive/olist_dws/dws_olist_order_d"
const DWD_TABLE_ID = "table:hive/olist_dwd/dwd_olist_order_item_fact_d"
const DWS_FIELD_ID = "field:hive/olist_dws/dws_olist_order_d/valid_item_qty"
const DWD_FIELD_ID = "field:hive/olist_dwd/dwd_olist_order_item_fact_d/price"
const METRIC_ID = "metric:olist_m10_item_qty"
const CLEAN_ID = "cleaning:hive/olist_dwd/dwd_olist_order_item_fact_d/rs_olist/v1/cln_amount_invalid_nullify"

const QUESTION = "2018上半年有效订单的商品数是多少"
const KEYWORDS = [["有效", "订单"], ["商品", "件数"]]
const TIME = { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "none" as const }
const METRIC_SQL = "SELECT COUNT(DISTINCT t.order_item_id) AS item_qty FROM olist_dws.dws_olist_order_d t WHERE t.order_purchase_date >= '2018-01-01' AND t.order_purchase_date < '2018-07-01'"
const PASS_SQL = `${METRIC_SQL} AND t.valid_item_qty IS NOT NULL`

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Call[]
let responder: (url: URL, init: RequestInit, body: unknown) => MockReply

const originalFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function agentFor(id: string) {
  return { id, session: { header: { id, cwd: root } } }
}

function writeContext(
  acpSessionId: string,
  datasource?: { id?: number; name: string; engineType: string },
  publishVersion?: number,
  turnId = "turn-1",
): void {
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
      ...(datasource ? { datasource } : {}),
      ...(publishVersion !== undefined ? { publishVersion } : {}),
    }, null, 2)}\n`,
  )
}

function metricDefinition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    asset_type: "metric",
    name: "商品件数",
    aliases: ["销量"],
    unit: "件",
    grain: "订单商品行",
    source_table: "dws_olist_order_d",
    caliber: "有效订单（排除取消/不可用）的商品行数量",
    definition: "有效订单中的商品件数",
    computation_basis: "COUNT(DISTINCT t.order_item_id)",
    time_binding: { event_time_field: "order_purchase_date", event_time_role: "transaction_time", grain: "day" },
    from_fields: [DWD_FIELD_ID],
    uses_cleaning: [CLEAN_ID],
    sliceable_by: [],
    ...overrides,
  }
}

function ruleDefinition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    asset_type: "rule",
    sql: "CASE WHEN t.price < 0 THEN NULL ELSE t.price END",
    ...overrides,
  }
}

function tableObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    asset_id: DWS_TABLE_ID,
    database: "olist_dws",
    table_name: "dws_olist_order_d",
    qualified_name: "olist_dws.dws_olist_order_d",
    layer: "dws",
    comment: "订单汇总表",
    engine: "hive",
    table_kind: "other",
    key_fields: ["order_id"],
    unique_keys: [],
    foreign_keys: [],
    fields: [{
      asset_id: DWS_FIELD_ID,
      table_asset_id: DWS_TABLE_ID,
      definition: {
        asset_type: "field",
        field_name: "valid_item_qty",
        field_type: "bigint",
        comment: "有效订单商品件数",
        enum_values: [],
        aliases: [],
      },
    }],
    metrics: [{
      asset_id: METRIC_ID,
      name: "商品件数",
      related_by: ["source_table", "materialized_plan"],
      definition: metricDefinition(),
      plans_on_table: [{
        binding_id: "sb:olist:dws_olist_order_d:valid_item_qty",
        priority: 10,
        physical_table: DWS_TABLE_ID,
        physical_table_name: "olist_dws.dws_olist_order_d",
        physical_field: DWS_FIELD_ID,
        formula: "SUM(valid_item_qty)",
        fields: [DWS_FIELD_ID],
        formula_fields: [],
        time_field: {
          asset_id: "field:hive/olist_dws/dws_olist_order_d/order_purchase_date",
          column: "order_purchase_date",
          role: "transaction_time",
          grain: "day",
          required_filter: false,
        },
        allowed_group_by: [],
        materialized_filters: [],
        query_applicable_filters: [],
        covered_predicate_ids: ["pred_is_valid_order"],
        fallback_table: DWD_TABLE_ID,
      }],
    }],
    cleaning_rules: [{
      asset_id: CLEAN_ID,
      name: "金额非法值置空",
      rule_code: "cln_amount_invalid_nullify",
      cleaning_version: "v4",
      target_field_ids: [DWD_FIELD_ID],
      target_table_id: DWD_TABLE_ID,
      source_table_id: DWD_TABLE_ID,
      applies_table: true,
      applies_field: true,
      raw_sql: "CASE WHEN price < 0 THEN NULL ELSE price END",
      definition: ruleDefinition(),
    }],
    quality_rules: [{
      asset_id: "quality:price_range",
      name: "price 非负范围校验",
      rule_type: "range",
      field_id: DWD_FIELD_ID,
      column: "price",
      status: "active",
      definition: { min: 0 },
    }],
    lineage: {
      upstream_tables: [{
        asset_id: DWD_TABLE_ID,
        database: "olist_dwd",
        table_name: "dwd_olist_order_item_fact_d",
        layer: "dwd",
      }],
      downstream_tables: [],
      edges: [{
        asset_id: "lineage:1",
        upstream_table_id: DWD_TABLE_ID,
        downstream_table_id: DWS_TABLE_ID,
        column_lineages: [],
      }],
    },
    ...overrides,
  }
}

function searchResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    publish_version: 42,
    top_tables: [{ score: 3, table: tableObject() }],
    candidate_resources: [
      { asset_id: METRIC_ID, asset_type: "metric", matched_keywords: ["有效 订单"] },
      { asset_id: CLEAN_ID, asset_type: "rule", matched_keywords: ["有效 订单"] },
    ],
    warnings: [],
    ...overrides,
  }
}

function validateResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 200,
    message: "操作成功",
    data: {
      analysisId: "chk-pass-1",
      publishVersion: 42,
      sqlHash: "sha256:abc",
      validationMode: "metric",
      metricCompliant: true,
      validationScope: ["structure", "metric_definition", "cleaning_rule"],
      verdict: "PASS",
      summary: { errors: 0, warnings: 0, unverifiable: 0, deterministicFixable: 0 },
      targets: [{ metricId: METRIC_ID, statementIndex: 0, outputAlias: "item_qty", verdict: "PASS" }],
      resolvedContracts: { metrics: [METRIC_ID], cleaningVersions: [], processes: [] },
      inferred: { metrics: [], processes: [], cleanings: [] },
      checks: [],
      issues: [],
      ...overrides,
    },
  }
}

function failedValidateResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return validateResponse({
    analysisId: "chk-revise-1",
    metricCompliant: false,
    verdict: "REVISE",
    summary: { errors: 1, warnings: 0, unverifiable: 0, deterministicFixable: 1 },
    issues: [{
      issueId: "I-1",
      code: "CL_TRANSFORM_MISSING",
      severity: "error",
      blocking: true,
      category: "cleaning_rule",
      message: "缺少清洗规则要求的字段规范化",
      evidenceRefs: [CLEAN_ID],
      suggestion: {
        type: "PATCH",
        action: "replace",
        confidence: "deterministic",
        patch: { start: 0, end: 3, replacement: "CASE" },
        explanation: "补全金额非法值清洗",
      },
    }],
    ...overrides,
  })
}

function executionResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 200,
    message: "ok",
    data: {
      success: true,
      executionId: "exec_1",
      status: "SUCCESS",
      columns: ["item_qty"],
      rows: [["120"]],
      durationMs: 12,
      ...overrides,
    },
  }
}

function callBodiesContaining(fragment: string): Record<string, unknown>[] {
  return calls
    .filter(call => call.url.includes(fragment))
    .map(call => call.body as Record<string, unknown>)
}

function lastBodyFor(fragment: string): Record<string, unknown> {
  const bodies = callBodiesContaining(fragment)
  if (bodies.length === 0) throw new Error(`没有捕获到请求：${fragment}`)
  return bodies.at(-1) as Record<string, unknown>
}

const resolveArgs = (overrides: Record<string, unknown> = {}) => ({
  question: QUESTION,
  keywords: KEYWORDS,
  time: TIME,
  ...overrides,
})

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-data-mode-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "test-bridge-token"
  host = createHost()
  plugin.apply(host, { workspaceRoot: root, apiHost: "http://backend.test" })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/run-context") {
      return jsonResponse({ apiHost: "http://backend.test" })
    }
    const raw = init?.body
    let body: unknown = undefined
    if (typeof raw === "string") body = JSON.parse(raw)
    calls.push({ url: url.toString(), method: init?.method ?? "GET", body })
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
  calls = []
  responder = () => ({ body: {} })
  writeContext(ACP_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(UNPINNED_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" })
  writeContext(NO_DATASOURCE_ID)
  for (const id of [ACP_ID, UNPINNED_ID, NO_DATASOURCE_ID]) {
    releaseSession({ acpSessionId: id, dataforgeSessionId: `df-${id}` })
  }
})

describe("data-agent 输出约束与提示词", () => {
  it("要求比较级、合计和子集计数必须由已执行结果复核", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("比较级/最高级")
    expect(prompt).toContain("不得凭印象写反")
    expect(prompt).toContain("合计、占比、率值、子集数量与差异拆解必须由对应结果行重算")
    expect(prompt).toContain("若发现总量与子集矛盾，先补执行一条核对 SQL")
  })

  it("要求按 ADS → DWS → DIM → DWD → ODS 的顺序优先选用数据层，且不得为高层牺牲业务口径", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("# 数仓分层选用优先级（硬性）")
    expect(prompt).toContain("ADS → DWS → DIM → DWD → ODS")
    expect(prompt).toContain("优先使用更高层、更贴近最终结果的数据")
    expect(prompt).toContain("不得跳过高层直接查询 DWD/ODS")
    expect(prompt).toContain("不得为了使用更高层而省略业务限定词")
    expect(prompt).toContain("必须回退到能满足需求的下一层")
    expect(prompt).toContain("top_tables[].table 的 layer")
    expect(prompt).toContain("metrics[].plans_on_table")
    expect(prompt).toContain("降层证明（硬性，必须逐项完成并留存依据，缺一不可）")
  })

  it("降层前必须充分证明高层不满足需求：字段未返回、规则绑定/校验限制、未执行对比均不构成降层理由", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("能力缺口有据")
    expect(prompt).toContain("补查与重试穷尽")
    expect(prompt).toContain("排除工具与流程限制")
    expect(prompt).toContain("替代必须显式披露")
    expect(prompt).toContain("不得仅凭「本次元数据没返回、没查到」推断字段或能力不存在")
    expect(prompt).toContain("单次补查只返回部分字段")
    expect(prompt).toContain("不属于「高层数据不满足需求」")
    expect(prompt).toContain("不得因此静默降层并用低层结果替代")
    expect(prompt).toContain("不得声称低层与高层口径等价")
    expect(prompt).toContain("未充分证明高层不满足需求时不得用低层数据出数")
    expect(prompt).toContain("检索/绑定/校验限制、单次元数据补查未返回字段、未实际执行对比，均不构成降层理由")
  })

  it("面向用户表达：禁止把内部错误码/工具名/技术细节写进回答，结论段只写业务语言", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("# 面向用户的表达（硬性）")
    expect(prompt).toContain("面向用户的表述（尤其是「结论」与「可继续追问」段）禁止出现内部错误码/规则码/状态键值、工具名")
    expect(prompt).toContain("本次未得出结果 + 业务层面的原因 + 用户可以怎么做")
    expect(prompt).toContain("结论段不写 SQL、字段名、内部错误码、工具名或重试过程")
    expect(prompt).not.toContain("结论里必须带：使用的 SQL")
  })

  it("系统提示描述最小关键词组/时间对象/top_tables 完整语义规约工作流，不再要求 query_slots 与 decision 路由", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    for (const term of [
      "退货率", "取消率", "毛利率", "库存周转", "ROI", "GMV",
      "payment_value", "freight_value", "customer_unique_id", "order_id", "olist",
      "canceled", "unavailable",
    ]) {
      expect(prompt, term).not.toContain(term)
    }
    expect(prompt).toContain("1. **关键词检索语义规约资源（data_resolve_metrics）**")
    expect(prompt).toContain("2. **选表、核对口径并生成 SQL**")
    expect(prompt).toContain("3. **校验 SQL（data_validate_sql）**")
    expect(prompt).toContain("4. **执行 SQL（data_run_sql）**")
    expect(prompt).toContain("/semspec/ask-data/search")
    expect(prompt).toContain("/semspec/sql/validate")
    expect(prompt).toContain("keywords 为关键词组数组，每组是最小词数组")
    expect(prompt).toContain("有效订单 → [\"有效\",\"订单\"]")
    expect(prompt).toContain("客户所在州 → [\"客户\",\"州\"]")
    expect(prompt).toContain("时间词（2018下半年、按月等放 time，不进入 keywords）")
    expect(prompt).toContain("单字词（如“州”）不能单独成组")
    expect(prompt).toContain("不要生成 query_slots")
    expect(prompt).toContain("请求体 {question?, keywords, time?, top_k_tables?:5, publish_version?}")
    expect(prompt).toContain("top_tables[].table 完整语义规约")
    expect(prompt).not.toContain("data_table_context")
    expect(prompt).toContain("data_query_hints")
    expect(prompt).toContain("time 不参与关键词匹配")
    expect(prompt).toContain("quality_rules")
    expect(prompt).toContain("lineage")
    expect(prompt).toContain("每个业务限定词")
    expect(prompt).toContain("最多 3 轮")
    expect(prompt).not.toContain("decision.mode=metric")
    expect(prompt).not.toContain("decision.mode=adhoc")
    expect(prompt).not.toContain("decision.mode=clarify")
    expect(prompt).not.toContain("outcome.status=denied")
    expect(prompt).not.toContain("不要生成 keywords")
  })
})

describe("data_resolve_metrics（关键词检索 → top_tables 完整语义规约）", () => {
  it("提交 question + keywords + time + top_k_tables，消费 top_tables/candidate_resources 并保存快照", async () => {
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: searchResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(lastBodyFor("/semspec/ask-data/search")).toEqual({
      question: QUESTION,
      keywords: KEYWORDS,
      time: TIME,
      top_k_tables: 5,
      publish_version: 42,
    })
    expect(result.data).toMatchObject({
      ok: true,
      stage: "resolve",
      publishVersion: 42,
      keywords: KEYWORDS,
      time: TIME,
      round: 1,
      maxRounds: 3,
      resolveAttempt: 1,
      maxResolveAttempts: 3,
      remainingResolveAttempts: 2,
    })
    const topTables = result.data?.top_tables as Array<Record<string, unknown>>
    expect(topTables).toHaveLength(1)
    expect(topTables[0].score).toBe(3)
    const table = topTables[0].table as Record<string, unknown>
    expect(table.asset_id).toBe(DWS_TABLE_ID)
    expect(Array.isArray(table.fields)).toBe(true)
    expect(Array.isArray(table.metrics)).toBe(true)
    expect(Array.isArray(table.cleaning_rules)).toBe(true)
    expect(Array.isArray(table.quality_rules)).toBe(true)
    expect(table.lineage).toBeTruthy()
    expect(result.data?.candidate_resources).toEqual([
      { asset_id: METRIC_ID, asset_type: "metric", matched_keywords: ["有效 订单"] },
      { asset_id: CLEAN_ID, asset_type: "rule", matched_keywords: ["有效 订单"] },
    ])
    expect(String(result.data?.instruction)).toContain("已返回 1 张 Top 表")
    expect(String(result.data?.instruction)).toContain("plans_on_table")

    const snapshot = dataState(agentFor(ACP_ID) as never).resolution
    expect(snapshot?.publishVersion).toBe(42)
    expect(snapshot?.keywords).toEqual(KEYWORDS)
    expect(snapshot?.time).toEqual(TIME)
  })

  it("keywords 必填且按最小词组契约校验：非法输入本地 E_ARGS 拒绝且不发起请求", async () => {
    responder = () => ({ body: searchResponse() })
    const invalidArgs: Array<Record<string, unknown>> = [
      {},
      { keywords: [] },
      { keywords: "评分" },
      { keywords: [1] },
      { keywords: [[]] },
      { keywords: [["   "]] },
      { keywords: [["州"]] },
      { keywords: [["a".repeat(65)]] },
      { keywords: Array.from({ length: 17 }, () => ["评分"]) },
      { keywords: [Array.from({ length: 9 }, (_, i) => `词${i}`)] },
      { keywords: [["评分"]], question: "问".repeat(513) },
      { keywords: [["评分"]], time: { start: "2018-07-01", end: "2018-01-01" } },
      { keywords: [["评分"]], time: { grain: "year" } },
      { keywords: [["评分"]], top_k_tables: 0 },
      { keywords: [["评分"]], top_k_tables: 11 },
      { keywords: [["评分"]], top_k_tables: 2.5 },
    ]
    for (const args of invalidArgs) {
      const result = await host.call("data_resolve_metrics", args, agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok, JSON.stringify(args)).toBe(false)
      expect(result.error?.code, JSON.stringify(args)).toBe("E_ARGS")
    }
    expect(calls).toHaveLength(0)
  })

  it("关键词归一化（trim/组内去重/组间去重），仅传 keywords 也可检索，top_k_tables 缺省 5", async () => {
    responder = () => ({ body: searchResponse() })
    const result = await host.call("data_resolve_metrics", {
      keywords: [[" 评分 ", "评分"], ["订单", "占比"], ["评分"]],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const body = lastBodyFor("/semspec/ask-data/search")
    expect(body).toEqual({
      keywords: [["评分"], ["订单", "占比"]],
      top_k_tables: 5,
      publish_version: 42,
    })
    expect(body).not.toHaveProperty("question")
  })

  it("top_tables 为空时仍返回 ok 并在 instruction 中禁止生成 SQL", async () => {
    responder = () => ({ body: searchResponse({ top_tables: [], candidate_resources: [] }) })
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect(result.data?.top_tables).toEqual([])
    expect(String(result.data?.instruction)).toContain("未命中任何候选资源与 Top 表")
    expect(String(result.data?.instruction)).toContain("不得生成 SQL")
  })

  it("首次检索回显 publish_version 后钉版并用于后续请求", async () => {
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) {
        return { body: searchResponse({ publish_version: 55 }) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const first = await host.call("data_resolve_metrics", resolveArgs(), agentFor(UNPINNED_ID)) as ToolCallResult
    expect(first.ok).toBe(true)
    expect(first.data?.publishVersion).toBe(55)
    const second = await host.call("data_resolve_metrics", resolveArgs(), agentFor(UNPINNED_ID)) as ToolCallResult
    expect(second.ok).toBe(true)
    const bodies = callBodiesContaining("/semspec/ask-data/search")
    expect(bodies).toHaveLength(2)
    expect(bodies[1].publish_version).toBe(55)
  })

  it("同一轮最多 3 次检索，第 4 次不再请求后端", async () => {
    responder = () => ({ body: searchResponse() })
    for (let i = 0; i < 3; i += 1) {
      const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok, JSON.stringify(result)).toBe(true)
    }
    const before = calls.length
    const blocked = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.data?.code).toBe("E_METRIC_RESOLVE_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("缺少数据源上下文时 fail closed，不发起请求", async () => {
    responder = () => ({ body: searchResponse() })
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(NO_DATASOURCE_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(calls).toHaveLength(0)
  })
})

describe("data_validate_sql / data_run_sql（/semspec/sql/validate + 执行）", () => {
  async function resolveOnce(agent = agentFor(ACP_ID), response = searchResponse()) {
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: response }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agent) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
  }

  it("校验前必须先检索；请求不传资产 ID，按会话数据源下发方言并固定上下文/strict=true", async () => {
    responder = () => ({ body: validateResponse() })
    const noResolve = await host.call("data_validate_sql", {
      sql: PASS_SQL,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(noResolve.ok).toBe(false)
    expect(noResolve.error?.message).toContain("E_RESOLVE_REQUIRED")
    expect(calls).toHaveLength(0)

    await resolveOnce()
    responder = () => ({ body: validateResponse() })
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    const body = lastBodyFor("/semspec/sql/validate")
    expect(body).toEqual({
      publishVersion: 42,
      sql: PASS_SQL,
      dialect: "hive",
      context: { sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" },
      options: { strict: true, returnPatches: true },
    })
    for (const removed of ["metricAssetIds", "cleaningAssetIds", "processAssetId", "targets"]) {
      expect(body).not.toHaveProperty(removed)
    }
  })

  it("校验通过后执行 SQL，请求固定发布版/方言/上下文/strict=true 且解包 Result 信封", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(validated.data).toMatchObject({
      ok: true,
      stage: "validate",
      passed: true,
      verdict: "PASS",
      publishVersion: 42,
      round: 1,
    })
    expect(lastBodyFor("/semspec/sql/validate")).toEqual({
      publishVersion: 42,
      sql: PASS_SQL,
      dialect: "hive",
      context: { sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" },
      options: { strict: true, returnPatches: true },
    })

    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(ran.data).toMatchObject({
      ok: true,
      stage: "execute",
      datasource: "dw_hive_prod",
      engineType: "hive",
      publishVersion: 42,
      validation: { performed: true, ok: true, verdict: "PASS", source: "data_validate_sql" },
    })
    expect((ran.data?.execution as Record<string, unknown>).rows).toEqual([["120"]])
    expect(lastBodyFor("/development/execution/agent/sql")).toEqual({
      sql: PASS_SQL,
      datasource: "dw_hive_prod",
    })
  })

  it("expectations.timeRange 与 parameters 透传；非法 parameters 本地 E_ARGS 拒绝且不发起请求", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) {
        return {
          body: validateResponse({
            validationMode: "adhoc",
            metricCompliant: false,
            validationScope: ["structure", "cleaning_rule"],
            targets: [],
          }),
        }
      }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const before = calls.length
    for (const parameters of [[], "x", { rate: { nested: 1 } }, { "": "x" }]) {
      const invalid = await host.call("data_validate_sql", {
        sql: PASS_SQL,
        expectations: { parameters },
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(invalid.ok, JSON.stringify(parameters)).toBe(false)
      expect(invalid.error?.code).toBe("E_ARGS")
    }
    expect(calls.slice(before)).toHaveLength(0)

    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      expectations: {
        timeRange: {
          from: "2018-01-01",
          to: "2018-07-01",
          boundary: "start_inclusive_end_exclusive",
          timezone: "Asia/Shanghai",
        },
        parameters: { start_time: "2018-01-01", regions: ["华东", "华北"] },
      },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(lastBodyFor("/semspec/sql/validate")).toMatchObject({
      dialect: "hive",
      expectations: {
        timeRange: {
          from: "2018-01-01",
          to: "2018-07-01",
          boundary: "start_inclusive_end_exclusive",
          timezone: "Asia/Shanghai",
        },
        parameters: { start_time: "2018-01-01", regions: ["华东", "华北"] },
      },
      options: { strict: true, returnPatches: true },
    })
    expect(lastBodyFor("/semspec/sql/validate")).not.toHaveProperty("metricAssetIds")
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
  })

  it("未校验或 SQL 修改后直接执行被拒绝；PASS_WITH_WARNINGS 可执行", async () => {
    responder = () => ({ body: executionResponse() })
    const unvalidated = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(unvalidated.ok).toBe(false)
    expect(unvalidated.error?.code).toBe("E_SQL_VALIDATION_REQUIRED")
    expect(calls.filter(call => call.url.includes("/development/execution/agent/sql"))).toHaveLength(0)

    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) {
        return {
          body: validateResponse({
            verdict: "PASS_WITH_WARNINGS",
            summary: { errors: 0, warnings: 1, unverifiable: 0, deterministicFixable: 0 },
            issues: [{ issueId: "I-w", code: "MD_PARTITION_PRUNE_MISSING", severity: "warn", message: "缺少分区裁剪" }],
          }),
        }
      }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.data?.passed).toBe(true)
    expect((validated.data?.issues as unknown[]).length).toBe(1)

    const changed = await host.call("data_run_sql", {
      sql: `${PASS_SQL} AND t.is_test = 0`,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(changed.ok).toBe(false)
    expect(changed.error?.code).toBe("E_SQL_VALIDATION_REQUIRED")

    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
    expect((ran.data?.validation as Record<string, unknown>).verdict).toBe("PASS_WITH_WARNINGS")
  })

  it("校验未通过返回 issues 与修复提示，并推进轮次；连续 3 轮后熔断", async () => {
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: failedValidateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    for (let round = 1; round <= 3; round += 1) {
      const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
      expect(resolved.ok).toBe(true)
      const failed = await host.call("data_validate_sql", {
        sql: METRIC_SQL,
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(failed.ok).toBe(false)
      expect(failed.error?.code).toBe(round === 3 ? "E_REPAIR_LIMIT" : "E_SQL_VALIDATION_FAILED")
      expect(failed.data?.round).toBe(round)
    }
    const before = calls.length
    const blocked = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.code).toBe("E_REPAIR_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)
  })
})
