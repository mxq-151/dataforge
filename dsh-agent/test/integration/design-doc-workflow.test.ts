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
import { mapEntitiesToDesignDocModel } from "../../src/core/design-doc-model/mapping"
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
    if (req.url === "/api/ontology/v2/ask-data/canonical-fields" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(canonicalFieldsResponse))
      return
    }
    if (req.url !== "/api/ontology/v2/sql/parse" || req.method !== "POST") {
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
  code: "M_GMV",
  proposedId: "metric:M_GMV",
  name: "成交总额",
  fields: {
    name: "成交总额", meaning: "已支付订单金额", domain: "销售", caliber: "SUM(pay_amt)", usesCleaning: "—",
    grain: "订单", metricGrain: "订单", time: "pay_time", filter: "pay_status='PAID'",
    eventTimeField: "table:hive/olist_ods/ods_order/pay_time", timeGrain: "day", timeFieldSource: "explicit",
    source: "ods_order", unit: "元", precision: "2", owner: "data", sourceTable: "ods_order", remark: "成交总额指标备注",
    refresh: "daily", additivity: "additive", caliberVersion: "v1",
    validationSql: "-- @metric: M_GMV target=gmv name=成交总额 additivity=additive\nSELECT SUM(pay_amt) AS gmv FROM ods_order WHERE pay_time IS NOT NULL",
  },
}
const cleaning: DesignDocItem = {
  code: "c_dedupe", name: "订单去重",
  proposedId: "cleaning:v1/c_dedupe",
  fields: { name: "订单去重", phase: "dwd", action: "dedupe", target: "dwd_order", expression: "row_number=1", exception: "保留最新", priority: "10", version: "v1", remark: "订单去重规则备注", sourceTable: "ods_order", targetTable: "dwd_order", sourceFields: "order_id", targetFields: "order_id", targetLevel: "row", params: JSON.stringify({ keys: ["order_id"], keep: "latest" }), cleaningVersion: "v1", rulesetCode: "rs_order", validationSql: "-- @cleaning: c_dedupe action=dedupe rulesetCode=rs_order cleaningVersion=v1\nSELECT order_id, ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY pay_time DESC) AS rn FROM ods_order" },
}
const quality: DesignDocItem = {
  code: "Q_PAY_NOT_NULL", name: "支付金额非空",
  proposedId: "quality:Q_PAY_NOT_NULL",
  fields: { name: "支付金额非空", type: "NOT_NULL", target: "dwd_order.pay_amt", severity: "P0", expression: "pay_amt IS NOT NULL", handling: "reject", owner: "data", targetKind: "SourceField", trigger: "on-load", remark: "支付金额非空质检备注", validationSql: "-- @quality: Q_PAY_NOT_NULL type=NOT_NULL\nSELECT COUNT(*) AS abnormal_cnt FROM dwd_order o WHERE o.pay_amt IS NULL" },
}

