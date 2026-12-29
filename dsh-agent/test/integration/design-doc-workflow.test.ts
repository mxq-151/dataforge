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
import { emptyDesignDocModel, readDesignDocDocument } from "../../src/core/design-doc-model/store"
import { designDocRecordGateIssues } from "../../src/core/design-doc-model/record-gate"
import {
  createDocumentFromDesignDocModel,
  type DesignDocItem,
  type DesignDocModel,
} from "@dataforge/contracts"
import type { VdsStore } from "../../src/core/vds/store"

let root: string
let host: TestHost
let parseServer: nodeHttp.Server | null = null
let parsePort = 0
let parseRequests: Array<Record<string, unknown>>
let parseResponder: (body: Record<string, unknown>, request: Record<string, unknown>) => Record<string, unknown>
let corpusRequests: Array<Record<string, unknown>>
let corpusResponder: (request: Record<string, unknown>) => Record<string, unknown>
let corpusUnavailable = false
const defaultCorpusResponse = (): Record<string, unknown> => ({
  parserVersion: "sqlparse-v3.0.0",
  snapshotHash: "snap-1",
  status: "OK",
  diagnostics: [],
  stats: {},
  resolvedEngine: "hive",
})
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
  corpusRequests = []
  corpusResponder = defaultCorpusResponse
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
    if (req.url === "/api/semspec/binding/corpus/dry-run" && req.method === "POST") {
      let raw = ""
      req.on("data", chunk => { raw += chunk })
      req.on("end", () => {
        if (corpusUnavailable) {
          res.writeHead(503, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ code: 503, message: "corpus dry-run unavailable" }))
          return
        }
        const request = JSON.parse(raw || "{}") as Record<string, unknown>
        corpusRequests.push(request)
        const response = corpusResponder(request)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ code: 0, message: "ok", data: response }))
      })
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
  name: "交易总额",
  fields: {
    definition: "平台成交金额与运费之和，按订单商品行汇总，单位元，保留 2 位小数",
    domain: "交易",
    metricGrain: "订单商品行",
    sourceTable: "olist_ods.olist_orders",
    targetTable: "olist_ads.ads_olist_order_report_d",
    aliases: '["GMV","交易额"]',
    unit: "元",
    additivity: "additive",
    direction: "higher_better",
    rounding: "2",
    owner: "数据组",
    remark: "交易总额指标备注",
  },
}
const cleaning: DesignDocItem = {
  code: "cln_order_is_valid_derive",
  name: "有效订单标记派生",
  fields: {
    meaning: "已取消与不可售订单标记为 0，其余为 1",
    exception: "派生异常置空",
    owner: "数据组",
    remark: "有效订单标记",
  },
}
const quality: DesignDocItem = {
  code: "q01_order_pk_unique",
  name: "订单标识非空且唯一",
  fields: {
    meaning: "订单事实表 order_id 唯一",
    acceptance: "abnormal_cnt <= 0",
    severity: "P0",
    handling: "reject",
    trigger: "periodic",
    owner: "数据组",
    remark: "订单主键唯一",
  },
}
const metricTimeBinding = {
  metricCode: "olist_m01_gmv",
  field: "order_purchase_timestamp",
  grain: "day",
  role: "order",
  timezone: "America/Sao_Paulo",
  alignment: "start_inclusive_end_exclusive",
  requiredFilter: false,
  remark: "下单时间",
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
        if (req.url === "/api/semspec/binding/corpus/dry-run") {
          if (corpusUnavailable) {
            res.writeHead(503, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ code: 503, message: "corpus dry-run unavailable" }))
            return
          }
          corpusRequests.push(request)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ code: 0, message: "ok", data: corpusResponder(request) }))
          return
        }
        if (req.url === "/api/semspec/ask-data/canonical-fields") {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify(canonicalFieldsResponse))
          return
        }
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
  corpusRequests.length = 0
  corpusResponder = defaultCorpusResponse
  corpusUnavailable = false
  parseResponder = body => ({
    parserVersion: "sql-semspec-v1",
    catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
    items: [readyCandidate(String(body.code ?? "unknown"), String(body.entityType ?? "Metric"))],
    unmapped: [], diagnostics: [], stats: {},
  })
})

async function scaffold(): Promise<string> {
  const result = await host.call("docs_scaffold", { kind: "design", domain: "ORDER" }, agent) as { ok: boolean; data: { artifact: string; parts: number; sections: number } }
  expect(result.ok).toBe(true)
  expect(result.data.parts).toBe(2)
  expect(result.data.sections).toBe(15)
  return result.data.artifact
}

function readModel(docPath: string): { document: string; model: DesignDocModel; issues: Array<{ code: string; severity: string; section?: string; line?: number; message: string }> } {
  const { document, parsed } = readDesignDocDocument(root, docPath)
  expect(parsed.layout).toBe("merged-v2")
  return { document, model: parsed.model, issues: parsed.issues }
}

function vdsStore(): VdsStore {
  return (host as unknown as Record<string, unknown>).vds as VdsStore
}

