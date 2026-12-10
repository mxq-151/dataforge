import { describe, expect, it } from "vitest"
import { preflightRequirementModel, type PreflightReferenceContext } from "../../src/core/requirement-model/preflight"
import type { RequirementModel } from "../../../theia-ext/src/common/requirement-model"

function modelWith(overrides: Partial<RequirementModel>): RequirementModel {
  return {
    schemaVersion: "requirement-model/v1",
    documentHash: "0".repeat(64),
    indicators: [{
      code: "M_ORD",
      name: "订单量",
      proposedId: "metric:olist_order_count",
      fields: {
        caliber: "COUNT(DISTINCT order_id)",
        sourceTable: "olist_orders",
        sourceFields: "olist_orders.order_id, olist_orders.order_purchase_timestamp",
        time: "TD_A",
        drill: "DIM_B",
      },
    }],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
    ...overrides,
  }
}

const context: PreflightReferenceContext = {
  publishedTables: ["olist_orders", "olist_order_items"],
  publishedDimensions: ["dim_geolocation", "dim_product"],
}

describe("preflight 业务引用真实性校验", () => {
  it("占位维度/时间值（DIM_B/TD_A）报 error", () => {
    const result = preflightRequirementModel(modelWith({}), context)
    const codes = result.issues.map(issue => issue.code)
    expect(codes).toContain("unresolved-drill-reference")
    expect(codes).toContain("unresolved-time-reference")
    expect(result.ok).toBe(false)
  })

  it("解析到设计映射 dim 层与来源字段后通过", () => {
    const result = preflightRequirementModel(modelWith({
      design: {
        layers: [{ code: "dim" }, { code: "ods" }],
        tableMappings: [{
          code: "TM_01", deliveryCode: "DLV_X", layer: "dim", table: "dim_product", materializes: [],
        }],
      },
      indicators: [{
        code: "M_ORD",
        name: "订单量",
        proposedId: "metric:olist_order_count",
        fields: {
          caliber: "COUNT(DISTINCT order_id)",
          sourceTable: "olist_orders",
          sourceFields: "olist_orders.order_purchase_timestamp",
          time: "order_purchase_timestamp（日/月）",
          drill: "dim.dim_geolocation, dim_product",
        },
      }],
    }), context)
    expect(result.issues.filter(issue => issue.severity !== "warning")).toEqual([])
    expect(result.ok).toBe(true)
  })

  it("无 ground truth 时：模型内可校验的 time 仍检查，drill/来源表检查跳过", () => {
    const result = preflightRequirementModel(modelWith({ design: undefined }))
    const codes = result.issues.map(issue => issue.code)
    expect(codes).toContain("unresolved-time-reference")
    expect(codes).not.toContain("unresolved-drill-reference")
    expect(codes).not.toContain("unresolved-source-table")
  })
})
