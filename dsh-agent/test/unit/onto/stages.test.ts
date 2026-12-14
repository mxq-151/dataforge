import { describe, expect, it } from "vitest"
import { planStage } from "../../../src/core/onto/stages"
import type { DdlContext, DdlContextConstraint, DdlContextTable, ModelSpec } from "../../../src/core/onto/model-spec"

const column = (name: string) => ({
  name,
  type: "string",
  nullable: false,
  primaryKey: name.endsWith("_id"),
  fieldAssetId: `field:${name}`,
})

const fk = (columns: string[], refTable: string, refColumns: string[]): DdlContextConstraint => ({
  type: "FOREIGN KEY",
  name: `fk_${columns.join("_")}`,
  columns,
  refTable,
  refColumns,
})

const table = (
  tableName: string,
  tableKind: string,
  columns: string[],
  constraints: DdlContextConstraint[] = [],
  businessDomains: string[] = [],
): DdlContextTable => ({
  tableAssetId: `table:${tableName}`,
  tableName,
  tableKind,
  businessDomains,
  columns: columns.map(column),
  constraints,
})

const context: DdlContext = {
  tables: [
    table("dim_customer", "dim", ["customer_id"], [], ["customer"]),
    table("dim_product", "dim", ["product_id"], [], ["sales"]),
    table(
      "fact_order",
      "fact",
      ["order_id", "customer_id", "product_id"],
      [fk(["customer_id"], "dim_customer", ["customer_id"]), fk(["product_id"], "dim_product", ["product_id"])],
      ["sales"],
    ),
    table(
      "fact_order_item",
      "fact",
      ["item_id", "order_id", "product_id"],
      [fk(["order_id"], "fact_order", ["order_id"]), fk(["product_id"], "dim_product", ["product_id"])],
      ["sales"],
    ),
    table("fact_payment", "fact", ["payment_id", "order_id"], [fk(["order_id"], "fact_order", ["order_id"])], ["payment"]),
    table("dim_date", "dim", ["date_id"]),
  ],
  referencedTables: [],
  existingDomains: [
    { domainCode: "customer", name: "客户" },
    { domainCode: "sales", name: "销售" },
    { domainCode: "payment", name: "支付" },
  ],
}

const model: ModelSpec = {
  specVersion: "model-spec/v1",
  domains: [],
  entities: [
    {
      entityCode: "dim_customer",
      name: "客户",
      entityKind: "master",
      domainCodes: [],
      representedBy: ["table:dim_customer"],
      naturalKey: [],
      attributes: [],
    },
    {
      entityCode: "fact_order",
      name: "订单",
      entityKind: "event",
      domainCodes: [],
      representedBy: ["table:fact_order"],
      naturalKey: [],
      attributes: [],
    },
    {
      entityCode: "fact_order_item",
      name: "订单明细",
      entityKind: "relationship",
      domainCodes: [],
      representedBy: ["table:fact_order_item"],
      naturalKey: [],
      attributes: [],
    },
  ],
  relations: [],
  concepts: [],
  openQuestions: [],
}

