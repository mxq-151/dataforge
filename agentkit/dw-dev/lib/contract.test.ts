import { describe, expect, it } from "vitest"
import { buildContract } from "./contract"
import { salesDataset } from "./testdata"

const dataset = salesDataset()
const domain = dataset.domains[0]

describe("dw-dev contract", () => {
  it("projects tables, metrics, delivery objects from the ontology snapshot", () => {
    const contract = buildContract(dataset, domain, "销售")
    expect(contract.projectKey).toBe("proj")
    expect(contract.snapshotId).toBe("snap-1")
    expect(contract.domain).toMatchObject({ code: "sales", dirName: "销售", db: "dw" })
    expect(contract.tables.map((table) => table.display)).toEqual(["dw.customers", "dw.orders"])
    expect(contract.tables.find((table) => table.table === "orders")?.fields.map((field) => field.column)).toEqual([
      "order_id",
      "amount",
      "dt",
    ])
    expect(contract.metrics.map((metric) => metric.code)).toEqual(["GMV", "NET_GMV", "PAY_RATE"])
    expect(contract.deliveryObjects.map((item) => item.code)).toEqual(["DM_SALES_DAILY", "ADS_SALES"])
  })

  it("back-fills deliveryObjectCodes and keeps computation contract", () => {
    const contract = buildContract(dataset, domain, "销售")
    const gmv = contract.metrics.find((metric) => metric.code === "GMV")
    expect(gmv?.deliveryObjectCodes).toEqual(["DM_SALES_DAILY"])
    expect(gmv?.computation).toMatchObject({ kind: "agg", agg: "sum" })
    expect(gmv?.sourceFields[0]).toMatchObject({ table: "orders", column: "amount", db: "dw" })
    const rate = contract.metrics.find((metric) => metric.code === "PAY_RATE")
    expect(rate?.computation).toMatchObject({
      kind: "ratio",
      joinPath: "orders o join payment p on o.order_id = p.order_id",
      numerator: "count(distinct p.order_id)",
      denominator: "count(distinct o.order_id)",
      nullHandling: "分母为 0 时置空",
    })
  })

  it("reports blocking gaps for incomplete computation and unmaterialized metrics", () => {
    const broken = salesDataset()
    broken.entities = broken.entities.map((entity) => {
      if (entity.entityId === "m:rate") {
        return { ...entity, payload: { ...entity.payload, computation: { kind: "ratio", numerator: "a" } } }
      }
      if (entity.entityId === "m:net") {
        return { ...entity, relations: { ...entity.relations, fromField: [] } }
      }
      return entity
    })
    const contract = buildContract(broken, domain, "销售")
    const codes = contract.gaps.map((gap) => gap.code)
    expect(codes).toContain("E_RATIO_INCOMPLETE")
    expect(codes).toContain("E_METRIC_NO_SOURCE_FIELD")
    expect(contract.gaps.find((gap) => gap.code === "E_RATIO_INCOMPLETE")?.blocking).toBe(true)
  })

  it("surfaces domain-level gaps instead of inventing entities", () => {
    const empty = salesDataset()
    const emptyDomain = { ...domain, tableIds: [] }
    empty.entities = empty.entities.filter(
      (entity) => entity.entityType !== "SourceEntity" && entity.entityType !== "Metric" && entity.entityType !== "DeliveryObject",
    )
    const contract = buildContract(empty, emptyDomain, "空域")
    const codes = contract.gaps.map((gap) => gap.code)
    expect(codes).toEqual(expect.arrayContaining(["E_NO_TABLE", "E_NO_METRIC", "E_NO_DELIVERY_OBJECT"]))
    expect(contract.tables).toEqual([])
    expect(contract.metrics).toEqual([])
  })
})
