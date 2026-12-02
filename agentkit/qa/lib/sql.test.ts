import { describe, expect, it } from "vitest"
import { buildSql, inlineParams, shiftTimeRange } from "./sql"
import type { QaQueryPlan } from "./types"

function basePlan(overrides: Partial<QaQueryPlan> = {}): QaQueryPlan {
  return {
    factTable: "dw.orders",
    datasourceId: 1,
    dialect: "mysql",
    metric: { metricCode: "gmv", agg: "sum", table: "dw.orders", column: "pay_amount", formula: null },
    joins: [
      {
        relationCode: "orders_customer",
        fromTable: "dw.orders",
        toTable: "dw.customer",
        on: [["customer_key", "customer_key"]],
        cardinality: "many_to_one",
        status: "RESOLVED",
      },
    ],
    timeRange: { field: "dt", from: "2026-11-02", to: "2026-12-02" },
    filters: [{ field: "region", op: "=", value: "华东", valueBasis: "value-resolution" }],
    groupBy: ["region"],
    orderBy: [{ field: "gmv", direction: "desc" }],
    limit: 200,
    columnRefs: {
      dt: { table: "dw.orders", column: "dt" },
      region: { table: "dw.customer", column: "region" },
      pay_amount: { table: "dw.orders", column: "pay_amount" },
    },
    warnings: [],
    ...overrides,
  }
}

describe("buildSql：模板与参数化", () => {
  it("按计划生成 SELECT/JOIN/WHERE/GROUP BY/ORDER BY/LIMIT，参数顺序稳定", () => {
    const built = buildSql(basePlan())
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.dialect).toBe("mysql")
    expect(built.sql).toContain("SELECT SUM(`t0`.`pay_amount`) AS `gmv`, `t1`.`region` AS `region`")
    expect(built.sql).toContain("FROM `dw`.`orders` AS `t0`")
    expect(built.sql).toContain("JOIN `dw`.`customer` AS `t1` ON `t0`.`customer_key` = `t1`.`customer_key`")
    expect(built.sql).toContain("WHERE `t0`.`dt` >= ? AND `t0`.`dt` <= ? AND `t1`.`region` = ?")
    expect(built.sql).toContain("GROUP BY `t1`.`region`")
    expect(built.sql).toContain("ORDER BY `gmv` DESC")
    expect(built.sql).toContain("LIMIT ?")
    expect(built.params).toEqual(["2026-11-02", "2026-12-02", "华东", 200])
    expect(inlineParams(built.sql, built.params)).toContain("`t1`.`region` = '华东'")
  })

  it("IN / LIKE 过滤参数化，不拼接字面值", () => {
    const built = buildSql(
      basePlan({
        filters: [
          { field: "region", op: "in", value: ["华东", "华南"], valueBasis: "value-resolution" },
          { field: "channel", op: "like", value: "线上%", valueBasis: "user-literal" },
        ],
        columnRefs: {
          dt: { table: "dw.orders", column: "dt" },
          region: { table: "dw.customer", column: "region" },
          channel: { table: "dw.orders", column: "channel" },
        },
      }),
    )
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.sql).toContain("`t1`.`region` IN (?, ?)")
    expect(built.sql).toContain("`t0`.`channel` LIKE ?")
    expect(built.params).toEqual(["2026-11-02", "2026-12-02", "华东", "华南", "线上%", 200])
    expect(built.sql).not.toContain("华东")
  })

  it("postgres 用双引号，方言不支持时明确失败", () => {
    const built = buildSql(basePlan({ dialect: "postgres" }))
    expect(built.ok).toBe(true)
    if (built.ok) expect(built.sql).toContain('SUM("t0"."pay_amount")')
    const unsupported = buildSql(basePlan({ dialect: "oracle" }))
    expect(unsupported.ok).toBe(false)
    if (!unsupported.ok) expect(unsupported.code).toBe("E_QA_SQL_INVALID")
  })

  it("表达式指标翻译公式，引用未知列时拒绝", () => {
    const ok = buildSql(
      basePlan({
        metric: {
          metricCode: "avg_price",
          agg: "expr",
          table: "dw.orders",
          column: "",
          formula: "sum(pay_amount)/count(order_id)",
        },
        groupBy: [],
        joins: [],
        filters: [],
        orderBy: [],
        columnRefs: {
          dt: { table: "dw.orders", column: "dt" },
          pay_amount: { table: "dw.orders", column: "pay_amount" },
          order_id: { table: "dw.orders", column: "order_id" },
        },
      }),
    )
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.sql).toContain("sum(`t0`.`pay_amount`)/count(`t0`.`order_id`)")
    expect(ok.ok && ok.params).toEqual(["2026-11-02", "2026-12-02", 200])

    const bad = buildSql(
      basePlan({
        metric: { metricCode: "bad", agg: "expr", table: "dw.orders", column: "", formula: "sum(secret_col)" },
        groupBy: [],
        joins: [],
        filters: [],
        orderBy: [],
      }),
    )
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.message).toContain("未知列")
  })

  it("非法标识符不会进入 SQL", () => {
    const built = buildSql(
      basePlan({
        columnRefs: { ...basePlan().columnRefs, region: { table: "dw.customer", column: "region; drop table x" } },
      }),
    )
    expect(built.ok).toBe(false)
    if (!built.ok) expect(built.code).toBe("E_QA_SQL_INVALID")
  })
})

describe("shiftTimeRange", () => {
  it("halve 收窄到后半段，double 扩到两倍", () => {
    const plan = basePlan()
    const half = shiftTimeRange(plan, "halve")
    expect(half?.timeRange?.to).toBe("2026-12-02")
    expect(half?.timeRange?.from).toBe("2026-11-17")
    const doubled = shiftTimeRange(plan, "double")
    expect(doubled?.timeRange?.from).toBe("2026-10-03")
  })

  it("没有时间窗时返回 null", () => {
    expect(shiftTimeRange(basePlan({ timeRange: null }), "halve")).toBeNull()
  })
})
