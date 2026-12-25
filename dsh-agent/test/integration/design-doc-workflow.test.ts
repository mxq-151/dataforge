import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import nodeHttp from "node:http"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-semspec-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocs } from "../../src/plugins/df-docs-mode"
import { emptyDesignDocModel, loadVerifiedDesignDocModel, normalizeDesignDocModel, sha256Text, writeDesignDocModel } from "../../src/core/design-doc-model/store"
import { projectDesignDocModel } from "@dataforge/contracts"
import { designDocRecordGateIssues } from "../../src/core/design-doc-model/record-gate"
import { isReceiptCurrent, ruleImplementationSql, ruleSqlForItem, sqlRuleContentHash } from "../../src/core/design-doc-model/sql-rule-validation"
import type { DesignDocItem } from "@dataforge/contracts"

let root: string
let host: TestHost
let parseServer: nodeHttp.Server | null = null
let parsePort = 0
let parseRequests: Array<Record<string, unknown>>
let parseResponder: (body: Record<string, unknown>, request: Record<string, unknown>) => Record<string, unknown>
const agent = { name: "docs-agent" }
const canonicalFieldsResponse = {
  version: "v2",
  dimensions: {
    区域: ["region_code", "customer_state", "customer_city"],
    商品品类: ["product_category_en"],
  },
}
const readyCandidate = (code: string, entityType: string) => ({
  entityType, code, name: code, status: "READY", confidence: "EXPLICIT",
  requiredInputs: [], warnings: [], defaulted: [], payload: { code }, relations: {}, evidence: {},
})

beforeAll(async () => {
  process.env.DF_SQL_RULE_RECEIPT_SECRET = "test-only-receipt-secret-not-for-production"
  process.env.DF_SQL_RULE_RECEIPT_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "df-receipt-state-"))
  parseRequests = []
  parseResponder = body => ({
    parserVersion: "sql-semspec-v1",
    catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
    items: [readyCandidate(String(body.code ?? "unknown"), String(body.entityType ?? "Metric"))],
    unmapped: [], diagnostics: [], stats: {},
  })
  parseServer = nodeHttp.createServer((req, res) => {
    if (req.url === "/api/semspec/ask-data/canonical-fields" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(canonicalFieldsResponse))
      return
    }
    if (req.url !== "/api/semspec/sql/parse" || req.method !== "POST") {
      res.writeHead(404).end(JSON.stringify({ code: 404, message: "not found" }))
      return
    }
    let raw = ""
    req.on("data", chunk => { raw += chunk })
    req.on("end", () => {
      const request = JSON.parse(raw || "{}") as Record<string, unknown>
      parseRequests.push(request)
      const sql = String(request.sql ?? "")
      const code = sql.match(/@(?:metric|cleaning|quality):?\s*([A-Za-z0-9_.-]+)/i)?.[1] ?? "unknown"
      const entityType = /@quality/i.test(sql) ? "QualityRule" : /@cleaning|@rule/i.test(sql) ? "CleaningRule" : "Metric"
      const response = parseResponder({ code, entityType }, request)
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ code: 200, message: "ok", data: response }))
    })
  })
  await new Promise<void>(resolve => parseServer!.listen(0, "127.0.0.1", resolve))
  parsePort = (parseServer.address() as { port: number }).port
})

afterAll(async () => {
  if (!parseServer) return
  await new Promise<void>((resolve, reject) => parseServer!.close(error => error ? reject(error) : resolve()))
  parseServer = null
})

