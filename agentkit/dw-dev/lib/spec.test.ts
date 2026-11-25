import { describe, expect, it } from "vitest"
import { buildContract } from "./contract"
import { buildDdl } from "./ddl"
import { buildSpecs, renderDesignDoc, renderEtlFile } from "./spec"
import { headerMissing } from "./ddl"
import { salesDataset } from "./testdata"

const dataset = salesDataset()
const contract = buildContract(dataset, dataset.domains[0], "销售")
const specs = buildSpecs(contract)
const ddl = buildDdl(contract)

describe("dw-dev spec", () => {
  it("generates an aggregate SELECT with time grouping", () => {
    const gmv = specs.specs.find((spec) => spec.code === "GMV")
    expect(gmv?.sql).toContain("sum(amount) AS gmv")
    expect(gmv?.sql).toContain("FROM dw.orders")
    expect(gmv?.sql).toContain("GROUP BY dt")
    expect(gmv?.target).toBe("dw.dm_sales_daily")
  })

  it("generates a ratio SELECT with NULLIF only when null handling is declared", () => {
    const rate = specs.specs.find((spec) => spec.code === "PAY_RATE")
    expect(rate?.sql).toContain("NULLIF(count(distinct o.order_id), 0)")
    expect(rate?.sql).toContain("FROM orders o join payment p on o.order_id = p.order_id")
    expect(rate?.caveats).toEqual([])
  })

  it("does not fabricate SQL for derived metrics", () => {
    const net = specs.specs.find((spec) => spec.code === "NET_GMV")
    expect(net?.sql).toBeUndefined()
    expect(net?.caveats.some((item) => item.startsWith("E_SPEC_DERIVED_MANUAL"))).toBe(true)
  })

  it("renders an ETL file with a guard-compliant header and every spec section", () => {
    const text = renderEtlFile(contract, specs.specs)
    expect(headerMissing(text)).toEqual([])
    expect(text).toContain("# 指标查询草案")
    expect(text).toContain("### 成交总额（GMV）")
    expect(text).toContain("### 净成交额（NET_GMV）")
    expect(text).toContain("未生成 SQL")
  })

  it("renders the 6-section design doc from the same contract", () => {
    const text = renderDesignDoc(contract, { specs: specs.specs, ddl })
    for (let index = 1; index <= 6; index += 1) {
      expect(text).toMatch(new RegExp(`^## ${index}\\.`, "m"))
    }
    expect(text).toContain("dw.dm_sales_daily")
    expect(text).toContain("【阻断】Q: 渠道口径是否包含自然流量？")
    expect(text).toContain("E_DM_TABLE_DERIVED")
  })
})
