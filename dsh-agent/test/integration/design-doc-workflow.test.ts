import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import nodeHttp from "node:http"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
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
    parserVersion: "sql-ontology-v1",
    catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
    items: [readyCandidate(String(body.code ?? "unknown"), String(body.entityType ?? "Metric"))],
    unmapped: [], diagnostics: [], stats: {},
  })
  parseServer = nodeHttp.createServer((req, res) => {
    if (req.url === "/api/asset-contract/ask-data/canonical-fields" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(canonicalFieldsResponse))
      return
    }
    if (req.url !== "/api/asset-contract/sql/parse" || req.method !== "POST") {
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
    meaning: "平台成交金额与运费之和",
    definition: "平台成交金额与运费之和",
    domain: "olist",
    caliber: "有效订单商品行金额+运费逐行求和",
    grain: "订单商品行",
    metricGrain: "订单商品行",
    logicalExpression: "SUM(t.price) + SUM(t.freight_value)",
    filterPredicate: "t.is_valid_order = 1 AND t.order_purchase_date IS NOT NULL",
    sourceTable: "dwd_olist_order_item_fact_d",
    joinPath: "",
    timeBinding: "字段=order_purchase_date, grain=day, role=order, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit",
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
    action: "derive-field",
    cleaningVersion: "v4",
    executionOrder: "1",
    targetTable: "olist_dwd.dwd_olist_order_fact_d",
    targetFields: "is_valid_order",
    targetLevel: "field",
    params: '{"strategy":"flag"}',
    exception: "派生异常置空",
    remark: "有效订单标记",
  },
}
const quality: DesignDocItem = {
  code: "q01_order_pk_unique",
  name: "订单标识非空且唯一",
  proposedId: "quality:q01_order_pk_unique",
  fields: {
    name: "订单标识非空且唯一",
    type: "PRIMARY_KEY_UNIQUE",
    params: '{"keyColumns":["order_id"]}',
    threshold: "重复行数 = 0",
    severity: "P0",
    handling: "reject",
    trigger: "periodic",
    remark: "订单主键唯一",
  },
}