const metric: DesignDocItem = {
  code: "olist_m01_gmv",
  proposedId: "metric:olist_m01_gmv",
  name: "交易总额",
  fields: {
    name: "交易总额",
    definition: "平台成交金额与运费之和，按订单商品行汇总，单位元，保留 2 位小数",
    domain: "交易",
    grain: "订单商品行",
    metricGrain: "订单商品行",
    sourceTable: "olist_ods.olist_orders",
    targetTable: "olist_ads.ads_olist_order_report_d",
    aliases: '["GMV","交易额"]',
    unit: "元",
    additivity: "additive",
    direction: "higher_better",
    rounding: "2",
    owner: "数据组",
    refresh: "daily",
    caliberVersion: "v1",
    remark: "交易总额指标备注",
  },
}
const cleaning: DesignDocItem = {
  code: "cln_order_is_valid_derive",
  name: "有效订单标记派生",
  proposedId: "cleaning:v4/cln_order_is_valid_derive",
  fields: {
    name: "有效订单标记派生",
    meaning: "已取消与不可售订单标记为 0，其余为 1",
    action: "derive-field",
    cleaningVersion: "v4",
    executionOrder: "1",
    targetTable: "olist_dwd.dwd_olist_order_fact_d",
    targetFields: "is_valid_order",
    targetLevel: "field",
    params: '{"strategy":"flag"}',
    exception: "派生异常置空",
    owner: "数据组",
    remark: "有效订单标记",
  },
}
const quality: DesignDocItem = {
  code: "q01_order_pk_unique",
  name: "订单标识非空且唯一",
  proposedId: "quality:q01_order_pk_unique",
  fields: {
    name: "订单标识非空且唯一",
    meaning: "订单事实表 order_id 唯一",
    type: "PRIMARY_KEY_UNIQUE",
    params: '{"keyColumns":["order_id"]}',
    acceptance: "abnormal_cnt <= 0",
    severity: "P0",
    handling: "reject",
    trigger: "periodic",
    owner: "数据组",
    remark: "订单主键唯一",
  },
}

beforeEach(async () => {
  if (!parseServer) {
    parseServer = nodeHttp.createServer((req, res) => {
      if (req.url === "/api/semspec/ask-data/canonical-fields" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify(canonicalFieldsResponse))
        return
      }
      let raw = ""
      req.on("data", chunk => { raw += chunk })
      req.on("end", () => {
        const request = JSON.parse(raw || "{}") as Record<string, unknown>
        parseRequests.push(request)
        const sql = String(request.sql ?? "")
        const code = sql.match(/@(?:metric|cleaning|quality):?\s*([A-Za-z0-9_.-]+)/i)?.[1] ?? "unknown"
        const entityType = /@quality/i.test(sql) ? "QualityRule" : /@cleaning|@rule/i.test(sql) ? "CleaningRule" : "Metric"
        const response = parseResponder({ code, entityType }, request)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ code: 200, message: "ok", data: response }))
      })
    })
    await new Promise<void>(resolve => parseServer!.listen(parsePort, "127.0.0.1", resolve))
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-req-model-workflow-"))
  host = createHost()
  const workspaceConfig = { apiHost: `http://127.0.0.1:${parsePort}`, workspaceRoot: root }
  applyVds(host, workspaceConfig)
  applyGateway(host, workspaceConfig)
  applyCompiler(host, workspaceConfig)
  applyDocs(host, workspaceConfig)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  parseRequests.length = 0
  parseResponder = body => ({
    parserVersion: "sql-semspec-v1",
    catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
    items: [readyCandidate(String(body.code ?? "unknown"), String(body.entityType ?? "Metric"))],
    unmapped: [], diagnostics: [], stats: {},
  })
})

async function scaffold(): Promise<string> {
  const result = await host.call("docs_scaffold", { kind: "design", domain: "ORDER" }, agent) as { ok: boolean; data: { artifact: string } }
  expect(result.ok).toBe(true)
  return result.data.artifact
}

