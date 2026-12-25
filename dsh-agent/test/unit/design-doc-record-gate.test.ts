import { describe, expect, it } from "vitest"
import { designDocRecordGateIssues } from "../../src/core/design-doc-model/record-gate"
import { DESIGN_DOC_SCHEMA_VERSION, type DesignDocModel } from "@dataforge/contracts"

function model(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: "a".repeat(64),
    indicators: [{
      code: "m001_sales", proposedId: "metric:dw/m001_sales",
      fields: { name: "销售额", definition: "订单成交金额合计", unit: "元", metricGrain: "订单", sourceTable: "olist_dwd.dwd_order", status: "拟新增" }
    }],
    cleaningRules: [{
      code: "cln_orders_id_not_null", proposedId: "cleaning:dw/cln_orders_id_not_null",
      fields: {
        phase: "ods", action: "filter-rows", sourceTable: "orders", targetTable: "orders",
        targetLevel: "row", params: JSON.stringify({ predicate: "id IS NOT NULL", keep: "reject" })
      }
    }],
    qualityRules: [{
      code: "q_orders_id_not_null", proposedId: "quality:dw/q_orders_id_not_null",
      fields: { type: "NOT_NULL", target: "orders.id", handling: "阻断", trigger: "on-load" }
    }],
    acceptanceItems: [{ code: "AC-1", name: "口径核对", fields: { criteria: "与汇总一致" } }],
    deliveryObjects: [{ code: "DO-1", name: "ADS 表", fields: { path: "sqls/ads/ads.sql" } }],
    openQuestions: []
  }
}

describe("设计文档条目结构门禁", () => {
  it("五类条目齐全且 ID 合法时不产生 issues", () => {
    expect(designDocRecordGateIssues(model())).toEqual([])
  })

  it("removed 条目保留原样，不因墓碑状态产生额外 issues", () => {
    const removed = model()
    removed.indicators[0].changeStatus = "removed"
    expect(designDocRecordGateIssues(removed)).toEqual([])
  })

  it("指标缺少资产/提议 ID 时阻断", () => {
    const invalid = model()
    delete invalid.indicators[0].proposedId
    const issues = designDocRecordGateIssues(invalid)
    expect(issues.some(issue => issue.code === "missing-stable-id" && issue.itemType === "indicators")).toBe(true)
  })

  it("2.3 参数 params 可选；ID 指向版本时仍报 unsupported-cleaning-version", () => {
    const noParams = model()
    noParams.cleaningRules[0].fields.params = JSON.stringify({})
    expect(designDocRecordGateIssues(noParams).some(issue => issue.code === "invalid-semantics")).toBe(false)

    const versioned = model()
    versioned.cleaningRules[0].proposedId = "cleaning:dw/cln_x/v1"
    expect(designDocRecordGateIssues(versioned).some(issue => issue.code === "unsupported-cleaning-version")).toBe(true)
  })


  it("清洗规则编码统一 [a-z][a-z0-9_]* 且与 cleaning: 资产 ID 末段一致", () => {
    const withDocCode = model()
    withDocCode.cleaningRules = [{
      code: "cln_zip_prefix_lpad",
      name: "邮编前缀补零",
      proposedId: "cleaning:cln_zip_prefix_lpad",
      fields: { action: "normalize-format", sourceTable: "olist_customers", targetTable: "dim_customer" },
    }]
    const issues = designDocRecordGateIssues(withDocCode).filter(issue => issue.itemType === "cleaningRules")
    expect(issues).toEqual([])

    const upperCode = model()
    upperCode.cleaningRules = [{
      code: "C01",
      name: "邮编前缀补零",
      proposedId: "cleaning:dw/C01",
      fields: { action: "normalize-format", sourceTable: "olist_customers", targetTable: "dim_customer" },
    }]
    expect(designDocRecordGateIssues(upperCode).some(issue => issue.code === "invalid-semantics")).toBe(true)
  })

  it("无域名路径的 cleaning: 资产 ID 也能取到干净末段", () => {
    const withoutDomain = model()
    withoutDomain.cleaningRules = [{
      code: "cln_city_normalize",
      name: "城市标准化",
      proposedId: "cleaning:cln_city_normalize",
      fields: { action: "normalize-format", sourceTable: "olist_customers", targetTable: "dim_customer" },
    }]
    expect(designDocRecordGateIssues(withoutDomain).filter(issue => issue.itemType === "cleaningRules")).toEqual([])
  })

  it("trigger 业务周期词（daily/monthly）归一为 periodic，不判非法", () => {
    const daily = model()
    daily.qualityRules[0].fields.trigger = "daily"
    expect(designDocRecordGateIssues(daily).filter(issue => issue.itemType === "qualityRules")).toEqual([])

    const monthly = model()
    monthly.qualityRules[0].fields.trigger = "每月"
    expect(designDocRecordGateIssues(monthly).filter(issue => issue.itemType === "qualityRules")).toEqual([])
  })

  it("trigger 无法归一（whenever）仍阻断", () => {
    const invalid = model()
    invalid.qualityRules[0].fields.trigger = "whenever"
    const issues = designDocRecordGateIssues(invalid).filter(issue => issue.itemType === "qualityRules")
    expect(issues.some(issue => issue.message.includes("trigger 非法"))).toBe(true)
  })

  it("空模型报 unparseable，避免把空数组误当作明确清空", () => {
    const empty = model()
    empty.indicators = []
    empty.cleaningRules = []
    empty.qualityRules = []
    const issues = designDocRecordGateIssues(empty)
    expect(issues.some(issue => issue.code === "unparseable")).toBe(true)
  })
})