describe("docs 新协议 design-doc 闭环", () => {
  it("scaffold + upsert 新协议条目：Markdown 单一事实源，不产生 .vds/design-docs 也不依赖后端 /sql/parse", async () => {
    const docPath = await scaffold()
    expect(fs.existsSync(path.join(root, ".vds/design-docs"))).toBe(false)
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
        { collection: "acceptanceItems", items: [{ code: "A1", name: "核对 GMV", fields: { criteria: "与财务日报一致" } }] },
        { collection: "deliveryObjects", items: [{ code: "D1", name: "GMV SQL", fields: { grain: "订单", path: "sql/hive/dws/dws_order_gmv.sql" } }] },
      ],
      openQuestions: [],
    }, agent) as { ok: boolean; data?: { ok: boolean } }
    expect(upserted).toMatchObject({ ok: true })
    expect(upserted.data?.ok, JSON.stringify(upserted)).toBe(true)
    expect(parseRequests, "本地写作不调用后端 /semspec/sql/parse").toHaveLength(0)

    const { model, issues } = readModel(docPath)
    expect(issues.filter(issue => issue.severity === "error")).toEqual([])
    expect(model.indicators[0]?.fields.definition).toBe("平台成交金额与运费之和，按订单商品行汇总，单位元，保留 2 位小数")
    expect(model.indicators[0]?.name).toBe("交易总额")
    expect(model.cleaningRules[0]?.fields.meaning).toBe("已取消与不可售订单标记为 0，其余为 1")
    expect(model.qualityRules[0]?.fields.severity).toBe("P0")
    // 质检 ruleType 不在 2.4，设计轮未提供 qualityMappings 时 record-gate 报 invalid-semantics。
    const gate = designDocRecordGateIssues(model)
    expect(gate.filter(issue => issue.itemType === "indicators")).toEqual([])
    expect(gate.some(issue => issue.itemType === "qualityRules" && issue.message.includes("ruleType"))).toBe(true)
    expect(fs.existsSync(path.join(root, ".vds/design-docs"))).toBe(false)

    const { document: text } = readModel(docPath)
    expect(text).toContain("| 指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 单位 | 统计粒度 | 来源表 | 目标表 | 可加性 | 指标方向 | 舍入精度 | 可下钻维度 | 下钻路径 | 负责人 | 备注 |")
    expect(text).toContain("| 规则编码 | 规则名称 | 业务含义 | 异常处理说明 | 负责人 | 备注 |")
    expect(text).toContain("| 规则编码 | 规则名称 | 业务含义 | 严重级别 | 处置动作 | 触发方式 | 验收标准 | metricRef | 负责人 | 备注 |")
    expect(text).not.toContain("物化表达式")
    expect(text).not.toContain("实现表达式")
    expect(text).not.toContain("逻辑表达式")
    expect(text).toContain("| olist_m01_gmv | 交易总额 | GMV、交易额 | 交易 | 平台成交金额与运费之和，按订单商品行汇总，单位元，保留 2 位小数 | 元 | 订单商品行 | olist_ods.olist_orders | olist_ads.ads_olist_order_report_d | additive | higher_better | 2 |  |  | 数据组 | 交易总额指标备注 |")
  })

  it("design 轮写入 2.1 物理表映射/2.8 两表/值域/下钻/字段层级/字段别名并按新协议投影", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", fields: { grain: "订单明细行", materializes: "olist_m01_gmv" } }] },
      ],
    }, agent)

    const stateField = "table:hive/olist_dim/dim_olist_customer/customer_state"
    const cityField = "table:hive/olist_dim/dim_olist_customer/customer_city"
    parseRequests.length = 0
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dws" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { code: "TM_DWD_ORDER", deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", engine: "hive", materializes: ["olist_m01_gmv"], sources: ["olist_ods.olist_orders"] },
        { code: "TM_ADS_ORDER", deliveryCode: "DLV_ORDER", layer: "ads", database: "olist_ads", table: "ads_olist_order_report_d", engine: "hive", materializes: ["olist_m01_gmv"], sources: ["olist_dwd.dwd_olist_order_detail_d"] },
        { code: "TM_DIM_CUSTOMER", deliveryCode: "DLV_ORDER", layer: "dim", database: "olist_dim", table: "dim_olist_customer", engine: "hive", materializes: [], sources: ["olist_ods.olist_customers"] },
      ],
      tableRelations: [{
        code: "REL_ORDER_CUSTOMER",
        leftTable: "olist_dwd.dwd_olist_order_detail_d",
        leftFields: ["customer_id"],
        rightTable: "olist_dim.dim_olist_customer",
        rightFields: ["customer_id"],
        cardinality: "N:1",
        remark: "订单明细关联客户维表",
      }],
      cleaningMappings: [{
        ruleCode: "cln_order_is_valid_derive",
        sourceTable: "olist_ods.olist_orders",
        targetTable: "dwd_olist_order_detail_d",
        action: "derive-field",
        target: "is_valid",
        version: "v1",
        params: '{"method":"flag"}',
      }],
      qualityMappings: [{
        ruleCode: "q01_order_pk_unique",
        ruleType: "PRIMARY_KEY_UNIQUE",
        targetTable: "dwd_olist_order_detail_d",
        targetField: "order_id",
        params: '{"key":["order_id"]}',
      }],
      metricTimeBindings: [metricTimeBinding],
      valueDomains: [{
        name: "order_status",
        label: "订单状态",
        valueType: "string",
        source: "内嵌枚举",
        values: [{ code: "INIT", label: "待支付", ordinal: 10 }, { code: "PAID", label: "已支付", ordinal: 20 }],
        usedBy: [stateField],
        remark: "订单状态码表",
      }],
      metricDrills: [{ metricCode: "olist_m01_gmv", sliceableBy: [stateField, cityField] }],
      fieldHierarchies: [{ child: cityField, parent: stateField, remark: "城市归属州" }],
      fieldAliases: [{ field: stateField, aliases: ["客户州", "收货州"], remark: "地域维度" }],
    }, agent) as { data: { ok: boolean; warnings?: string[]; preflight?: { ok: boolean }; document?: { artifact: string; chars: number } }; ok: boolean }
    expect(designed.data.ok, JSON.stringify(designed)).toBe(true)
    expect(designed.data.preflight?.ok, JSON.stringify(designed.data.preflight)).toBe(true)

    const metricParse = parseRequests.find(body => String(body.sql ?? "").includes("@metric: olist_m01_gmv"))
    expect(metricParse, "本地设计轮不调用后端 /semspec/sql/parse").toBeUndefined()

    const { document: text, model, issues } = readModel(docPath)
    expect(issues.filter(issue => issue.severity === "error")).toEqual([])
    expect(text).toContain("### 2.1 数仓分层")
    expect(text).toContain("#### 物理表映射")
    expect(text).toContain("### 2.5 值域定义")
    expect(text).toContain("### 2.6 字段层级")
    expect(text).toContain("### 2.7 字段别名")
    expect(text).toContain("#### 表间关联")
    expect(text).toContain("#### 2.8.1 清洗物理映射")
    expect(text).toContain("#### 2.8.2 质检物理映射")
    expect(text).toContain("#### 2.8.3 指标时间绑定")
    expect(text).toContain("| REL_ORDER_CUSTOMER | olist_dwd.dwd_olist_order_detail_d | customer_id | olist_dim.dim_olist_customer | customer_id | N:1 | 订单明细关联客户维表 |")
    expect(text).toContain("| olist_m01_gmv | order_purchase_timestamp | day | order | America/Sao_Paulo | start_inclusive_end_exclusive | false | 下单时间 |")
    const metricRow = text.split("\n").find(line => line.startsWith("| olist_m01_gmv |"))!
    expect(metricRow).toContain("olist_dim.dim_olist_customer.customer_state、olist_dim.dim_olist_customer.customer_city")
    expect(text).toContain("| olist_dim.dim_olist_customer.customer_city | olist_dim.dim_olist_customer.customer_state | 城市归属州 |")
    expect(text).toContain("| olist_dim.dim_olist_customer.customer_state | 客户州、收货州 | 地域维度 |")
    expect(text).toContain("| cln_order_is_valid_derive | 有效订单标记派生 | 已取消与不可售订单标记为 0，其余为 1 | 派生异常置空 | 数据组 | 有效订单标记 |")
    expect(text).toContain("| q01_order_pk_unique | 订单标识非空且唯一 | 订单事实表 order_id 唯一 | P0 | reject | periodic | abnormal_cnt <= 0 |  | 数据组 | 订单主键唯一 |")
    expect(text).toContain('| cln_order_is_valid_derive | olist_ods.olist_orders | dwd_olist_order_detail_d | derive-field | is_valid | v1 | {"method":"flag"} |')
    expect(text).toContain('| q01_order_pk_unique | PRIMARY_KEY_UNIQUE | dwd_olist_order_detail_d | order_id | {"key":["order_id"]} |')
    expect(text).not.toContain("| INIT | 待支付 | 未支付")

    expect(model.design?.metricDrills?.[0]?.sliceableBy).toEqual([stateField, cityField])
    expect(model.design?.cleaningMappings?.[0]).toMatchObject({
      ruleCode: "cln_order_is_valid_derive",
      sourceTable: "olist_ods.olist_orders",
      targetTable: "dwd_olist_order_detail_d",
      action: "derive-field",
      target: "is_valid",
      version: "v1",
      params: '{"method":"flag"}',
      targetLayer: "dwd",
      meaning: "已取消与不可售订单标记为 0，其余为 1",
      exception: "派生异常置空",
      owner: "数据组",
    })
    expect(model.design?.qualityMappings?.[0]).toMatchObject({
      ruleCode: "q01_order_pk_unique",
      ruleType: "PRIMARY_KEY_UNIQUE",
      targetTable: "dwd_olist_order_detail_d",
      targetField: "order_id",
      params: '{"key":["order_id"]}',
      severity: "P0",
      handling: "reject",
      trigger: "periodic",
      acceptance: "abnormal_cnt <= 0",
    })
    expect(model.design?.metricTimeBindings?.[0]).toMatchObject(metricTimeBinding)
    expect(model.design?.tableRelations?.[0]).toMatchObject({
      code: "REL_ORDER_CUSTOMER",
      leftTable: "olist_dwd.dwd_olist_order_detail_d",
      leftFields: ["customer_id"],
      rightTable: "olist_dim.dim_olist_customer",
      rightFields: ["customer_id"],
      cardinality: "N:1",
    })
    expect(designDocRecordGateIssues(model)).toEqual([])
    expect(fs.existsSync(path.join(root, ".vds/design-docs"))).toBe(false)
  })

  it("1.4 声明分析维度但 2.2 缺可下钻白名单时 finalize 阻断；补齐后通过", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单交付", fields: { grain: "订单", materializes: "olist_m01_gmv" } }] },
      ],
    }, agent)
    await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: ["olist_m01_gmv"] },
        { deliveryCode: "DLV_ORDER", layer: "ads", database: "olist_ads", table: "ads_olist_order_report_d", materializes: ["olist_m01_gmv"], sources: ["olist_dwd.dwd_olist_order_detail_d"] },
      ],
      metricDrills: [],
      metricTimeBindings: [metricTimeBinding],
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
        { deliveryCode: "DLV_ORDER", layer: "ads", database: "olist_ads", table: "ads_olist_order_report_d", materializes: ["olist_m01_gmv"], sources: ["olist_dwd.dwd_olist_order_detail_d"] },
      ],
      metricDrills: [{ metricCode: "olist_m01_gmv", sliceableBy: ["olist_dim.dim_olist_customer.customer_state"] }],
      metricTimeBindings: [metricTimeBinding],
    }, agent) as { data: { ok: boolean; preflightPassed?: boolean } }
    expect(fixed.data.ok).toBe(true)
    expect(fixed.data.preflightPassed).toBe(true)
    const finalize2 = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: { ok: boolean; passed?: boolean } }
    expect(finalize2.data.ok).toBe(true)
    expect(finalize2.data.passed).toBe(true)
  })

  it("静默改口径不阻断写入，但 validate 基于上一快照给出 caliber-silent-change warning", async () => {
    const docPath = await scaffold()
    const first = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        {
          collection: "indicators",
          items: [{
            ...metric,
            fields: {
              ...metric.fields,
              sliceableBy: "olist_dim.dim_olist_customer.customer_state",
            },
          }],
        },
        { collection: "cleaningRules", items: [cleaning] },
      ],
    }, agent) as { data: { ok: boolean } }
    expect(first.data.ok).toBe(true)

    const changed = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        {
          collection: "indicators",
          items: [{
            ...metric,
            fields: {
              ...metric.fields,
              definition: "平台成交金额与运费之和（不含取消订单）",
            },
          }],
        },
        {
          collection: "cleaningRules",
          items: [{ ...cleaning, fields: { ...cleaning.fields, meaning: "已取消订单标记为 0，其余为 1" } }],
        },
      ],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(changed.data.ok, JSON.stringify(changed)).toBe(true)
    expect(changed.data.warnings).toBeUndefined()

    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { preflight?: { issues?: Array<{ code: string; severity?: string; itemRef?: string; message: string }> } }
    }
    const warnings = (validated.data.preflight?.issues ?? []).filter(issue => issue.code === "caliber-silent-change")
    expect(warnings.length).toBeGreaterThanOrEqual(2)
    expect(warnings.every(issue => issue.severity === "warning")).toBe(true)
    expect(warnings.some(issue => issue.itemRef === metric.code)).toBe(true)
    expect(warnings.some(issue => issue.itemRef === cleaning.code)).toBe(true)
    expect(validated.data.preflight?.issues?.some(issue => /E_VERSION_|ID_IMMUTABLE/.test(issue.code))).toBe(false)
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
      cleaningMappings: [{ ruleCode: cleaning.code, sourceTable: "olist_dwd.dwd_order_item_fact_d", targetTable: "dws_olist_customer_order_agg_d", action: "derive-field", target: "is_valid", version: "v1" }],
      qualityMappings: [{ ruleCode: quality.code, ruleType: "PRIMARY_KEY_UNIQUE", targetTable: "dws_olist_customer_order_agg_d", targetField: "order_id", params: '{"key":["order_id"]}' }],
      metricDrills: [{ metricCode: "olist_m01_gmv", sliceableBy: ["olist_dim.dim_olist_customer.customer_state"] }],
      metricTimeBindings: [metricTimeBinding],
    }, agent)
    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as { data: { ok: boolean; passed?: boolean } }
    expect(validated.data.ok).toBe(true)
    const finalized = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: { ok: boolean; passed?: boolean } }
    expect(finalized.data.ok).toBe(true)
    expect(finalized.data.passed).toBe(true)
    expect(parseRequests).toHaveLength(0)
  })

  it("删除条目通过行级删除 Markdown 行完成（托管章节允许行级 patch，无墓碑标记）", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const hits = (await host.call("vds_searchBlocks", { artifact: docPath, pattern: `\\| ${metric.code} \\|` }, agent)) as {
      data: Array<{ blockId: string; docLine: number; line: string }>
    }
    expect(hits.data.length).toBeGreaterThan(0)
    const hit = hits.data[0]!
    const patched = await host.call("vds_patchLines", {
      patches: [{ blockId: hit.blockId, op: "delete", lineStart: hit.docLine, lineEnd: hit.docLine }],
    }, agent) as { ok: boolean; data?: Array<{ applied: boolean }> }
    expect(patched.ok).toBe(true)
    expect(patched.data?.[0]?.applied).toBe(true)
    const afterPatch = readModel(docPath)
    expect(afterPatch.model.indicators).toEqual([])
    expect(afterPatch.issues.filter(issue => issue.severity === "error")).toEqual([])

    // 未提交的 staging 在 docs_designDoc 写盘前先落为独立版本，再追加 diff 版本。
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent) as { data: { ok: boolean } }
    expect(upserted.data.ok).toBe(true)
    const versions = vdsStore().index.listVersions(docPath)
    // v1 scaffold(platform) → v2 首次 upsert(diff) → v3 未提交 staging 先落版本 → v4 本次 upsert(diff)
    expect(versions.map(version => version.version)).toEqual([1, 2, 3, 4])
    expect(versions[0]?.author).toBe("platform")
    expect(versions[1]?.author).toBe("agent")
    expect(versions[1]?.patches.length).toBeGreaterThan(0)
    expect(versions[2]?.author).toBe("agent")
    expect(versions[2]?.patches.length).toBeGreaterThan(0)
    expect(versions[3]?.author).toBe("agent")
    expect(versions[3]?.patches.length).toBeGreaterThan(0)
    const model = readModel(docPath).model
    expect(model.indicators.map(item => item.code)).toEqual([metric.code])
  })

  it("条目顶层业务字段归一化到 fields；upsert 携带 ruleType/type/qualityType 被拒绝", async () => {
    const docPath = await scaffold()
    const rejected = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{
        collection: "qualityRules",
        items: [{
          code: "q_top_level",
          name: "非空校验",
          ruleType: "NOT_NULL",
          fields: { meaning: "订单号非空", severity: "P0", handling: "reject", trigger: "on-load", acceptance: "abnormal_cnt <= 0", remark: "备注" },
        }],
      }],
    }, agent) as { data: { ok: boolean; code?: string; issues?: string[] } }
    expect(rejected.data.ok).toBe(false)
    expect(rejected.data.code).toBe("E_DESIGN_DOC_FIELD_NOT_ALLOWED")
    expect((rejected.data.issues ?? []).join(" ")).toContain("ruleType")
    // 未写盘
    expect(readModel(docPath).model.qualityRules).toEqual([])

    const topLevel = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{
        collection: "qualityRules",
        items: [{
          code: "q_top_level",
          name: "非空校验",
          meaning: "订单号非空",
          severity: "P0",
          handling: "reject",
          trigger: "on-load",
          acceptance: "abnormal_cnt <= 0",
          owner: "数据组",
          remark: "顶层字段归一",
        }],
      }],
    }, agent) as { data: { ok: boolean } }
    expect(topLevel.data.ok, JSON.stringify(topLevel)).toBe(true)
    const after = readModel(docPath).model
    const item = after.qualityRules.find(rule => rule.code === "q_top_level")
    expect(item?.name).toBe("非空校验")
    expect(item?.fields.meaning).toBe("订单号非空")
    expect(item?.fields.severity).toBe("P0")
    expect(item?.fields.remark).toBe("顶层字段归一")
  })

  it("指标 fields.sliceableBy 自动并入 design.metricDrills；已有 design 值以 design 为准并告警", async () => {
    const docPath = await scaffold()
    const slice = "olist_dim.dim_olist_customer.customer_state"
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{
        collection: "indicators",
        items: [{ ...metric, fields: { ...metric.fields, sliceableBy: slice } }],
      }],
    }, agent) as { data: { ok: boolean } }
    expect(upserted.data.ok, JSON.stringify(upserted)).toBe(true)
    const first = readModel(docPath).model
    expect(first.design?.metricDrills).toEqual([{
      metricCode: metric.code,
      sliceableBy: ["table:hive/olist_dim/dim_olist_customer/customer_state"],
    }])
    expect(first.indicators[0]?.fields.sliceableBy).toBeUndefined()

    // 已有非空 design.metricDrills：以 design 为准并告警。
    const design = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [{ code: "TM1", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: [metric.code] }],
      metricDrills: [{ metricCode: metric.code, sliceableBy: ["olist_dim.dim_olist_customer.customer_city"] }],
      metricTimeBindings: [metricTimeBinding],
    }, agent) as { data: { ok: boolean } }
    expect(design.data.ok, JSON.stringify(design)).toBe(true)
    const conflict = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{
        collection: "indicators",
        items: [{ ...metric, fields: { ...metric.fields, sliceableBy: slice } }],
      }],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(conflict.data.ok).toBe(true)
    expect((conflict.data.warnings ?? []).join()).toContain("以 design.metricDrills 为准")
    const second = readModel(docPath).model
    expect(second.design?.metricDrills).toEqual([{
      metricCode: metric.code,
      sliceableBy: ["table:hive/olist_dim/dim_olist_customer/customer_city"],
    }])
  })

  it("手改 Markdown（合法）后 validate/upsert 无 stale 阻断；坏格式返回 parse issue 并阻断写入", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const absolute = path.join(root, docPath)
    const original = fs.readFileSync(absolute, "utf8")

    // 合法手改：直接改 2.2 表格某行单元格文字，并改自由章节正文。
    const handEdited = original
      .replace("平台成交金额与运费之和，按订单商品行汇总，单位元，保留 2 位小数", "手改后的业务定义：成交金额合计")
      .replace("请描述业务背景、目标和范围边界。", "用户手写的业务背景。")
    fs.writeFileSync(absolute, handEdited, "utf8")
    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { ok: boolean; preflight?: { ok: boolean; issues: Array<{ code: string; severity?: string; message: string }> } }
    }
    expect(validated.data.ok).toBe(true)
    expect((validated.data.preflight?.issues ?? []).some(issue => issue.code === "E_DESIGN_DOC_STALE")).toBe(false)
    const parsedEdited = readModel(docPath)
    expect(parsedEdited.model.indicators[0]?.fields.definition).toBe("手改后的业务定义：成交金额合计")
    expect(parsedEdited.document).toContain("用户手写的业务背景。")

    // 合法手改后再 upsert 仍可写盘（无 stale 阻断），并保留自由章节手改。
    const upsertAfterEdit = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "cleaningRules", items: [cleaning] }],
    }, agent) as { data: { ok: boolean } }
    expect(upsertAfterEdit.data.ok, JSON.stringify(upsertAfterEdit)).toBe(true)
    expect(readModel(docPath).document).toContain("用户手写的业务背景。")

    // 坏格式：破坏 2.2 列头 → parse error 阻断 upsert/design/rebuild 且不改写文件。
    const beforeBad = fs.readFileSync(absolute, "utf8")
    const bad = beforeBad.replace("| 指标编码 | 指标名称 |", "| 指标代码 | 指标名称 |")
    expect(bad).not.toBe(beforeBad)
    fs.writeFileSync(absolute, bad, "utf8")
    const validateBad = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { passed?: boolean; preflight?: { ok: boolean; issues: Array<{ code: string; severity?: string; section?: string; line?: number; message: string }> } }
    }
    expect(validateBad.data.passed).toBe(false)
    const parseIssue = (validateBad.data.preflight?.issues ?? []).find(issue => issue.code === "E_DESIGN_DOC_TABLE_HEADER_INVALID")
    expect(parseIssue).toMatchObject({ severity: "error", section: "2.2" })
    expect(parseIssue?.line).toBeGreaterThan(0)

    const upsertBad = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "cleaningRules", items: [{ ...cleaning, code: "cln_second_rule", name: "第二条" }] }],
    }, agent) as { data: { ok: boolean; code?: string; issues?: Array<{ code: string; section?: string }> } }
    expect(upsertBad.data.ok).toBe(false)
    expect(upsertBad.data.code).toBe("E_DESIGN_DOC_PARSE_FAILED")
    expect(upsertBad.data.issues?.some(issue => issue.code === "E_DESIGN_DOC_TABLE_HEADER_INVALID")).toBe(true)

    const designBad = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [{ code: "TM1", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: [metric.code] }],
    }, agent) as { data: { ok: boolean; code?: string } }
    expect(designBad.data.ok).toBe(false)
    expect(designBad.data.code).toBe("E_DESIGN_DOC_PARSE_FAILED")

    const rebuildBad = await host.call("docs_designDoc", { operation: "rebuild", docPath }, agent) as { data: { ok: boolean; code?: string } }
    expect(rebuildBad.data.ok).toBe(false)
    expect(rebuildBad.data.code).toBe("E_DESIGN_DOC_PARSE_FAILED")
    expect(fs.readFileSync(absolute, "utf8")).toBe(bad)
  })

  it("validate 传 section 只返回归属该章节的 issues（含 parse 问题与 corpus 问题过滤）", async () => {
    const docPath = await scaffold()
    // 2.2 缺可下钻维度（metric 无 sliceableBy），2.4 缺验收标准 → 两章节各有 error。
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "qualityRules", items: [{ ...quality, fields: { ...quality.fields, acceptance: "" } }] },
      ],
    }, agent)
    const section22 = await host.call("docs_designDoc", { operation: "validate", docPath, section: "2.2" }, agent) as {
      data: {
        section?: string
        passed?: boolean
        preflight?: { ok: boolean; issues: Array<{ code: string; itemType?: string; itemRef?: string; section?: string }> }
      }
    }
    expect(section22.data.section).toBe("2.2")
    const issues22 = section22.data.preflight?.issues ?? []
    expect(issues22.length).toBeGreaterThan(0)
    expect(issues22.every(issue => issue.section === "2.2" || issue.itemType === "indicators" && issue.itemRef === metric.code || issue.itemType === "metricDrills")).toBe(true)
    expect(issues22.some(issue => issue.code === "metric-drill-missing")).toBe(true)
    expect(issues22.some(issue => issue.itemRef === quality.code)).toBe(false)

    const section24 = await host.call("docs_designDoc", { operation: "validate", docPath, section: "2.4" }, agent) as {
      data: { preflight?: { ok: boolean; issues: Array<{ code: string; itemRef?: string; itemType?: string }> } }
    }
    const issues24 = section24.data.preflight?.issues ?? []
    expect(issues24.some(issue => issue.itemRef === quality.code)).toBe(true)
    expect(issues24.some(issue => issue.itemRef === metric.code)).toBe(false)
    // artifacts（无法归属章节）不返回
    expect(issues24.every(issue => issue.itemType !== "artifacts")).toBe(true)

    // 坏列头场景：section=2.2 返回带 section 的 parse issue。
    const absolute = path.join(root, docPath)
    fs.writeFileSync(absolute, fs.readFileSync(absolute, "utf8").replace("| 指标编码 | 指标名称 |", "| 指标代码 | 指标名称 |"), "utf8")
    const parseFiltered = await host.call("docs_designDoc", { operation: "validate", docPath, section: "2.2" }, agent) as {
      data: { preflight?: { ok: boolean; issues: Array<{ code: string; section?: string }> } }
    }
    expect(parseFiltered.data.preflight?.ok).toBe(false)
    expect((parseFiltered.data.preflight?.issues ?? []).some(issue => issue.code === "E_DESIGN_DOC_TABLE_HEADER_INVALID" && issue.section === "2.2")).toBe(true)
  })

  it("旧布局（9 章 / merged-v1）不再自动迁移：design/upsert 报解析失败，rebuild 报 E_DESIGN_DOC_LAYOUT_LEGACY", async () => {
    const docPath = "docs/LEGACY9/LEGACY9_数仓设计.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const legacy = [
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
    fs.writeFileSync(absolute, legacy, "utf8")

    const rebuilt = await host.call("docs_designDoc", { operation: "rebuild", docPath }, agent) as { data: { ok: boolean; code?: string } }
    expect(rebuilt.data.ok).toBe(false)
    expect(rebuilt.data.code).toBe("E_DESIGN_DOC_LAYOUT_LEGACY")

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [{ code: "TM1", layer: "dwd", database: "olist_dwd", table: "dwd_olist_order_detail_d", materializes: [] }],
    }, agent) as { data: { ok: boolean; code?: string } }
    expect(designed.data.ok).toBe(false)
    expect(designed.data.code).toBe("E_DESIGN_DOC_PARSE_FAILED")

    const upsertLegacy = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent) as { data: { ok: boolean; code?: string } }
    expect(upsertLegacy.data.ok).toBe(false)
    expect(upsertLegacy.data.code).toBe("E_DESIGN_DOC_PARSE_FAILED")

    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { passed?: boolean; preflight?: { ok: boolean; issues: Array<{ code: string }> } }
    }
    expect(validated.data.passed).toBe(false)
    expect((validated.data.preflight?.issues ?? []).some(issue => issue.code === "E_DESIGN_DOC_LAYOUT_LEGACY")).toBe(true)
    expect(fs.readFileSync(absolute, "utf8")).toBe(legacy)

    // merged-v1 标记同样识别为 legacy，不自动迁移。
    const v1Path = "docs/LEGACY1/LEGACY1_数仓设计.md"
    const v1Absolute = path.join(root, v1Path)
    fs.mkdirSync(path.dirname(v1Absolute), { recursive: true })
    const mergedV1 = `${createDocumentFromDesignDocModel(emptyDesignDocModel(), "LEGACY1")}\n`
      .replace("<!-- DATAFORGE_DOC_FORMAT: merged-v2 -->", "<!-- DATAFORGE_DOC_FORMAT: merged-v1 -->")
    fs.writeFileSync(v1Absolute, mergedV1, "utf8")
    const v1Validate = await host.call("docs_designDoc", { operation: "validate", docPath: v1Path }, agent) as {
      data: { passed?: boolean; preflight?: { issues: Array<{ code: string }> } }
    }
    expect(v1Validate.data.passed).toBe(false)
    expect((v1Validate.data.preflight?.issues ?? []).some(issue => issue.code === "E_DESIGN_DOC_LAYOUT_LEGACY")).toBe(true)
    expect(fs.readFileSync(v1Absolute, "utf8")).toBe(mergedV1)
  })

  it("rebuild 规范化重写 merged-v2 排版（不丢数据）", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const absolute = path.join(root, docPath)
    const canonical = fs.readFileSync(absolute, "utf8")
    const noisy = canonical.replace("| olist_m01_gmv |", "| olist_m01_gmv  |").replace(/### 2\.2 指标定义\n\n/, "### 2.2 指标定义\n\n\n")
    fs.writeFileSync(absolute, noisy, "utf8")
    const rebuilt = await host.call("docs_designDoc", { operation: "rebuild", docPath }, agent) as { data: { ok: boolean; document?: { changed: boolean } } }
    expect(rebuilt.data.ok, JSON.stringify(rebuilt)).toBe(true)
    expect(rebuilt.data.document?.changed).toBe(true)
    expect(fs.readFileSync(absolute, "utf8")).toBe(canonical)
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
    const raw = JSON.stringify(validated)
    expect(raw).not.toContain("documentHash")
    expect(raw).not.toContain("issueSplit")
    expect(raw).not.toContain("issueSummary")
    expect(raw.length).toBeLessThan(20000)
  })
})

