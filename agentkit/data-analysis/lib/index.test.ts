import { describe, expect, it } from "vitest"
import { metricDetailByEntity, resolveMetric, sceneSummary, search } from "./index"
import { analysisDataset } from "./testdata"

const dataset = analysisDataset()

describe("analysis index", () => {
  it("searches by code, name and returns only core entities without a query", () => {
    const byCode = search(dataset, { query: "gmv" })
    expect(byCode.entries[0]).toMatchObject({ entityType: "Metric", code: "GMV" })
    const byName = search(dataset, { query: "支付成功率" })
    expect(byName.entries[0]).toMatchObject({ code: "PAY_RATE" })
    const core = search(dataset)
    expect(core.entries.some((entry) => entry.entityType === "SourceField")).toBe(false)
    expect(core.entries.some((entry) => entry.entityType === "Metric")).toBe(true)
  })

  it("filters search by type and domain", () => {
    const metrics = search(dataset, { types: ["Metric"], domainCode: "sales" })
    expect(metrics.entries.map((entry) => entry.code)).toEqual(["GMV", "NET_GMV", "PAY_RATE", "REFUND_AMT"])
    expect(search(dataset, { domainCode: "other" }).entries).toEqual([])
  })

  it("resolves a metric with source fields, dimensions, scenes and goals", () => {
    const resolved = resolveMetric(dataset, "gmv")
    expect(resolved.metric?.code).toBe("GMV")
    expect(resolved.metric?.sourceFields.map((field) => field.display)).toEqual(["dw.orders.amount", "dw.orders.dt"])
    expect(resolved.metric?.dimensions).toEqual([{ code: "channel", name: "渠道", column: "channel" }])
    expect(resolved.metric?.scenes).toEqual([{ code: "S1", name: "销售日报" }])
    expect(resolved.metric?.goals).toEqual([{ code: "G1", name: "提升渠道转化" }])
    expect(resolved.metric?.deliveryObjects.map((item) => item.table)).toEqual(["dm_sales_daily"])
    expect(resolved.metric?.caveats).toEqual([])
  })

  it("attaches quality rules and open questions by affected field", () => {
    const rate = resolveMetric(dataset, "PAY_RATE").metric
    expect(rate?.qualityRules).toEqual([{ ruleType: "not_null", severity: "P1", description: "订单ID非空" }])
    expect(rate?.openQuestions).toEqual([])
    const gmv = resolveMetric(dataset, "GMV").metric
    expect(gmv?.openQuestions).toEqual([{ code: "Q1", question: "渠道口径是否包含自然流量？", blocking: false }])
  })

  it("reports caveats for unmaterialized metrics instead of hiding them", () => {
    const net = resolveMetric(dataset, "NET_GMV").metric
    expect(net?.caveats).toContain("E_METRIC_NOT_MATERIALIZED: 未被任何交付对象物化")
    expect(net?.computation.kind).toBe("derived")
    expect(net?.computation.derivedFromCodes).toEqual(["GMV"])
  })

  it("returns candidate metrics when the ref is partial", () => {
    const resolved = resolveMetric(dataset, "支付")
    expect(resolved.metric).toBeUndefined()
    expect(resolved.candidates.map((item) => item.code)).toEqual(["PAY_RATE"])
  })

  it("summarizes scenes with their goals", () => {
    expect(sceneSummary(dataset, "sales")).toEqual([
      { entityId: "scene:1", code: "S1", name: "销售日报", domainCode: "sales", goals: [{ code: "G1", name: "提升渠道转化" }] },
    ])
  })

  it("metricDetailByEntity keeps entity identity", () => {
    const entity = dataset.entities.find((item) => item.entityId === "m:gmv")
    expect(entity && metricDetailByEntity(dataset, entity).entityId).toBe("m:gmv")
  })
})
