import { describe, expect, it } from "vitest"
import { buildDocView, summarizeDocView } from "./model"
import { salesModel, salesTableCustomers, salesTableOrders } from "./testdata"

describe("本体清单 → 单文档视图", () => {
  it("投影表/字段（含 PK/FK）、指标、业务域、业务实体/关系、血缘与术语", () => {
    const model = salesModel()
    const view = buildDocView(model, "销售")

    expect(view.tables.map((table) => table.display)).toEqual(["dw.customers", "dw.orders"])
    const orders = view.tables.find((table) => table.name === "orders")!
    expect(orders.fields.map((field) => field.column)).toEqual(["order_id", "amount", "dt"])
    expect(orders.fields[0].isPrimaryKey).toBe(true)
    expect(orders.fields[2].isPartition).toBe(true)
    expect(orders.kind).toBe("fact")

    expect(view.metrics.map((metric) => metric.code)).toEqual(["GMV", "PAY_RATE"])
    const gmv = view.metrics[0]
    expect(gmv.sourceFields).toEqual(["amount"])
    expect(gmv.computation).toMatchObject({ kind: "agg", agg: "sum" })

    const rate = view.metrics[1]
    expect(rate.computation.kind).toBe("expr")
    expect(rate.computation.nullHandling).toBe("分母为 0 时置空")

    expect(view.domains[0]).toMatchObject({ code: "sales", name: "销售" })
    expect(view.businessEntities.map((entity) => entity.code)).toEqual(["order", "customer"])
    expect(view.businessEntities[0]).toMatchObject({
      entityKind: "event",
      domainCodes: ["sales"],
      representedTables: ["dw.orders"],
    })
    expect(view.businessRelations[0]).toMatchObject({
      code: "order-customer",
      cardinality: "many_to_one",
      fromEntity: "订单",
      toEntity: "客户",
    })
    expect(view.lineageEdges[0]).toMatchObject({
      code: "orders-to-payment-summary",
      upstreamTable: "dw.orders",
      downstreamTable: "payment_summary",
      producedBy: "dolphinscheduler/payment_daily_etl",
    })
    expect(view.deliveryObjects[0].deliveredTables).toEqual(["dw.orders"])
    expect(view.acceptanceItems[0].deliveryObjects).toEqual(["销售看板"])
    expect(view.terms[0]).toMatchObject({ code: "gmv", name: "成交总额" })
    expect(view.tasks[0].reads).toEqual(["table:c1/dw/orders"])
    expect(view.cleaningRules[0].id).toBe("cleaning:dw/order-cleanup/v1/rule-1")
  })

  it("信息齐全时不产生阻断缺口", () => {
    const model = salesModel()
    const view = buildDocView(model, "销售")
    expect(view.gaps.filter((gap) => gap.blocking)).toEqual([])
  })

  it("没有指标时给出阻断缺口，不伪造指标", () => {
    const model = salesModel({ metrics: [], metricTotal: 0 })
    const view = buildDocView(model, "销售")
    expect(view.metrics).toHaveLength(0)
    expect(view.gaps.find((gap) => gap.code === "E_NO_METRIC")).toMatchObject({ blocking: true, category: "caliber" })
  })

  it("多表无字段时派生 gap 聚合为一条（2026-11-27：24 条逐表罗列曾是第 9 章噪音）", () => {
    const model = salesModel({
      tables: [{ ...salesTableCustomers(), fields: [] }, { ...salesTableOrders(), fields: [] }],
    })
    const view = buildDocView(model, "销售")
    const noField = view.gaps.filter((gap) => gap.code === "E_TABLE_NO_FIELD")
    expect(noField).toHaveLength(1)
    expect(noField[0].question).toContain("2 张表没有字段信息")
    expect(noField[0].affects).toHaveLength(2)
    // 单表无字段仍保持逐条语义（含表名）
    const single = buildDocView(salesModel({ tables: [{ ...salesTableCustomers(), fields: [] }] }), "销售")
    const singleGap = single.gaps.find((gap) => gap.code === "E_TABLE_NO_FIELD")!
    expect(singleGap.question).toContain("dw.customers")
    expect(singleGap.affects).toHaveLength(1)
  })

  it("表达式含除法但缺 nullHandling 即阻断", () => {
    const model = salesModel()
    const metric = model.metrics.find((item) => item.assetId === "metric:dw/pay_rate")!
    metric.computation = { kind: "expr", formula: "x / y", operands: { x: {}, y: {} } }
    const view = buildDocView(model, "销售")
    const gap = view.gaps.find((item) => item.code === "E_EXPR_DIVISION_NULL")
    expect(gap?.blocking).toBe(true)
    expect(gap?.question).toContain("除零语义")
  })

  it("没有业务域/业务实体与场景/清洗与质量规则时给非阻断缺口", () => {
    const model = salesModel({
      domains: [],
      businessEntities: { items: [], total: 0 },
      analyticScenes: { items: [], total: 0 },
      cleaningRules: [],
      qualityRules: { items: [], total: 0 },
    })
    const view = buildDocView(model, "销售")
    expect(view.gaps.find((gap) => gap.code === "E_NO_BUSINESS_DOMAIN")?.blocking).toBe(false)
    expect(view.gaps.find((gap) => gap.code === "E_NO_BUSINESS_MODEL")?.blocking).toBe(false)
    expect(view.gaps.find((gap) => gap.code === "E_NO_CLEANING_RULE")?.blocking).toBe(false)
  })

  it("指标 sourceTable 不在表清单中时给数据可得性提示", () => {
    const model = salesModel()
    model.metrics[0].sourceTable = "ghost_table"
    const view = buildDocView(model, "销售")
    const gap = view.gaps.find((item) => item.code === "E_METRIC_SOURCE_TABLE_UNKNOWN")
    expect(gap?.blocking).toBe(false)
    expect(gap?.question).toContain("ghost_table")
  })

  it("字段缺类型/注释会被识别为数据质量缺口", () => {
    const model = salesModel()
    const dt = model.tables[1].fields.find((field) => field.column === "dt")!
    delete dt.type
    delete dt.comment
    const view = buildDocView(model, "销售")
    expect(view.gaps.find((gap) => gap.code === "E_FIELD_INCOMPLETE")).toMatchObject({ category: "data-quality" })
  })

  it("表没有字段信息给缺口提示（可在平台手动补录）", () => {
    const model = salesModel()
    model.tables[1].fields = []
    const view = buildDocView(model, "销售")
    expect(view.gaps.find((gap) => gap.code === "E_TABLE_NO_FIELD")).toMatchObject({ category: "data-availability" })
  })

  it("装载截断/历史钉定 issues 进入 gaps（第 9 章素材）", () => {
    const model = salesModel({
      issues: [{ code: "E_TABLES_TRUNCATED", severity: "warning", message: "库表清单共 500 张，本次只装载 200 张" }],
    })
    const view = buildDocView(model, "销售")
    expect(view.gaps.find((gap) => gap.code === "E_TABLES_TRUNCATED")).toMatchObject({ blocking: false })
  })
})

