import { describe, expect, it } from "vitest"
import { buildStageContext } from "../../../src/core/onto/stage-context"
import type { DdlContext, ModelSpec } from "../../../src/core/onto/model-spec"

const context: DdlContext = {
  databaseName: "shop",
  tables: [
    {
      tableAssetId: "table:dim_customer",
      tableName: "dim_customer",
      tableComment: "客户维度",
      tableKind: "dim",
      businessDomains: ["customer"],
      columns: [
        { name: "customer_id", type: "bigint", nullable: false, primaryKey: true, fieldAssetId: "field:customer_id" },
        { name: "customer_name", type: "string", nullable: true, fieldAssetId: "field:customer_name" },
      ],
      constraints: [],
    },
    {
      tableAssetId: "table:fact_order",
      tableName: "fact_order",
      tableComment: "订单事实",
      tableKind: "fact",
      businessDomains: ["sales"],
      columns: [
        { name: "order_id", type: "bigint", nullable: false, primaryKey: true, fieldAssetId: "field:order_id" },
        { name: "customer_id", type: "bigint", nullable: false, fieldAssetId: "field:order_customer_id" },
      ],
      constraints: [
        { type: "FOREIGN KEY", name: "fk_orders_customer", columns: ["customer_id"], refTable: "dim_customer", refColumns: ["customer_id"] },
      ],
    },
  ],
  referencedTables: [{ tableAssetId: "table:ext_region", tableName: "ext_region", existingEntities: [] }],
  existingDomains: [{ domainCode: "sales", name: "销售" }],
}

const currentModel: ModelSpec = {
  specVersion: "model-spec/v1",
  domains: [{ domainCode: "customer", name: "客户" }],
  entities: [
    {
      entityCode: "dim_customer",
      name: "客户",
      entityKind: "master",
      domainCodes: ["customer"],
      representedBy: ["table:dim_customer"],
      naturalKey: ["customer_id"],
      attributes: [{ attributeCode: "customer_id", name: "客户ID", sourceFieldId: "field:customer_id", role: "natural_key", required: true }],
    },
    {
      entityCode: "fact_order",
      name: "订单",
      entityKind: "event",
      domainCodes: ["sales"],
      representedBy: ["table:fact_order"],
      naturalKey: ["order_id"],
      attributes: [{ attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", role: "natural_key", required: true }],
    },
  ],
  relations: [],
  concepts: [],
  openQuestions: [],
}

const entityUnits = [
  { index: 1, stage: "entities" as const, title: "实体类 · 全部表", tableAssetIds: ["table:dim_customer", "table:fact_order"], entityCodes: [] },
]
const attributeUnits = [
  { index: 1, stage: "attributes" as const, title: "属性 · 客户", tableAssetIds: ["table:dim_customer"], entityCodes: ["dim_customer"] },
  { index: 2, stage: "attributes" as const, title: "属性 · 订单", tableAssetIds: ["table:fact_order"], entityCodes: ["fact_order"] },
]
const relationUnits = [
  { index: 1, stage: "relations" as const, title: "关系 · 订单/客户", tableAssetIds: ["table:fact_order"], entityCodes: [] },
]

describe("buildStageContext", () => {
  it("实体阶段只返回表级信息与语义候选，不返回全量字段和约束", () => {
    const bundle = buildStageContext({ context, stage: "entities", unitIndex: 1, units: entityUnits })
    expect(bundle.tables.map((table) => table.tableName)).toEqual(["dim_customer", "fact_order"])
    expect(bundle.tables[0].columns).toBeUndefined()
    expect(bundle.tables[0].constraints).toBeUndefined()
    expect(bundle.tables[0].semanticSignals?.identityColumns.map(column => column.name)).toEqual([])
    expect(bundle.tables[1].semanticSignals).toMatchObject({ referenceTable: false })
    expect(bundle.note).toContain("semanticSignals")
    expect(bundle.entities).toBeUndefined()
    expect(bundle.entityIndex).toBeUndefined()
    expect(bundle.unit).toEqual({
      index: 1,
      total: 1,
      title: "实体类 · 全部表",
      tableAssetIds: ["table:dim_customer", "table:fact_order"],
      entityCodes: [],
    })
  })

  it("属性阶段只返回本 unit 实体与其承载表字段，不返回约束", () => {
    const bundle = buildStageContext({ context, stage: "attributes", unitIndex: 1, units: attributeUnits, currentModel })
    expect(bundle.entities?.map((entity) => entity.entityCode)).toEqual(["dim_customer"])
    expect(bundle.tables.map((table) => table.tableName)).toEqual(["dim_customer"])
    expect(bundle.tables[0].columns?.[1]).toEqual({
      name: "customer_name",
      type: "string",
      comment: null,
      nullable: true,
      primaryKey: false,
      fieldAssetId: "field:customer_name",
    })
    expect(bundle.tables[0].constraints).toBeUndefined()
    expect(bundle.entityIndex).toBeUndefined()
  })

  it("关系阶段返回实体索引与外键约束，不返回字段明细", () => {
    const bundle = buildStageContext({ context, stage: "relations", unitIndex: 1, units: relationUnits, currentModel })
    expect(bundle.entityIndex?.map((entity) => entity.entityCode)).toEqual(["dim_customer", "fact_order"])
    expect(bundle.tables).toHaveLength(1)
    expect(bundle.tables[0].tableName).toBe("fact_order")
    expect(bundle.tables[0].columns).toBeUndefined()
    expect(bundle.tables[0].constraints?.[0]).toEqual({
      type: "FOREIGN KEY",
      name: "fk_orders_customer",
      columns: ["customer_id"],
      refTable: "dim_customer",
      refColumns: ["customer_id"],
    })
    expect(bundle.tables[0].entityCodes).toEqual(["fact_order"])
    expect(bundle.tableDirectory?.map((item) => item.tableName)).toEqual(["dim_customer", "fact_order", "ext_region"])
    expect(bundle.referencedTables).toEqual([{ tableAssetId: "table:ext_region", tableName: "ext_region" }])
  })

  it("unitIndex 越界时报错", () => {
    expect(() => buildStageContext({ context, stage: "entities", unitIndex: 2, units: entityUnits })).toThrow(/unitIndex 越界/)
  })
})
