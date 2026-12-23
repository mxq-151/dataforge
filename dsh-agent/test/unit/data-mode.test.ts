/**
 * df-data-mode：按问数本体图谱约束检索契约对接
 * （/ontology/v2/ask-data/search + 候选 payload 展开 → 生成 SQL → /ontology/v2/sql/validate → 执行；
 * query_slots 必填、严格精确指标门控、检索/校验轮次上限与校验门禁）。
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
const LOCKED_ID = "sess-locked"
const NO_DATASOURCE_ID = "sess-no-datasource"
const NO_ENGINE_ID = "sess-no-engine"

const METRIC_ID = "metric:olist_m10_item_qty"
const CLEAN_ID = "cleaning:hive/olist_dwd/dwd_olist_order_item_fact_d/rs_olist/v1/cln_amount_invalid_nullify"
const METRIC_SQL = "SELECT COUNT(DISTINCT t.order_item_id) AS item_qty FROM olist_dws.dws_olist_order_d t WHERE t.order_purchase_date >= '2018-01-01' AND t.order_purchase_date < '2018-07-01'"
const PASS_SQL = `${METRIC_SQL} AND t.valid_item_qty IS NOT NULL`

const QUERY_SLOTS = {
  schema_version: "v1",
  measure: {
    raw: "有效订单商品数",
    head: "商品数",
    object: "商品",
    grain: "订单商品行",
    unit: "件",
    aggregation: "count",
    canonical_name: "商品件数",
  },
  filters: ["有效订单", "2018上半年"],
  time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "none" },
  dimensions: [],
  confidence: 0.95,
}

const QUESTION = "2018上半年有效订单的商品数是多少"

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

function metricHit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    asset_id: METRIC_ID,
    asset_version: 3,
    asset_type: "metric",
    source: "graph",
    role: "metric",
    score: { final: 1, basis: "graph_confidence", graph_confidence: 1 },
    anchors: [{
      asset_id: METRIC_ID,
      asset_version: 3,
      asset_type: "metric",
      score: 1,
      source: "graph",
    }],
    chain: [
      {
        asset_id: METRIC_ID,
        asset_type: "metric",
        layer: "metric",
        name: "商品件数",
        remark: "有效订单商品件数",
        sql_expression: "COUNT(DISTINCT t.order_item_id)",
      },
      {
        asset_id: "table:hive/olist_dws/dws_olist_order_d",
        asset_type: "table",
        layer: "dws",
        name: "dws_olist_order_d",
        remark: "订单汇总表",
        sql_expression: "olist_dws.dws_olist_order_d",
      },
      {
        asset_id: "field:hive/olist_dws/dws_olist_order_d/valid_item_qty",
        asset_type: "field",
        layer: "dws",
        name: "valid_item_qty",
        remark: "有效订单商品件数",
        sql_expression: "olist_dws.dws_olist_order_d.valid_item_qty",
      },
    ],
    edges: [
      { from: METRIC_ID, to: "table:hive/olist_dws/dws_olist_order_d", relation: "derivedFrom" },
    ],
    ...overrides,
  }
}

function cleanHit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    asset_id: CLEAN_ID,
    asset_version: 2,
    asset_type: "rule",
    source: "graph",
    role: "rule",
    score: { final: 0.95, basis: "graph_confidence", graph_confidence: 0.95 },
    anchors: [{
      asset_id: CLEAN_ID,
      asset_version: 2,
      asset_type: "rule",
      score: 0.95,
      source: "graph",
    }],
    chain: [
      {
        asset_id: CLEAN_ID,
        asset_type: "rule",
        layer: "cleaning",
        name: "金额非法值置空",
        remark: "负数金额清洗",
        sql_expression: "CASE WHEN t.price < 0 THEN NULL ELSE t.price END",
      },
      {
        asset_id: "field:hive/olist_dwd/dwd_olist_order_item_fact_d/price",
        asset_type: "field",
        layer: "dwd",
        name: "price",
        remark: "商品单价",
        sql_expression: "olist_dwd.dwd_olist_order_item_fact_d.price",
      },
    ],
    edges: [],
    ...overrides,
  }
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
    computation: {
      kind: "agg",
      fn: "count",
      from_fields: ["table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_item_id"],
    },
    computation_basis: "COUNT(DISTINCT t.order_item_id)",
    time_binding: {
      event_time_field: "table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date",
      event_time_role: "transaction_time",
      grain: "day",
    },
    required_filters: { cleaning_code: "cln_status_valid", cleaning_version: "v4" },
    from_fields: ["table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_item_id"],
    uses_cleaning: ["cleaning:hive/olist_ods/olist_orders/rs_olist/v4/cln_status_time_consistency"],
    sliceable_by: ["table:hive/olist_dim/dim_olist_product/product_category_en"],
    derived_from: [],
    remark: "有效订单商品件数",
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

function searchResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    publish_version: 42,
    outcome: { status: "ok" },
    retrieval: {
      mode: "graph+vector",
      lanes: {
        doc: { ms: 14.2, hits: 10, status: "ok" },
        rule: { ms: 13.8, hits: 0, status: "ok" },
      },
    },
    resolution: {
      applied: true,
      graph: { status: "HIT", ms: 12.4, candidates: 2 },
      metric: {
        status: "RESOLVED",
        asset_id: METRIC_ID,
        tier: 1,
        candidates: [{
          asset_id: METRIC_ID,
          tier: 1,
          score: 0.98,
          reason: "grain=订单商品行;unit=件;alias=商品数",
        }],
      },
      time_field: {
        asset_id: "table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date",
        grain: "month",
        reason: "timeBasis match;transaction_time",
      },
      dimensions: [],
      measure_fields: [
        { asset_id: "table:hive/olist_dws/dws_olist_order_d/valid_item_qty", reason: "field=valid_item_qty;comment=有效商品件数" },
      ],
      filters: [{
        term: "有效订单",
        status: "BOUND",
        metric_asset_id: METRIC_ID,
        predicate_id: "pred_is_valid_order",
        rule_asset_id: "cleaning:hive/olist_dwd/dwd_olist_order_item_fact_d/rs_olist/v1/cln_item_is_valid_order_derive",
        rule_code: "cln_item_is_valid_order_derive",
        evidence_refs: ["cleaning:hive/olist_dwd/dwd_olist_order_item_fact_d/rs_olist/v1/cln_item_is_valid_order_derive#rawSql"],
      }],
      predicates: [{
        id: "pred_is_valid_order",
        scope: "row_filter",
        kind: "derive_flag_equals",
        required: true,
        required_when: "filter_term",
        matched_terms: ["有效订单"],
        rule_asset_id: "cleaning:hive/olist_dwd/dwd_olist_order_item_fact_d/rs_olist/v1/cln_item_is_valid_order_derive",
        rule_code: "cln_item_is_valid_order_derive",
        target_field: "table:hive/olist_dwd/dwd_olist_order_item_fact_d/is_valid_order",
        source_fields: ["table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_status"],
        expression: "CASE WHEN t.order_status NOT IN ('canceled', 'unavailable') THEN 1 ELSE 0 END = 1",
        expected_value: 1,
        evidence_refs: ["cleaning:hive/olist_dwd/dwd_olist_order_item_fact_d/rs_olist/v1/cln_item_is_valid_order_derive#rawSql"],
      }],
      unresolved_terms: [],
    },
    keywords: { effective: ["有效订单商品数", "商品数", "商品件数", "商品", "有效订单"], source: "slots" },
    warnings: [],
    hits: [metricHit()],
    asset_definitions: {
      [METRIC_ID]: metricDefinition(),
      [CLEAN_ID]: ruleDefinition(),
    },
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
      checks: [{ dimension: "structure", status: "pass", summary: "SQL 解析与表字段解析通过", evidenceRefs: [] }],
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
      expected: { expression: "CASE WHEN price < 0 THEN NULL ELSE price END" },
      actual: { expression: "price" },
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

const DWS_TABLE_ID = "table:hive/olist_dws/dws_olist_order_d"
const DWD_TABLE_ID = "table:hive/olist_dwd/dwd_olist_order_item_fact_d"
const DWS_FIELD_ID = "field:hive/olist_dws/dws_olist_order_d/valid_item_qty"
const DWD_FIELD_ID = "field:hive/olist_dwd/dwd_olist_order_item_fact_d/price"

function tableContextResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    publish_version: 42,
    tables: [
      {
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
        fields: [
          { asset_id: DWS_FIELD_ID, table_asset_id: DWS_TABLE_ID, definition: { asset_type: "field", field_name: "valid_item_qty", field_type: "bigint", comment: "有效订单商品件数", enum_values: [], aliases: [] } },
        ],
        metrics: [
          {
            asset_id: METRIC_ID,
            name: "商品件数",
            related_by: ["source_table", "materialized_plan"],
            definition: metricDefinition(),
            plans_on_table: [
              {
                binding_id: "sb:olist:dws_olist_order_d:valid_item_qty",
                priority: 10,
                physical_table: DWS_TABLE_ID,
                physical_table_name: "olist_dws.dws_olist_order_d",
                physical_field: DWS_FIELD_ID,
                formula: "SUM(valid_item_qty)",
                fields: [DWS_FIELD_ID],
                formula_fields: [],
                time_field: { asset_id: "field:hive/olist_dws/dws_olist_order_d/order_purchase_date", column: "order_purchase_date", role: "transaction_time", grain: "day", required_filter: false },
                allowed_group_by: [],
                materialized_filters: [],
                query_applicable_filters: [],
                covered_predicate_ids: ["pred_is_valid_order"],
                fallback_table: DWD_TABLE_ID,
              },
            ],
          },
        ],
        cleaning_rules: [
          {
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
          },
        ],
        quality_rules: [
          { asset_id: "quality:price_range", name: "price 非负范围校验", rule_type: "range", field_id: DWD_FIELD_ID, column: "price", status: "active", definition: { min: 0 } },
        ],
        lineage: {
          upstream_tables: [{ asset_id: DWD_TABLE_ID, database: "olist_dwd", table_name: "dwd_olist_order_item_fact_d", layer: "dwd" }],
          downstream_tables: [],
          edges: [{ asset_id: "lineage:1", upstream_table_id: DWD_TABLE_ID, downstream_table_id: DWS_TABLE_ID, column_lineages: [] }],
        },
      },
      {
        asset_id: DWD_TABLE_ID,
        database: "olist_dwd",
        table_name: "dwd_olist_order_item_fact_d",
        qualified_name: "olist_dwd.dwd_olist_order_item_fact_d",
        layer: "dwd",
        comment: "订单商品明细事实表",
        fields: [
          { asset_id: DWD_FIELD_ID, table_asset_id: DWD_TABLE_ID, definition: { asset_type: "field", field_name: "price", field_type: "decimal", comment: "商品单价", enum_values: [], aliases: [] } },
        ],
        metrics: [],
        cleaning_rules: [],
        quality_rules: [],
        lineage: { upstream_tables: [], downstream_tables: [], edges: [] },
      },
    ],
    missing_table_ids: [],
    warnings: [],
    ...overrides,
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
  query_slots: QUERY_SLOTS,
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
    else if (raw instanceof FormData) {
      const file = raw.get("request")
      body = file && typeof (file as Blob).text === "function"
        ? JSON.parse(await (file as Blob).text())
        : { formData: true }
    }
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
  writeContext(LOCKED_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 77)
  writeContext(NO_DATASOURCE_ID)
  writeContext(NO_ENGINE_ID, { name: "dw_hive_prod", engineType: "" })
  for (const id of [ACP_ID, UNPINNED_ID, LOCKED_ID, NO_DATASOURCE_ID, NO_ENGINE_ID]) {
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
    expect(prompt).toContain("hits[].chain[].layer")
    expect(prompt).toContain("检索响应不返回 physical_plans")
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

  it("系统提示描述图谱约束检索/query_slots/校验工作流，且不写死具体业务或数据集术语", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    for (const term of [
      "退货率", "取消率", "毛利率", "库存周转", "ROI", "GMV",
      "payment_value", "freight_value", "customer_unique_id", "order_id", "olist",
      "canceled", "unavailable",
    ]) {
      expect(prompt, term).not.toContain(term)
    }
    expect(prompt).toContain("范围与状态过滤")
    expect(prompt).toContain("计数/聚合粒度")
    expect(prompt).toContain("主体身份")
    expect(prompt).toContain("度量口径")
    expect(prompt).toContain("时间与窗口")
    expect(prompt).toContain("data_resolve_metrics")
    expect(prompt).toContain("data_query_hints")
    expect(prompt).toContain("业务语义词典命中的规范业务词")
    expect(prompt).toContain("不包含指标名、清洗规则名、字段名/注释、表名等本体资产信息")
    expect(prompt).toContain("data_validate_sql")
    expect(prompt).toContain("data_run_sql")
    expect(prompt).toContain("/ontology/v2/ask-data/search")
    expect(prompt).toContain("/ontology/v2/ask-data/query-hints")
    expect(prompt).not.toContain("data_resolve_assets")
    expect(prompt).not.toContain("/ontology/v2/ask-data/term-assets")
    expect(prompt).toContain("1. **检索本体资源（data_resolve_metrics）**")
    expect(prompt).toContain("2. **按 decision 路由（硬性）**")
    expect(prompt).toContain("3. **读取完整表本体（data_table_context）**")
    expect(prompt).toContain("4. **生成 SQL 并校验（data_validate_sql）**")
    expect(prompt).toContain("5. **执行 SQL（data_run_sql）**")
    expect(prompt).toContain("/ontology/v2/ask-data/table-context")
    expect(prompt).not.toContain("1. **获取规范化词汇（data_query_hints）**")
    expect(prompt).toContain("data_table_context")
    expect(prompt).toContain("related_tables")
    expect(prompt).toContain("tableAssetIds 只能使用本轮 data_resolve_metrics 返回的 related_tables[].asset_id")
    expect(prompt).toContain("missing_table_ids")
    expect(prompt).toContain("quality_rules")
    expect(prompt).toContain("fields（全部字段定义）")
    expect(prompt).toContain("issues 与 suggestion/patch 修改 SQL")
    expect(prompt).toContain("由用户判断是否改口径")
    expect(prompt).toContain("/ontology/v2/sql/validate")
    expect(prompt).toContain("query_slots")
    expect(prompt).toContain("outcome.status=denied")
    expect(prompt).toContain("outcome.code=E_ASKDATA_NO_EXACT_METRIC")
    expect(prompt).toContain("E_ASKDATA_NO_EXACT_METRIC")
    expect(prompt).toContain("resolution.metric.status=AMBIGUOUS")
    expect(prompt).toContain("resolution.filters")
    expect(prompt).toContain("resolution.predicates")
    expect(prompt).toContain("asset_definitions")
    expect(prompt).toContain("不要生成 keywords")
    expect(prompt).toContain("请求体 {question, query_slots?, top_k?:10, publish_version?}")
    expect(prompt).toContain("不再传 query、keywords，query_slots 也不含 intent 字段")
    expect(prompt).toContain("原问题≤512字")
    expect(prompt).toContain("始终建议同时传 question")
    expect(prompt).toContain("不要把时间表达放 filters")
    expect(prompt).toContain("top_k 建议 10")
    expect(prompt).toContain("data_query_hints 仅在无法确定业务词典规范词时可选调用")
    expect(prompt).toContain("decision.mode=metric")
    expect(prompt).toContain("decision.mode=adhoc")
    expect(prompt).toContain("decision.mode=clarify")
    expect(prompt).toContain("METRIC_CONDITION_UNSUPPORTED")
    expect(prompt).toContain("AMBIGUOUS_METRIC")
    expect(prompt).toContain("suggested_rule_asset_ids")
    expect(prompt).toContain("按本体清洗规则/字段定义校验的自定义查询")
    expect(prompt).not.toContain("data_resolve_metrics(query, query_slots)")
    expect(prompt).not.toContain("intent=table_field_query")
    expect(prompt).toContain("每个业务限定词")
    expect(prompt).toContain("无论如何都执行")
    expect(prompt).toContain("不得假设事实表已预先过滤")
    expect(prompt).toContain("不得假设整表已按要求过滤")
    expect(prompt).toContain("UNRESOLVED")
    expect(prompt).toContain("最多 3 轮")
    expect(prompt).not.toContain("中文关键词不超过 4 个字")
    expect(prompt).not.toContain("sql_define")
    expect(prompt).not.toContain("/metrics/resolve")
    expect(prompt).not.toContain("data_prepare_query")
    expect(prompt).not.toContain("data_clarification")
  })
})

describe("data_resolve_metrics（/ontology/v2/ask-data/search + asset_definitions 证据）", () => {
  it("同时提交 question 与 query_slots（不传 query/keywords），消费 outcome/retrieval/resolution/keywords/asset_definitions 并保存检索结论", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      publishVersion: 42,
      datasource: "dw_hive_prod",
      outcome: { status: "ok" },
      retrieval: { mode: "graph+vector", lanes: { doc: { status: "ok" }, rule: { status: "ok" } } },
      keywords: { source: "slots" },
      round: 1,
      resolveAttempt: 1,
      remainingResolveAttempts: 2,
    })
    expect(result.data?.resolution).toMatchObject({
      applied: true,
      graph: { status: "HIT" },
      metric: { status: "RESOLVED", asset_id: METRIC_ID, tier: 1 },
      unresolved_terms: [],
    })
    expect(lastBodyFor("/ontology/v2/ask-data/search")).toEqual({
      question: QUESTION,
      query_slots: {
        schema_version: "v1",
        measure: {
          raw: "有效订单商品数",
          head: "商品数",
          object: "商品",
          grain: "订单商品行",
          unit: "件",
          aggregation: "count",
          canonical_name: "商品件数",
        },
        filters: ["有效订单", "2018上半年"],
        time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30", grain: "none" },
        dimensions: [],
        confidence: 0.95,
      },
      top_k: 10,
      publish_version: 42,
    })
    expect(lastBodyFor("/ontology/v2/ask-data/search")).not.toHaveProperty("query")
    expect(lastBodyFor("/ontology/v2/ask-data/search")).not.toHaveProperty("keywords")
    expect(lastBodyFor("/ontology/v2/ask-data/search").query_slots).not.toHaveProperty("intent")
    // 旧版后端未返回 decision：输出与状态均不伪造 decision，由兜底推导生成 metric instruction。
    expect(result.data).not.toHaveProperty("decision")
    expect(dataState(agentFor(ACP_ID)).resolution).not.toHaveProperty("decision")

    // 第 5 步输入：从指标/规则/字段定义与 asset_id/chain/物理计划中提取并去重的关联表
    expect(result.data?.related_tables).toEqual([
      { asset_id: DWS_TABLE_ID, database: "olist_dws", table_name: "dws_olist_order_d", layer: "dws" },
      { asset_id: "table:hive/olist_dim/dim_olist_product", database: "olist_dim", table_name: "dim_olist_product", layer: "dim" },
      { asset_id: DWD_TABLE_ID, database: "olist_dwd", table_name: "dwd_olist_order_item_fact_d", layer: "dwd" },
      { asset_id: "table:hive/olist_ods/olist_orders", database: "olist_ods", table_name: "olist_orders", layer: "ods" },
    ])
    expect(dataState(agentFor(ACP_ID)).resolution?.relatedTableIds).toEqual([
      DWS_TABLE_ID,
      "table:hive/olist_dim/dim_olist_product",
      DWD_TABLE_ID,
      "table:hive/olist_ods/olist_orders",
    ])

    const candidates = result.data?.candidate_metrics as Array<Record<string, unknown>>
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      asset_id: METRIC_ID,
      asset_version: 3,
      asset_type: "metric",
      name: "商品件数",
      source: "graph",
      role: "metric",
      score: { final: 1, basis: "graph_confidence", graph_confidence: 1 },
      evidence: {
        name: "商品件数",
        grain: "订单商品行",
        unit: "件",
        computation: { kind: "agg", fn: "count" },
        computation_basis: "COUNT(DISTINCT t.order_item_id)",
        source_table: "dws_olist_order_d",
        time_binding: { event_time_field: "table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date" },
        required_filters: { cleaning_code: "cln_status_valid", cleaning_version: "v4" },
        uses_cleaning: ["cleaning:hive/olist_ods/olist_orders/rs_olist/v4/cln_status_time_consistency"],
        sliceable_by: ["table:hive/olist_dim/dim_olist_product/product_category_en"],
        from_fields: ["table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_item_id"],
      },
    })
    expect((candidates[0].evidence as Record<string, unknown>).derived_from).toBeUndefined()
    expect(candidates[0].upstream_asset_ids).toContain("field:hive/olist_dws/dws_olist_order_d/valid_item_qty")
    expect((candidates[0].chain as unknown[]).length).toBe(3)
    expect(candidates[0]).not.toHaveProperty("physical_plans")

    const definitions = result.data?.asset_definitions as Record<string, Record<string, unknown>>
    expect(definitions[METRIC_ID]).toMatchObject({
      asset_type: "metric",
      name: "商品件数",
      source_table: "dws_olist_order_d",
      uses_cleaning: ["cleaning:hive/olist_ods/olist_orders/rs_olist/v4/cln_status_time_consistency"],
    })
    expect(definitions[CLEAN_ID]).toMatchObject({
      asset_type: "rule",
      sql: "CASE WHEN t.price < 0 THEN NULL ELSE t.price END",
    })
    const hits = result.data?.hits as Array<Record<string, unknown>>
    expect(hits[0]).toMatchObject({
      asset_id: METRIC_ID,
      source: "graph",
      role: "metric",
      score: { final: 1, basis: "graph_confidence", graph_confidence: 1 },
      anchors: [expect.objectContaining({ asset_id: METRIC_ID, source: "graph" })],
    })
    expect(calls.some(call => call.url.includes("/assets/published"))).toBe(false)
    expect(String(result.data?.instruction)).toContain("candidate_metrics")
    expect(String(result.data?.instruction)).toContain("每个业务限定词")
    expect(String(result.data?.instruction)).toContain("不得假设整表已满足")
    expect(String(result.data?.instruction)).toContain("resolution.predicates")
    expect(String(result.data?.instruction)).toContain("pred_is_valid_order")
    expect(String(result.data?.instruction)).toContain("CASE WHEN t.order_status")
  })

  it("asset_definitions 缺少命中条目时保留最小证据且不额外请求后端", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return { body: searchResponse({ asset_definitions: {} }) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect((result.data?.candidate_metrics as Array<Record<string, unknown>>)[0]).toMatchObject({
      asset_id: METRIC_ID,
      name: "商品件数",
      evidence: {},
    })
    expect(calls.some(call => call.url.includes("/assets/published"))).toBe(false)
  })

  it("检索响应不再返回 physical_plans：candidate_metrics 不透传，instruction 指向 table-context 的 plans_on_table", async () => {
    const secondMetric = "metric:olist_m05_valid_order_cnt"
    const plans = [{
      binding_id: "sb:olist:dws_olist_order_d:valid_order_cnt",
      priority: 1,
      physical_table: "table:hive/olist_dws/dws_olist_order_d",
      physical_table_name: "olist_dws.dws_olist_order_d",
      physical_field: "field:hive/olist_dws/dws_olist_order_d/valid_order_cnt",
      formula: "SUM(valid_order_cnt)",
      fields: [
        "field:hive/olist_dws/dws_olist_order_d/order_purchase_date",
        "field:hive/olist_dws/dws_olist_order_d/valid_order_cnt",
      ],
      formula_fields: ["field:hive/olist_dws/dws_olist_order_d/valid_order_cnt"],
      time_field: {
        asset_id: "field:hive/olist_dws/dws_olist_order_d/order_purchase_date",
        column: "order_purchase_date",
        role: "transaction_time",
        grain: "day",
        timezone: "UTC",
        alignment: "day",
        required_filter: true,
      },
      allowed_group_by: [{
        asset_id: "field:hive/olist_dws/dws_olist_order_d/customer_state",
        column: "customer_state",
        kind: "direct",
      }],
      materialized_filters: [{
        term: "有效订单",
        predicate_id: "pred_is_valid_order",
        rule_code: "cln_item_is_valid_order_derive",
        cleaning_version: "v1",
        predicate_expression: "is_valid_order = 1",
        field_embedding_expr: "valid_order_cnt",
        proof: "valid_order_cnt 已仅统计有效订单",
      }],
      query_applicable_filters: [{
        field_asset_id: "field:hive/olist_dws/dws_olist_order_d/customer_state",
        predicate_expression: "customer_state = 'SP'",
        required: false,
        note: "可下推维度过滤",
      }],
      covered_predicate_ids: ["pred_is_valid_order"],
      fallback_table: "table:hive/olist_dwd/dwd_olist_order_item_fact_d",
    }]
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            hits: [
              metricHit(),
              metricHit({
                asset_id: secondMetric,
                anchors: [{
                  asset_id: secondMetric,
                  asset_version: 3,
                  asset_type: "metric",
                  score: 1,
                  source: "graph",
                }],
              }),
            ],
            physical_plans: { [METRIC_ID]: plans },
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const candidates = result.data?.candidate_metrics as Array<Record<string, unknown>>
    expect(candidates).toHaveLength(2)
    expect(candidates[0]).not.toHaveProperty("physical_plans")
    expect(candidates[1]).not.toHaveProperty("physical_plans")
    const instruction = String(result.data?.instruction)
    expect(instruction).toContain("检索响应不返回 physical_plans")
    expect(instruction).toContain("plans_on_table")
    expect(instruction).toContain("covered_predicate_ids")
    expect(instruction).toContain("materialized_filters")
    expect(instruction).toContain("query_applicable_filters")
    expect(instruction).toContain("回退到原始 DWD 契约")
    expect(dataState(agentFor(ACP_ID)).resolution).not.toHaveProperty("physicalPlans")
  })

  it("indexing 与 UNRESOLVED 过滤词按新结构透传并生成 instruction", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            outcome: { status: "indexing", code: "E_ASKDATA_INDEXING" },
            retrieval: {
              lanes: {
                doc: { ms: 0, hits: 0, status: "indexing" },
                rule: { ms: 0, hits: 0, status: "indexing" },
              },
            },
            resolution: {
              applied: true,
              graph: { status: "NO_MATCH", ms: 0, candidates: 0 },
              metric: { status: "NO_EXACT", candidates: [] },
              dimensions: [],
              measure_fields: [],
              filters: [{ term: "有效订单", status: "UNRESOLVED" }],
              predicates: [],
              unresolved_terms: [],
            },
            hits: [],
            asset_definitions: {},
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect(result.data?.outcome).toMatchObject({ status: "indexing", code: "E_ASKDATA_INDEXING" })
    expect((result.data?.resolution as Record<string, unknown>).filters).toEqual([
      { term: "有效订单", status: "UNRESOLVED" },
    ])
    const instruction = String(result.data?.instruction)
    expect(instruction).toContain("E_ASKDATA_INDEXING")
    expect(instruction).toContain("不得生成或执行 SQL")
    expect(instruction).toContain("status=UNRESOLVED")
    expect(instruction).toContain("有效订单")
  })

  it("question 与 query_slots 均缺失/非法时本地拒绝且不发起请求，修正后可继续；仅传 question 也可检索", async () => {
    responder = () => ({ body: searchResponse() })
    const missingBoth = await host.call("data_resolve_metrics", {}, agentFor(ACP_ID)) as ToolCallResult
    expect(missingBoth.ok).toBe(false)
    expect(missingBoth.error?.code).toBe("E_ARGS")
    expect(missingBoth.error?.message).toContain("必须提供 question")

    const blankQuestion = await host.call("data_resolve_metrics", { question: "   " }, agentFor(ACP_ID)) as ToolCallResult
    expect(blankQuestion.ok).toBe(false)
    expect(blankQuestion.error?.code).toBe("E_ARGS")

    const tooLongQuestion = await host.call("data_resolve_metrics", { question: "问".repeat(513) }, agentFor(ACP_ID)) as ToolCallResult
    expect(tooLongQuestion.ok).toBe(false)
    expect(tooLongQuestion.error?.code).toBe("E_ARGS")
    expect(tooLongQuestion.error?.message).toContain("512")

    const badRange = await host.call("data_resolve_metrics", resolveArgs({
      query_slots: { ...QUERY_SLOTS, time: { start: "2018-07-01", end: "2018-01-01", grain: "none" } },
    }), agentFor(ACP_ID)) as ToolCallResult
    expect(badRange.ok).toBe(false)
    expect(badRange.error?.message).toContain("start")
    expect(calls).toHaveLength(0)

    // 仅传 question：省略 query_slots 发起检索。
    const questionOnly = await host.call("data_resolve_metrics", { question: `  ${QUESTION}  ` }, agentFor(ACP_ID)) as ToolCallResult
    expect(questionOnly.ok, JSON.stringify(questionOnly)).toBe(true)
    expect(lastBodyFor("/ontology/v2/ask-data/search")).toEqual({
      question: QUESTION,
      top_k: 10,
      publish_version: 42,
    })
    expect(lastBodyFor("/ontology/v2/ask-data/search")).not.toHaveProperty("query_slots")

    const retried = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(retried.ok).toBe(true)
    expect(calls.filter(call => call.url.includes("/ontology/v2/ask-data/search"))).toHaveLength(2)
  })

  it("top_k 支持 1–10（缺省 10），越界本地 E_ARGS 拒绝且不发起请求", async () => {
    responder = () => ({ body: searchResponse() })
    const ten = await host.call("data_resolve_metrics", resolveArgs({ top_k: 10 }), agentFor(ACP_ID)) as ToolCallResult
    expect(ten.ok, JSON.stringify(ten)).toBe(true)
    expect(lastBodyFor("/ontology/v2/ask-data/search").top_k).toBe(10)

    const defaulted = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(defaulted.ok).toBe(true)
    expect(lastBodyFor("/ontology/v2/ask-data/search").top_k).toBe(10)

    const before = calls.length
    for (const top_k of [0, 11, 1.5]) {
      const invalid = await host.call("data_resolve_metrics", resolveArgs({ top_k }), agentFor(ACP_ID)) as ToolCallResult
      expect(invalid.ok).toBe(false)
      expect(invalid.error?.code).toBe("E_ARGS")
      expect(invalid.error?.message).toContain("top_k")
    }
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("严格模式 denied（E_ASKDATA_NO_EXACT_METRIC）如实返回，不捏造候选", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            outcome: { status: "denied", code: "E_ASKDATA_NO_EXACT_METRIC", message: "measure=ROI" },
            retrieval: {
              lanes: {
                doc: { ms: 0, hits: 0, status: "skipped" },
                rule: { ms: 0, hits: 0, status: "skipped" },
              },
            },
            resolution: {
              applied: true,
              graph: { status: "NO_MATCH", ms: 8, candidates: 0 },
              metric: { status: "NO_EXACT", candidates: [] },
              dimensions: [],
              measure_fields: [],
              filters: [],
              predicates: [],
              unresolved_terms: [],
            },
            keywords: { effective: ["ROI", "营销渠道"], source: "slots" },
            warnings: [{
              code: "W_ASKDATA_NO_EXACT_METRIC",
              message: "无精确指标（Tier1/Tier2），严格模式拒绝: measure=ROI",
            }],
            hits: [],
            asset_definitions: {},
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs({
      query_slots: {
        schema_version: "v1",
        measure: { raw: "ROI", head: "ROI", object: "营销渠道", aggregation: "ratio" },
        filters: ["2018上半年"],
        dimensions: ["营销渠道"],
        confidence: 0.95,
      },
    }), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      outcome: { status: "denied", code: "E_ASKDATA_NO_EXACT_METRIC", message: "measure=ROI" },
      retrieval: { lanes: { doc: { status: "skipped" }, rule: { status: "skipped" } } },
    })
    expect((result.data?.retrieval as Record<string, unknown>).mode).toBeUndefined()
    expect(result.data?.resolution).toMatchObject({
      applied: true,
      metric: { status: "NO_EXACT", candidates: [] },
      filters: [],
      predicates: [],
      unresolved_terms: [],
    })
    expect(result.data?.warnings as Array<Record<string, unknown>>).toContainEqual(expect.objectContaining({
      code: "W_ASKDATA_NO_EXACT_METRIC",
    }))
    expect(result.data?.candidate_metrics).toEqual([])
    expect(result.data?.candidate_cleanings).toEqual([])
    expect(result.data?.hits).toEqual([])
    expect(String(result.data?.instruction)).toContain("E_ASKDATA_NO_EXACT_METRIC")
    expect(String(result.data?.instruction)).toContain("不得用")
    expect(calls.filter(call => call.url.includes("/assets/published"))).toHaveLength(0)
  })

  it("清洗规则主导时规则槽优先，不被补充召回的候选指标带偏", async () => {
    const semanticMetricHit = metricHit({
      source: "vector",
      role: "semantic",
      score: {
        final: 0.76,
        basis: "semantic_weighted",
        semantic: 0.76,
        vector: 0.76,
        ontology_boost: 0,
        measure_conflict_penalty: 0,
        keyword_boost: 0,
      },
      keyword: { coverage: 0, hit_count: 0, gated: false, used: ["有效订单商品数"] },
    })
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            hits: [cleanHit(), semanticMetricHit],
            retrieval: {
              mode: "graph+vector",
              lanes: {
                doc: { ms: 10, hits: 2, status: "ok" },
                rule: { ms: 9, hits: 1, status: "ok" },
              },
            },
            resolution: {
              applied: true,
              graph: { status: "HIT", ms: 9, candidates: 1 },
              rule: { asset_id: CLEAN_ID },
              dimensions: [],
              measure_fields: [],
              filters: [],
              predicates: [],
              unresolved_terms: [],
            },
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect(result.data?.candidate_metrics as unknown[]).toHaveLength(1)
    expect(result.data?.candidate_cleanings as unknown[]).toHaveLength(1)
    const cleanings = result.data?.candidate_cleanings as Array<Record<string, unknown>>
    expect(cleanings[0].evidence).toEqual({ sql: "CASE WHEN t.price < 0 THEN NULL ELSE t.price END" })
    const hits = result.data?.hits as Array<Record<string, unknown>>
    expect(hits[1]).toMatchObject({
      source: "vector",
      role: "semantic",
      score: { basis: "semantic_weighted", semantic: 0.76 },
      keyword: { hit_count: 0, used: ["有效订单商品数"] },
    })
    const instruction = String(result.data?.instruction)
    expect(instruction).toContain("清洗规则主导查询")
    expect(instruction).toContain("candidate_cleanings")
    expect(instruction).toContain("未匹配标准指标")
    expect(instruction).toContain("adhoc")
    expect(instruction).not.toContain("唯一明确匹配")
  })

  it("歧义与未识别术语透传 resolution 并在 instruction 要求澄清", async () => {
    const secondMetric = "metric:olist_m05_valid_order_cnt"
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            hits: [
              metricHit(),
              metricHit({
                asset_id: secondMetric,
                score: { final: 0.96, basis: "graph_confidence", graph_confidence: 0.96 },
                anchors: [{
                  asset_id: secondMetric,
                  asset_version: 3,
                  asset_type: "metric",
                  score: 0.96,
                  source: "graph",
                }],
                chain: [{
                  asset_id: secondMetric,
                  asset_type: "metric",
                  layer: "metric",
                  name: "有效订单量",
                  sql_expression: "COUNT(DISTINCT t.order_id)",
                }],
              }),
            ],
            resolution: {
              ...(searchResponse().resolution as Record<string, unknown>),
              metric: {
                status: "AMBIGUOUS",
                asset_id: METRIC_ID,
                tier: 1,
                candidates: [
                  { asset_id: METRIC_ID, tier: 1, score: 0.98, reason: "grain=订单商品行;unit=件" },
                  { asset_id: secondMetric, tier: 1, score: 0.96, reason: "grain=订单商品行;unit=件" },
                ],
              },
              unresolved_terms: ["未知词"],
            },
            warnings: [{ code: "W_ASKDATA_AMBIGUOUS_METRIC", message: "存在歧义指标" }],
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect(result.data?.resolution).toMatchObject({
      metric: {
        status: "AMBIGUOUS",
        candidates: [{ asset_id: METRIC_ID }, { asset_id: secondMetric }],
      },
      unresolved_terms: ["未知词"],
    })
    expect(result.data?.warnings as Array<Record<string, unknown>>).toContainEqual(expect.objectContaining({
      code: "W_ASKDATA_AMBIGUOUS_METRIC",
    }))
    expect(String(result.data?.instruction)).toContain("AMBIGUOUS")
    expect(String(result.data?.instruction)).toContain("请其选择")
    expect(String(result.data?.instruction)).toContain("未知词")
  })

  it("decision.mode=metric：解析并保存 decision，instruction 直接使用标准指标且不得改走 adhoc", async () => {
    const decision = {
      mode: "metric",
      reason_code: "EXACT_METRIC",
      reason: "问题与标准指标定义及维度/过滤/时间条件一致",
      metric_asset_id: METRIC_ID,
    }
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse({ decision }) }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data?.decision).toEqual(decision)
    expect(dataState(agentFor(ACP_ID)).resolution?.decision).toEqual(decision)
    const instruction = String(result.data?.instruction)
    expect(instruction).toContain("decision.mode=metric")
    expect(instruction).toContain("EXACT_METRIC")
    expect(instruction).toContain(METRIC_ID)
    expect(instruction).toContain("不得无故改走 adhoc")
    expect(instruction).toContain("每个业务限定词")
    expect(instruction).toContain("covered_predicate_ids")
  })

  it("decision.mode=adhoc：instruction 要求生成自定义指标 SQL；data_validate_sql 以 adhoc 模式无 id 校验", async () => {
    const decision = {
      mode: "adhoc",
      reason_code: "NO_EXACT_METRIC",
      reason: "未匹配标准指标定义，按返回的清洗规则/字段/表本体生成自定义指标 SQL",
      suggested_metric_asset_ids: [METRIC_ID],
      suggested_rule_asset_ids: [CLEAN_ID],
      suggested_field_asset_ids: [DWS_FIELD_ID],
    }
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            decision,
            hits: [cleanHit()],
            resolution: {
              applied: true,
              graph: { status: "HIT", ms: 9, candidates: 1 },
              rule: { asset_id: CLEAN_ID },
              dimensions: [],
              measure_fields: [],
              filters: [],
              predicates: [],
              unresolved_terms: [],
            },
          }),
        }
      }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
        return {
          body: validateResponse({
            validationMode: "adhoc",
            metricCompliant: false,
            validationScope: ["structure", "cleaning_rule"],
            targets: [{ statementIndex: 0, outputAlias: "item_qty", verdict: "PASS" }],
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
    expect(resolved.data?.decision).toEqual(decision)
    expect(dataState(agentFor(ACP_ID)).resolution?.decision).toEqual(decision)
    const instruction = String(resolved.data?.instruction)
    expect(instruction).toContain("decision.mode=adhoc")
    expect(instruction).toContain("NO_EXACT_METRIC")
    expect(instruction).toContain("未匹配标准指标")
    expect(instruction).toContain("suggested_rule_asset_ids")
    expect(instruction).toContain("adhoc 模式")

    const validated = await host.call("data_validate_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    const body = lastBodyFor("/ontology/v2/sql/validate")
    expect(body).toMatchObject({ options: { mode: "adhoc", strict: true, returnPatches: true } })
    expect(body).not.toHaveProperty("metricAssetIds")
    expect(body).not.toHaveProperty("cleaningAssetIds")
  })

  it("decision.mode=adhoc + METRIC_CONDITION_UNSUPPORTED：逐项列出未满足条件并提示 metric_asset_id 仅供参考", async () => {
    const decision = {
      mode: "adhoc",
      reason_code: "METRIC_CONDITION_UNSUPPORTED",
      metric_asset_id: METRIC_ID,
      unsupported_dimensions: ["客户州", "商品品类"],
      unresolved_filters: ["已送达"],
      time_grain_unsupported: true,
    }
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse({ decision }) }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data?.decision).toEqual(decision)
    const instruction = String(result.data?.instruction)
    expect(instruction).toContain("decision.mode=adhoc")
    expect(instruction).toContain("METRIC_CONDITION_UNSUPPORTED")
    expect(instruction).toContain("仅作为基础口径参考")
    expect(instruction).toContain("客户州")
    expect(instruction).toContain("商品品类")
    expect(instruction).toContain("已送达")
    expect(instruction).toContain("不支持的期望时间粒度")
  })

  it("decision.mode=clarify（AMBIGUOUS_METRIC）：展示候选请用户选择且不得生成 SQL", async () => {
    const secondMetric = "metric:olist_m05_valid_order_cnt"
    const decision = {
      mode: "clarify",
      reason_code: "AMBIGUOUS_METRIC",
      reason: "存在多个分数接近的指标定义，需用户确认口径后再查询",
      suggested_metric_asset_ids: [METRIC_ID, secondMetric],
    }
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            decision,
            hits: [metricHit(), metricHit({ asset_id: secondMetric })],
            resolution: {
              ...(searchResponse().resolution as Record<string, unknown>),
              metric: {
                status: "AMBIGUOUS",
                asset_id: METRIC_ID,
                tier: 1,
                candidates: [
                  { asset_id: METRIC_ID, tier: 1, score: 0.98, reason: "grain=订单商品行;unit=件" },
                  { asset_id: secondMetric, tier: 1, score: 0.96, reason: "grain=订单商品行;unit=件" },
                ],
              },
            },
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect(result.data?.decision).toEqual(decision)
    const instruction = String(result.data?.instruction)
    expect(instruction).toContain("decision.mode=clarify")
    expect(instruction).toContain("AMBIGUOUS_METRIC")
    expect(instruction).toContain(METRIC_ID)
    expect(instruction).toContain(secondMetric)
    expect(instruction).toContain("请其选择")
    expect(instruction).toContain("不得生成 SQL")
    expect(instruction).not.toContain("唯一明确匹配")
  })

  it("decision.mode=clarify（NO_ONTOLOGY_MATCH）：列出缺失术语并请用户补充，不得生成 SQL", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            decision: {
              mode: "clarify",
              reason_code: "NO_ONTOLOGY_MATCH",
              reason: "未检索到可用本体资源，请补充业务口径或调整问题描述",
              missing_terms: ["未知词", "自定义口径"],
            },
            hits: [],
            resolution: {
              applied: true,
              graph: { status: "NO_MATCH", ms: 1, candidates: 0 },
              metric: { status: "NO_EXACT", candidates: [] },
              dimensions: [],
              measure_fields: [],
              filters: [],
              predicates: [],
              unresolved_terms: ["未知词"],
            },
            asset_definitions: {},
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    const instruction = String(result.data?.instruction)
    expect(instruction).toContain("decision.mode=clarify")
    expect(instruction).toContain("NO_ONTOLOGY_MATCH")
    expect(instruction).toContain("未知词")
    expect(instruction).toContain("自定义口径")
    expect(instruction).toContain("不得生成 SQL")
    expect(instruction).toContain("请其补充")
  })

  it("旧版后端缺少 decision 时按 resolution/outcome 兜底推导：无候选→clarify，有候选无指标→adhoc", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            hits: [],
            resolution: {
              applied: true,
              graph: { status: "NO_MATCH", ms: 3, candidates: 0 },
              metric: { status: "NO_EXACT", candidates: [] },
              dimensions: [],
              measure_fields: [],
              filters: [],
              predicates: [],
              unresolved_terms: [],
            },
            asset_definitions: {},
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const clarify = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(clarify.ok).toBe(true)
    expect(clarify.data).not.toHaveProperty("decision")
    expect(String(clarify.data?.instruction)).toContain("decision.mode=clarify")
    expect(String(clarify.data?.instruction)).toContain("NO_ONTOLOGY_MATCH")

    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            hits: [cleanHit()],
            resolution: {
              applied: true,
              graph: { status: "HIT", ms: 9, candidates: 1 },
              metric: { status: "NO_EXACT", candidates: [] },
              rule: { asset_id: CLEAN_ID },
              dimensions: [],
              measure_fields: [],
              filters: [],
              predicates: [],
              unresolved_terms: [],
            },
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const adhoc = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(adhoc.ok).toBe(true)
    expect(adhoc.data).not.toHaveProperty("decision")
    expect(String(adhoc.data?.instruction)).toContain("decision.mode=adhoc")
    expect(String(adhoc.data?.instruction)).toContain("CLEANING_RULE_QUERY")
  })

  it("同一轮最多 3 次检索，第 4 次不再请求后端；进入下一轮后重置", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) return { body: failedValidateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await host.call("data_resolve_metrics", resolveArgs({
        query_slots: { ...QUERY_SLOTS, confidence: 0.9 },
      }), agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok).toBe(true)
      expect(result.data?.resolveAttempt).toBe(attempt)
    }
    const before = calls.length
    const blocked = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.code).toBe("E_METRIC_RESOLVE_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)

    // 校验失败后进入第 2 轮，检索次数重置。
    const failed = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(failed.ok).toBe(false)
    const nextRound = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(nextRound.ok).toBe(true)
    expect(nextRound.data).toMatchObject({ round: 2, resolveAttempt: 1, remainingResolveAttempts: 2 })
  })

  it("首次检索回显 publish_version 后钉版并用于后续请求", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            publish_version: 55,
            hits: [],
            resolution: {
              applied: true,
              graph: { status: "NO_MATCH", ms: 3, candidates: 0 },
              metric: { status: "NO_EXACT", candidates: [] },
              dimensions: [],
              measure_fields: [],
              filters: [],
              predicates: [],
              unresolved_terms: ["未识别词"],
            },
            keywords: { effective: ["未识别词"], source: "slots" },
            asset_definitions: {},
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const first = await host.call("data_resolve_metrics", resolveArgs(), agentFor(UNPINNED_ID)) as ToolCallResult
    expect(first.ok).toBe(true)
    expect(first.data).toMatchObject({ publishVersion: 55, remainingResolveAttempts: 2 })
    expect((first.data?.resolution as Record<string, unknown>).unresolved_terms).toEqual(["未识别词"])
    const firstCall = lastBodyFor("/ontology/v2/ask-data/search")
    expect(firstCall).not.toHaveProperty("publish_version")

    const second = await host.call("data_resolve_metrics", resolveArgs(), agentFor(UNPINNED_ID)) as ToolCallResult
    expect(second.ok).toBe(true)
    expect(lastBodyFor("/ontology/v2/ask-data/search").publish_version).toBe(55)
  })

  it("缺少数据源上下文时 fail closed，不发起请求", async () => {
    responder = () => ({ body: searchResponse() })
    const result = await host.call("data_resolve_metrics", resolveArgs(), agentFor(NO_DATASOURCE_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_ARGS")
    expect(result.error?.message).toContain("E_SQL_DATASOURCE")
    expect(calls).toHaveLength(0)
  })
})

describe("data_table_context（第 5 步：按关联表读取完整表本体）", () => {
  it("读取完整表本体（字段/指标与 plans_on_table/清洗规则/质检规则/血缘），新的检索会清空旧表本体快照", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/ontology/v2/ask-data/table-context")) return { body: tableContextResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)

    const context = await host.call("data_table_context", {
      tableAssetIds: [DWS_TABLE_ID, DWD_TABLE_ID, DWS_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(context.ok, JSON.stringify(context)).toBe(true)
    expect(lastBodyFor("/ontology/v2/ask-data/table-context")).toEqual({
      table_asset_ids: [DWS_TABLE_ID, DWD_TABLE_ID],
      publish_version: 42,
    })
    expect(context.data).toMatchObject({
      ok: true,
      stage: "table_context",
      publishVersion: 42,
      tableAssetIds: [DWS_TABLE_ID, DWD_TABLE_ID],
      round: 1,
      tableContextAttempt: 1,
      maxTableContextAttempts: 3,
      remainingTableContextAttempts: 2,
    })
    const tables = context.data?.tables as Array<Record<string, unknown>>
    expect(tables).toHaveLength(2)
    expect(tables[0]).toMatchObject({ asset_id: DWS_TABLE_ID, layer: "dws", qualified_name: "olist_dws.dws_olist_order_d" })
    expect((tables[0].metrics as Array<Record<string, unknown>>)[0]).toMatchObject({ asset_id: METRIC_ID })
    const plan = ((tables[0].metrics as Array<Record<string, unknown>>)[0].plans_on_table as Array<Record<string, unknown>>)[0]
    expect(plan).toMatchObject({
      formula: "SUM(valid_item_qty)",
      physical_table: DWS_TABLE_ID,
      covered_predicate_ids: ["pred_is_valid_order"],
      fallback_table: DWD_TABLE_ID,
    })
    expect((tables[0].cleaning_rules as Array<Record<string, unknown>>)[0]).toMatchObject({
      asset_id: CLEAN_ID,
      target_table_id: DWD_TABLE_ID,
      target_field_ids: [DWD_FIELD_ID],
    })
    expect((tables[0].quality_rules as Array<Record<string, unknown>>)[0]).toMatchObject({
      asset_id: "quality:price_range",
      column: "price",
    })
    expect((tables[0].lineage as Record<string, unknown>).upstream_tables).toEqual([
      { asset_id: DWD_TABLE_ID, database: "olist_dwd", table_name: "dwd_olist_order_item_fact_d", layer: "dwd" },
    ])
    expect(String(context.data?.nextAction)).toContain("decision 路由")
    expect(String(context.data?.nextAction)).toContain("quality_rules")
    expect(dataState(agentFor(ACP_ID)).tableContext?.tables).toHaveLength(2)
    expect(dataState(agentFor(ACP_ID)).tableContext?.tableAssetIds).toEqual([DWS_TABLE_ID, DWD_TABLE_ID])

    // 新的检索结果会清空旧表本体快照与调用计数（第 5 步须按新的 related_tables 重新读取）。
    const reResolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(reResolved.ok).toBe(true)
    expect(dataState(agentFor(ACP_ID)).tableContext).toBeUndefined()
    expect(dataState(agentFor(ACP_ID)).tableContextAttempts).toBe(0)
  })

  it("门禁与上限：必须先检索、表 ID 必须来自 related_tables、单轮最多 3 次", async () => {
    responder = () => {
      throw new Error("不应发起后端请求")
    }
    const noResolve = await host.call("data_table_context", { tableAssetIds: [DWS_TABLE_ID] }, agentFor(ACP_ID)) as ToolCallResult
    expect(noResolve.ok).toBe(false)
    expect(noResolve.error?.code).toBe("E_ARGS")
    expect(noResolve.error?.message).toContain("E_RESOLVE_REQUIRED")
    expect(calls).toHaveLength(0)

    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/ontology/v2/ask-data/table-context")) return { body: tableContextResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok).toBe(true)

    const empty = await host.call("data_table_context", { tableAssetIds: [] }, agentFor(ACP_ID)) as ToolCallResult
    expect(empty.ok).toBe(false)
    expect(empty.error?.code).toBe("E_ARGS")
    expect(empty.error?.message).toContain("不能为空")

    const before = calls.length
    const forged = await host.call("data_table_context", {
      tableAssetIds: ["table:hive/olist_ads/ads_not_returned"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(forged.ok).toBe(false)
    expect(forged.error?.code).toBe("E_ARGS")
    expect(forged.error?.message).toContain("E_TABLE_NOT_FROM_RESOLVE")
    expect(calls.slice(before)).toHaveLength(0)

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const ok = await host.call("data_table_context", { tableAssetIds: [DWS_TABLE_ID] }, agentFor(ACP_ID)) as ToolCallResult
      expect(ok.ok, JSON.stringify(ok)).toBe(true)
    }
    const beforeLimit = calls.length
    const over = await host.call("data_table_context", { tableAssetIds: [DWS_TABLE_ID] }, agentFor(ACP_ID)) as ToolCallResult
    expect(over.ok).toBe(false)
    expect(over.error?.code).toBe("E_TABLE_CONTEXT_LIMIT")
    expect(over.data).toMatchObject({ code: "E_TABLE_CONTEXT_LIMIT", attempts: 3, limit: 3 })
    expect(calls.slice(beforeLimit)).toHaveLength(0)
  })

  it("missing_table_ids 原样透传并在提示中禁止把缺失表当作可用表", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/ontology/v2/ask-data/table-context")) {
        return { body: tableContextResponse({ missing_table_ids: [DWD_TABLE_ID] }) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok).toBe(true)
    const context = await host.call("data_table_context", { tableAssetIds: [DWS_TABLE_ID, DWD_TABLE_ID] }, agentFor(ACP_ID)) as ToolCallResult
    expect(context.ok).toBe(true)
    expect(context.data?.missing_table_ids).toEqual([DWD_TABLE_ID])
    expect(String(context.data?.nextAction)).toContain("missing_table_ids")
    expect(String(context.data?.nextAction)).toContain("不得当作可用表")
    expect(dataState(agentFor(ACP_ID)).tableContext?.missingTableIds).toEqual([DWD_TABLE_ID])
  })
})

describe("data_validate_sql / data_run_sql（/ontology/v2/sql/validate + 执行）", () => {
  async function resolveOnce(agent = agentFor(ACP_ID), response = searchResponse()) {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: response }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agent) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
  }

  it("校验前必须先检索；资产必须来自本轮候选", async () => {
    responder = () => ({ body: validateResponse() })
    const noResolve = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(noResolve.ok).toBe(false)
    expect(noResolve.error?.message).toContain("E_RESOLVE_REQUIRED")
    expect(calls).toHaveLength(0)

    await resolveOnce()
    const before = calls.length
    const forged = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: ["metric:not-in-resolve"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(forged.ok).toBe(false)
    expect(forged.error?.message).toContain("E_ASSET_NOT_FROM_RESOLVE")
    expect(calls.slice(before)).toHaveLength(0)

    const mixed = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
      cleaningAssetIds: [CLEAN_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(mixed.ok).toBe(false)
    expect(mixed.error?.message).toContain("互斥")
  })

  it("校验通过后执行 SQL，请求固定发布版/上下文/strict=true 且解包 Result 信封", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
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
    expect(lastBodyFor("/ontology/v2/sql/validate")).toEqual({
      publishVersion: 42,
      metricAssetIds: [METRIC_ID],
      sql: PASS_SQL,
      context: { sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" },
      options: { mode: "metric", strict: true, returnPatches: true },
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

  it("校验响应透传 storage_binding / storage_bindings", async () => {
    await resolveOnce()
    const binding = {
      bindingId: "sb:olist:dws_olist_order_d:valid_order_cnt",
      source: "storage_binding",
      physicalTable: "table:hive/olist_dws/dws_olist_order_d",
      physicalField: "field:hive/olist_dws/dws_olist_order_d/valid_order_cnt",
      formula: "SUM(valid_order_cnt)",
      evidenceRefs: ["binding:sb:olist:dws_olist_order_d:valid_order_cnt"],
    }
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
        return { body: validateResponse({ storage_binding: binding, storage_bindings: [binding] }) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(validated.data?.storage_binding).toEqual(binding)
    expect(validated.data?.storage_bindings).toEqual([binding])
  })

  it("校验未通过时 storage_binding 同样透传", async () => {
    await resolveOnce()
    const binding = {
      bindingId: "sb:olist:dws_olist_order_d:valid_order_cnt",
      source: "storage_binding",
      physicalTable: "table:hive/olist_dws/dws_olist_order_d",
      formula: "SUM(valid_order_cnt)",
      evidenceRefs: [],
    }
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
        return { body: failedValidateResponse({ storage_binding: binding }) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const failed = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(failed.ok).toBe(false)
    expect(failed.data?.storage_binding).toEqual(binding)
    expect(failed.data).not.toHaveProperty("storage_bindings")
  })

  it("未校验或 SQL 修改后直接执行被拒绝；PASS_WITH_WARNINGS 可执行", async () => {
    responder = () => ({ body: executionResponse() })
    const unvalidated = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(unvalidated.ok).toBe(false)
    expect(unvalidated.error?.code).toBe("E_SQL_VALIDATION_REQUIRED")
    expect(calls.filter(call => call.url.includes("/development/execution/agent/sql"))).toHaveLength(0)

    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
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
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.data?.passed).toBe(true)
    expect((validated.data?.issues as unknown[]).length).toBe(1)

    // 修改 SQL 后旧校验结论失效。
    const changed = await host.call("data_run_sql", {
      sql: `${PASS_SQL} AND t.is_test = 0`,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(changed.ok).toBe(false)
    expect(changed.error?.code).toBe("E_SQL_VALIDATION_REQUIRED")

    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
    expect((ran.data?.validation as Record<string, unknown>).verdict).toBe("PASS_WITH_WARNINGS")
  })

  it("adhoc 模式使用全部 candidate_cleanings，通过后可执行", async () => {
    await resolveOnce(agentFor(ACP_ID), searchResponse({
      hits: [cleanHit()],
      resolution: {
        applied: true,
        graph: { status: "HIT", ms: 9, candidates: 1 },
        rule: { asset_id: CLEAN_ID },
        dimensions: [],
        measure_fields: [],
        filters: [],
        predicates: [],
        unresolved_terms: [],
      },
      keywords: { effective: ["负数", "清洗"], source: "slots" },
    }))
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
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
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      cleaningAssetIds: [CLEAN_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(lastBodyFor("/ontology/v2/sql/validate")).toMatchObject({
      cleaningAssetIds: [CLEAN_ID],
      options: { mode: "adhoc", strict: true, returnPatches: true },
    })
    expect(lastBodyFor("/ontology/v2/sql/validate")).not.toHaveProperty("metricAssetIds")
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
    expect((ran.data?.validation as Record<string, unknown>).verdict).toBe("PASS")
  })

  it("adhoc 校验允许引用 data_table_context.cleaning_rules 中的规则 asset_id（decision 无 candidate_cleanings 时）", async () => {
    responder = (url) => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            decision: { mode: "adhoc", reason_code: "NO_EXACT_METRIC" },
            hits: [metricHit()],
          }),
        }
      }
      if (url.pathname.endsWith("/ontology/v2/ask-data/table-context")) return { body: tableContextResponse() }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
        return {
          body: validateResponse({
            validationMode: "adhoc",
            metricCompliant: false,
            validationScope: ["structure", "cleaning_rule"],
            targets: [],
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
    expect(resolved.data?.candidate_cleanings).toEqual([])

    // 未读取表本体前，表级 cleaning_rules 的 asset_id 不在白名单内。
    const beforeContext = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      cleaningAssetIds: [CLEAN_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(beforeContext.ok).toBe(false)
    expect(beforeContext.error?.message).toContain("E_ASSET_NOT_FROM_RESOLVE")

    const context = await host.call("data_table_context", {
      tableAssetIds: [DWS_TABLE_ID, DWD_TABLE_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(context.ok, JSON.stringify(context)).toBe(true)

    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      cleaningAssetIds: [CLEAN_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    const body = lastBodyFor("/ontology/v2/sql/validate")
    expect(body).toMatchObject({
      cleaningAssetIds: [CLEAN_ID],
      options: { mode: "adhoc", strict: true, returnPatches: true },
    })
    expect(body).not.toHaveProperty("metricAssetIds")
  })

  it("metric 校验允许 decision.suggested_metric_asset_ids 中的指标 asset_id", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return {
          body: searchResponse({
            decision: { mode: "metric", reason_code: "EXACT_METRIC", metric_asset_id: METRIC_ID, suggested_metric_asset_ids: [METRIC_ID] },
            hits: [],
          }),
        }
      }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) return { body: validateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
    expect(resolved.data?.candidate_metrics).toEqual([])
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(lastBodyFor("/ontology/v2/sql/validate")).toMatchObject({
      metricAssetIds: [METRIC_ID],
      options: { mode: "metric", strict: true, returnPatches: true },
    })
  })

  it("校验未通过返回 issues 与修复提示；保留本轮候选/表本体，可按 patch 修正 SQL 重新校验，最多 3 轮后熔断", async () => {
    responder = (url) => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse() }
      if (url.pathname.endsWith("/ontology/v2/ask-data/table-context")) return { body: tableContextResponse() }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) return { body: failedValidateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok).toBe(true)
    const context = await host.call("data_table_context", { tableAssetIds: [DWS_TABLE_ID, DWD_TABLE_ID] }, agentFor(ACP_ID)) as ToolCallResult
    expect(context.ok, JSON.stringify(context)).toBe(true)

    const firstFail = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(firstFail.ok).toBe(false)
    expect(firstFail.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(firstFail.data).toMatchObject({
      ok: false,
      stage: "validate",
      passed: false,
      verdict: "REVISE",
      round: 1,
      nextRound: 2,
      maxRounds: 3,
      repair: { attempts: 1, limit: 3 },
    })
    const issue = (firstFail.data?.issues as Array<Record<string, unknown>>)[0]
    expect(issue).toMatchObject({
      code: "CL_TRANSFORM_MISSING",
      severity: "error",
      blocking: true,
      suggestion: {
        type: "PATCH",
        patch: { start: 0, end: 3, replacement: "CASE" },
        explanation: "补全金额非法值清洗",
      },
    })
    expect(String(firstFail.data?.nextAction)).toContain("issues 与 suggestion/patch 修正 SQL")
    expect(String(firstFail.data?.nextAction)).toContain("data_resolve_metrics")
    expect(firstFail.data?.repairExhausted).toBeUndefined()
    // 校验失败保留本轮候选资产与表本体快照：可直接按提示修正 SQL 后重新校验，无需重新检索。
    expect(dataState(agentFor(ACP_ID)).resolution?.relatedTableIds).toEqual([
      DWS_TABLE_ID,
      "table:hive/olist_dim/dim_olist_product",
      DWD_TABLE_ID,
      "table:hive/olist_ods/olist_orders",
    ])
    expect(dataState(agentFor(ACP_ID)).tableContext?.tables).toHaveLength(2)
    expect(dataState(agentFor(ACP_ID)).validation).toBeUndefined()

    const secondFail = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(secondFail.ok).toBe(false)
    expect(secondFail.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(secondFail.data?.round).toBe(2)

    const thirdFail = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(thirdFail.ok).toBe(false)
    expect(thirdFail.error?.code).toBe("E_REPAIR_LIMIT")
    expect(thirdFail.data?.repairExhausted).toBe(true)
    expect(thirdFail.data?.round).toBe(3)

    const before = calls.length
    const blockedResolve = await host.call("data_resolve_metrics", resolveArgs(), agentFor(ACP_ID)) as ToolCallResult
    expect(blockedResolve.ok).toBe(false)
    expect(blockedResolve.error?.code).toBe("E_REPAIR_LIMIT")
    const blockedValidate = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(blockedValidate.ok).toBe(false)
    expect(blockedValidate.error?.code).toBe("E_REPAIR_LIMIT")
    const blockedRun = await host.call("data_run_sql", { sql: METRIC_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(blockedRun.ok).toBe(false)
    expect(blockedRun.error?.code).toBe("E_REPAIR_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("受控 HTTP 错误（{code,message,details}）返回结构化诊断并触发重新检索", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
        return { status: 404, body: { code: "ASSET_NOT_FOUND", message: "metric asset 不存在" } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(result.data).toMatchObject({
      passed: false,
      backendCode: "ASSET_NOT_FOUND",
      round: 1,
      nextRound: 2,
    })
    expect(String(result.data?.nextAction)).toContain("data_resolve_metrics")
  })

  it("会话锁定发布版优先，后续检索与校验沿用锁定版本", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchResponse({ publish_version: 99 }) }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
        return { body: validateResponse({ publishVersion: 77 }) }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agentFor(LOCKED_ID)) as ToolCallResult
    expect(resolved.ok).toBe(true)
    expect(resolved.data?.publishVersion).toBe(77)
    expect(lastBodyFor("/ontology/v2/ask-data/search").publish_version).toBe(77)
    expect(calls.some(call => call.url.includes("/assets/published"))).toBe(false)

    const validated = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(LOCKED_ID)) as ToolCallResult
    expect(validated.ok).toBe(true)
    expect(lastBodyFor("/ontology/v2/sql/validate").publishVersion).toBe(77)
  })

  it("数据源取会话上下文，args 中的 datasource 等伪字段不会进入请求", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/agent/sql")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
      datasource: "spoofed",
      context: { sessionId: "spoofed", datasource: "spoofed" },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok).toBe(true)
    const body = lastBodyFor("/ontology/v2/sql/validate")
    expect(body.context).toEqual({ sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" })
    expect(body.options).toMatchObject({ strict: true })
    const ran = await host.call("data_run_sql", { sql: PASS_SQL, datasource: "spoofed", engineType: "spoofed" }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
    expect(lastBodyFor("/development/execution/agent/sql")).toEqual({
      sql: PASS_SQL,
      datasource: "dw_hive_prod",
    })
  })

  it("引擎类型缺失时 fail closed，不猜执行引擎", async () => {
    responder = () => {
      throw new Error("不应发起后端请求")
    }
    const missing = await host.call("data_resolve_metrics", resolveArgs(), agentFor(NO_ENGINE_ID)) as ToolCallResult
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe("E_ARGS")
    expect(missing.error?.message).toContain("E_SESSION_CONTEXT_INVALID")
    expect(calls).toHaveLength(0)
  })
})