beforeEach(async () => {
  if (!parseServer) {
    parseServer = nodeHttp.createServer((req, res) => {
      if (req.url === "/api/asset-contract/ask-data/canonical-fields" && req.method === "GET") {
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
    parserVersion: "sql-ontology-v1",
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
  it("scaffold + upsert 新协议条目：指标合成 SQL 走 /sql/parse，清洗/质检无 SQL 也能落盘", async () => {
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

    const metricParse = parseRequests.find(body => String(body.sql ?? "").includes("@metric: olist_m01_gmv"))
    expect(metricParse).toBeDefined()
    expect(String(metricParse!.sql)).toContain("SELECT SUM(t.price) + SUM(t.freight_value) AS value")
    expect(String(metricParse!.sql)).toContain("FROM dwd_olist_order_item_fact_d t")
    expect(String(metricParse!.sql)).toContain("t.is_valid_order = 1 AND t.order_purchase_date IS NOT NULL")
    const inputs = (metricParse!.businessInputs as Record<string, Record<string, unknown>>).olist_m01_gmv
    expect(inputs?.grain).toBe("订单商品行")
    expect(inputs?.sourceTable).toBe("dwd_olist_order_item_fact_d")
    expect(inputs?.filterSql).toBe("t.is_valid_order = 1 AND t.order_purchase_date IS NOT NULL")
    expect(inputs?.timeBinding).toMatchObject({
      grain: "day",
      eventTimeRole: "order",
      timezone: "America/Sao_Paulo",
      alignment: "start_inclusive_end_exclusive",
      requiredFilter: false,
      timeFieldSource: "explicit",
    })
    // 清洗/质检没有 validationSql：不强制请求 /sql/parse
    expect(parseRequests.some(body => String(body.sql ?? "").includes("@cleaning"))).toBe(false)
    expect(parseRequests.some(body => String(body.sql ?? "").includes("@quality"))).toBe(false)

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]?.extra?.sqlRuleValidation).toBeTruthy()
    expect(verified.model?.indicators[0]?.fields.logicalExpression).toBe("SUM(t.price) + SUM(t.freight_value)")
    expect(designDocRecordGateIssues(verified.model!)).toEqual([])

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("| 指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 计算口径 | 单位 | 统计粒度 | 可加性 | 指标方向 | 舍入精度（可选） | 逻辑表达式 | 过滤谓词 | 来源表 | 关联路径 | 时间绑定 | 可下钻维度 | 查询语义（可选） | 下钻路径（可选） | 负责人 | 备注 |")
    expect(text).toContain("| 规则编码 | 规则名称 | 动作 | 清洗版本 | 执行顺序 | 目标表 | 目标字段/层级 | 参数 params（可选） | 异常处理说明 | 备注 |")
    expect(text).toContain("| 规则编码 | 规则名称 | 规则类型 ruleType | 参数 params（可选） | 阈值/预期 | 严重级别 | 处置动作 | 触发方式 | 业务含义/备注 |")
    expect(text).not.toContain("物化表达式")
    expect(text).not.toContain("实现表达式")
    expect(text).toContain("| olist_m01_gmv | 交易总额 | GMV、交易额 | olist | 平台成交金额与运费之和 | 有效订单商品行金额+运费逐行求和 | 元 | 订单商品行 | additive | higher_better | 2 | SUM(t.price) + SUM(t.freight_value) | t.is_valid_order = 1 AND t.order_purchase_date IS NOT NULL | dwd_olist_order_item_fact_d | — | 字段=order_purchase_date, grain=day, role=order, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit |")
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
        { deliveryCode: "DLV_ORDER", layer: "dim", database: "olist_dim", table: "dim_olist_customer", engine: "hive", materializes: [], sources: ["olist_ods.olist_customers"] },
      ],
      cleaningMappings: [{
        ruleCode: "cln_order_is_valid_derive", targetLayer: "dwd", targetTable: "dwd_olist_order_detail_d",
        targetFields: "is_valid_order", targetLevel: "field", sourceTable: "olist_ods.olist_orders",
      }],
      qualityMappings: [{
        ruleCode: "q01_order_pk_unique", targetTable: "dwd_olist_order_detail_d", targetField: "order_id",
        ruleType: "PRIMARY_KEY_UNIQUE", severity: "P0", handling: "reject", trigger: "periodic", threshold: "重复行数 = 0",
        params: '{"keyColumns":["order_id"]}',
      }],
      valueDomains: [{
        name: "order_status",
        label: "订单状态",
        valueType: "string",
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
    const inputs = (metricParse?.businessInputs as Record<string, Record<string, unknown>> | undefined)?.olist_m01_gmv
    expect(inputs?.sliceableBy).toEqual([stateField, cityField])
    expect(String(metricParse?.sql)).toContain("FROM dwd_olist_order_item_fact_d t")

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("### 2.1 数仓分层")
    expect(text).toContain("### 2.5 值域定义")
    expect(text).toContain("### 2.6 字段层级")
    expect(text).toContain("### 2.7 字段别名")
    const metricRow = text.split("\n").find(line => line.startsWith("| olist_m01_gmv |"))!
    expect(metricRow).toContain("olist_dim.dim_olist_customer.customer_state、olist_dim.dim_olist_customer.customer_city")
    expect(text).toContain("| olist_dim.dim_olist_customer.customer_city | olist_dim.dim_olist_customer.customer_state | 城市归属州 |")
    expect(text).toContain("| olist_dim.dim_olist_customer.customer_state | 客户州、收货州 | 地域维度 |")
    expect(text).toContain("| cln_order_is_valid_derive | 有效订单标记派生 | derive-field | v4 | 1 | olist_dwd.dwd_olist_order_detail_d | fields=is_valid_order; level=field |")
    expect(text).toContain("| q01_order_pk_unique | 订单标识非空且唯一 | PRIMARY_KEY_UNIQUE | {\"keyColumns\":[\"order_id\"]} | 重复行数 = 0 | P0 | reject | periodic | 订单主键唯一 |")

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
      layers: [{ code: "dwd" }, { code: "dim" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: ["olist_m01_gmv"] }],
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
      layers: [{ code: "dwd" }, { code: "dim" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: ["olist_m01_gmv"] }],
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
      items: [{ ...metric, fields: { ...metric.fields, logicalExpression: "SUM(t.price)" } }],
    }, agent) as { data: { ok: boolean; issues?: Array<{ code: string }> } }
    expect(noBump.data.ok).toBe(false)
    expect((noBump.data.issues ?? []).map(issue => issue.code)).toContain("E_VERSION_NOT_BUMPED")

    const bumped = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, logicalExpression: "SUM(t.price)", caliberVersion: "v2" } }],
    }, agent) as { data: { ok: boolean } }
    expect(bumped.data.ok).toBe(true)

    const changedCleaning = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "cleaningRules",
      items: [{ ...cleaning, fields: { ...cleaning.fields, params: '{"strategy":"flag2"}', cleaningVersion: "v5", predecessorCleaning: "v4" } }],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(changedCleaning.data.ok).toBe(true)
    expect((changedCleaning.data.warnings ?? []).join()).toContain("清洗规则 cln_order_is_valid_derive 的元数据已变更")
  })

  it("指标 SQL 后端校验失败不落盘，修复后写入；finalize 对失效回执同样 fail closed", async () => {
    const docPath = await scaffold()
    const documentPath = path.join(root, docPath)
    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const beforeDocument = fs.readFileSync(documentPath, "utf8")
    const beforeModel = fs.readFileSync(modelPath, "utf8")

    parseResponder = () => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [{ ...readyCandidate("olist_m01_gmv", "Metric"), status: "NEEDS_INPUT", requiredInputs: [{ path: "additivity", reason: "additivity 必填" }] }],
      unmapped: [], diagnostics: [], stats: {},
    })
    const rejected = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent) as { data: { ok: boolean; code: string; issues: Array<{ itemRef: string; requiredInputs?: unknown[] }> } }
    expect(rejected.data.ok).toBe(false)
    expect(rejected.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(rejected.data.issues[0]).toMatchObject({ itemRef: "olist_m01_gmv", field: "additivity" })
    expect(fs.readFileSync(documentPath, "utf8")).toBe(beforeDocument)
    expect(fs.readFileSync(modelPath, "utf8")).toBe(beforeModel)

    parseResponder = body => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [readyCandidate(String(body.code), String(body.entityType))],
      unmapped: [], diagnostics: [], stats: {},
    })
    const accepted = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent) as { data: { ok: boolean } }
    expect(accepted.data.ok).toBe(true)
    const saved = loadVerifiedDesignDocModel({ workspace: root, docPath })
    const receipt = saved.model?.indicators[0]?.extra?.sqlRuleValidation as { contentHash: string; parserVersion: string }
    expect(receipt.contentHash).toMatch(/^[a-f0-9]{64}$/)
    const callsAfterAccepted = parseRequests.length

    await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent)
    expect(parseRequests.length, "未变化且回执有效时应复用").toBe(callsAfterAccepted)

    parseResponder = () => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [], unmapped: [], diagnostics: [{ code: "SQL_PARSE_ERROR", severity: "error", message: "模拟解析失败" }], stats: {},
    })
    const tampered = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, logicalExpression: "SUM(t.price)", caliberVersion: "v2" } }],
    }, agent) as { data: { ok: boolean; code: string } }
    expect(tampered.data.ok).toBe(false)
    expect(tampered.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")

    parseResponder = body => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [readyCandidate(String(body.code), String(body.entityType))],
      unmapped: [], diagnostics: [], stats: {},
    })
    const repaired = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, logicalExpression: "SUM(t.price)", caliberVersion: "v2" } }],
    }, agent) as { data: { ok: boolean } }
    expect(repaired.data.ok).toBe(true)
    const modelRaw = JSON.parse(fs.readFileSync(modelPath, "utf8"))
    delete modelRaw.indicators[0].extra.sqlRuleValidation
    fs.writeFileSync(modelPath, JSON.stringify(modelRaw), "utf8")
    await new Promise<void>((resolve, reject) => parseServer!.close(error => error ? reject(error) : resolve()))
    parseServer = null
    const finalize = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: { ok: boolean; code: string; issues: Array<{ code: string }> } }
    expect(finalize.data.ok).toBe(false)
    expect(finalize.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(finalize.data.issues[0]?.code).toBe("E_SQL_RULE_VALIDATION_UNAVAILABLE")
  })

  it("伪造/跨集合复制的 READY 回执不能绕过后端校验", async () => {
    const docPath = await scaffold()
    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const forged = {
      schemaVersion: "sql-rule-validation/v1",
      parserVersion: "forged",
      contentHash: "a".repeat(64),
      validatedAt: "2026-01-01T00:00:00.000Z",
      catalogScope: "published",
      candidate: { entityType: "Metric", code: "olist_m01_gmv", status: "READY" },
    }
    parseResponder = body => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [{ ...readyCandidate(String(body.code), String(body.entityType)), status: "NEEDS_INPUT" }],
      unmapped: [], diagnostics: [], stats: {},
    })
    const forgedNew = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, extra: { sqlRuleValidation: forged } }],
    }, agent) as { data: { ok: boolean; code: string } }
    expect(forgedNew.data.ok).toBe(false)
    expect(forgedNew.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")

    parseResponder = body => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [readyCandidate(String(body.code), String(body.entityType))],
      unmapped: [], diagnostics: [], stats: {},
    })
    const accepted = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent) as { data: { ok: boolean } }
    expect(accepted.data.ok).toBe(true)
    const stored = JSON.parse(fs.readFileSync(modelPath, "utf8"))
    const genuineReceipt = stored.indicators[0].extra.sqlRuleValidation
    expect(genuineReceipt.parserVersion).toBe("sql-ontology-v1")

    parseRequests.length = 0
    const replayForged = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, extra: { sqlRuleValidation: forged } }],
    }, agent) as { data: { ok: boolean } }
    expect(replayForged.data.ok).toBe(true)
    expect(parseRequests.length).toBe(0)

    const savedBeforeCrossType = loadVerifiedDesignDocModel({ workspace: root, docPath })
    const current = savedBeforeCrossType.model!.indicators[0]!
    const source = ruleSqlForItem("indicators", current, savedBeforeCrossType.model!)!
    const crossTypeReceipt = {
      ...genuineReceipt,
      candidate: { ...genuineReceipt.candidate, entityType: "QualityRule" },
    }
    expect(isReceiptCurrent("indicators", { ...current, extra: { sqlRuleValidation: crossTypeReceipt } }, source, { model: savedBeforeCrossType.model })).toBe(false)
    const expectedHash = sqlRuleContentHash({
      collection: "indicators", code: current.code, sql: source.sql,
      businessInputs: source.businessInputs[current.code] as Record<string, unknown>,
      dialect: "hive", storageEngine: "hive",
      implementationSql: ruleImplementationSql(savedBeforeCrossType.model, "indicators", current.code),
    })
    expect(genuineReceipt.contentHash).toBe(expectedHash)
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
})
