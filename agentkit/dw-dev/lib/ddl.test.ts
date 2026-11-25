import { describe, expect, it } from "vitest"
import { buildContract } from "./contract"
import { buildDdl, ddlFileName, headerMissing, renderDdlFile, sqlHeader } from "./ddl"
import { salesDataset } from "./testdata"

const dataset = salesDataset()
const contract = buildContract(dataset, dataset.domains[0], "销售")

describe("dw-dev ddl", () => {
  it("mirrors ODS tables with source columns and dt partition", () => {
    const build = buildDdl(contract)
    const orders = build.tables.find((table) => table.fqn === "dw.orders")
    expect(orders?.kind).toBe("ods")
    expect(orders?.columns.map((column) => column.name)).toEqual(["order_id", "amount", "dt"])
    expect(orders?.partitionColumns).toEqual(["dt"])
  })

  it("uses the declared DM table name and adds metric + audit columns", () => {
    const build = buildDdl(contract)
    const dm = build.tables.find((table) => table.fqn === "dw.dm_sales_daily")
    expect(dm?.columns.map((column) => column.name)).toEqual(["gmv", "pay_rate", "etl_time"])
    expect(dm?.columns.find((column) => column.name === "gmv")?.type).toBe("decimal(38,6)")
    expect(dm?.columns.find((column) => column.name === "pay_rate")?.type).toBe("decimal(18,6)")
    expect(dm?.partitionColumns).toEqual(["dt"])
  })

  it("derives the DM table name only with an explicit warning", () => {
    const build = buildDdl(contract)
    const ads = build.tables.find((table) => table.kind === "dm" && table.name.includes("ads"))
    expect(ads?.fqn).toBe("dw.dm_sales_ads_sales")
    expect(build.warnings).toContain(
      "E_DM_TABLE_DERIVED: 交付对象 ADS_SALES 未声明物理表名，按 dm_{域码}_{对象码} 推导为 dm_sales_ads_sales",
    )
  })

  it("marks unresolved dimensions and unknown types as warnings", () => {
    const dirty = buildContract(
      {
        ...dataset,
        entities: dataset.entities.map((entity) =>
          entity.entityId === "f:amount" ? { ...entity, payload: { ...entity.payload, type: "" } } : entity,
        ),
      },
      dataset.domains[0],
      "销售",
    )
    const build = buildDdl(dirty)
    expect(build.warnings.some((item) => item.startsWith("E_TYPE_DEFAULT"))).toBe(true)
    expect(build.warnings.some((item) => item.startsWith("E_DM_DIM_UNRESOLVED"))).toBe(true)
  })

  it("renders a guard-compliant header and stable file names", () => {
    const build = buildDdl(contract)
    const table = build.tables[0]
    const text = renderDdlFile(table, contract)
    expect(text.startsWith("/*")).toBe(true)
    expect(headerMissing(text)).toEqual([])
    expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${table.fqn}`)
    expect(ddlFileName(table)).toMatch(/^[a-z_][a-z0-9_]*\.sql$/)
  })

  it("detects missing required header keys", () => {
    const text = sqlHeader({ note: "x", engine: "hive", datasource: "dw_hive", dependencies: [], outputs: ["dw.t"] })
    expect(headerMissing(text)).toEqual([])
    expect(headerMissing("/*\n * @备注: x\n */")).toEqual(["@引擎", "@依赖", "@数据源", "@产出表"])
  })
})
