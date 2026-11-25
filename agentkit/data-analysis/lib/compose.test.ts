import { describe, expect, it } from "vitest"
import { composeSql } from "./compose"
import { analysisDataset } from "./testdata"

const dataset = analysisDataset()

describe("analysis compose", () => {
  it("composes a single aggregate SELECT with time grouping and limit", () => {
    const result = composeSql(dataset, { metricCodes: ["GMV"] })
    expect(result.sql).toContain("sum(amount) AS gmv")
    expect(result.sql).toContain("FROM dw.orders")
    expect(result.sql).toContain("GROUP BY dt")
    expect(result.sql).toContain("ORDER BY dt")
    expect(result.sql).toContain("LIMIT 200")
    expect(result.assumptions[0]).toContain("不执行 SQL")
    expect(result.caveats).toEqual([])
  })

  it("keeps expr metrics manual (v0.4: ratio 已移除，操作数映射转人工)", () => {
    const result = composeSql(dataset, { metricCodes: ["PAY_RATE"] })
    expect(result.sql).toBeUndefined()
    expect(result.caveats.some((item) => item.startsWith("E_COMPOSE_EXPR_MANUAL"))).toBe(true)
  })

  it("legacy ratio 旧形态提示改写为 expr，不静默拼 SQL", () => {
    const legacy = structuredClone(dataset)
    const rate = legacy.entities.find((entity) => entity.entityId === "m:rate")!
    rate.payload = {
      ...(rate.payload ?? {}),
      computation: {
        kind: "ratio",
        joinPath: "orders o join payment p on o.order_id = p.order_id",
        numerator: "count(distinct p.order_id)",
        denominator: "count(distinct o.order_id)",
        nullHandling: "分母为 0 时置空",
        formula: "numerator / denominator",
      },
    }
    const result = composeSql(legacy, { metricCodes: ["PAY_RATE"] })
    expect(result.sql).toBeUndefined()
    expect(result.caveats.some((item) => item.startsWith("E_COMPOSE_LEGACY_RATIO"))).toBe(true)
  })

  it("refuses to merge metrics from different sources and emits per-metric SQL", () => {
    const result = composeSql(dataset, { metricCodes: ["GMV", "REFUND_AMT"] })
    expect(result.sql).toBeUndefined()
    expect(result.caveats.some((item) => item.startsWith("E_COMPOSE_MULTI_SOURCE"))).toBe(true)
    expect(result.perMetric.every((item) => item.sql)).toBe(true)
  })

  it("keeps derived metrics manual and still composes the resolvable ones", () => {
    const result = composeSql(dataset, { metricCodes: ["GMV", "NET_GMV"] })
    expect(result.sql).toContain("sum(amount) AS gmv")
    const net = result.perMetric.find((item) => item.code === "NET_GMV")
    expect(net?.sql).toBeUndefined()
    expect(net?.caveats.some((item) => item.startsWith("E_COMPOSE_DERIVED_MANUAL"))).toBe(true)
  })

  it("applies validated time windows and rejects malformed dates", () => {
    const ok = composeSql(dataset, { metricCodes: ["GMV"], timeWindow: { start: "2026-01-01", end: "2026-02-01" } })
    expect(ok.sql).toContain("dt >= '2026-01-01'")
    expect(ok.sql).toContain("dt < '2026-02-01'")
    const bad = composeSql(dataset, { metricCodes: ["GMV"], timeWindow: { start: "2026/01/01" } })
    expect(bad.sql).not.toContain("2026/01/01")
    expect(bad.caveats.some((item) => item.startsWith("E_COMPOSE_TIME_INVALID"))).toBe(true)
  })

  it("uses registered dimension columns and reports unregistered ones", () => {
    const ok = composeSql(dataset, { metricCodes: ["GMV"], dimensions: ["channel"] })
    expect(ok.sql).toContain("  channel,")
    expect(ok.sql).toContain("GROUP BY dt, channel")
    const bad = composeSql(dataset, { metricCodes: ["GMV"], dimensions: ["region"] })
    expect(bad.sql).not.toContain("region")
    expect(bad.caveats.some((item) => item.startsWith("E_COMPOSE_DIM_UNRESOLVED"))).toBe(true)
  })

  it("reports unknown metrics without fabricating SQL", () => {
    const result = composeSql(dataset, { metricCodes: ["NOPE"] })
    expect(result.sql).toBeUndefined()
    expect(result.metrics).toEqual([])
    expect(result.caveats.some((item) => item.startsWith("E_METRIC_NOT_FOUND"))).toBe(true)
  })
})
