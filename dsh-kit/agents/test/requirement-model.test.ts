import { describe, expect, it } from "vitest"
import {
  REQUIREMENT_MODEL_SCHEMA_VERSION,
  createDocumentFromRequirementModel,
  projectRequirementModel,
  requirementModelPathForDoc,
  verifyRequirementModel,
  verifyRequirementProjection,
  type RequirementModel,
} from "../../../theia-ext/src/common/requirement-model"
import { validateDocument } from "../docs-agent/tools/validate"
import { preflightRequirementDocument } from "../docs-agent/lib/requirement-preflight"

function model(documentHash = "a".repeat(64)): RequirementModel {
  return {
    schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
    documentHash,
    indicators: [{
      code: "M001",
      proposedId: "metric:dw/M001",
      fields: {
        name: "销售额", meaning: "支付金额", domain: "sales", caliber: "SUM(amount)",
        grain: "天", time: "dt", drill: "区域", filter: "status='paid'", source: "orders",
        sourceFields: "amount", unit: "元", precision: "两位", owner: "张三", status: "拟新增",
      },
    }],
    cleaningRules: [{
      code: "cln_orders_id_not_null",
      proposedId: "cleaning:dw/cln_orders_id_not_null",
      fields: {
        phase: "ods", action: "filter-rows", sourceTable: "orders", targetTable: "orders",
        targetFields: "id", targetLevel: "row", expression: "id IS NOT NULL", exception: "告警",
        priority: "P0", version: "v1", rulesetCode: "RS_ORDERS", cleaningVersion: "v1",
        params: JSON.stringify({ predicate: "id IS NOT NULL", keep: "reject" }), status: "拟新增",
      },
    }],
    qualityRules: [{
      code: "q_orders_id_not_null",
      proposedId: "quality:dw/q_orders_id_not_null",
      fields: {
        type: "NOT_NULL", target: "orders.id", severity: "error", expression: "id IS NOT NULL",
        handling: "阻断", trigger: "on-load", owner: "李四", status: "拟新增",
      },
    }],
    acceptanceItems: [{
      code: "AC-001", name: "销售额核对", fields: { criteria: "与源表汇总一致" },
    }],
    deliveryObjects: [{
      code: "DO-001", name: "ADS 汇总表", fields: { path: "sqls/ads/ads_sales.sql" },
    }],
    openQuestions: [{ code: "Q1", question: "是否包含退款？", category: "caliber", blocking: true }],
  }
}

describe("requirement model path/schema", () => {
  it("从文档推导同目录 JSON，拒绝越界路径", () => {
    expect(requirementModelPathForDoc("docs/sales/sales_开发需求.md")?.modelPath)
      .toBe("docs/sales/sales_需求模型.json")
    expect(requirementModelPathForDoc("requirement-docs/sales/sales_开发需求.md")?.modelPath)
      .toBe("docs/sales/sales_需求模型.json")
    expect(requirementModelPathForDoc("docs/../secret/sales_开发需求.md")).toBeNull()
  })
})

describe("requirement model projection", () => {
  it("五类条目生成固定 9 章并通过结构与记录预检", () => {
    const source = model()
    const document = createDocumentFromRequirementModel(source, "sales")
      .replace("## 8. 数据模型与数仓分层设计\n\n（待补充）", "## 8. 数据模型与数仓分层设计\n\nODS/DWD/DWS 分层；来源映射、粒度、分区、调度齐全；M001、cln_orders_id_not_null、q_orders_id_not_null 均落位。")
    const mechanical = validateDocument(document)
    expect(mechanical.ok, JSON.stringify(mechanical.issues, null, 2)).toBe(true)
    expect(mechanical.metricCodes).toContain("M001")
    expect(mechanical.cleaningRuleCodes).toContain("cln_orders_id_not_null")
    expect(mechanical.qaRuleCodes).toContain("q_orders_id_not_null")

    const preflight = preflightRequirementDocument(document)
    expect(preflight.ok, JSON.stringify(preflight.issues, null, 2)).toBe(true)
    expect(document).toContain("AC-001")
    expect(document).toContain("DO-001")
    expect(document).toContain("Q1")
    expect(document).toContain("DATAFORGE_REQUIREMENT_MODEL_START")
  })

  it("投影幂等，外部局部修改会被识别", () => {
    const source = model()
    const document = createDocumentFromRequirementModel(source, "sales")
      .replace("## 8. 数据模型与数仓分层设计\n\n（待补充）", "## 8. 数据模型与数仓分层设计\n\nODS/DWD/DWS 来源 粒度 分区 调度 M001")
    expect(verifyRequirementProjection(source, document)).toEqual([])
    const second = projectRequirementModel(source, document)
    expect(second).toBe(document)

    const tampered = document.replace("SUM(amount)", "SUM(refund)")
    expect(verifyRequirementProjection(source, tampered).some((issue) =>
      issue.code === "E_REQUIREMENT_MODEL_PROJECTION_MISMATCH",
    )).toBe(true)
  })

  it("重复/非法 code、删除稳定 code 和 documentHash 不匹配均失败", () => {
    const duplicate = model()
    duplicate.indicators.push({ ...duplicate.indicators[0] })
    expect(verifyRequirementModel({ model: duplicate }).ok).toBe(false)

    const previous = model()
    const appended = model()
    appended.indicators.push({ ...previous.indicators[0], code: "M002", proposedId: "metric:dw/M002" })
    expect(verifyRequirementModel({ model: appended, previous }).ok).toBe(true)
    const renamed = model()
    renamed.indicators[0] = { ...renamed.indicators[0], code: "M003" }
    expect(verifyRequirementModel({ model: renamed, previous }).issues.some((issue) =>
      issue.code === "E_REQUIREMENT_MODEL_ID_IMMUTABLE",
    )).toBe(true)
    const next = model()
    next.indicators = []
    expect(verifyRequirementModel({ model: next, previous }).issues.some((issue) =>
      issue.code === "E_REQUIREMENT_MODEL_ID_IMMUTABLE",
    )).toBe(true)

    const document = createDocumentFromRequirementModel(model(), "sales")
    const mismatch = verifyRequirementModel({ model: model("b".repeat(64)), document, actualDocumentHash: "c".repeat(64) })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.issues.some((issue) => issue.code === "E_REQUIREMENT_MODEL_DOC_HASH")).toBe(true)
  })
})
