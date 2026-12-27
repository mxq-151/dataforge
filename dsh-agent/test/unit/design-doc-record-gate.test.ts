import { describe, expect, it } from "vitest"
import { designDocRecordGateIssues } from "../../src/core/design-doc-model/record-gate"
import { DESIGN_DOC_SCHEMA_VERSION, type DesignDocModel } from "@dataforge/contracts"

function model(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    indicators: [{
      code: "m001_sales",
      fields: { name: "销售额", definition: "订单成交金额合计", unit: "元", metricGrain: "订单", sourceTable: "olist_dwd.dwd_order", status: "拟新增" },
    }],
    cleaningRules: [{
      code: "cln_orders_id_not_null",
      fields: {
        phase: "ods", action: "filter-rows", sourceTable: "orders", targetTable: "orders",
        targetLevel: "row", params: JSON.stringify({ predicate: "id IS NOT NULL", keep: "reject" }),
      },
    }],
    qualityRules: [{
      code: "q_orders_id_not_null",
      fields: { type: "NOT_NULL", target: "orders.id", handling: "阻断", trigger: "on-load" },
    }],
    acceptanceItems: [{ code: "AC-1", name: "口径核对", fields: { criteria: "与汇总一致" } }],
    deliveryObjects: [{ code: "DO-1", name: "ADS 表", fields: { path: "sqls/ads/ads.sql" } }],
    openQuestions: [],
  }
}

describe("设计文档条目结构门禁", () => {
  it("五类条目齐全且编码合法时不产生 issues", () => {
    expect(designDocRecordGateIssues(model())).toEqual([])
  })

  it("仅按 code + fields 做结构校验，GateIssueCode 收敛为 unparseable / invalid-semantics", () => {
    const invalid = model()
    invalid.indicators[0]!.code = "BadCode"
    const issues = designDocRecordGateIssues(invalid)
    expect(issues.every(issue => issue.code === "unparseable" || issue.code === "invalid-semantics")).toBe(true)
    expect(issues.some(issue => issue.code === "invalid-semantics" && issue.itemType === "indicators")).toBe(true)
  })

  it("指标缺少来源表 → invalid-semantics", () => {
    const invalid = model()
    delete invalid.indicators[0]!.fields.sourceTable
    const issues = designDocRecordGateIssues(invalid)
    expect(issues.some(issue => issue.code === "invalid-semantics" && issue.itemType === "indicators" && issue.message.includes("来源表"))).toBe(true)
  })

  it("2.3 参数 params 可选", () => {
    const noParams = model()
    noParams.cleaningRules[0]!.fields.params = JSON.stringify({})
    expect(designDocRecordGateIssues(noParams).some(issue => issue.code === "invalid-semantics")).toBe(false)
  })

  it("清洗规则编码统一 [a-z][a-z0-9_]*", () => {
    const withDocCode = model()
    withDocCode.cleaningRules = [{
      code: "cln_zip_prefix_lpad",
      name: "邮编前缀补零",
      fields: { action: "normalize-format", sourceTable: "olist_customers", targetTable: "dim_customer" },
    }]
    const issues = designDocRecordGateIssues(withDocCode).filter(issue => issue.itemType === "cleaningRules")
    expect(issues).toEqual([])

    const upperCode = model()
    upperCode.cleaningRules = [{
      code: "C01",
      name: "邮编前缀补零",
      fields: { action: "normalize-format", sourceTable: "olist_customers", targetTable: "dim_customer" },
    }]
    expect(designDocRecordGateIssues(upperCode).some(issue => issue.code === "invalid-semantics")).toBe(true)
  })

  it("质检 ruleType 经 2.8.2 qualityMappings 读取（2.4 不再要求 type 字段）", () => {
    const withMapping = model()
    withMapping.qualityRules = [{
      code: "q_orders_id_not_null",
      fields: { handling: "reject", trigger: "on-load" },
    }]
    expect(designDocRecordGateIssues(withMapping).some(issue => issue.message.includes("ruleType"))).toBe(true)
    withMapping.design = {
      layers: [{ code: "dwd" }],
      tableMappings: [],
      qualityMappings: [{ ruleCode: "q_orders_id_not_null", ruleType: "NOT_NULL", targetTable: "orders", targetField: "id" }],
    }
    expect(designDocRecordGateIssues(withMapping).some(issue => issue.message.includes("ruleType"))).toBe(false)
  })

  it("trigger 业务周期词（daily/monthly）归一为 periodic，不判非法", () => {
    const daily = model()
    daily.qualityRules[0]!.fields.trigger = "daily"
    expect(designDocRecordGateIssues(daily).filter(issue => issue.itemType === "qualityRules")).toEqual([])

    const monthly = model()
    monthly.qualityRules[0]!.fields.trigger = "每月"
    expect(designDocRecordGateIssues(monthly).filter(issue => issue.itemType === "qualityRules")).toEqual([])
  })

  it("trigger 无法归一（whenever）仍阻断", () => {
    const invalid = model()
    invalid.qualityRules[0]!.fields.trigger = "whenever"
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