describe("planStage", () => {
  it("实体阶段只按表分组，不携带字段，可整体成一个 unit", () => {
    const units = planStage(context, "entities", null, { maxTablesPerUnit: 10 })
    expect(units).toHaveLength(1)
    expect(units[0].stage).toBe("entities")
    expect(units[0].entityCodes).toEqual([])
    expect(units[0].tableAssetIds).toHaveLength(context.tables.length)
    expect(units[0].tableAssetIds).toContain("table:dim_date")
  })

  it("实体阶段超过单 unit 上限时切分且每张表只出现一次", () => {
    const units = planStage(context, "entities", null, { maxTablesPerUnit: 2 })
    const ids = units.flatMap((unit) => unit.tableAssetIds)
    expect(units).toHaveLength(3)
    expect(ids).toHaveLength(context.tables.length)
    expect(new Set(ids).size).toBe(context.tables.length)
  })

  it("属性阶段按实体分组，只关联实体自己的承载表", () => {
    const units = planStage(context, "attributes", model, { maxEntitiesPerUnit: 2 })
    expect(units).toHaveLength(2)
    expect(units[0].entityCodes).toEqual(["dim_customer", "fact_order"])
    expect(units[0].tableAssetIds.sort()).toEqual(["table:dim_customer", "table:fact_order"])
    expect(units[1].entityCodes).toEqual(["fact_order_item"])
    expect(units[1].tableAssetIds).toEqual(["table:fact_order_item"])
  })

  it("抽象/角色概念没有承载表时不生成属性 unit", () => {
    const withAbstract: ModelSpec = {
      ...model,
      entities: [
        ...model.entities,
        {
          entityCode: "agent",
          name: "交易参与者",
          entityKind: "master",
          entityNature: "abstract",
          abstract: true,
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [],
        },
      ],
    }
    const units = planStage(context, "attributes", withAbstract, { maxEntitiesPerUnit: 10 })
    expect(units.flatMap((unit) => unit.entityCodes)).toEqual(["dim_customer", "fact_order", "fact_order_item"])
  })

  it("当前模型没有实体时属性阶段返回空 unit", () => {
    const units = planStage(context, "attributes", null)
    expect(units).toEqual([])
  })

  it("关系阶段覆盖外键链路与孤立表，孤立表单独成为语义检查 unit", () => {
    const units = planStage(context, "relations", model, { maxRelationTablesPerUnit: 10 })
    expect(units).toHaveLength(2)
    expect(units[0].tableAssetIds.sort()).toEqual(
      ["table:dim_customer", "table:dim_product", "table:fact_order", "table:fact_order_item", "table:fact_payment"].sort(),
    )
    expect(units[1].tableAssetIds).toEqual(["table:dim_date"])
  })

  it("互相独立的外键链路拆成不同 unit", () => {
    const twoChains: DdlContext = {
      tables: [
        table("a", "dim", ["a_id", "b_id"], [fk(["b_id"], "b", ["b_id"])]),
        table("b", "dim", ["b_id"]),
        table("c", "dim", ["c_id", "d_id"], [fk(["d_id"], "d", ["d_id"])]),
        table("d", "dim", ["d_id"]),
        table("lonely", "dim", ["lonely_id"]),
      ],
      referencedTables: [],
      existingDomains: [],
    }
    const units = planStage(twoChains, "relations", model, { maxRelationTablesPerUnit: 10 })
    expect(units).toHaveLength(3)
    expect(units.map((unit) => unit.tableAssetIds.sort())).toEqual([
      ["table:a", "table:b"],
      ["table:c", "table:d"],
      ["table:lonely"],
    ])
  })

  it("只指向上下文外表的外键链路仍进入关系阶段", () => {
    const external: DdlContext = {
      tables: [
        table("fact_visit", "fact", ["visit_id", "org_id"], [fk(["org_id"], "ext_org", ["org_id"])]),
        table("dim_free", "dim", ["free_id"]),
      ],
      referencedTables: [{ tableAssetId: "table:ext_org", tableName: "ext_org", existingEntities: [] }],
      existingDomains: [],
    }
    const units = planStage(external, "relations", null)
    expect(units).toHaveLength(2)
    expect(units[0].tableAssetIds).toEqual(["table:fact_visit"])
    expect(units[1].tableAssetIds).toEqual(["table:dim_free"])
  })

  it("超过单 unit 上限的关系链路按顺序切分且不丢表", () => {
    const units = planStage(context, "relations", model, { maxRelationTablesPerUnit: 2 })
    const ids = units.flatMap((unit) => unit.tableAssetIds)
    expect(units).toHaveLength(4)
    expect(new Set(ids).size).toBe(6)
    expect(ids).toContain("table:dim_date")
  })
})