beforeEach(async () => {
  if (!parseServer) {
    parseServer = nodeHttp.createServer((req, res) => {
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
  if (!result.ok) console.log('SCAFFOLD_ERROR', JSON.stringify(result))
  expect(result.ok).toBe(true)
  return result.data.artifact
}

describe("docs design-doc 闭环", () => {
  it("scaffold + upsert 五类条目后通过严格校验和现有提交映射", async () => {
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
    }, agent)
    expect(upserted).toMatchObject({ ok: true })

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(verified.model?.documentHash).toHaveLength(64)
    expect(designDocRecordGateIssues(verified.model!)).toEqual([])

    const firstHash = verified.documentHash
    const again = await host.call("docs_designDoc", { operation: "upsert", docPath, changes: [] }, agent)
    expect(again).toMatchObject({ ok: true })
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).documentHash).toBe(firstHash)

    const updated = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, unit: "千元", caliberVersion: "v2" } }],
    }, agent)
    expect(updated).toMatchObject({ ok: true })
    const after = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(after.model?.indicators[0]?.proposedId).toBe("metric:M_GMV")
    expect(after.model?.indicators[0]?.changeStatus).toBe("changed")
  })

  it("removed 条目保留 changeStatus 并进入现有提交/删除影响门禁", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const removed = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      collection: "indicators",
      items: [{ ...metric, changeStatus: "removed" }],
    }, agent)
    expect(removed).toMatchObject({ ok: true })
    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]).toMatchObject({ code: metric.code, changeStatus: "removed" })
    expect(fs.readFileSync(path.join(root, docPath), "utf8")).not.toContain(`| ${metric.code} |`)
    // removed 墓碑不产生门禁 issues；记录映射已随需求中心前端下线
    expect(designDocRecordGateIssues(verified.model!)).toEqual([])
  })

  it("条目顶层业务字段与常见别名会归一化到 fields，不再投影为空列", async () => {
    const docPath = await scaffold()
    const result = await host.call("docs_designDoc", {
      operation: "upsert",
      docPath,
      changes: [{
        collection: "qualityRules",
        items: [{
          code: "Q_TOP_LEVEL",
          name: "非空校验",
          proposedId: "quality:q_top_level",
          ruleType: "NOT_NULL",
          targetType: "字段",
          target: "olist_orders.order_id",
          severity: "P0",
          expression: "order_id IS NOT NULL",
          validationSql: "-- @quality: Q_TOP_LEVEL type=NOT_NULL\nSELECT COUNT(*) AS abnormal_cnt FROM olist_orders o WHERE o.order_id IS NULL",
          handling: "reject",
        }],
      }],
    }, agent)
    expect(result).toMatchObject({ ok: true, data: { ok: true } })
    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    const item = verified.model?.qualityRules[0]
    expect(item?.fields.type).toBe("NOT_NULL")
    expect(item?.fields.targetKind).toBe("字段")
    expect(fs.readFileSync(path.join(root, docPath), "utf8")).toContain("NOT_NULL")
  })

  it("design 轮写入分层与表映射并重写单文档第 2 部分；分层只在数仓设计部分定义", async () => {
    const docPath = await scaffold()
    const scaffolded = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(scaffolded).toContain("## 1. 分析需求")
    expect(scaffolded).toContain("## 2. 数仓设计")
    expect(scaffolded).toContain("### 1.4 指标定义")

    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{
          code: "DLV_ORDER", name: "订单明细交付",
          fields: { grain: "订单明细行", materializes: "M_GMV" },
        }] },
      ],
    }, agent)

    const invalid = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd", purpose: "明细" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "ads", table: "ads_order" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string } }
    expect(invalid.data.ok).toBe(false)
    expect(invalid.data.code).toBe("E_DESIGN_INVALID")

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [
        { code: "ods", purpose: "贴源" },
        { code: "dwd", purpose: "明细" },
        { code: "dws", purpose: "主题汇总" },
        { code: "ads", purpose: "应用" },
        { code: "dim", purpose: "维度" },
      ],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", engine: "hive", materializes: ["M_GMV"], expression: metric.fields.validationSql },
      ],
    }, agent) as { ok: boolean; data: { ok: boolean; design: { layers: unknown[]; tableMappings: unknown[] }; document: { artifact: string; migrated: boolean } } }
    expect(designed.data.ok).toBe(true)
    expect((designed.data.design.layers as Array<{ code: string }>).map(l => l.code)).toEqual(["ods", "dwd", "dws", "ads", "dim"])
    expect(designed.data.document.artifact).toBe(docPath)
    expect(designed.data.document.migrated).toBe(false)
    // 单文档路径为 docs/<域>/<域>_数仓设计.md，不再额外生成第二份文档
    expect(docPath).toBe("docs/ORDER/ORDER_数仓设计.md")

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("### 2.1 数仓分层")
    expect(text).toContain("### 2.5 值域定义")
    expect(text).toContain("### 2.6 字段层级")
    // 物理表只出现在第 2 部分「数仓设计」
    expect(text.indexOf("## 2. 数仓设计")).toBeLessThan(text.indexOf("dwd.dwd_olist_order_detail_d"))
    expect(text.slice(0, text.indexOf("## 2. 数仓设计"))).not.toContain("dwd.dwd_olist_order_detail_d")

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.tableMappings[0]).toMatchObject({ layer: "dwd", table: "dwd_olist_order_detail_d" })
    // 需求侧交付对象不再携带物理字段
    expect(verified.model?.deliveryObjects[0].fields.layer).toBeUndefined()
  })

  it("design 轮 purpose 缺省时自动回填标准分层定义，第 2 部分携带层定义与选层判据", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dws" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"], expression: metric.fields.validationSql },
      ],
    }, agent) as { ok: boolean; data: { ok: boolean; design: { layers: Array<{ code: string; purpose?: string }> } } }
    expect(designed.data.ok).toBe(true)

    const purposes = Object.fromEntries(designed.data.design.layers.map(layer => [layer.code, layer.purpose]))
    // 标准 DWD/DWS/ADS 定义已回填
    expect(purposes.dwd).toContain("业务过程")
    expect(purposes.dws).toContain("轻度聚合")
    expect(purposes.ads).toContain("应用")
    expect(purposes.dim).toContain("维度")

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("职责定义")
    expect(text).toContain("选层判据")
    expect(text).toContain("≥2 个指标或 ≥2 个应用共享同一聚合口径")
    expect(text).toContain("通用设计与覆盖原则")
    expect(text).toContain("可加性与防放大")
    expect(text).toContain("首单月 cohort")
    expect(text).toContain("共享汇总必须明确行粒度、唯一键、可加维度")
  })

  it("design 轮写入清洗/质检物理映射，2.3/2.4 按物理实现渲染并阻断未知规则", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        // 两条独立清洗规则必须各有身份：沿用同一条目的 proposedId 会被归并（见 mergeModelItems 身份去重）
        { collection: "cleaningRules", items: [cleaning, {
          ...cleaning,
          code: "c_fillna",
          name: "金额空值补零",
          proposedId: "cleaning:v1/c_fillna",
          fields: {
            ...cleaning.fields,
            name: "金额空值补零",
            validationSql: cleaning.fields.validationSql.replace("c_dedupe", "c_fillna"),
          },
        }] },
        { collection: "qualityRules", items: [quality] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行" } }] },
      ],
    }, agent)
    // 未知 ruleCode 阻断
    const invalid = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
      cleaningMappings: [{ ruleCode: "c_ghost", targetLayer: "dwd", targetTable: "dwd_ghost" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string; issues?: string[] } }
    expect(invalid.data.ok).toBe(false)
    expect(invalid.data.code).toBe("E_DESIGN_INVALID")
    expect((invalid.data.issues ?? []).join()).toContain("c_ghost")

    // 目标层未在 layers 声明阻断
    const invalidLayer = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
      cleaningMappings: [{ ruleCode: "c_dedupe", targetLayer: "ads", targetTable: "ads_x" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string; issues?: string[] } }
    expect(invalidLayer.data.ok).toBe(false)
    expect((invalidLayer.data.issues ?? []).join()).toContain("未在 layers 中声明")

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
      cleaningMappings: [{
        ruleCode: "c_dedupe",
        sourceTable: "ods.ods_order",
        targetLayer: "dwd",
        targetTable: "dwd.dwd_olist_order_dedupe_d",
        engine: "hive",
        expression: cleaning.fields.validationSql,
        validationSql: cleaning.fields.validationSql,
      }],
      qualityMappings: [{
        ruleCode: "Q_PAY_NOT_NULL",
        targetTable: "dwd_olist_order_dedupe_d",
        targetField: "pay_amt",
        ruleType: "NOT_NULL",
        severity: "P0",
        handling: "reject",
        trigger: "on-load",
        validationSql: quality.fields.validationSql,
        expression: quality.fields.validationSql,
      }],
    }, agent) as { ok: boolean; data: { ok: boolean; warnings?: string[]; design?: { cleaningMappings?: unknown[]; qualityMappings?: unknown[] } } }
    expect(designed.data.ok).toBe(true)
    // 未覆盖的清洗规则产生告警
    expect((designed.data.warnings ?? []).join()).toContain("c_fillna")

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    // 2.3/2.4 按物理实现渲染；目标表层前缀规范化不重复，2.4 不再输出检测表/检测字段列
    expect(text).toContain("dwd.dwd_olist_order_dedupe_d")
    expect(text).toContain("| Q_PAY_NOT_NULL | 支付金额非空 | NOT_NULL | -- @quality: Q_PAY_NOT_NULL type=NOT_NULL")
    expect(text).toContain("ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY pay_time DESC) AS rn")
    expect(text).toContain("未映射（待设计轮补充）")
    // 物理映射不出现在第 1 部分「分析需求」
    expect(text.slice(0, text.indexOf("## 2. 数仓设计"))).not.toContain("dwd.dwd_olist_order_dedupe_d")

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.cleaningMappings?.[0]).toMatchObject({ ruleCode: "c_dedupe", targetLayer: "dwd", targetTable: "dwd_olist_order_dedupe_d" })
    expect(verified.model?.design?.qualityMappings?.[0]).toMatchObject({ ruleCode: "Q_PAY_NOT_NULL", targetTable: "dwd_olist_order_dedupe_d", targetField: "pay_amt" })
  })

  it("design 轮缺 layers 拒绝、响应携带内联预检；finalize 门禁阻断引用不可解析的定稿", async () => {
    const docPath = await scaffold()
    const metricRegion: DesignDocItem = {
      ...metric,
      code: "M_REGION_GMV",
      proposedId: "metric:M_REGION_GMV",
      fields: { ...metric.fields, drill: "dim_olist_region", validationSql: metric.fields.validationSql.replace("M_GMV", "M_REGION_GMV") },
    }
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metricRegion] },
        { collection: "deliveryObjects", items: [
          { code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_REGION_GMV" } },
          { code: "DLV_REGION", name: "区域维度交付", proposedId: "delivery:olist/DLV_REGION", fields: { grain: "区域" } },
        ] },
      ],
    }, agent)

    // layers 为空确定性拒绝，不允许投影器隐式推断分层
    const noLayers = await host.call("docs_designDoc", {
      operation: "design", docPath,
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string; issues?: string[] } }
    expect(noLayers.data.ok).toBe(false)
    expect(noLayers.data.code).toBe("E_DESIGN_INVALID")
    expect((noLayers.data.issues ?? []).join()).toContain("layers 为空")

    // design #1：暂无 dim 映射时 drill 校验降级跳过，响应携带内联预检
    const tableMappingsBase = [
      {
        deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d",
        materializes: ["M_REGION_GMV"], expression: metricRegion.fields.validationSql, validationSql: metricRegion.fields.validationSql, sources: ["ods.ods_order_pay"],
      },
    ]
    const regionMetricDrills = [{
      metricCode: "M_REGION_GMV",
      sliceableBy: ["table:hive/dim/dim_olist_region/region_code"],
    }]
    const designed1 = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dim" }],
      tableMappings: tableMappingsBase,
      metricDrills: regionMetricDrills,
    }, agent) as { ok: boolean; data: { ok: boolean; preflight?: { ok: boolean }; preflightPassed?: boolean } }
    expect(designed1.data.ok).toBe(true)
    expect(designed1.data.preflight).toBeDefined()
    expect(designed1.data.preflightPassed).toBe(true)

    // design #2：dim 映射表名与 drill 不匹配 → 内联预检报错但不阻断写盘
    const designed2 = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dim" }],
      tableMappings: [...tableMappingsBase, { deliveryCode: "DLV_REGION", layer: "dim", table: "dim_olist_geo" }],
      metricDrills: regionMetricDrills,
    }, agent) as { ok: boolean; data: { ok: boolean; preflightPassed?: boolean } }
    expect(designed2.data.ok).toBe(true)
    expect(designed2.data.preflightPassed).toBe(false)

    // finalize 硬门禁：阻断定稿
    const finalize1 = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as {
      ok: boolean; data?: { ok: boolean; code?: string; passed?: boolean; issues?: Array<{ code: string }> }
    }
    expect(finalize1.data?.ok).toBe(false)
    expect(finalize1.data?.code).toBe("E_PREFLIGHT_FAILED")
    expect(finalize1.data?.passed).toBe(false)
    expect((finalize1.data?.issues ?? []).map(issue => issue.code).join()).toContain("unresolved-drill-reference")

    // design #3：dim 映射表名与 drill 对齐 → 内联预检通过
    const designed3 = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dim" }],
      tableMappings: [
        ...tableMappingsBase,
        { deliveryCode: "DLV_REGION", layer: "dim", table: "dim_olist_region", expression: "INSERT OVERWRITE TABLE dim_olist_region SELECT ..." },
      ],
      metricDrills: regionMetricDrills,
    }, agent) as { ok: boolean; data: { ok: boolean; preflightPassed?: boolean } }
    expect(designed3.data.ok).toBe(true)
    expect(designed3.data.preflightPassed).toBe(true)

    const finalize2 = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as {
      ok: boolean; data?: { ok: boolean; passed?: boolean }
    }
    expect(finalize2.data?.ok).toBe(true)
    expect(finalize2.data?.passed).toBe(true)

    // 2.2 渲染物化表达式与目标表，文档不再包含 2.5 交付对象与血缘
    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    const designPart = text.slice(text.indexOf("## 2. 数仓设计"))
    expect(designPart).toContain("物化表达式")
    expect(designPart).toContain("目标表")
    expect(designPart).toContain("SELECT SUM(pay_amt) AS gmv FROM ods_order WHERE pay_time IS NOT NULL")
    expect(designPart).not.toContain("交付对象与血缘")
  })

  it("design 轮归一物理引用/字段/词表并按规范投影第 2 部分", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{
        deliveryCode: "DLV_ORDER", layer: "dwd", table: "hive/olist_dwd/dwd_olist_order_detail_d",
        engine: "hive", grain: "订单明细行", materializes: ["M_GMV"], expression: metric.fields.validationSql,
        sources: ["hive/olist_ods/olist_order_items", "ods.ods_order"],
      }],
      cleaningMappings: [{
        ruleCode: "c_dedupe", sourceTable: "hive/olist_ods/olist_orders",
        targetLayer: "dwd", targetTable: "dwd.dwd_olist_order_detail_d",
        expression: cleaning.fields.validationSql, validationSql: cleaning.fields.validationSql,
      }],
      qualityMappings: [{
        ruleCode: "Q_PAY_NOT_NULL", targetTable: "hive/olist_dwd/dwd_olist_order_detail_d",
        targetField: "dwd_olist_order_detail_d.pay_amt",
        ruleType: "not_null", severity: "error", handling: "阻断", trigger: "daily",
        expression: quality.fields.validationSql, validationSql: quality.fields.validationSql,
      }],
    }, agent) as { data: { ok: boolean; preflightPassed?: boolean } }
    expect(designed.data.ok).toBe(true)
    expect(designed.data.preflightPassed).toBe(true)

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.tableMappings?.[0]).toMatchObject({
      layer: "dwd",
      table: "dwd_olist_order_detail_d",
      sources: ["olist_ods.olist_order_items", "ods.ods_order"],
    })
    expect(verified.model?.design?.cleaningMappings?.[0]).toMatchObject({
      sourceTable: "olist_ods.olist_orders", targetLayer: "dwd", targetTable: "dwd_olist_order_detail_d",
    })
    expect(verified.model?.design?.qualityMappings?.[0]).toMatchObject({
      targetTable: "dwd_olist_order_detail_d",
      targetField: "pay_amt",
      ruleType: "NOT_NULL", severity: "P0", handling: "reject", trigger: "periodic",
    })

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    // 2.2~2.4 固定列头
    expect(text).toContain("| 指标编码 | 指标名称 | 物化分层 | 引擎 | 目标表 | 物化表达式 | 统计粒度 | 来源表 | 时间绑定 | 依赖清洗规则 | 指标别名 | 可下钻维度 | 备注 |")
    expect(text).not.toContain("指标粒度")
    expect(text).toContain("| 规则编码 | 规则名称 | 动作 | 目标表 | 目标层级 | 实现表达式 | 异常处理 | 备注 |")
    expect(text).toContain("| 规则编码 | 规则名称 | 规则类型 | 实现表达式 | 阈值 | 严重级别 | 处置动作 | 触发方式 | 备注 |")
    // 文档只出现规范物理引用，不出现原始路径
    expect(text).toContain("dwd.dwd_olist_order_detail_d")
    expect(text).not.toContain("hive/olist_")
  })

  it("改口径不升版被阻断；清洗实现变更时提示复核指标口径版本", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)

    // 口径改了但 caliberVersion 仍是 v1 → 阻断
    const noBump = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliber: "SUM(pay_amt) + SUM(freight_value)" } }],
    }, agent) as { data: { ok: boolean; issues?: Array<{ code: string }> } }
    expect(noBump.data.ok).toBe(false)
    expect((noBump.data.issues ?? []).map(issue => issue.code)).toContain("E_VERSION_NOT_BUMPED")

    // 升版后放行
    const bumped = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliber: "SUM(pay_amt) + SUM(freight_value)", caliberVersion: "v2" } }],
    }, agent) as { data: { ok: boolean } }
    expect(bumped.data.ok).toBe(true)

    // 指标声明依赖 c_dedupe：清洗实现变更后，指标不升版必须被硬门禁拦住
    const declared = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliberVersion: "v3", usesCleaning: "c_dedupe" } }],
    }, agent) as { data: { ok: boolean } }
    expect(declared.data.ok).toBe(true)

    const blockedByDependency = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "cleaningRules",
      items: [{ ...cleaning, fields: { ...cleaning.fields, expression: "row_number()=1 and order_id is not null", cleaningVersion: "v2", predecessorCleaning: "v1" } }],
    }, agent) as { data: { ok: boolean; issues?: Array<{ code: string; message: string }> } }
    expect(blockedByDependency.data.ok).toBe(false)
    const dependencyIssue = (blockedByDependency.data.issues ?? []).find(issue => issue.code === "E_CALIBER_VERSION_NOT_BUMPED_FOR_CLEANING")
    expect(dependencyIssue?.message).toContain("c_dedupe")

    // 指标同步升版后放行，并提示受影响指标清单
    const bumpedIndicator = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [{ ...metric, fields: { ...metric.fields, caliberVersion: "v4", usesCleaning: "c_dedupe" } }] },
        { collection: "cleaningRules", items: [{ ...cleaning, fields: { ...cleaning.fields, expression: "row_number()=1 and order_id is not null", cleaningVersion: "v2", predecessorCleaning: "v1" } }] },
      ],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(bumpedIndicator.data.ok).toBe(true)
    expect((bumpedIndicator.data.warnings ?? []).join()).toContain("需复核 caliberVersion")
  })

  it("upsert 失败响应携带「本次引入 / 存量遗留」分类与摘要", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)

    // 改口径不升版：自己引入的问题，应进 introduced
    const blocked = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliber: "SUM(pay_amt) * 2" } }],
    }, agent) as { data: { ok: boolean; introduced?: Array<{ code: string }>; preExisting?: Array<{ code: string }>; summary?: string } }
    expect(blocked.data.ok).toBe(false)
    expect((blocked.data.introduced ?? []).map(issue => issue.code)).toContain("E_VERSION_NOT_BUMPED")
    expect(blocked.data.preExisting).toEqual([])
    expect(blocked.data.summary).toBe("本次改动引入 1 条 / 存量遗留 0 条")
  })

  it("validate/finalize 与 design 响应都携带「新增 / 存量」split", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{
        deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d",
        materializes: ["M_GMV"], expression: metric.fields.validationSql, sources: ["ods.ods_order_pay"],
      }],
    }, agent) as { data: { ok: boolean; introduced?: unknown[]; preExisting?: unknown[]; summary?: string } }
    expect(designed.data.ok).toBe(true)
    expect(Array.isArray(designed.data.introduced)).toBe(true)
    expect(designed.data.summary).toMatch(/本次改动引入 \d+ 条 \/ 存量遗留 \d+ 条/)

    const first = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { issueSummary?: string; introduced?: unknown[]; preExisting?: unknown[] }
    }
    expect(first.data.issueSummary).toContain("首次校验")
    expect((first.data.introduced ?? []).length).toBeGreaterThan(0)
    expect(first.data.preExisting).toEqual([])

    const second = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { issueSummary?: string; introduced?: unknown[]; preExisting?: unknown[] }
    }
    expect(second.data.issueSummary).toContain("相对上次校验")
    expect(second.data.introduced).toEqual([])
    expect((second.data.preExisting ?? []).length).toBe((first.data.introduced ?? []).length)
  })

  it("design 轮整体替换时，被漏提的物理表给出删除审计告警", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const first = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"], expression: metric.fields.validationSql },
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order_extra", materializes: [], expression: "INSERT ... extra" },
      ],
    }, agent) as { data: { ok: boolean } }
    expect(first.data.ok).toBe(true)

    // 第二轮漏提 dwd_order_extra：整体替换语义下必须留下审计痕迹
    const second = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"], expression: metric.fields.validationSql },
      ],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(second.data.ok).toBe(true)
    expect((second.data.warnings ?? []).join()).toContain("dwd_order_extra")
    expect((second.data.warnings ?? []).join()).toContain("被移除")
  })

  it("旧 9 章文档在设计轮自动升级为单文档两部分，并搬运自由章节", async () => {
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
    model.deliveryObjects = [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }]
    const legacyDoc = projectDesignDocModel(model, base)
    model = normalizeDesignDocModel(model, { documentHash: sha256Text(legacyDoc) })
    const finalDoc = projectDesignDocModel(model, legacyDoc)
    fs.writeFileSync(absolute, finalDoc, "utf8")
    writeDesignDocModel(root, docPath, model)

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "dim" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"], expression: metric.fields.validationSql }],
    }, agent) as { ok: boolean; data: { ok: boolean; document?: { migrated: boolean }; code?: string; issues?: unknown } }
    if (!designed.data.ok) console.log('LEGACY_DESIGN_ERROR', JSON.stringify(designed))
    expect(designed.data.ok).toBe(true)
    expect(designed.data.document?.migrated).toBe(true)

    const text = fs.readFileSync(absolute, "utf8")
    expect(text).toContain("## 1. 分析需求")
    expect(text).toContain("把订单数据接入数仓。")
    expect(text).toContain("T+1。")
    expect(text).toContain("### 2.1 数仓分层")
    // 旧格式章节标题不再存在
    expect(text).not.toContain("## 5. 指标定义")
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).ok).toBe(true)
  })

  it("旧 deliveryObjects 物理字段读取时自动迁移到 design.tableMappings", async () => {
    const docPath = await scaffold()
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "deliveryObjects", items: [{
        code: "DLV_LEGACY", name: "旧交付对象",
        fields: { grain: "订单", layer: "dwd", deliveredTable: "dwd.dwd_olist_order_old_d", engine: "hive", materializes: "M_A, M_B" },
      }] }],
    }, agent)
    if (!(upserted as { ok?: boolean }).ok) console.log('LEGACY_UPSERT_ERROR', JSON.stringify(upserted))
    expect(upserted).toMatchObject({ ok: true })
    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.tableMappings).toEqual([expect.objectContaining({
      code: "TM_01", deliveryCode: "DLV_LEGACY", layer: "dwd", table: "dwd_olist_order_old_d",
      engine: "hive", materializes: ["M_A", "M_B"],
    })])
    expect(verified.model?.design?.layers.map(layer => layer.code)).toContain("dwd")
    expect(verified.model?.deliveryObjects[0].fields.deliveredTable).toBeUndefined()
  })

  it("EntityCommit 映射生成类型化 proposedId，且不随机生成 code", () => {
    const mapped = mapEntitiesToDesignDocModel([
      { entityId: "metric_gmv", entityType: "Metric", payload: { name: "GMV", caliber: "SUM(pay_amt)" } },
      { entityId: "q_pay_null", entityType: "QualityRule", payload: { ruleType: "NOT_NULL" } },
    ])
    expect(mapped.items.indicators?.[0]).toMatchObject({ code: "metric_gmv", proposedId: "metric:metric_gmv" })
    expect(mapped.items.qualityRules?.[0]).toMatchObject({ code: "q_pay_null", proposedId: "quality:q_pay_null" })
  })

  it("受管 Agent 修改非托管章节后自动推进 hash，可继续写入结构化条目", async () => {
    const docPath = await scaffold()
    const found = await host.call("vds_searchBlocks", { artifact: docPath, pattern: "请描述业务背景" }, agent) as {
      ok: boolean; data: Array<{ blockId: string; docLine: number }>
    }
    expect(found.ok).toBe(true)
    const background = found.data[0]!
    const patched = await host.call("vds_patchLines", {
      patches: [{
        blockId: background.blockId,
        op: "replace",
        lineStart: background.docLine,
        lineEnd: background.docLine,
        newContent: ["背景说明由 Agent 经行级工具写入；不涉及托管表格。"],
      }],
    }, agent)
    expect(patched).toMatchObject({ ok: true })

    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    expect(upserted).toMatchObject({ ok: true, data: { ok: true } })
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).ok).toBe(true)
  })

  it("SQL 后端校验失败时不落盘，修复后写入；finalize 对失效回执同样阻断", async () => {
    const docPath = await scaffold()
    const documentPath = path.join(root, docPath)
    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const beforeDocument = fs.readFileSync(documentPath, "utf8")
    const beforeModel = fs.readFileSync(modelPath, "utf8")
    expect(fs.existsSync(modelPath)).toBe(true)

    parseResponder = () => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [{
        ...readyCandidate("M_GMV", "Metric"), status: "NEEDS_INPUT",
        requiredInputs: [{ path: "additivity", reason: "additivity 必填" }],
      }],
      unmapped: [], diagnostics: [], stats: {},
    })
    const rejected = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent) as { ok: boolean; data: { ok: boolean; code: string; issues: Array<{ itemRef: string; requiredInputs?: unknown[] }> } }
    expect(rejected.data.ok).toBe(false)
    expect(rejected.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(rejected.data.issues[0]).toMatchObject({ itemRef: "M_GMV", field: "additivity" })
    expect(rejected.data.issues[0]?.requiredInputs).toHaveLength(1)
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
    }, agent) as { ok: boolean; data: { ok: boolean } }
    expect(accepted.data.ok).toBe(true)
    const saved = loadVerifiedDesignDocModel({ workspace: root, docPath })
    const receipt = saved.model?.indicators[0]?.extra?.sqlRuleValidation as { contentHash: string; parserVersion: string }
    expect(receipt.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(receipt.parserVersion).toBe("sql-ontology-v1")
    const callsAfterAccepted = parseRequests.length

    await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent)
    expect(parseRequests.length, "未变化且回执有效时应复用，不重复请求后端").toBe(callsAfterAccepted)

    // 篡改模型中的 SQL 但保留旧 hash/投影会先被既有完整性门禁挡住；
    // 这里通过受管 upsert 修改 SQL，使内容 hash/投影合法但回执失效。
    const changedSql = metric.fields.validationSql.replace("SUM(pay_amt)", "SUM(pay_amt + freight_value)")
    parseResponder = () => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [], unmapped: [], diagnostics: [{ code: "SQL_PARSE_ERROR", severity: "error", message: "模拟解析失败" }], stats: {},
    })
    const tampered = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, validationSql: changedSql, caliberVersion: "v2" } }],
    }, agent) as { data: { ok: boolean; code: string } }
    expect(tampered.data.ok).toBe(false)
    expect(tampered.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(parseRequests.length).toBeGreaterThan(callsAfterAccepted)

    // 恢复可解析的新 SQL 并写入，然后模拟后端不可用；finalize 必须 fail closed。
    parseResponder = body => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [readyCandidate(String(body.code), String(body.entityType))],
      unmapped: [], diagnostics: [], stats: {},
    })
    const repaired = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, validationSql: changedSql, caliberVersion: "v2" } }],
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

  it("工具入参伪造/跨集合复制的 READY 回执不能绕过后端校验", async () => {
    const docPath = await scaffold()
    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const documentPath = path.join(root, docPath)
    const beforeDocument = fs.readFileSync(documentPath, "utf8")
    const beforeModel = fs.readFileSync(modelPath, "utf8")
    const forged = {
      schemaVersion: "sql-rule-validation/v1",
      parserVersion: "forged",
      contentHash: "a".repeat(64),
      validatedAt: "2026-01-01T00:00:00.000Z",
      catalogScope: "published",
      candidate: { entityType: "Metric", code: "M_GMV", status: "READY" },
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
    }, agent) as { data: { ok: boolean; code: string; issues: Array<{ code: string }> } }
    expect(forgedNew.data.ok).toBe(false)
    expect(forgedNew.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(forgedNew.data.issues[0]?.code).toBe("E_SQL_RULE_NEEDS_INPUT")
    expect(parseRequests.length).toBeGreaterThan(0)
    expect(fs.readFileSync(documentPath, "utf8")).toBe(beforeDocument)
    expect(fs.readFileSync(modelPath, "utf8")).toBe(beforeModel)

    // 先正常写入一条规则，再模拟调用方提交「内容未变但夹带伪造 receipt」。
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
    expect(parseRequests.length, "真实旧回执仍可复用时不应重复 parse").toBe(0)
    const afterReplay = JSON.parse(fs.readFileSync(modelPath, "utf8"))
    expect(afterReplay.indicators[0].extra.sqlRuleValidation).toEqual(genuineReceipt)

    // 跨集合复制的 receipt 即使 SQL 文本相同，也不能被指标条目复用。
    const savedBeforeCrossType = loadVerifiedDesignDocModel({ workspace: root, docPath })
    const current = savedBeforeCrossType.model!.indicators[0]!
    const source = ruleSqlForItem("indicators", current, savedBeforeCrossType.model!)!
    const crossTypeReceipt = {
      ...genuineReceipt,
      contentHash: genuineReceipt.contentHash,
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

  it("design 仅修改物理 mapping.expression 也必须重新校验，finalize 不复用旧回执", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const baseMapping = {
      deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order",
      materializes: ["M_GMV"], expression: metric.fields.validationSql,
    }
    const firstDesign = await host.call("docs_designDoc", {
      operation: "design", docPath, layers: [{ code: "dwd" }], tableMappings: [baseMapping],
    }, agent) as { data: { ok: boolean } }
    expect(firstDesign.data.ok).toBe(true)
    const isMetricSql = (body: Record<string, unknown>) => String(body.sql ?? "").trim() === metric.fields.validationSql.trim()
    const mappingLevelMetricParses = () => parseRequests
      .filter(isMetricSql)
      .filter(body => Object.keys((body.businessInputs ?? {}) as Record<string, unknown>).length === 1)
      .length
    expect(mappingLevelMetricParses(), "首次 design 应产生 mapping 级解析").toBeGreaterThan(0)
    if (process.env.DF_DEBUG_MAP) {
      const savedFirst = loadVerifiedDesignDocModel({ workspace: root, docPath })
      console.log("DEBUG_FIRST_MAPPING", JSON.stringify(savedFirst.model?.design?.tableMappings?.[0], null, 2))
    }

    parseRequests.length = 0
    const unchangedDesign = await host.call("docs_designDoc", {
      operation: "design", docPath, layers: [{ code: "dwd" }], tableMappings: [baseMapping],
    }, agent) as { data: { ok: boolean; sqlRuleValidation?: { checked?: number } } }
    expect(unchangedDesign.data.ok).toBe(true)
    // 未变化 mapping 的有效回执必须跨整体替换继承；规则级旧 SQL 也不应重 parse。
    expect(mappingLevelMetricParses(), "mapping 未变化且回执有效时不应重复 parse").toBe(0)
    expect(parseRequests.filter(isMetricSql).length, "规则级 M_GMV 不应重复 parse").toBe(0)

    parseResponder = () => ({
      parserVersion: "sql-ontology-v1",
      catalog: { scope: "published", publishVersion: 1, complete: true, partitions: [] },
      items: [], unmapped: [],
      diagnostics: [{ code: "SQL_PARSE_ERROR", severity: "error", message: "mapping 实现已变化，模拟失败" }],
      stats: {},
    })
    const changedSql = metric.fields.validationSql.replace("SUM(pay_amt)", "SUM(pay_amt + freight_value)")
    const changedMapping = await host.call("docs_designDoc", {
      operation: "design", docPath, layers: [{ code: "dwd" }],
      // 只改 expression、保留旧 validationSql：必须 parse 新 expression，旧 SQL 不能作为替身。
      tableMappings: [{ ...baseMapping, expression: changedSql }],
    }, agent) as { data: { ok: boolean; code: string; issues: Array<{ field?: string }> } }
    expect(changedMapping.data.ok).toBe(false)
    expect(changedMapping.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(changedMapping.data.issues[0]?.field).toContain("tableMappings/")
    const requestsForChangedMapping = parseRequests.filter(body => String(body.sql ?? "").includes("SUM(pay_amt + freight_value)"))
    expect(requestsForChangedMapping.length).toBeGreaterThan(0)
    expect(parseRequests.filter(isMetricSql).length, "仅 mapping 变化时不应重 parse 规则级旧 SQL").toBe(0)
    const saved = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(saved.model?.design?.tableMappings?.[0]?.expression).toBe(metric.fields.validationSql)

    // 伪造 mapping 回执不能通过 finalize 的 HMAC/内容复核。
    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const raw = JSON.parse(fs.readFileSync(modelPath, "utf8"))
    const mapping = raw.design.tableMappings[0]
    const genuine = mapping.extra.sqlRuleValidationByRule.M_GMV
    mapping.extra.sqlRuleValidationByRule.M_GMV = { ...genuine, contentHash: "a".repeat(64) }
    fs.writeFileSync(modelPath, JSON.stringify(raw, null, 2))
    const forgedFinalize = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as {
      data: { ok: boolean; code?: string; issues?: Array<{ itemRef?: string }> }
    }
    expect(forgedFinalize.data.ok).toBe(false)
    expect(forgedFinalize.data.code).toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(forgedFinalize.data.issues?.some(issue => issue.itemRef === "M_GMV")).toBe(true)
  })

  it("删除已签收 mapping 的全部回执后，finalize 必须重新校验而不是按历史映射豁免", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const mapping = {
      deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order",
      materializes: ["M_GMV"], expression: metric.fields.validationSql,
    }
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath, layers: [{ code: "dwd" }], tableMappings: [mapping],
    }, agent) as { data: { ok: boolean } }
    expect(designed.data.ok).toBe(true)

    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const raw = JSON.parse(fs.readFileSync(modelPath, "utf8"))
    delete raw.design.tableMappings[0].extra
    fs.writeFileSync(modelPath, JSON.stringify(raw, null, 2))

    parseRequests.length = 0
    const validated = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { ok: boolean; code?: string; sqlRuleValidation?: { checked: number } }
    }
    expect(validated.data.ok, JSON.stringify(validated.data)).toBe(true)
    expect(validated.data.code).not.toBe("E_SQL_RULE_VALIDATION_FAILED")
    expect(parseRequests.some(body => String(body.sql ?? "").trim() === metric.fields.validationSql.trim())).toBe(true)
    const saved = loadVerifiedDesignDocModel({ workspace: root, docPath })
    const savedMapping = saved.model?.design?.tableMappings?.[0] as unknown as {
      extra?: { sqlRuleValidationByRule?: Record<string, unknown> }
    }
    expect(savedMapping?.extra?.sqlRuleValidationByRule?.M_GMV).toBeTruthy()
  })

  it("同一 tableMapping 物化多个指标时回执按规则隔离，不互相覆盖", async () => {
    const docPath = await scaffold()
    const metric2: DesignDocItem = {
      ...metric,
      code: "M_ORDERS",
      proposedId: "metric:M_ORDERS",
      name: "订单数",
      fields: {
        ...metric.fields,
        name: "订单数",
        validationSql: "-- @metric: M_ORDERS target=cnt name=订单数 additivity=additive\nSELECT COUNT(order_id) AS cnt FROM ods_order",
      },
    }
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric, metric2] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单", materializes: "M_GMV,M_ORDERS" } }] },
      ],
    }, agent)
    const sql = "-- @metric: M_GMV target=gmv name=成交总额 additivity=additive\nSELECT SUM(pay_amt) AS gmv FROM ods_order"
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath, layers: [{ code: "dwd" }],
      tableMappings: [{
        code: "TM_MULTI", deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order",
        materializes: ["M_GMV", "M_ORDERS"], expression: sql,
      }],
    }, agent) as { data: { ok: boolean } }
    // 一段 SQL 只有 M_GMV 锚点，不能伪装成 M_ORDERS 的实现；必须明确阻断而不是只保留最后一个回执。
    expect(designed.data.ok).toBe(false)
    const saved = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(saved.model?.design?.tableMappings).toBeUndefined()
  })

  it("design 轮提交 ValueDomain / metricDrills / fieldHierarchies 并透传 sliceableBy 到后端 parse", async () => {
    const docPath = await scaffold()
    const drilledMetric: DesignDocItem = {
      ...metric,
      code: "M_REGION_TOTAL",
      proposedId: "metric:M_REGION_TOTAL",
      fields: {
        ...metric.fields,
        name: "区域成交额",
        drill: "客户州",
        validationSql: "-- @metric: M_REGION_TOTAL target=gmv name=区域成交额 additivity=additive\nSELECT SUM(pay_amt) AS gmv FROM ods_order",
      },
    }
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [drilledMetric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单", materializes: "M_REGION_TOTAL" } }] },
      ],
    }, agent)
    const stateField = "table:hive/dim/dim_olist_region/customer_state"
    const cityField = "table:hive/dim/dim_olist_region/customer_city"
    const statusField = "table:hive/dwd/dwd_olist_order_fact_d/order_status"
    parseRequests.length = 0
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dim" }],
      tableMappings: [{
        deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d",
        materializes: ["M_REGION_TOTAL"], expression: drilledMetric.fields.validationSql,
      }],
      valueDomains: [{
        name: "order_status",
        label: "订单状态",
        valueType: "string",
        values: [
          { code: "INIT", label: "待支付", aliases: ["未支付"], ordinal: 10 },
          { code: "PAID", label: "已支付", ordinal: 20 },
        ],
        usedBy: [statusField],
        remark: "订单状态码表",
      }],
      metricDrills: [{
        metricCode: "M_REGION_TOTAL",
        sliceableBy: [stateField, cityField],
      }],
      fieldHierarchies: [{ child: cityField, parent: stateField, remark: "城市归属州" }],
    }, agent) as { data: { ok: boolean; design: Record<string, unknown> } }
    expect(designed.data.ok).toBe(true)
    expect(designed.data.design.valueDomains).toEqual([expect.objectContaining({ name: "order_status", valueType: "string" })])
    expect(designed.data.design.metricDrills).toEqual([expect.objectContaining({
      metricCode: "M_REGION_TOTAL",
      sliceableBy: [stateField, cityField],
    })])
    expect(designed.data.design.fieldHierarchies).toEqual([expect.objectContaining({ child: cityField, parent: stateField })])

    const metricParse = parseRequests.find(body => String(body.sql ?? "").includes("@metric: M_REGION_TOTAL"))
    const inputs = (metricParse?.businessInputs as Record<string, Record<string, unknown>> | undefined)?.M_REGION_TOTAL
    expect(inputs?.sliceableBy).toEqual([stateField, cityField])
    expect(inputs?.drillPaths).toBeUndefined()

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("### 2.5 值域定义")
    expect(text).toContain("| order_status | 订单状态 | string |")
    expect(text).toContain("### 2.6 字段层级")
    expect(text).toContain("| dim.dim_olist_region.customer_city | dim.dim_olist_region.customer_state | 城市归属州 |")
    const metricRow = text.split("\n").find(line => line.startsWith("| M_REGION_TOTAL |"))
    expect(metricRow).toContain("dim.dim_olist_region.customer_state、dim.dim_olist_region.customer_city")

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.valueDomains?.[0]?.usedBy).toEqual([statusField])
  })

  it("1.4 有分析维度但 2.2 缺 sliceableBy 时 finalize 阻断定稿", async () => {
    const docPath = await scaffold()
    const drilledMetric: DesignDocItem = {
      ...metric,
      code: "M_MISSING_DRILL",
      proposedId: "metric:M_MISSING_DRILL",
      fields: {
        ...metric.fields,
        name: "缺下钻指标",
        drill: "客户州",
        validationSql: "-- @metric: M_MISSING_DRILL target=gmv name=缺下钻指标 additivity=additive\nSELECT SUM(pay_amt) AS gmv FROM ods_order",
      },
    }
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [drilledMetric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单", materializes: "M_MISSING_DRILL" } }] },
      ],
    }, agent)
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [{
        deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d",
        materializes: ["M_MISSING_DRILL"], expression: drilledMetric.fields.validationSql,
      }],
    }, agent) as { data: { ok: boolean; preflightPassed?: boolean } }
    expect(designed.data.ok).toBe(true)
    expect(designed.data.preflightPassed).toBe(false)
    const finalized = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as {
      data: { ok: boolean; code?: string; issues?: Array<{ code: string }> }
    }
    expect(finalized.data.ok).toBe(false)
    expect(finalized.data.code).toBe("E_PREFLIGHT_FAILED")
    expect((finalized.data.issues ?? []).map(issue => issue.code)).toContain("metric-drill-missing")
  })

  it("缺失、hash 过期、投影篡改和记录不完整均阻断", async () => {
    const missingPath = "docs/NONE/NONE_数仓设计.md"
    fs.mkdirSync(path.join(root, "docs/NONE"), { recursive: true })
    fs.writeFileSync(path.join(root, missingPath), "## 1. 文档信息\n", "utf8")
    const missing = loadVerifiedDesignDocModel({ workspace: root, docPath: missingPath })
    expect(missing.code).toBe("E_DESIGN_DOC_REQUIRED")

    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const documentPath = path.join(root, docPath)
    const original = fs.readFileSync(documentPath, "utf8")

    fs.appendFileSync(documentPath, "\n外部修改\n")
    const stale = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(["E_DESIGN_DOC_STALE", "E_DESIGN_DOC_DOC_HASH"]).toContain(stale.code)
    const blockedUpsert = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent)
    expect(blockedUpsert).toMatchObject({ ok: true, data: { ok: false, code: stale.code } })
    expect(fs.readFileSync(documentPath, "utf8")).toContain("外部修改")
    fs.writeFileSync(documentPath, original, "utf8")

    const originalModelRaw = fs.readFileSync(modelPath, "utf8")
    const model = JSON.parse(originalModelRaw)
    model.indicators[0].fields.caliber = "COUNT(1)"
    fs.writeFileSync(modelPath, JSON.stringify(model), "utf8")
    const tampered = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(tampered.ok).toBe(false)
    fs.writeFileSync(modelPath, originalModelRaw, "utf8")

    // 恢复合法模型后，缺少清洗必要业务字段的记录预检仍不得通过；
    // 给 C_BAD 可解析 SQL，让它越过新增 SQL 门禁并到达既有记录预检。
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [{
          code: "C_BAD", proposedId: "cleaning:olist/C_BAD",
          fields: {
            cleaningVersion: "v1", rulesetCode: "rs_bad", action: "filter-rows",
            validationSql: "-- @cleaning: C_BAD action=filter-rows rulesetCode=rs_bad cleaningVersion=v1\nSELECT order_id FROM ods_order o WHERE o.order_id IS NOT NULL",
          },
        }] },
      ],
    }, agent)
    const finalize = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { ok: boolean; data?: { ok: boolean; code?: string; passed: boolean; preflight: { ok: boolean; issues: unknown[] } } }
    expect(finalize.ok).toBe(true)
    expect(finalize.data?.passed).toBe(false)
    expect(finalize.data?.preflight.ok).toBe(false)
    expect(finalize.data?.preflight.issues.length).toBeGreaterThan(0)
  })
})