describe("docs 新协议 design-doc 闭环", () => {
  it("scaffold + upsert 新协议条目：文档先本地落盘，不依赖后端 /sql/parse", async () => {
    const docPath = await scaffold()
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
        { collection: "acceptanceItems", items: [{ code: "A1", name: "核对 GMV", proposedId: "acceptance:olist/A1", fields: { criteria: "与财务日报一致" } }] },
        { collection: "deliveryObjects", items: [{ code: "D1", name: "GMV SQL", proposedId: "delivery:olist/D1", fields: { grain: "订单", path: "sql/hive/dws/dws_order_gmv.sql" } }] },
      ],
      openQuestions: [],
    }, agent) as { ok: boolean; data?: { ok: boolean } }
    expect(upserted).toMatchObject({ ok: true })
    expect(upserted.data?.ok, JSON.stringify(upserted)).toBe(true)
    expect(parseRequests, "本地写作不调用后端 /semspec/sql/parse").toHaveLength(0)

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]?.extra?.sqlRuleValidation).toBeUndefined()
    expect(verified.model?.indicators[0]?.fields.definition).toBe("平台成交金额与运费之和，按订单商品行汇总，单位元，保留 2 位小数")
    expect(designDocRecordGateIssues(verified.model!)).toEqual([])

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("| 指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 单位 | 统计粒度 | 来源表 | 目标表 | 可加性 | 指标方向 | 舍入精度 | 可下钻维度 | 下钻路径 | 负责人 | 备注 |")
    expect(text).toContain("| 规则编码 | 规则名称 | 业务含义 | 异常处理说明 | 负责人 | 备注 |")
    expect(text).toContain("| 规则编码 | 规则名称 | 业务含义 | 严重级别 | 处置动作 | 触发方式 | 验收标准 | metricRef | 负责人 | 备注 |")
    expect(text).not.toContain("物化表达式")
    expect(text).not.toContain("实现表达式")
    expect(text).not.toContain("逻辑表达式")
    expect(text).toContain("| olist_m01_gmv | 交易总额 | GMV、交易额 | 交易 | 平台成交金额与运费之和，按订单商品行汇总，单位元，保留 2 位小数 | 元 | 订单商品行 | olist_ods.olist_orders | olist_ads.ads_olist_order_report_d | additive | higher_better | 2 |  |  | 数据组 | 交易总额指标备注 |")
  })

  it("design 轮写入分层/物理表/值域/下钻/字段层级/字段别名并按新协议投影", async () => {
    const docPath = await scaffold()
    const drilled: DesignDocItem = {
      ...metric,
      fields: { ...metric.fields, drill: "客户州" },
    }
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [drilled] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "olist_m01_gmv" } }] },
      ],
    }, agent)

    const stateField = "table:hive/olist_dim/dim_olist_customer/customer_state"
    const cityField = "table:hive/olist_dim/dim_olist_customer/customer_city"
    parseRequests.length = 0
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dws" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", engine: "hive", materializes: ["olist_m01_gmv"], sources: ["olist_ods.olist_orders"] },
        { deliveryCode: "DLV_ORDER", layer: "ads", database: "olist_ads", table: "ads_olist_order_report_d", engine: "hive", materializes: ["olist_m01_gmv"], sources: ["olist_dwd.dwd_olist_order_detail_d"] },
        { deliveryCode: "DLV_ORDER", layer: "dim", database: "olist_dim", table: "dim_olist_customer", engine: "hive", materializes: [], sources: ["olist_ods.olist_customers"] },
      ],
      cleaningMappings: [{
        ruleCode: "cln_order_is_valid_derive", targetLayer: "dwd", targetTable: "dwd_olist_order_detail_d",
        targetFields: "is_valid_order", targetLevel: "field", sourceTable: "olist_ods.olist_orders",
      }],
      qualityMappings: [{
        ruleCode: "q01_order_pk_unique", targetTable: "dwd_olist_order_detail_d", targetField: "order_id",
        ruleType: "PRIMARY_KEY_UNIQUE", severity: "P0", handling: "reject", trigger: "periodic",
        acceptance: "abnormal_cnt <= 0", params: '{"keyColumns":["order_id"]}',
      }],
      valueDomains: [{
        name: "order_status",
        label: "订单状态",
        valueType: "string",
        source: "内嵌枚举",
        values: [{ code: "INIT", label: "待支付", aliases: ["未支付"], ordinal: 10 }, { code: "PAID", label: "已支付", ordinal: 20 }],
        usedBy: [stateField],
        remark: "订单状态码表",
      }],
      metricDrills: [{ metricCode: "olist_m01_gmv", sliceableBy: [stateField, cityField] }],
      fieldHierarchies: [{ child: cityField, parent: stateField, remark: "城市归属州" }],
      fieldAliases: [{ field: stateField, aliases: ["客户州", "收货州"], remark: "地域维度" }],
    }, agent) as { data: { ok: boolean; warnings?: string[]; preflight?: { ok: boolean }; design: Record<string, unknown> }; ok: boolean }
    expect(designed.data.ok, JSON.stringify(designed)).toBe(true)

    const metricParse = parseRequests.find(body => String(body.sql ?? "").includes("@metric: olist_m01_gmv"))
    expect(metricParse, "本地设计轮不调用后端 /semspec/sql/parse").toBeUndefined()

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("### 2.1 数仓分层")
    expect(text).toContain("### 2.5 值域定义")
    expect(text).toContain("### 2.6 字段层级")
    expect(text).toContain("### 2.7 字段别名")
    const metricRow = text.split("\n").find(line => line.startsWith("| olist_m01_gmv |"))!
    expect(metricRow).toContain("olist_dim.dim_olist_customer.customer_state、olist_dim.dim_olist_customer.customer_city")
    expect(text).toContain("| olist_dim.dim_olist_customer.customer_city | olist_dim.dim_olist_customer.customer_state | 城市归属州 |")
    expect(text).toContain("| olist_dim.dim_olist_customer.customer_state | 客户州、收货州 | 地域维度 |")
    expect(text).toContain("| cln_order_is_valid_derive | 有效订单标记派生 | 已取消与不可售订单标记为 0，其余为 1 | 派生异常置空 | 数据组 | 有效订单标记 |")
    expect(text).toContain("| q01_order_pk_unique | 订单标识非空且唯一 | 订单事实表 order_id 唯一 | P0 | reject | periodic | abnormal_cnt <= 0 |  | 数据组 | 订单主键唯一 |")

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.metricDrills?.[0]?.sliceableBy).toEqual([stateField, cityField])
  })

  it("1.4 声明分析维度但 2.2 缺可下钻白名单时 finalize 阻断；补齐后通过", async () => {
    const docPath = await scaffold()
    const drilled: DesignDocItem = { ...metric, fields: { ...metric.fields, drill: "客户州" } }
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [drilled] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单", materializes: "olist_m01_gmv" } }] },
      ],
    }, agent)
    await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: ["olist_m01_gmv"] },
        { deliveryCode: "DLV_ORDER", layer: "ads", database: "olist_ads", table: "ads_olist_order_report_d", materializes: ["olist_m01_gmv"] },
      ],
      metricDrills: [],
    }, agent)
    const finalized = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as {
      data: { ok: boolean; code?: string; issues?: Array<{ code: string }> }
    }
    expect(finalized.data.ok).toBe(false)
    expect(finalized.data.code).toBe("E_PREFLIGHT_FAILED")
    expect((finalized.data.issues ?? []).map(issue => issue.code)).toContain("metric-drill-missing")

    const fixed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: ["olist_m01_gmv"] },
        { deliveryCode: "DLV_ORDER", layer: "ads", database: "olist_ads", table: "ads_olist_order_report_d", materializes: ["olist_m01_gmv"] },
      ],
      metricDrills: [{ metricCode: "olist_m01_gmv", sliceableBy: ["olist_dim.dim_olist_customer.customer_state"] }],
    }, agent) as { data: { ok: boolean; preflightPassed?: boolean } }
    expect(fixed.data.ok).toBe(true)
    expect(fixed.data.preflightPassed).toBe(true)
    const finalize2 = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: { ok: boolean; passed?: boolean } }
    expect(finalize2.data.ok).toBe(true)
    expect(finalize2.data.passed).toBe(true)
  })

  it("逻辑契约变化不升版被阻断；升版后放行并提示清洗元数据变更", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
      ],
    }, agent)

    const noBump = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, definition: "平台成交金额与运费之和（不含取消订单）" } }],
    }, agent) as { data: { ok: boolean; issues?: Array<{ code: string }> } }
    expect(noBump.data.ok).toBe(false)
    expect((noBump.data.issues ?? []).map(issue => issue.code)).toContain("E_VERSION_NOT_BUMPED")

    const bumped = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, definition: "平台成交金额与运费之和（不含取消订单）", caliberVersion: "v2" } }],
    }, agent) as { data: { ok: boolean } }
    expect(bumped.data.ok).toBe(true)

    const changedCleaning = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "cleaningRules",
      items: [{ ...cleaning, fields: { ...cleaning.fields, params: '{"strategy":"flag2"}', cleaningVersion: "v5", predecessorCleaning: "v4" } }],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(changedCleaning.data.ok).toBe(true)
    expect((changedCleaning.data.warnings ?? []).join()).toContain("清洗规则 cln_order_is_valid_derive 的元数据已变更")
  })

  it("文档先落盘：后端 /semspec/sql/parse 返回错误或不可用时不阻断本地 upsert/validate/finalize", async () => {
    const docPath = await scaffold()
    parseResponder = () => ({
      parserVersion: "sql-semspec-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [{ ...readyCandidate("olist_m01_gmv", "Metric"), status: "NEEDS_INPUT", requiredInputs: [{ path: "additivity", reason: "additivity 必填" }] }],
      unmapped: [], diagnostics: [{ code: "SQL_PARSE_ERROR", severity: "error", message: "模拟解析失败" }], stats: {},
    })
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [{ ...metric, fields: { ...metric.fields, sourceTable: "olist_dwd.dwd_order_item_fact_d", targetTable: "olist_dws.dws_olist_customer_order_agg_d" } }] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
      ],
    }, agent) as { data: { ok: boolean } }
    expect(upserted.data.ok).toBe(true)
    expect(parseRequests, "本地写作不调用后端 /semspec/sql/parse").toHaveLength(0)
    await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "dws" }],
      tableMappings: [{ layer: "dws", database: "olist_dws", table: "dws_olist_customer_order_agg_d", engine: "hive", materializes: ["olist_m01_gmv"], sources: ["olist_dwd.dwd_order_item_fact_d"] }],
      metricDrills: [{ metricCode: "olist_m01_gmv", sliceableBy: ["olist_dim.dim_olist_customer.customer_state"] }],
    }, agent)
    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as { data: { ok: boolean; passed?: boolean } }
    expect(validated.data.ok).toBe(true)
    const finalized = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: { ok: boolean; passed?: boolean } }
    expect(finalized.data.ok).toBe(true)
    expect(finalized.data.passed).toBe(true)
    expect(parseRequests).toHaveLength(0)
  })

  it("removed 条目保留墓碑；条目顶层业务字段归一化到 fields", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const removed = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, changeStatus: "removed" }],
    }, agent)
    expect(removed).toMatchObject({ ok: true })
    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.model?.indicators[0]).toMatchObject({ code: metric.code, changeStatus: "removed" })
    expect(fs.readFileSync(path.join(root, docPath), "utf8")).not.toContain(`| ${metric.code} |`)

    const topLevel = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{
        collection: "qualityRules",
        items: [{
          code: "Q_TOP_LEVEL", name: "非空校验", proposedId: "quality:q_top_level",
          ruleType: "NOT_NULL", target: "olist_orders.order_id", severity: "P0",
          handling: "reject", trigger: "on-load", params: '{"column":"order_id"}',
        }],
      }],
    }, agent)
    expect(topLevel).toMatchObject({ ok: true, data: { ok: true } })
    const after = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(after.model?.qualityRules.find(item => item.code === "Q_TOP_LEVEL")?.fields.type).toBe("NOT_NULL")
  })

  it("validate/finalize 返回摘要，不回传整份 model/document（控制 token 体积）", async () => {
    const docPath = await scaffold()
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
      ],
    }, agent) as { data?: { ok: boolean } }
    expect(upserted.data?.ok).toBe(true)

    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data?: { ok: boolean; model?: unknown; document?: unknown; counts?: Record<string, number>; preflight?: unknown }
    }
    expect(validated.data?.ok).toBe(true)
    expect(validated.data?.model).toBeUndefined()
    expect(validated.data?.document).toBeUndefined()
    expect(validated.data?.counts).toMatchObject({ indicators: 1, cleaningRules: 1, qualityRules: 1 })
    expect(validated.data?.preflight).toBeDefined()
    expect(JSON.stringify(validated).length).toBeLessThan(20000)
  })

  it("旧 9 章文档在设计轮自动升级为单文档两部分", async () => {
    const docPath = "docs/LEGACY9/LEGACY9_数仓设计.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const base = [
      "## 1. 文档信息", "", "业务域：LEGACY9",
      "## 2. 背景与目标", "", "把订单数据接入数仓。",
      "## 3. 数据现状与数据探索", "", "源表 olist_orders。",
      "## 4. 数据源与指标体系", "", "订单主题。",
      "## 5. 指标定义", "", "（由结构化设计文档模型投影）",
      "## 6. 数据清洗规则", "", "（由结构化设计文档模型投影）",
      "## 7. 数据质量规则", "", "（由结构化设计文档模型投影）",
      "## 8. 时效、口径与假设", "", "T+1。",
      "## 9. 验收与交付", "", "（由结构化需求模型投影）",
    ].join("\n\n")
    let model = emptyDesignDocModel()
    model.indicators = [{ ...metric }]
    model.deliveryObjects = [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "olist_m01_gmv" } }]
    const legacyDoc = projectDesignDocModel(model, base)
    model = normalizeDesignDocModel(model, { documentHash: sha256Text(legacyDoc) })
    const finalDoc = projectDesignDocModel(model, legacyDoc)
    fs.writeFileSync(absolute, finalDoc, "utf8")
    writeDesignDocModel(root, docPath, model)

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "dim" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: ["olist_m01_gmv"] }],
    }, agent) as { data: { ok: boolean; document?: { migrated: boolean }; code?: string; issues?: unknown } }
    expect(designed.data.ok, JSON.stringify(designed)).toBe(true)
    expect(designed.data.document?.migrated).toBe(true)
    const text = fs.readFileSync(absolute, "utf8")
    expect(text).toContain("## 1. 分析需求")
    expect(text).toContain("把订单数据接入数仓。")
    expect(text).toContain("### 2.1 数仓分层")
    expect(text).not.toContain("## 5. 指标定义")
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).ok).toBe(true)
  })

  it("旧 merged-v1 文档在 validate 时自动迁移为 merged-v2 并刷新模型 hash", async () => {
    const docPath = await scaffold()
    const absolute = path.join(root, docPath)
    const current = fs.readFileSync(absolute, "utf8")
    const loaded = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(loaded.ok).toBe(true)
    const oldPart = [
      "## 1. 分析需求", "",
      "### 1.1 业务背景与目标", "", "旧背景正文", "",
      "### 1.2 数据现状与数据探索", "", "旧数据现状", "",
      "### 1.3 业务域与主题划分", "", "旧主题", "",
      "### 1.4 指标定义", "", "| 指标名称 | 业务含义 |", "| --- | --- |", "| GMV | 旧表 |", "",
      "### 1.5 数据清洗", "", "| 规则名称 |", "| --- |", "",
      "### 1.6 质检规则", "", "| 规则名称 |", "| --- |", "",
      "### 1.7 使用方式", "", "旧使用方式", "",
      "### 1.8 验收标准", "", "旧验收", "",
      "### 1.9 时效、口径与假设", "", "旧口径假设正文", "",
      "### 1.10 待确认问题索引", "", "旧待确认", "",
    ].join("\n")
    const part2Start = current.indexOf("## 2. 数仓设计")
    const legacy = `${current.slice(0, current.indexOf("## 1. 分析需求"))}${oldPart}\n${current.slice(part2Start)}`
      .replace("<!-- DATAFORGE_DOC_FORMAT: merged-v2 -->", "<!-- DATAFORGE_DOC_FORMAT: merged-v1 -->")
    const normalized = normalizeDesignDocModel(loaded.model!, { documentHash: sha256Text(legacy), previous: loaded.model })
    fs.writeFileSync(absolute, legacy, "utf8")
    writeDesignDocModel(root, docPath, normalized)

    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as { ok: boolean }
    expect(validated.ok).toBe(true)
    const migrated = fs.readFileSync(absolute, "utf8")
    expect(migrated).toContain("merged-v2")
    expect(migrated).not.toContain("### 1.4 指标定义")
    expect(migrated).toContain("### 1.4 使用方式")
    expect(migrated).toContain("旧背景正文")
    expect(migrated).toContain("旧口径假设正文")
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).ok).toBe(true)
  })
})
