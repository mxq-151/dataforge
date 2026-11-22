/**
 * 第 1 章 schema 的目标来源字段：必须可选，保证旧 .work/sec1.json 兼容。
 */
import { describe, expect, it } from "vitest"
import { Chapter1Schema } from "./schema"

const BASE = {
  requirementId: "REQ-001",
  dataOwner: "交易数据组",
  businessGoal: "降低订单履约超时率",
  audiences: ["履约运营"],
  decisionScenes: ["每日超时订单跟踪"],
  expectedValue: "提升履约时效",
}

describe("Chapter1Schema：目标来源字段可选", () => {
  it("旧 payload 不含 goalSource/goalConfidence/goalEvidence 仍通过", () => {
    expect(Chapter1Schema.safeParse(BASE).success).toBe(true)
  })

  it("带 derived 目标与 evidence 通过", () => {
    const result = Chapter1Schema.safeParse({
      ...BASE,
      goalSource: "derived",
      goalConfidence: "medium",
      goalEvidence: [{ kind: "table", ref: "test_db.order_detail", note: "订单明细表" }],
    })
    expect(result.success).toBe(true)
  })

  it("非法 goalSource 被拒绝", () => {
    const result = Chapter1Schema.safeParse({ ...BASE, goalSource: "inferred" })
    expect(result.success).toBe(false)
  })
})
