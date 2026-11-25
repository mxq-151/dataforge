import { describe, expect, it } from "vitest"
import { buildDomainView, summarizeDomainView } from "./model"
import { salesDataset } from "./testdata"

describe("本体实体 → 域视图", () => {
  it("按关系投影表/字段、指标、维度、交付对象与时效", () => {
    const dataset = salesDataset()
    const view = buildDomainView(dataset, dataset.domains[0], "销售")

    expect(view.tables.map((table) => table.display)).toEqual(["dw.customers", "dw.orders"])
    const orders = view.tables.find((table) => table.name === "orders")!
    expect(orders.fields.map((field) => field.column)).toEqual(["order_id", "amount", "dt"])
    expect(orders.kind).toBe("fact")

    expect(view.metrics.map((metric) => metric.code)).toEqual(["GMV", "PAY_RATE"])
    const gmv = view.metrics[0]
    expect(gmv.sourceFields[0].display).toBe("dw.orders.amount")
    expect(gmv.timeField).toBe("dw.orders.dt")
    expect(gmv.dimensions.map((dimension) => dimension.name)).toEqual(["渠道"])
    expect(gmv.computation).toMatchObject({ kind: "agg", agg: "sum" })

    const rate = view.metrics[1]
    expect(rate.computation.kind).toBe("expr")
    expect(rate.computation.nullHandling).toBe("分母为 0 时置空")

    expect(view.deliveryObjects[0].metricIds).toEqual(["m:gmv", "m:rate"])
    expect(view.qualityRules[0].remediation.action).toBe("阻断并告警")
    expect(view.acceptance[0].metricIds).toEqual(["m:gmv"])
    expect(view.timeRequirements[0].deadline).toBe("每日 09:00")
    expect(view.questions[0]).toMatchObject({ blocking: true, category: "caliber" })
    expect(view.goals[0].name).toBe("提升成交转化")
    expect(view.scenes[0].goalIds).toEqual(["goal:1"])
  })

  it("语义实体齐全时不产生阻断缺口", () => {
    const dataset = salesDataset()
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    expect(view.gaps.filter((gap) => gap.blocking)).toEqual([])
  })

  it("没有指标时给出阻断缺口，不伪造指标", () => {
    const dataset = salesDataset()
    dataset.entities = dataset.entities.filter((entity) => entity.entityType !== "Metric")
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    expect(view.metrics).toHaveLength(0)
    expect(view.gaps.find((gap) => gap.code === "E_NO_METRIC")).toMatchObject({ blocking: true, category: "caliber" })
  })

  it("表达式含除法但缺 nullHandling 即阻断", () => {
    const dataset = salesDataset()
    const metric = dataset.entities.find((entity) => entity.entityId === "m:rate")!
    metric.payload = {
      ...(metric.payload ?? {}),
      computation: { kind: "expr", formula: "x / y", operands: { x: {}, y: {} } },
    }
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    const gap = view.gaps.find((item) => item.code === "E_EXPR_DIVISION_NULL")
    expect(gap?.blocking).toBe(true)
    expect(gap?.question).toContain("nullHandling")
  })

  it("weak 域进入缺口但不阻断（未验证范围由快照级问题统一呈现）", () => {
    const dataset = salesDataset()
    dataset.domains[0] = { ...dataset.domains[0], weak: true, weakReasons: ["共享维表未登记"] }
    dataset.issues = [
      { code: "E_UNVERIFIED_SCOPE", severity: "warning", message: "1 个实体失效暂缓", entityIds: ["m:gmv"] },
    ]
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    expect(view.gaps.find((gap) => gap.code === "E_WEAK_DOMAIN")).toMatchObject({ blocking: false, category: "source-attribution" })
  })

  it("字段缺类型/注释会被识别为数据质量缺口", () => {
    const dataset = salesDataset()
    delete dataset.entities.find((entity) => entity.entityId === "f:dt")!.payload
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    expect(view.gaps.find((gap) => gap.code === "E_FIELD_INCOMPLETE")).toMatchObject({ category: "data-quality" })
  })
})

describe("summarizeDomainView：req-domain 精简返回层", () => {
  it("只带实体名单与计数，不带字段/口径明细，gaps 完整保留", () => {
    const dataset = salesDataset()
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    const summary = summarizeDomainView(view)

    expect(summary.tables).toEqual([
      { id: "t:customers", display: "dw.customers", kind: "dim", fields: 1 },
      { id: "t:orders", display: "dw.orders", kind: "fact", fields: 3 },
    ])
    expect(summary.metrics).toEqual([
      { id: "m:gmv", code: "GMV", name: "成交总额", computation: "agg", sourceFields: 1 },
      { id: "m:rate", code: "PAY_RATE", name: "支付成功率", computation: "expr", sourceFields: 1 },
    ])
    expect(summary.dimensions[0]).toEqual({ id: "dim:channel", code: "channel", name: "渠道" })
    expect(summary.acceptance[0]).toEqual({ id: "acc:1", code: "A1", name: "GMV 对账一致" })
    expect(summary.questions).toBe(1)
    expect(JSON.stringify(summary)).not.toContain('"comment"')
    expect(JSON.stringify(summary)).not.toContain('"fields":[')
  })

  it("精简体明显小于整份视图", () => {
    const dataset = salesDataset()
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    const full = JSON.stringify(view)
    const brief = JSON.stringify(summarizeDomainView(view))
    expect(brief.length).toBeLessThan(full.length / 2)
  })

  it("超大域的表/指标清单主动截断到 30 并保留总数", () => {
    const dataset = salesDataset()
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    const bigView = {
      ...view,
      tables: Array.from({ length: 45 }, (_, index) => ({
        id: `t:${index}`,
        display: `dw.t${index}`,
        kind: "fact",
        fields: [view.tables[0].fields[0]],
      })),
      metrics: Array.from({ length: 50 }, (_, index) => ({
        ...view.metrics[0],
        id: `m:${index}`,
        code: `M${index}`,
      })),
    }
    const summary = summarizeDomainView(bigView)
    expect(summary.tables).toHaveLength(30)
    expect(summary.tablesTotal).toBe(45)
    expect(summary.metrics).toHaveLength(30)
    expect(summary.metricsTotal).toBe(50)
  })
})