describe("docs-agent 定稿语料 dry-run 预检（Phase 4）", () => {
  type MappedIssue = {
    code: string
    backendCode?: string
    severity?: string
    itemType?: string
    itemRef?: string
    section?: string
    line?: number
    message: string
    fixHint?: string
    source?: string
    location?: { filePath?: string; line?: number; column?: number; statementIndex?: number }
  }
  type DocsPrecheckSummary = {
    available: boolean
    ok: boolean
    status?: string
    parserVersion?: string
    snapshotHash?: string
    workspaceHash?: string
    designDocPath?: string
    errorCount: number
    warningCount: number
    totalDiagnostics: number
    unavailableReason?: string
    byCode?: Array<{ code: string; errorCount: number; warningCount: number; fixHint?: string }>
  }
  type DocsFinalizeData = {
    ok?: boolean
    code?: string
    passed?: boolean
    issues?: MappedIssue[]
    preflight?: { ok: boolean; issues: MappedIssue[] }
    corpusPrecheck?: DocsPrecheckSummary
  }

  async function seedValidDesignAndSql(): Promise<{ docPath: string; sqlFile: string }> {
    const docPath = await scaffold()
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [{ ...metric, fields: { ...metric.fields, sourceTable: "olist_dwd.dwd_order_item_fact_d", targetTable: "olist_dws.dws_olist_customer_order_agg_d" } }] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
      ],
    }, agent) as { data?: { ok?: boolean } }
    expect(upserted.data?.ok, JSON.stringify(upserted)).toBe(true)
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "dws" }],
      tableMappings: [{ layer: "dws", database: "olist_dws", table: "dws_olist_customer_order_agg_d", engine: "hive", materializes: ["olist_m01_gmv"], sources: ["olist_dwd.dwd_order_item_fact_d"] }],
      cleaningMappings: [{ ruleCode: cleaning.code, sourceTable: "olist_dwd.dwd_order_item_fact_d", targetTable: "dws_olist_customer_order_agg_d", action: "derive-field", target: "is_valid", version: "v1" }],
      qualityMappings: [{ ruleCode: quality.code, ruleType: "PRIMARY_KEY_UNIQUE", targetTable: "dws_olist_customer_order_agg_d", targetField: "order_id", params: '{"key":["order_id"]}' }],
      metricDrills: [{ metricCode: "olist_m01_gmv", sliceableBy: ["olist_dim.dim_olist_customer.customer_state"] }],
      metricTimeBindings: [metricTimeBinding],
    }, agent) as { data?: { ok?: boolean } }
    expect(designed.data?.ok, JSON.stringify(designed)).toBe(true)
    const sqlFile = "sql/hive/dws/dws_olist_customer_order_agg_d.sql"
    fs.mkdirSync(path.join(root, "sql/hive/dws"), { recursive: true })
    fs.writeFileSync(path.join(root, sqlFile), "SELECT 1;\n", "utf8")
    return { docPath, sqlFile }
  }

  it("validate/finalize 调用 dry-run：ERROR 按 2.2/2.3/2.4/artifacts 回填并阻断 finalize；语料变更后缓存失效并放行", async () => {
    const { docPath, sqlFile } = await seedValidDesignAndSql()
    corpusResponder = () => ({
      parserVersion: "sqlparse-v3.0.0",
      snapshotHash: "snap-corpus-err",
      status: "REJECTED",
      resolvedEngine: "hive",
      diagnostics: [
        { code: "METRIC_COMPONENT_NOT_ADDITIVE", severity: "ERROR", message: "组件列不是可加聚合，不能使用组件形式", relatedCode: "olist_m01_gmv", location: { filePath: sqlFile, statementIndex: 0, line: 10, column: 1 } },
        { code: "METRIC_PERCENT_SCALE_MISSING", severity: "ERROR", message: "unit=% 的列形式指标表达式必须显式包含 100.0 *", relatedCode: "olist_m01_gmv", location: { filePath: sqlFile, statementIndex: 0, line: 11, column: 1 } },
        { code: "CLEANING_ON_AGGREGATE_COLUMN", severity: "ERROR", message: "禁止挂在聚合/透传/改名输出列", relatedCode: cleaning.code, location: { filePath: sqlFile, statementIndex: 0, line: 5, column: 1 } },
        { code: "QUALITY_ACCEPTANCE_MISMATCH", severity: "ERROR", message: "质检 SQL 输出别名与 2.4 验收标准不一致", relatedCode: quality.code, location: { filePath: "sql/hive/order_quality/q01_order_pk_unique.sql", statementIndex: 0, line: 1, column: 1 } },
        { code: "SQL_DT_FILTER_MISSING", severity: "ERROR", message: "物理表引用缺少 dt = '${dt}' 过滤", relatedCode: null, location: { filePath: sqlFile, statementIndex: 0, line: 2, column: 1 } },
        { code: "METRIC_ROUNDING_MISMATCH", severity: "WARNING", message: "ROUND 小数位 1 与 2.2 舍入精度 2 不一致", relatedCode: "olist_m01_gmv", location: { filePath: sqlFile, statementIndex: 0, line: 12, column: 1 } },
      ],
    })

    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as { data: DocsFinalizeData }
    expect(validated.data.passed).toBe(false)
    expect(validated.data.preflight?.ok).toBe(false)
    const vIssues = validated.data.preflight?.issues ?? validated.data.issues ?? []
    const componentIssue = vIssues.find(issue => issue.backendCode === "METRIC_COMPONENT_NOT_ADDITIVE")
    expect(componentIssue).toMatchObject({
      code: "metric-component-not-additive",
      backendCode: "METRIC_COMPONENT_NOT_ADDITIVE",
      severity: "error",
      itemType: "indicators",
      itemRef: "olist_m01_gmv",
      source: "corpus-precheck",
    })
    expect(componentIssue?.fixHint).toContain("SUM/COUNT")
    expect(componentIssue?.location).toMatchObject({ filePath: sqlFile, line: 10, column: 1, statementIndex: 0 })
    expect(vIssues.find(issue => issue.backendCode === "METRIC_PERCENT_SCALE_MISSING")).toMatchObject({
      code: "metric-percent-scale-missing",
      itemType: "indicators",
      itemRef: "olist_m01_gmv",
    })
    expect(vIssues.find(issue => issue.backendCode === "METRIC_PERCENT_SCALE_MISSING")?.fixHint).toContain("100.0 *")
    expect(vIssues.find(issue => issue.backendCode === "CLEANING_ON_AGGREGATE_COLUMN")).toMatchObject({
      code: "cleaning-on-aggregate-column",
      itemType: "cleaningRules",
      itemRef: cleaning.code,
    })
    expect(vIssues.find(issue => issue.backendCode === "QUALITY_ACCEPTANCE_MISMATCH")).toMatchObject({
      code: "quality-acceptance-mismatch",
      itemType: "qualityRules",
      itemRef: quality.code,
    })
    expect(vIssues.find(issue => issue.backendCode === "SQL_DT_FILTER_MISSING")).toMatchObject({
      code: "sql-dt-filter-missing",
      itemType: "artifacts",
      itemRef: sqlFile,
    })
    expect(vIssues.find(issue => issue.backendCode === "METRIC_ROUNDING_MISMATCH")).toMatchObject({
      code: "metric-rounding-mismatch",
      severity: "warning",
      itemType: "indicators",
      itemRef: "olist_m01_gmv",
    })
    expect(validated.data.corpusPrecheck).toMatchObject({
      available: true,
      ok: false,
      status: "REJECTED",
      parserVersion: "sqlparse-v3.0.0",
      snapshotHash: "snap-corpus-err",
      designDocPath: docPath,
      errorCount: 5,
      warningCount: 1,
      totalDiagnostics: 6,
    })
    expect(validated.data.corpusPrecheck?.workspaceHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(validated.data.corpusPrecheck?.byCode?.find(entry => entry.code === "METRIC_COMPONENT_NOT_ADDITIVE")).toMatchObject({ errorCount: 1 })

    const finalized = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: DocsFinalizeData }
    expect(finalized.data.ok).toBe(false)
    expect(finalized.data.code).toBe("E_CORPUS_PRECHECK_FAILED")
    expect(finalized.data.passed).toBe(false)
    expect((finalized.data.issues ?? []).some(issue => issue.backendCode === "METRIC_COMPONENT_NOT_ADDITIVE" && issue.itemRef === "olist_m01_gmv")).toBe(true)
    expect(finalized.data.corpusPrecheck).toMatchObject({ available: true, ok: false, errorCount: 5, warningCount: 1 })

    // 同一 workspaceHash 的 validate/finalize 命中会话缓存：只请求一次 dry-run。
    expect(corpusRequests).toHaveLength(1)
    const firstRequest = corpusRequests[0] as { designDocPath?: string; files: Array<{ path: string; content: string }> }
    expect(firstRequest.designDocPath).toBe(docPath)
    expect(firstRequest.files.some(file => file.path === sqlFile)).toBe(true)
    expect(firstRequest.files.some(file => file.path === docPath)).toBe(true)

    // 修复语料（SQL 内容变化 → workspaceHash 变化 → 缓存未命中）并重新 finalize 通过。
    fs.writeFileSync(path.join(root, sqlFile), "SELECT 2;\n", "utf8")
    corpusResponder = defaultCorpusResponse
    const fixed = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: DocsFinalizeData }
    expect(fixed.data.ok, JSON.stringify(fixed)).toBe(true)
    expect(fixed.data.passed).toBe(true)
    expect(fixed.data.corpusPrecheck).toMatchObject({ available: true, ok: true, errorCount: 0, warningCount: 0, status: "OK" })
    expect(corpusRequests).toHaveLength(2)
    const second = corpusRequests[1] as { files: Array<{ path: string; content: string }> }
    expect(second.files.find(file => file.path === sqlFile)?.content).toBe("SELECT 2;\n")
    expect(second.files.find(file => file.path === docPath)?.content).toContain("## 2. 数仓设计")
  })

  it("dry-run 不可用默认降级 warning 不阻断；corpusPrecheckStrict 开启后阻断 finalize", async () => {
    const { docPath } = await seedValidDesignAndSql()
    corpusUnavailable = true

    const degraded = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: DocsFinalizeData }
    expect(degraded.data.ok, JSON.stringify(degraded)).toBe(true)
    expect(degraded.data.passed).toBe(true)
    expect(degraded.data.corpusPrecheck).toMatchObject({ available: false, ok: true, errorCount: 0, warningCount: 0 })
    expect(degraded.data.corpusPrecheck?.unavailableReason).toContain("dry-run")
    const degradedIssue = (degraded.data.preflight?.issues ?? []).find(issue => issue.code === "corpus-precheck-unavailable")
    expect(degradedIssue).toMatchObject({ severity: "warning", source: "corpus-precheck" })
    expect(degraded.data.preflight?.ok).toBe(true)

    const previous = process.env.DATAFORGE_DOCS_CORPUS_PRECHECK_STRICT
    process.env.DATAFORGE_DOCS_CORPUS_PRECHECK_STRICT = "1"
    try {
      const strict = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { data: DocsFinalizeData }
      expect(strict.data.ok).toBe(false)
      expect(strict.data.code).toBe("E_CORPUS_PRECHECK_FAILED")
      expect(strict.data.passed).toBe(false)
      expect(strict.data.corpusPrecheck).toMatchObject({ available: false, ok: false })
      expect((strict.data.issues ?? []).find(issue => issue.code === "corpus-precheck-unavailable")).toMatchObject({
        severity: "error",
        source: "corpus-precheck",
      })
    } finally {
      if (previous === undefined) delete process.env.DATAFORGE_DOCS_CORPUS_PRECHECK_STRICT
      else process.env.DATAFORGE_DOCS_CORPUS_PRECHECK_STRICT = previous
    }
  })
})