describe("summarizeDocView：onto-context 精简返回层", () => {
  it("只带名单与计数，不带字段/口径明细，gaps 完整保留", () => {
    const model = salesModel()
    const view = buildDocView(model, "销售")
    const summary = summarizeDocView(view) as {
      tables: Array<{ id: string; display: string; fields: number }>
      metrics: Array<{ id: string; code: string; computation: string; sourceFields: number }>
      questions: number
      gaps: unknown[]
    }

    expect(summary.tables).toEqual([
      { id: "table:c1/dw/customers", display: "dw.customers", kind: "dim", db: "dw", fields: 1 },
      { id: "table:c1/dw/orders", display: "dw.orders", kind: "fact", db: "dw", fields: 3 },
    ])
    expect(summary.metrics).toEqual([
      { id: "metric:dw/gmv", code: "GMV", name: "成交总额", computation: "agg", sourceFields: 1 },
      { id: "metric:dw/pay_rate", code: "PAY_RATE", name: "支付成功率", computation: "expr", sourceFields: 1 },
    ])
    expect(JSON.stringify(summary)).not.toContain('"isPrimaryKey"')
    expect(JSON.stringify(summary)).not.toContain('"fields":[')
  })

  it("精简体明显小于整份视图", () => {
    const model = salesModel()
    const view = buildDocView(model, "销售")
    const full = JSON.stringify(view)
    const brief = JSON.stringify(summarizeDocView(view))
    expect(brief.length).toBeLessThan(full.length / 2)
  })

  it("超大清单的表/指标/业务实体主动截断到 30 并保留总数", () => {
    const model = salesModel()
    const view = buildDocView(model, "销售")
    const bigView = {
      ...view,
      tables: Array.from({ length: 45 }, (_, index) => ({
        ...view.tables[0],
        id: `t:${index}`,
        display: `dw.t${index}`,
      })),
      metrics: Array.from({ length: 50 }, (_, index) => ({
        ...view.metrics[0],
        id: `m:${index}`,
        code: `M${index}`,
      })),
      businessEntities: Array.from({ length: 40 }, (_, index) => ({ ...view.businessEntities[0], id: `e:${index}`, code: `E${index}` })),
    }
    const summary = summarizeDocView(bigView) as Record<string, unknown[]>
    expect(summary.tables).toHaveLength(30)
    expect(summary.tablesTotal).toBe(45)
    expect(summary.metrics).toHaveLength(30)
    expect(summary.metricsTotal).toBe(50)
    expect(summary.businessEntities).toHaveLength(30)
    expect(summary.businessEntitiesTotal).toBe(40)
  })
})
