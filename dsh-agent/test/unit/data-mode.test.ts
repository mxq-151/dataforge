/**
 * df-data-mode：v3 契约对接
 * （/semspec/ask-data/search：Top 表摘要 + top-1 top_table_artifact；
 *  /semspec/ask-data/table-context：按需补充 TableArtifact；
 *  生成 SQL → /semspec/sql/validate → 执行）。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { dataState, MAX_TABLE_CONTEXT_CALLS, MAX_TABLES_PER_ROUND } from "../../src/plugins/df-data-mode/state"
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
const DIM_TABLE_ID = "table:hive/olist_dim/dim_olist_product"
const DWS_TABLE = "olist_dws.dws_olist_order_d"
const DWD_TABLE = "olist_dwd.dwd_olist_order_item_fact_d"
const DIM_TABLE = "olist_dim.dim_olist_product"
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

function metricConstraint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: "olist_m10_item_qty",
    name: "商品件数",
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
    formula: "SUM(valid_item_qty)",
    from_fields: ["valid_item_qty"],
    additivity: "additive",
    ...overrides,
  }
}

function artifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
    ],
    etl_sql: "-- @entity: olist_dws.dws_olist_order_d\nINSERT OVERWRITE TABLE olist_dws.dws_olist_order_d PARTITION (dt = '${dt}')\nSELECT o.order_id, o.valid_item_qty FROM olist_dwd.dwd_olist_order_item_fact_d o WHERE o.dt = '${dt}';",
    quality_sql: [{
      rule_code: "q_order_pk",
      sql: "-- @quality: q_order_pk target=olist_dws.dws_olist_order_d\nSELECT 1;",
    }],
    constraints: {
      primary_key: ["order_id"],
      unique_keys: [{ fields: ["order_id"], enforced: false }],
      partition_field: "dt",
    },
    metrics: [metricConstraint()],
    ...overrides,
  }
}

function searchResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const top = artifact()
  return {
    contract_version: "v3",
    publish_version: 42,
    top_tables: [{
      asset_id: top.asset_id,
      table: top.table,
      layer: top.layer,
      comment: top.comment,
      score: 3,
      matched_keywords: ["有效 订单"],
      related_tables: [{
        asset_id: DIM_TABLE_ID,
        table: DIM_TABLE,
        layer: "dim",
        table_kind: "dim",
        comment: "商品维表",
        relation_types: ["foreign_key"],
        join_keys: [{ local_fields: ["product_id"], related_fields: ["product_id"] }],
      }],
    }],
    candidate_resources: [
      { asset_id: METRIC_ID, asset_type: "metric", name: "商品件数", matched_keywords: ["有效 订单"] },
      { asset_id: CLEAN_ID, asset_type: "rule", name: "金额非法值置空", matched_keywords: ["有效 订单"] },
    ],
    top_table_artifact: top,
    warnings: [],
    ...overrides,
  }
}

function dwdArtifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return artifact({
    asset_id: DWD_TABLE_ID,
    table: DWD_TABLE,
    layer: "dwd",
    comment: "订单商品明细事实",
    table_kind: "fact",
    etl_sql: "-- @entity: olist_dwd.dwd_olist_order_item_fact_d\nSELECT 1;",
    quality_sql: [],
    metrics: [],
    ...overrides,
  })
}

function tableContextResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: "v3",
    publish_version: 42,
    tables: [dwdArtifact()],
    missing_table_ids: [],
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

async function resolveOnce(agent = agentFor(ACP_ID), response: Record<string, unknown> = searchResponse()): Promise<ToolCallResult> {
  const previous = responder
  responder = (url, init, body) => {
    if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: response }
    return previous(url, init, body)
  }
  const resolved = await host.call("data_resolve_metrics", resolveArgs(), agent) as ToolCallResult
  expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
  return resolved
}

describe("data-agent 输出约束与提示词", () => {
  it("要求比较级、合计和子集计数必须由已执行结果复核", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("比较级/最高级")
    expect(prompt).toContain("不得凭印象写反")
    expect(prompt).toContain("合计、占比、率值、子集数量与差异拆解必须由对应结果行重算")
    expect(prompt).toContain("若发现总量与子集矛盾，先补执行一条核对 SQL")
  })

  it("要求按 ADS → DWS → DIM → DWD 的顺序优先选用数据层，且禁止访问 ODS 层", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("# 数仓分层选用优先级（硬性）")
    expect(prompt).toContain("ADS → DWS → DIM → DWD")
    expect(prompt).not.toContain("ADS → DWS → DIM → ODS")
    expect(prompt).toContain("禁止访问 ODS 层（硬性）")
    expect(prompt).toContain("智能问数不允许访问 ODS 原始层数据")
    expect(prompt).toContain("不得查询、关联或引用任何 ODS 表")
    expect(prompt).toContain("优先使用更高层、更贴近最终结果的数据")
    expect(prompt).toContain("不得跳过高层直接查询 DWD")
    expect(prompt).toContain("不得为了使用更高层而省略业务限定词")
    expect(prompt).toContain("必须回退到能满足需求的下一层")
    expect(prompt).toContain("top_tables 的 layer")
    expect(prompt).toContain("metrics[].materialized_tables / preferred_plan.table / fallback_table")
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

  it("系统提示描述 v3 两步取上下文工作流（top_table_artifact + data_get_table_context），不含 v2 结构描述", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    for (const term of [
      "退货率", "取消率", "毛利率", "库存周转", "ROI", "GMV",
      "payment_value", "freight_value", "customer_unique_id", "order_id", "olist",
      "canceled", "unavailable",
    ]) {
      expect(prompt, term).not.toContain(term)
    }
    expect(prompt).toContain("1. **关键词检索语义规约资源（data_resolve_metrics）**")
    expect(prompt).toContain("2. **按需补充表上下文（data_get_table_context）**")
    expect(prompt).toContain("3. **选表、核对口径并生成 SQL**")
    expect(prompt).toContain("4. **执行 SQL（data_run_sql，内置校验门禁）**")
    expect(prompt).not.toContain("data_validate_sql")
    expect(prompt).toContain("校验门禁")
    expect(prompt).toContain("validationParams：publishVersion / dialect / expectations")
    expect(prompt).toContain("validation：verdict / summary / issues 等")
    expect(prompt).toContain("优化后 SQL 强制使用（硬性）")
    expect(prompt).toContain("强制按优化后的 SQL 执行并返回 executedSql / optimizedSql / sqlOptimized=true")
    expect(prompt).toContain("不得再使用提交校验的原始 SQL")
    expect(prompt).toContain("/semspec/ask-data/search")
    expect(prompt).toContain("/semspec/ask-data/table-context")
    expect(prompt).toContain("/semspec/sql/validate")
    expect(prompt).toContain("keywords 为关键词组数组，每组是最小词数组")
    expect(prompt).toContain("有效订单 → [\"有效\",\"订单\"]")
    expect(prompt).toContain("客户所在州 → [\"客户\",\"州\"]")
    expect(prompt).toContain("时间词（2018下半年、按月等放 time，不进入 keywords）")
    expect(prompt).toContain("单字词（如“州”）不能单独成组")
    expect(prompt).toContain("不要生成 query_slots")
    expect(prompt).toContain("请求体 {question?, keywords, time?, top_k_tables?:5, publish_version?}")
    expect(prompt).toContain("top_table_artifact")
    expect(prompt).toContain("TableArtifact")
    expect(prompt).toContain("data_query_hints")
    expect(prompt).toContain("time 不参与关键词匹配")
    expect(prompt).toContain("etl_sql")
    expect(prompt).toContain("quality_sql")
    expect(prompt).toContain("constraints")
    expect(prompt).toContain("每个业务限定词")
    expect(prompt).toContain("最多 3 轮")
    // 复合问题拆分检索（硬性）
    expect(prompt).toContain("# 复合问题拆分检索（硬性）")
    expect(prompt).toContain("嵌套排名/两步聚合")
    expect(prompt).toContain("必须拆成子问题分别检索")
    expect(prompt).toContain("每个子问题单独调用 data_resolve_metrics")
    expect(prompt).toContain("不要为了「一次找全」把全部限定词、维度、指标堆进同一次 keywords")
    expect(prompt).toContain("拆开检索才能分别召回各阶段可用的高层物化表（ADS/DWS）")
    expect(prompt).toContain("单轮最多 3 次检索：按子问题数量规划（2 个子问题用 2 次，保留 1 次用于调整 keywords 重试）")
    expect(prompt).toContain("每次检索返回的 top_tables 与 top_table_artifact 都要保留")
    expect(prompt).toContain("用 JOIN / CTE 组合")
    // 查询 SQL 优化（硬性）
    expect(prompt).toContain("# 查询 SQL 优化（硬性）")
    expect(prompt).toContain("必须带分区字段过滤条件（constraints.partition_field")
    expect(prompt).toContain("禁止 SELECT *")
    expect(prompt).toContain("过滤下推")
    expect(prompt).toContain("避免重复扫描与笛卡尔积")
    expect(prompt).toContain("metrics[].preferred_plan")
    expect(prompt).toContain("CTE 尽量扁平")
    expect(prompt).toContain("尽量不要多层嵌套 CTE")
    expect(prompt).toContain("上述优化不得以省略业务限定词、放宽过滤、改变统计粒度/指标口径或跳过必填清洗/时间绑定为代价")
    for (const legacy of [
      "top_tables[].table",
      "plans_on_table",
      "cleaning_rules",
      "quality_rules",
      "physical_table",
      "allowed_group_by",
      "covered_predicate_ids",
      "query_applicable_filters",
      "table_name",
      "database",
    ]) {
      expect(prompt, legacy).not.toContain(legacy)
    }
    expect(prompt).toContain("related_tables")
    expect(prompt).toContain("relation_types")
    expect(prompt).toContain("join_keys")
    expect(prompt).not.toContain("decision.mode=metric")
    expect(prompt).not.toContain("decision.mode=adhoc")
    expect(prompt).not.toContain("decision.mode=clarify")
    expect(prompt).not.toContain("outcome.status=denied")
    expect(prompt).not.toContain("不要生成 keywords")
  })
})

describe("data_resolve_metrics（关键词检索 → Top 表摘要 + top-1 表上下文）", () => {
  it("提交 question + keywords + time + top_k_tables，消费 v3 响应、保存快照并初始化 tableContext 基线", async () => {
    const result = await resolveOnce()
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
      has_top_table_artifact: true,
    })
    const topTables = result.data?.top_tables as Array<Record<string, unknown>>
    expect(topTables).toHaveLength(1)
    expect(topTables[0]).toEqual({
      asset_id: DWS_TABLE_ID,
      table: DWS_TABLE,
      layer: "dws",
      comment: "订单汇总表",
      score: 3,
      matched_keywords: ["有效 订单"],
      related_tables: [{
        asset_id: DIM_TABLE_ID,
        table: DIM_TABLE,
        layer: "dim",
        table_kind: "dim",
        comment: "商品维表",
        relation_types: ["foreign_key"],
        join_keys: [{ local_fields: ["product_id"], related_fields: ["product_id"] }],
      }],
    })
    expect(result.data?.candidate_resources).toEqual([
      { asset_id: METRIC_ID, asset_type: "metric", name: "商品件数", matched_keywords: ["有效 订单"] },
      { asset_id: CLEAN_ID, asset_type: "rule", name: "金额非法值置空", matched_keywords: ["有效 订单"] },
    ])
    const topArtifact = result.data?.top_table_artifact as Record<string, unknown>
    expect(topArtifact.asset_id).toBe(DWS_TABLE_ID)
    expect(topArtifact.table).toBe(DWS_TABLE)
    expect(Array.isArray(topArtifact.fields)).toBe(true)
    expect(Array.isArray(topArtifact.metrics)).toBe(true)
    expect(String(result.data?.instruction)).toContain("已返回 1 张 Top 表")
    expect(String(result.data?.instruction)).toContain("top_table_artifact")
    expect(String(result.data?.instruction)).toContain("禁止再调用 data_get_table_context")
    expect(String(result.data?.instruction)).toContain("查询 SQL 优化（硬性）")
    expect(String(result.data?.instruction)).toContain("禁止 SELECT *")
    expect(String(result.data?.instruction)).toContain("尽量不要多层嵌套 CTE")
    expect(String(result.data?.instruction)).toContain("复合/多步问题拆分检索（硬性）")
    expect(String(result.data?.instruction)).toContain("不要把全部业务词合并成一次检索")
    expect(String(result.data?.instruction)).toContain("新的检索会重置当前轮表上下文快照")
    expect(String(result.data?.instruction)).toContain("各 Top 表的一跳可关联表（related_tables")
    expect(String(result.data?.instruction)).toContain(DIM_TABLE_ID)
    expect(String(result.data?.instruction)).toContain("relation_types=foreign_key")
    expect(String(result.data?.instruction)).toContain("join_keys=[product_id→product_id]")
    expect(String(result.data?.instruction)).toContain("不得在未拉取表上下文时引用其字段")
    expect(calls.some(call => call.url.includes("/semspec/ask-data/table-context"))).toBe(false)

    const snapshot = dataState(agentFor(ACP_ID) as never).resolution
    expect(snapshot?.publishVersion).toBe(42)
    expect(snapshot?.keywords).toEqual(KEYWORDS)
    expect(snapshot?.time).toEqual(TIME)
    expect(snapshot?.topTables).toHaveLength(1)
    expect(snapshot?.topTableArtifact?.asset_id).toBe(DWS_TABLE_ID)
    expect(snapshot?.warnings).toEqual([])

    const tableContext = dataState(agentFor(ACP_ID) as never).tableContext
    expect(tableContext).toMatchObject({ publishVersion: 42, calls: 0, missing: [], warnings: [] })
    expect(Object.keys(tableContext?.artifacts ?? {})).toEqual([DWS_TABLE_ID])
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

  it("top_tables 为空时仍返回 ok，instruction 禁止生成 SQL，tableContext 无内嵌 artifact", async () => {
    const result = await resolveOnce(agentFor(ACP_ID), searchResponse({
      top_tables: [],
      candidate_resources: [],
      top_table_artifact: null,
      warnings: [{ code: "W_ASKDATA_SEARCH_EMPTY", message: "未命中任何语义规约资产" }],
    }))
    expect(result.data?.top_tables).toEqual([])
    expect(result.data?.top_table_artifact).toBeNull()
    expect(result.data?.has_top_table_artifact).toBe(false)
    expect(String(result.data?.instruction)).toContain("未命中任何候选资源与 Top 表")
    expect(String(result.data?.instruction)).toContain("不得生成 SQL")
    expect(dataState(agentFor(ACP_ID) as never).tableContext?.artifacts).toEqual({})
  })

  it("服务端关闭内嵌开关：top_tables 非空但 top_table_artifact 为 null，instruction 指引改调 data_get_table_context", async () => {
    const result = await resolveOnce(agentFor(ACP_ID), searchResponse({ top_table_artifact: null }))
    expect(result.data?.top_tables).toHaveLength(1)
    expect(result.data?.top_table_artifact).toBeNull()
    expect(result.data?.has_top_table_artifact).toBe(false)
    expect(String(result.data?.instruction)).toContain("本次未内嵌 top_table_artifact")
    expect(String(result.data?.instruction)).toContain("data_get_table_context")
    expect(dataState(agentFor(ACP_ID) as never).tableContext?.artifacts).toEqual({})

    // 未内嵌时对 top-1 调用 data_get_table_context 不受「top-1 已缓存」限制（缓存数为 0）
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/table-context")) return { body: tableContextResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const fetched = await host.call("data_get_table_context", {
      table_asset_ids: [DWS_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(fetched.ok, JSON.stringify(fetched)).toBe(true)
    expect(lastBodyFor("/semspec/ask-data/table-context")).toEqual({
      table_asset_ids: [DWS_TABLE_ID],
      publish_version: 42,
    })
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

describe("data_get_table_context（按需补充表上下文）", () => {
  function artifactForBody(body: Record<string, unknown>): Record<string, unknown> {
    const ids = Array.isArray(body.table_asset_ids) ? body.table_asset_ids as string[] : []
    const names = Array.isArray(body.tables) ? body.tables as string[] : []
    const tables: Record<string, unknown>[] = []
    for (const id of ids) {
      if (id === DWS_TABLE_ID) {
        tables.push(artifact())
        continue
      }
      const compact = id.replace(/^table:[^/]+\//, "").replace("/", ".")
      tables.push(dwdArtifact({ asset_id: id, table: compact }))
    }
    for (const name of names) {
      const [db, tbl] = name.split(".")
      tables.push(dwdArtifact({ asset_id: `table:hive/${db}/${tbl}`, table: name }))
    }
    return tableContextResponse({ tables })
  }

  function responderWithContext(
    search: Record<string, unknown> = searchResponse(),
    context: (body: Record<string, unknown>) => Record<string, unknown> = artifactForBody,
  ) {
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: search }
      if (url.pathname.endsWith("/semspec/ask-data/table-context")) {
        return { body: context(lastBodyFor("/semspec/ask-data/table-context")) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
  }

  it("未调用 data_resolve_metrics 时返回 E_RESOLVE_REQUIRED（E_ARGS 载体），不发起 HTTP", async () => {
    const result = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_ARGS")
    expect(result.error?.message).toContain("E_RESOLVE_REQUIRED")
    expect(calls).toHaveLength(0)
  })

  it("按 table_asset_ids 拉取第 2 张表：请求体注入钉定版本，写回 state 并返回 tables/missing/warnings", async () => {
    responderWithContext()
    await resolveOnce()
    const result = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(lastBodyFor("/semspec/ask-data/table-context")).toEqual({
      table_asset_ids: [DWD_TABLE_ID],
      publish_version: 42,
    })
    expect(result.data).toMatchObject({
      ok: true,
      stage: "table_context",
      publishVersion: 42,
      datasource: "dw_hive_prod",
      round: 1,
      tableContextAttempt: 1,
      maxTableContextAttempts: MAX_TABLE_CONTEXT_CALLS,
    })
    expect((result.data?.tables as Array<Record<string, unknown>>)[0].asset_id).toBe(DWD_TABLE_ID)
    expect(result.data?.missing_table_ids).toEqual([])
    expect(result.data?.warnings).toEqual([])
    expect(result.data?.cached_asset_ids).toEqual([DWS_TABLE_ID, DWD_TABLE_ID])
    expect(String(result.data?.instruction)).toContain("已返回 1 张表上下文")
    expect(String(result.data?.instruction)).toContain("还可调用 data_get_table_context 2 次")
    expect(String(result.data?.instruction)).toContain("查询 SQL 优化（硬性）")
    expect(String(result.data?.instruction)).toContain("禁止 SELECT *")
    expect(String(result.data?.instruction)).toContain("尽量不要多层嵌套 CTE")
    expect(String(result.data?.instruction)).toContain("多子问题检索")
    expect(String(result.data?.instruction)).toContain("用 JOIN / CTE 组合")

    const ctx = dataState(agentFor(ACP_ID) as never).tableContext
    expect(ctx?.calls).toBe(1)
    expect(Object.keys(ctx?.artifacts ?? {})).toEqual([DWS_TABLE_ID, DWD_TABLE_ID])
    expect(ctx?.artifacts[DWD_TABLE_ID]?.table).toBe(DWD_TABLE)
  })

  it("按 tables（库.表）拉取上游表：请求体只含 tables 与 publish_version", async () => {
    responderWithContext()
    await resolveOnce()
    const result = await host.call("data_get_table_context", {
      tables: ["olist_ods.olist_order_items"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const body = lastBodyFor("/semspec/ask-data/table-context")
    expect(body).toEqual({
      tables: ["olist_ods.olist_order_items"],
      publish_version: 42,
    })
    expect(body).not.toHaveProperty("table_asset_ids")
  })

  it("混传 table_asset_ids 与 tables：请求体同时含两字段，返回 tables 原样透传", async () => {
    responderWithContext()
    await resolveOnce()
    const result = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
      tables: ["olist_ods.olist_order_items"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(lastBodyFor("/semspec/ask-data/table-context")).toEqual({
      table_asset_ids: [DWD_TABLE_ID],
      tables: ["olist_ods.olist_order_items"],
      publish_version: 42,
    })
  })

  it("非法入参本地 E_ARGS 拒绝且不发起请求（裸表名 / a.b.c / 超 256 / 均空 / 合并 > 10 / 空白项）", async () => {
    responderWithContext()
    await resolveOnce()
    const before = calls.length
    const invalidArgs: Array<Record<string, unknown>> = [
      {},
      { table_asset_ids: [], tables: [] },
      { table_asset_ids: ["  "] },
      { tables: ["  "] },
      { tables: ["dwd_olist_order_item_fact_d"] },
      { tables: ["a.b.c"] },
      { tables: [".b"] },
      { tables: ["a."] },
      { tables: [`${"a".repeat(255)}.b`] },
      { table_asset_ids: [123] },
      { tables: "a.b" },
      { tables: Array.from({ length: 11 }, (_, i) => `db.t${i}`) },
    ]
    for (const args of invalidArgs) {
      const result = await host.call("data_get_table_context", args, agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok, JSON.stringify(args)).toBe(false)
      expect(result.error?.code, JSON.stringify(args)).toBe("E_ARGS")
    }
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("告警降级：检索与表上下文告警写入 state 且 instruction 提示不得编造 etl_sql / 在假设与限制说明", async () => {
    const searchWarnings = [
      { code: "W_ASKDATA_SQL_ARTIFACT_MISSING", message: "表 x 缺少冻结 ETL SQL 制品" },
      { code: "W_PUBLISH_VERSION_STALE", message: "本次读取基于版本 42，当前已有新版本 43" },
    ]
    const contextWarnings = [
      { code: "W_ASKDATA_SQL_SCOPE_REDACTED", message: "表 x 的 SQL 引用表超出数据权限 scope 或解析失败，已置空 SQL 原文" },
      { code: "W_ASKDATA_SQL_ARTIFACT_TRUNCATED", message: "表 x 质检 SQL 超过单表上限" },
      { code: "W_ASKDATA_QUALITY_SQL_MISSING", message: "表 x 存在质检规则资产但缺少对应 @quality SQL" },
    ]
    responderWithContext(searchResponse({ warnings: searchWarnings }), () => tableContextResponse({ warnings: contextWarnings }))
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
    expect(String(resolved.data?.instruction)).toContain("W_ASKDATA_SQL_ARTIFACT_MISSING")
    expect(String(resolved.data?.instruction)).toContain("不得编造 etl_sql")
    expect(String(resolved.data?.instruction)).toContain("假设与限制")

    const fetched = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(fetched.ok, JSON.stringify(fetched)).toBe(true)
    expect((fetched.data?.warnings as Array<{ code: string }>).map(item => item.code)).toEqual([
      "W_ASKDATA_SQL_SCOPE_REDACTED",
      "W_ASKDATA_SQL_ARTIFACT_TRUNCATED",
      "W_ASKDATA_QUALITY_SQL_MISSING",
    ])
    expect(String(fetched.data?.instruction)).toContain("W_ASKDATA_SQL_SCOPE_REDACTED")
    expect(String(fetched.data?.instruction)).toContain("不得编造 etl_sql")
    const ctx = dataState(agentFor(ACP_ID) as never).tableContext
    expect(ctx?.warnings.map(item => item.code)).toEqual([
      "W_ASKDATA_SQL_SCOPE_REDACTED",
      "W_ASKDATA_SQL_ARTIFACT_TRUNCATED",
      "W_ASKDATA_QUALITY_SQL_MISSING",
    ])
  })

  it("missing_table_ids 原样回显并累计去重，instruction 禁止使用缺失表", async () => {
    responderWithContext(searchResponse(), () => tableContextResponse({
      tables: [],
      missing_table_ids: ["no_such.tbl"],
      warnings: [{ code: "W_ASKDATA_TABLE_CONTEXT_MISSING", message: "部分表不存在、未发布或无权访问：no_such.tbl" }],
    }))
    await resolveOnce()
    const first = await host.call("data_get_table_context", {
      tables: ["no_such.tbl"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(first.ok, JSON.stringify(first)).toBe(true)
    expect(first.data?.missing_table_ids).toEqual(["no_such.tbl"])
    expect(String(first.data?.instruction)).toContain("no_such.tbl")
    expect(String(first.data?.instruction)).toContain("不得使用这些表")
    expect(String(first.data?.instruction)).toContain("未解析到任何可用表上下文")

    const second = await host.call("data_get_table_context", {
      tables: ["no_such.tbl"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(second.ok, JSON.stringify(second)).toBe(true)
    expect(dataState(agentFor(ACP_ID) as never).tableContext?.missing).toEqual(["no_such.tbl"])
    expect(dataState(agentFor(ACP_ID) as never).tableContext?.calls).toBe(2)
  })

  it("单轮第 3 次调用超过上限 2：返回 E_TABLE_CONTEXT_LIMIT，不发 HTTP", async () => {
    responderWithContext(searchResponse(), () => tableContextResponse({ tables: [], missing_table_ids: ["x.y"] }))
    await resolveOnce()
    for (let i = 0; i < MAX_TABLE_CONTEXT_CALLS; i += 1) {
      const result = await host.call("data_get_table_context", { tables: ["x.y"] }, agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok, JSON.stringify(result)).toBe(true)
    }
    const before = calls.length
    const blocked = await host.call("data_get_table_context", { tables: ["x.y"] }, agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.code).toBe("E_TABLE_CONTEXT_LIMIT")
    expect(blocked.data?.code).toBe("E_TABLE_CONTEXT_LIMIT")
    expect(String(blocked.data?.nextAction)).toContain("不得继续重试")
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("累计表数守卫（含 top-1）：单次混传多表或累计将超过上限时拒绝", async () => {
    // 场景 A：top-1 已缓存（1 张），单次请求超过上限的新表 → 拒绝且不发 HTTP
    responderWithContext()
    await resolveOnce()
    const before = calls.length
    const overflowTables = Array.from({ length: MAX_TABLES_PER_ROUND }, (_, i) => `a.t${i + 1}`)
    const rejected = await host.call("data_get_table_context", {
      tables: overflowTables,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.code).toBe("E_TABLE_CONTEXT_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)

    // 场景 B：先一次拉满上限-1 张（缓存达到上限），再请求新表 → 拒绝
    const fillTables = overflowTables.slice(0, MAX_TABLES_PER_ROUND - 1)
    const filled = await host.call("data_get_table_context", {
      tables: fillTables,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(filled.ok, JSON.stringify(filled)).toBe(true)
    expect(Object.keys(dataState(agentFor(ACP_ID) as never).tableContext?.artifacts ?? {})).toHaveLength(MAX_TABLES_PER_ROUND)
    const before2 = calls.length
    const blocked = await host.call("data_get_table_context", {
      tables: ["a.extra"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.code).toBe("E_TABLE_CONTEXT_LIMIT")
    expect(calls.slice(before2)).toHaveLength(0)

    // 场景 C：已缓存表幂等重放不增加表数（仍受 calls 上限约束）
    const replay = await host.call("data_get_table_context", {
      table_asset_ids: [DWS_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(replay.ok, JSON.stringify(replay)).toBe(true)
  })

  it("新一次 data_resolve_metrics 重置 tableContext 基线并清空校验结论", async () => {
    responderWithContext()
    await resolveOnce()
    const fetched = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(fetched.ok).toBe(true)
    expect(Object.keys(dataState(agentFor(ACP_ID) as never).tableContext?.artifacts ?? {})).toHaveLength(2)

    const next = searchResponse({ top_table_artifact: artifact({ asset_id: "table:hive/olist_dws/other_d", table: "olist_dws.other_d" }) })
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: next }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const reResolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(reResolved.ok, JSON.stringify(reResolved)).toBe(true)
    const state = dataState(agentFor(ACP_ID) as never)
    expect(state.validation).toBeUndefined()
    expect(state.tableContext).toMatchObject({ calls: 0, missing: [], warnings: [] })
    expect(Object.keys(state.tableContext?.artifacts ?? {})).toEqual(["table:hive/olist_dws/other_d"])
  })

  it("轮次推进：calls 归零、artifacts 保留；换轮后 resolveAttempts=0 仍可调用 data_get_table_context", async () => {
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/semspec/ask-data/table-context")) return { body: tableContextResponse() }
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: failedValidateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await resolveOnce()
    const fetched = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(fetched.ok).toBe(true)
    const failed = await host.call("data_run_sql", { sql: METRIC_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    const state = dataState(agentFor(ACP_ID) as never)
    expect(state.round).toBe(2)
    expect(state.resolveAttempts).toBe(0)
    expect(state.tableContext?.calls).toBe(0)
    expect(Object.keys(state.tableContext?.artifacts ?? {})).toEqual([DWS_TABLE_ID, DWD_TABLE_ID])

    // 换轮后（resolveAttempts=0、resolution 保留）仍允许调用表上下文工具，calls 从 0 重新计数
    const afterAdvance = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(afterAdvance.ok, JSON.stringify(afterAdvance)).toBe(true)
    expect(dataState(agentFor(ACP_ID) as never).tableContext?.calls).toBe(1)
  })

  it("响应契约夹具守卫：TableArtifact 11 键 / MetricConstraintView 13 键 / SearchResponse 6 键 / TableSummary 7 键（含 RelatedTable 7 键 / JoinKeyView 2 键）", () => {
    const sample = artifact()
    expect(Object.keys(sample).sort()).toEqual([
      "asset_id", "comment", "constraints", "engine", "etl_sql", "fields", "layer", "metrics", "quality_sql", "table", "table_kind",
    ].sort())
    expect(Object.keys(metricConstraint()).sort()).toEqual([
      "code", "name", "unit", "related_by", "time", "drillable_dimensions", "required_cleaning",
      "materialized_tables", "preferred_plan", "fallback_table", "formula", "from_fields", "additivity",
    ].sort())
    expect(Object.keys(metricConstraint().time as Record<string, unknown>).sort()).toEqual([
      "field", "role", "grain", "timezone", "boundary", "required_filter",
    ].sort())
    expect(Object.keys(sample.constraints as Record<string, unknown>).sort()).toEqual([
      "primary_key", "unique_keys", "partition_field",
    ].sort())
    const response = searchResponse()
    expect(Object.keys(response).sort()).toEqual([
      "contract_version", "publish_version", "top_tables", "candidate_resources", "top_table_artifact", "warnings",
    ].sort())
    const summary = (response.top_tables as Array<Record<string, unknown>>)[0]
    expect(Object.keys(summary).sort()).toEqual([
      "asset_id", "table", "layer", "comment", "score", "matched_keywords", "related_tables",
    ].sort())
    const related = (summary.related_tables as Array<Record<string, unknown>>)[0]
    expect(Object.keys(related).sort()).toEqual([
      "asset_id", "table", "layer", "table_kind", "comment", "relation_types", "join_keys",
    ].sort())
    expect(Object.keys((related.join_keys as Array<Record<string, unknown>>)[0]).sort()).toEqual([
      "local_fields", "related_fields",
    ].sort())
    expect(Object.keys(tableContextResponse()).sort()).toEqual([
      "contract_version", "publish_version", "tables", "missing_table_ids", "warnings",
    ].sort())
  })

  it("related_tables 解析：血缘关系保留空 join_keys、非法项跳过；旧后端缺 related_tables 时回落为空数组", async () => {
    const lineageOnly = searchResponse({
      top_tables: [{
        asset_id: DWS_TABLE_ID,
        table: DWS_TABLE,
        layer: "dws",
        comment: "订单汇总表",
        score: 3,
        matched_keywords: [],
        related_tables: [
          { asset_id: "  ", table: "bad" },
          {
            asset_id: DWD_TABLE_ID,
            table: DWD_TABLE,
            layer: "dwd",
            table_kind: "fact",
            comment: null,
            relation_types: ["lineage"],
            join_keys: [],
          },
          {
            asset_id: DIM_TABLE_ID,
            table: DIM_TABLE,
            layer: "dim",
            table_kind: "dim",
            comment: "商品维表",
            relation_types: ["foreign_key", "lineage", "foreign_key"],
            join_keys: [{ local_fields: ["product_id"], related_fields: ["product_id"] }],
          },
        ],
      }],
    })
    const resolved = await resolveOnce(agentFor(ACP_ID), lineageOnly)
    const topTables = resolved.data?.top_tables as Array<Record<string, unknown>>
    const related = topTables[0].related_tables as Array<Record<string, unknown>>
    expect(related).toHaveLength(2)
    expect(related[0]).toEqual({
      asset_id: DWD_TABLE_ID,
      table: DWD_TABLE,
      layer: "dwd",
      table_kind: "fact",
      comment: null,
      relation_types: ["lineage"],
      join_keys: [],
    })
    expect(related[1].relation_types).toEqual(["foreign_key", "lineage"])
    expect(related[1].join_keys).toEqual([{ local_fields: ["product_id"], related_fields: ["product_id"] }])
    expect(String(resolved.data?.instruction)).toContain("血缘关系（lineage）的 join_keys 为空")

    const legacy = searchResponse({
      top_tables: [{
        asset_id: DWS_TABLE_ID,
        table: DWS_TABLE,
        layer: "dws",
        comment: "订单汇总表",
        score: 3,
        matched_keywords: ["有效 订单"],
      }],
    })
    const legacyResolved = await resolveOnce(agentFor(ACP_ID), legacy)
    const legacyTop = (legacyResolved.data?.top_tables as Array<Record<string, unknown>>)[0]
    expect(legacyTop.related_tables).toEqual([])
    expect(String(legacyResolved.data?.instruction)).not.toContain("各 Top 表的一跳可关联表")
  })

  it("工具返回体不做二次裁剪：top_table_artifact / tables[] 原样直出", async () => {
    const response = searchResponse()
    const resolved = await resolveOnce(agentFor(ACP_ID), response)
    expect(resolved.data?.top_table_artifact).toEqual(response.top_table_artifact)

    const context = tableContextResponse()
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/table-context")) return { body: context }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const fetched = await host.call("data_get_table_context", {
      table_asset_ids: [DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(fetched.data?.tables).toEqual(context.tables)
  })

  it("table-context 后台错误（400/403/404/503/500）：归一化 SEMSPEC_BACKEND_ERROR 并保留 details.code，不重试", async () => {
    await resolveOnce()
    const cases: Array<[number, string, string]> = [
      [400, "E_ASKDATA_INVALID_REQUEST", "table_asset_ids 与 tables 合并去重后必须为 1–10 张表"],
      [403, "E_ASKDATA_SCOPE_DENIED", "数据权限 scope 不可用"],
      [404, "E_PUBLISH_VERSION_NOT_FOUND", "E_PUBLISH_VERSION_NOT_FOUND：42"],
      [503, "E_ASKDATA_DISABLED", "问数检索功能未启用"],
      [500, "E_ASKDATA_INTERNAL_ERROR", "问数检索服务内部错误"],
    ]
    for (const [status, code, message] of cases) {
      responder = url => {
        if (url.pathname.endsWith("/semspec/ask-data/table-context")) {
          return { status, body: { error: { code, message } } }
        }
        throw new Error(`unexpected path ${url.pathname}`)
      }
      const before = calls.filter(call => call.url.includes("/table-context")).length
      const result = await host.call("data_get_table_context", {
        table_asset_ids: [DWD_TABLE_ID],
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok, code).toBe(false)
      expect(result.error?.code, code).toBe("SEMSPEC_BACKEND_ERROR")
      expect(result.error?.message, code).toContain(code)
      expect(result.error?.details, code).toMatchObject({ httpStatus: status, code })
      const after = calls.filter(call => call.url.includes("/table-context")).length
      expect(after - before, code).toBe(1)
    }
  })
})

describe("data_run_sql（内置校验门禁 + 执行）", () => {
  it("校验门禁前必须先检索；data_validate_sql 不再注册；请求不传资产 ID，按会话数据源下发方言并固定上下文/strict=true", async () => {
    expect(host.toolsByName.has("data_validate_sql")).toBe(false)
    expect(host.toolsByName.has("data_run_sql")).toBe(true)
    responder = () => ({ body: validateResponse() })
    const noResolve = await host.call("data_run_sql", {
      sql: PASS_SQL,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(noResolve.ok).toBe(false)
    expect(noResolve.error?.message).toContain("E_RESOLVE_REQUIRED")
    expect(calls).toHaveLength(0)
  })

  it("门禁通过后执行 SQL，请求固定发布版/方言/上下文/strict=true，并返回校验参数、校验结果与执行结果", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    const validateBody = lastBodyFor("/semspec/sql/validate")
    expect(validateBody).toEqual({
      publishVersion: 42,
      sql: PASS_SQL,
      dialect: "hive",
      context: { sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" },
      options: { strict: true, returnPatches: true, askData: true },
    })
    for (const removed of ["metricAssetIds", "cleaningAssetIds", "processAssetId", "targets"]) {
      expect(validateBody).not.toHaveProperty(removed)
    }
    expect(ran.data).toMatchObject({
      ok: true,
      stage: "execute",
      datasource: "dw_hive_prod",
      engineType: "hive",
      publishVersion: 42,
      submittedSql: PASS_SQL,
      executedSql: PASS_SQL,
      sqlOptimized: false,
      validationParams: { publishVersion: 42, dialect: "hive", expectations: {} },
      validation: { verdict: "PASS", publishVersion: 42, issues: [] },
    })
    expect(ran.data?.optimizedSql).toBeUndefined()
    expect((ran.data?.execution as Record<string, unknown>).rows).toEqual([["120"]])
    expect(String(ran.data?.nextAction)).toContain("校验门禁通过并已执行")
    expect(lastBodyFor("/development/execution/agent/sql")).toEqual({
      sql: PASS_SQL,
      datasource: "dw_hive_prod",
    })
  })

  it("优化后 SQL 强制使用：optimizedSql 与提交 SQL 不同时按优化后的 SQL 执行并返回 executedSql / optimizedSql / sqlOptimized", async () => {
    await resolveOnce()
    const optimizedSql = `${PASS_SQL} /* optimized */`
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) {
        return { body: validateResponse({ optimizedSql }) }
      }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(lastBodyFor("/semspec/sql/validate").sql).toBe(PASS_SQL)
    expect(lastBodyFor("/development/execution/agent/sql")).toEqual({
      sql: optimizedSql,
      datasource: "dw_hive_prod",
    })
    expect(ran.data).toMatchObject({
      ok: true,
      stage: "execute",
      submittedSql: PASS_SQL,
      executedSql: optimizedSql,
      optimizedSql,
      sqlOptimized: true,
      validation: { verdict: "PASS", optimizedSql },
    })
    expect(String(ran.data?.nextAction)).toContain("强制使用优化后的 SQL")
    expect(String(ran.data?.nextAction)).toContain("不得再使用提交校验的原始 SQL")
    expect(dataState(agentFor(ACP_ID) as never).validation?.sql).toBe(optimizedSql)
    expect(dataState(agentFor(ACP_ID) as never).validation?.submittedSql).toBe(PASS_SQL)
  })

  it("optimizedSql 与提交 SQL 相同或为空白时不视为优化：按提交 SQL 执行，sqlOptimized=false", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) {
        return { body: validateResponse({ optimizedSql: `  ${PASS_SQL}\n` }) }
      }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(lastBodyFor("/development/execution/agent/sql")).toEqual({
      sql: PASS_SQL,
      datasource: "dw_hive_prod",
    })
    expect(ran.data).toMatchObject({
      submittedSql: PASS_SQL,
      executedSql: PASS_SQL,
      sqlOptimized: false,
    })
    expect(ran.data?.optimizedSql).toBeUndefined()
  })

  it("expectations.timeRange 与 parameters 透传并作为校验参数返回；非法 parameters 本地 E_ARGS 拒绝且不发起请求", async () => {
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
      const invalid = await host.call("data_run_sql", {
        sql: PASS_SQL,
        expectations: { parameters },
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(invalid.ok, JSON.stringify(parameters)).toBe(false)
      expect(invalid.error?.code).toBe("E_ARGS")
    }
    expect(calls.slice(before)).toHaveLength(0)

    const expectations = {
      timeRange: {
        from: "2018-01-01",
        to: "2018-07-01",
        boundary: "start_inclusive_end_exclusive" as const,
        timezone: "Asia/Shanghai",
      },
      parameters: { start_time: "2018-01-01", regions: ["华东", "华北"] },
    }
    const ran = await host.call("data_run_sql", {
      sql: PASS_SQL,
      expectations,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(lastBodyFor("/semspec/sql/validate")).toMatchObject({
      dialect: "hive",
      expectations,
      options: { strict: true, returnPatches: true, askData: true },
    })
    expect(lastBodyFor("/semspec/sql/validate")).not.toHaveProperty("metricAssetIds")
    expect(ran.data?.validationParams).toEqual({
      publishVersion: 42,
      dialect: "hive",
      expectations,
    })
  })

  it("PASS_WITH_WARNINGS 可执行并返回非阻断 warning 提示", async () => {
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
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect((ran.data?.validation as Record<string, unknown>).verdict).toBe("PASS_WITH_WARNINGS")
    expect(((ran.data?.validation as Record<string, unknown>).issues as unknown[]).length).toBe(1)
    expect(String(ran.data?.nextAction)).toContain("非阻断 warning")
  })

  it("校验门禁未通过返回 verdict / issues 与修复提示，不执行 SQL 并推进轮次；连续 3 轮后熔断", async () => {
    responder = url => {
      if (url.pathname.endsWith("/semspec/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: failedValidateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    for (let round = 1; round <= 3; round += 1) {
      const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
      expect(resolved.ok).toBe(true)
      const failed = await host.call("data_run_sql", {
        sql: METRIC_SQL,
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(failed.ok).toBe(false)
      expect(failed.error?.code).toBe(round === 3 ? "E_REPAIR_LIMIT" : "E_SQL_VALIDATION_FAILED")
      expect(failed.data?.round).toBe(round)
      expect(failed.data?.stage).toBe("validate")
      expect(failed.data?.passed).toBe(false)
      expect(failed.data?.sql).toBe(METRIC_SQL)
      expect(failed.data?.validationParams).toEqual({ publishVersion: 42, dialect: "hive", expectations: {} })
      expect(failed.data?.validation).toMatchObject({ verdict: "REVISE" })
      expect(((failed.data?.validation as Record<string, unknown>).issues as Array<Record<string, unknown>>)[0]?.code)
        .toBe("CL_TRANSFORM_MISSING")
      if (round < 3) {
        expect(failed.data?.nextRound).toBe(round + 1)
        expect(String(failed.data?.nextAction)).toContain("data_run_sql")
      } else {
        expect(failed.data?.repairExhausted).toBe(true)
      }
    }
    expect(calls.some(call => call.url.includes("/development/execution/agent/sql"))).toBe(false)
    const before = calls.length
    const blocked = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.code).toBe("E_REPAIR_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("校验门禁失败后修正 SQL 再次调用 data_run_sql：自动重校验并执行", async () => {
    await resolveOnce()
    let callsSoFar = 0
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) {
        callsSoFar += 1
        return { body: callsSoFar === 1 ? failedValidateResponse() : validateResponse() }
      }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const failed = await host.call("data_run_sql", { sql: METRIC_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(calls.some(call => call.url.includes("/development/execution/agent/sql"))).toBe(false)

    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(ran.data).toMatchObject({
      ok: true,
      stage: "execute",
      submittedSql: PASS_SQL,
      executedSql: PASS_SQL,
      validation: { verdict: "PASS" },
    })
    expect(lastBodyFor("/development/execution/agent/sql")).toEqual({
      sql: PASS_SQL,
      datasource: "dw_hive_prod",
    })
  })

  it("校验门禁后端受控错误（409 PROCESS_SELECTION_REQUIRED）：透传 backendCode 与 details 并进入下一轮，不执行", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) {
        return {
          status: 409,
          body: {
            code: "PROCESS_SELECTION_REQUIRED",
            message: "存在多个关联过程候选且未指定",
            details: { targets: [{ metricId: METRIC_ID, candidateProcessIds: ["bp:trade_paid_order@v2", "bp:trade_order@v1"] }] },
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(result.data).toMatchObject({
      backendCode: "PROCESS_SELECTION_REQUIRED",
      round: 1,
      nextRound: 2,
      validationParams: { publishVersion: 42, dialect: "hive", expectations: {} },
      details: { targets: [{ metricId: METRIC_ID, candidateProcessIds: ["bp:trade_paid_order@v2", "bp:trade_order@v1"] }] },
    })
    expect(calls.some(call => call.url.includes("/development/execution/agent/sql"))).toBe(false)
  })

  it("执行被后端 409 阻断或执行失败时保留校验参数与校验结果", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/agent/sql")) {
        return {
          body: {
            code: 200,
            message: "blocked",
            data: {
              success: false,
              executionId: "exec_block",
              status: "BLOCKED",
              errorCode: "E_SQL_SEMSPEC_BLOCKED",
              issues: [{ issueId: "I-b", code: "MD_FORMULA_MISMATCH", severity: "error", message: "阻断" }],
            },
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const blocked = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.code).toBe("E_SQL_SEMSPEC_BLOCKED")
    expect(blocked.data).toMatchObject({
      stage: "execute",
      submittedSql: PASS_SQL,
      executedSql: PASS_SQL,
      sqlOptimized: false,
      validationParams: { publishVersion: 42, dialect: "hive", expectations: {} },
      validation: { verdict: "PASS" },
    })
    expect((blocked.data?.issues as Array<Record<string, unknown>>)[0]?.code).toBe("MD_FORMULA_MISMATCH")

    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/agent/sql")) {
        return {
          body: {
            code: 200,
            message: "ok",
            data: { success: false, executionId: "exec_fail", status: "FAILED", errorMessage: "SQL 执行失败" },
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const failed = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(failed.ok).toBe(true)
    expect(failed.data?.errorMessage).toBe("SQL 执行失败")
    expect((failed.data?.execution as Record<string, unknown>).status).toBe("FAILED")
  })
})

describe("data_present_result（结果展示方案）", () => {
  async function runSqlOnce(
    sql: string = PASS_SQL,
    columns: string[] = ["item_qty"],
    rows: string[][] = [["120"]],
  ): Promise<void> {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/semspec/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/agent/sql")) {
        return { body: executionResponse({ executionId: "exec_present", columns, rows }) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const ran = await host.call("data_run_sql", { sql }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
  }

  it("工具已注册，系统提示词包含第 5 步结果展示与网格/类型约束", () => {
    expect(host.toolsByName.has("data_present_result")).toBe(true)
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("5. **结果展示（data_present_result，硬性）**")
    expect(prompt).toContain("12 列网格")
    expect(prompt).toContain("table（明细表格）")
    expect(prompt).toContain("kpi（单值指标卡）")
  })

  it("引用已成功执行的 SQL 时返回规范化方案（含权威 executedSql / executionId 与补齐的 kpi 编码）", async () => {
    await runSqlOnce()
    const result = await host.call("data_present_result", {
      title: "有效订单商品件数",
      views: [
        { id: "kpi", type: "kpi", title: "商品件数", sql: PASS_SQL, layout: { x: 0, y: 0, w: 3, h: 2 } },
        { id: "table", type: "table", sql: PASS_SQL, layout: { x: 0, y: 2, w: 12, h: 6 } },
      ],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({ ok: true, stage: "present", title: "有效订单商品件数" })
    const views = result.data?.views as Array<Record<string, unknown>>
    expect(views).toHaveLength(2)
    expect(views[0]).toMatchObject({
      id: "kpi",
      type: "kpi",
      sql: PASS_SQL,
      executionId: "exec_present",
      layout: { x: 0, y: 0, w: 3, h: 2 },
      encoding: { value: "item_qty" },
    })
    expect(views[1]).toMatchObject({ id: "table", type: "table", sql: PASS_SQL, layout: { x: 0, y: 2, w: 12, h: 6 } })
  })

  it("支持同一查询生成多个视图（按真实列名校验编码），并可按 executionId 复用历史执行", async () => {
    await runSqlOnce(PASS_SQL, ["order_month", "late_rate"], [["2017-01", "3.07"], ["2017-02", "3.21"]])
    const result = await host.call("data_present_result", {
      title: "超时率趋势",
      views: [
        {
          id: "line",
          type: "line",
          title: "超时率",
          sql: PASS_SQL,
          layout: { x: 0, y: 0, w: 12, h: 6 },
          encoding: { x: "order_month", y: ["late_rate"] },
        },
        {
          id: "bar",
          type: "bar",
          title: "超时率对比",
          sql: PASS_SQL,
          layout: { x: 0, y: 6, w: 12, h: 5 },
          encoding: { x: "order_month", y: ["late_rate"] },
        },
      ],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const views = result.data?.views as Array<Record<string, unknown>>
    expect(views).toHaveLength(2)
    expect(views[0].encoding).toEqual({ x: "order_month", y: ["late_rate"] })
    expect(views[1].type).toBe("bar")
    expect(views[1].executionId).toBe("exec_present")
  })

  it("拒绝引用未成功执行的 SQL（不允许编造或改写 SQL）", async () => {
    await runSqlOnce()
    const result = await host.call("data_present_result", {
      views: [{ id: "v1", type: "table", sql: "SELECT 1 AS x", layout: { x: 0, y: 0, w: 12, h: 6 } }],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain("E_PRESENT_SQL_UNVERIFIED")
  })

  it("拒绝 encoding 引用不存在的列，并给出可用列清单", async () => {
    await runSqlOnce(PASS_SQL, ["order_month", "late_rate"], [["2017-01", "3.07"]])
    const result = await host.call("data_present_result", {
      views: [
        {
          id: "line",
          type: "line",
          sql: PASS_SQL,
          layout: { x: 0, y: 0, w: 12, h: 6 },
          encoding: { x: "order_month", y: ["not_exists"] },
        },
      ],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain("不在查询结果列中")
    expect(result.error?.message).toContain("late_rate")
  })

  it("拒绝缺失 encoding 必需的轴/列与非法 type", async () => {
    await runSqlOnce(PASS_SQL, ["order_month", "late_rate"], [["2017-01", "3.07"]])
    const missingY = await host.call("data_present_result", {
      views: [{ id: "line", type: "line", sql: PASS_SQL, layout: { x: 0, y: 0, w: 12, h: 6 }, encoding: { x: "order_month" } }],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(missingY.ok).toBe(false)
    expect(missingY.error?.message).toContain("encoding.y")

    const badType = await host.call("data_present_result", {
      views: [{ id: "v", type: "map", sql: PASS_SQL, layout: { x: 0, y: 0, w: 12, h: 6 } }],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(badType.ok).toBe(false)
    expect(badType.error?.message).toContain("type 必须是")
  })

  it("拒绝重叠布局与越界网格布局", async () => {
    await runSqlOnce()
    const overlapped = await host.call("data_present_result", {
      views: [
        { id: "a", type: "table", sql: PASS_SQL, layout: { x: 0, y: 0, w: 8, h: 4 } },
        { id: "b", type: "table", sql: PASS_SQL, layout: { x: 4, y: 2, w: 8, h: 4 } },
      ],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(overlapped.ok).toBe(false)
    expect(overlapped.error?.message).toContain("重叠")

    const overflow = await host.call("data_present_result", {
      views: [{ id: "wide", type: "table", sql: PASS_SQL, layout: { x: 8, y: 0, w: 8, h: 4 } }],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(overflow.ok).toBe(false)
    expect(overflow.error?.message).toContain("超出 12 列网格")
  })
})
