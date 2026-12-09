import { describe, expect, it } from "vitest"
import { emptyModelSpec, normalizeModelSpec, type DdlContext, type ModelSpec } from "./model-spec"
import { completeModelFromDdl } from "./context-completion"
import { enumIndividualsFromComment } from "./semantic-signals"
import type { ModelSpecRelation } from "./model-spec"

const modelRelations = (model: ModelSpec, fromEntity: string, toEntity: string): ModelSpecRelation | undefined =>
  model.relations.find(relation => relation.fromEntity === fromEntity && relation.toEntity === toEntity && relation.evidence.length > 0)

const TABLE = "table:hive/olist_ods/olist_orders"
const ITEM_TABLE = "table:hive/olist_ods/olist_order_items"

const context: DdlContext = {
  databaseName: "olist_ods",
  tables: [
    {
      tableAssetId: TABLE,
      tableName: "olist_orders",
      tableComment: "订单",
      tableKind: "fact",
      businessDomains: [],
      columns: [
        { name: "order_id", type: "string", primaryKey: true, nullable: false, fieldAssetId: `${TABLE}/order_id` },
        { name: "customer_id", type: "string", primaryKey: false, nullable: false, fieldAssetId: `${TABLE}/customer_id` },
      ],
      constraints: [{ type: "PRIMARY_KEY", columns: ["order_id"], refColumns: [] }],
    },
    {
      tableAssetId: ITEM_TABLE,
      tableName: "olist_order_items",
      tableComment: "订单明细",
      tableKind: "fact",
      businessDomains: [],
      columns: [
        { name: "order_id", type: "string", primaryKey: true, nullable: false, fieldAssetId: `${ITEM_TABLE}/order_id` },
        { name: "price", type: "decimal", primaryKey: false, nullable: true, fieldAssetId: `${ITEM_TABLE}/price` },
      ],
      constraints: [{
        type: "FOREIGN_KEY", columns: ["order_id"], refTable: "olist_orders", refColumns: ["order_id"],
      }],
    },
  ],
}

describe("onto ModelSpec 输入兼容", () => {
  it("识别 representedBy 对象、fromEntityCode、N:1 和 fieldAssetId", () => {
    const model = normalizeModelSpec({
      domains: [],
      entities: [{
        entityCode: "order",
        name: "订单",
        representedBy: { tableAssetId: TABLE, tableName: "olist_orders" },
        attributes: [{ attributeCode: "order_id", name: "订单", fieldAssetId: `${TABLE}/order_id`, role: "primaryKey" }],
      }],
      relations: [{
        relationCode: "item_order",
        fromEntityCode: "order_item",
        toEntityCode: "order",
        cardinality: "N:1",
      }],
    })
    expect(model.entities[0].representedBy).toEqual([TABLE])
    expect(model.entities[0].attributes[0].sourceFieldId).toBe(`${TABLE}/order_id`)
    expect(model.entities[0].attributes[0].role).toBe("natural_key")
    expect(model.relations[0].fromEntity).toBe("order_item")
    expect(model.relations[0].cardinality).toBe("many_to_one")
  })
})

describe("completeModelFromDdl", () => {
  it("归并同展示名/单复数形式的业务域并重映射实体 domainCodes", () => {
    const initial: ModelSpec = normalizeModelSpec({
      domains: [
        { domainCode: "trade", name: "交易域" },
        { domainCode: "order", name: "交易域" },
        { domainCode: "category", name: "category域" },
      ],
      entities: [{
        entityCode: "order", name: "订单", representedBy: [TABLE],
        domainCodes: ["trade", "order"], attributes: [],
      }],
      relations: [],
    })
    const model = completeModelFromDdl(initial, context)
    expect(model.domains.filter(domain => domain.name === "交易域")).toHaveLength(1)
    // trade/order 是不同业务编码；仅因展示名相同才归并，保留先出现的 trade。
    expect(model.entities[0].domainCodes).toEqual(["trade"])
  })

  it("为声明外键补成对反向关系，且重复执行不翻倍", () => {
    const initial = completeModelFromDdl(normalizeModelSpec({
      entities: [
        { entityCode: "order", name: "订单", representedBy: [TABLE], attributes: [] },
        { entityCode: "order_item", name: "明细", representedBy: [ITEM_TABLE], attributes: [] },
      ],
      relations: [],
    }), context)
    const forward = modelRelations(initial, "order_item", "order")
    expect(forward).toBeTruthy()
    const inverse = initial.relations.find(relation => relation.inverseOf === forward!.relationCode)
    expect(inverse?.fromEntity).toBe("order")
    expect(inverse?.toEntity).toBe("order_item")
    expect(inverse?.cardinality).toBe("one_to_many")
    expect(inverse?.evidence).toEqual([])

    const again = completeModelFromDdl(initial, context)
    expect(again.relations).toHaveLength(initial.relations.length)
  })

  it("物理实体被误标为角色时恢复 physical，并补齐其属性", () => {
    const initial = normalizeModelSpec({
      entities: [{
        entityCode: "order", name: "订单", representedBy: [TABLE],
        entityNature: "role", subClassOf: ["participant"], attributes: [],
      }],
      relations: [],
    })
    const model = completeModelFromDdl(initial, context)
    const order = model.entities.find(entity => entity.entityCode === "order")!
    expect(order.entityNature).toBe("physical")
    expect(order.subClassOf).toBeUndefined()
    expect(order.attributes).toHaveLength(2)
  })

  it("从状态列注释提取真实枚举个体，不编造缺失取值", () => {
    const comment = "订单状态。取值：created（已创建）、approved（已批准）、canceled（已取消）；其他说明"
    expect(enumIndividualsFromComment(comment).map(item => item.code)).toEqual(["created", "approved", "canceled"])
    expect(enumIndividualsFromComment("订单状态，可能有多个值")).toEqual([])
  })

  it("为语义概念补来源关系，且不与外键关系去重", () => {
    const initial = normalizeModelSpec({
      entities: [
        { entityCode: "order", name: "订单", representedBy: [TABLE], attributes: [] },
        {
          entityCode: "order_status", name: "状态", entityNature: "enumerated",
          derivationKind: "value_enum", derivationNote: "状态枚举",
          derivationSources: [{ tableAssetId: TABLE, columns: ["status"] }],
          enumIndividuals: [{ code: "created", label: "已创建" }],
          attributes: [],
        },
      ],
      relations: [],
    })
    const model = completeModelFromDdl(initial, context)
    const semantic = model.relations.find(relation => relation.fromEntity === "order" && relation.toEntity === "order_status")
    expect(semantic?.derivation).toBe("value_enum")
    expect(semantic?.evidence).toEqual([])
  })

  it("语义种子只依赖列证据，不按具体行业词根生成业务域", () => {
    const genericTable = "table:app/app_core/app_widgets"
    const genericContext: DdlContext = {
      tables: [{
        tableAssetId: genericTable,
        tableName: "app_widgets",
        tableComment: "应用部件",
        columns: [
          { name: "widget_id", fieldAssetId: `${genericTable}/widget_id`, primaryKey: true },
          {
            name: "widget_state",
            fieldAssetId: `${genericTable}/widget_state`,
            comment: "部件状态。取值：active（启用）、disabled（停用）",
          },
          { name: "widget_unique_id", fieldAssetId: `${genericTable}/widget_unique_id` },
        ],
        constraints: [],
      }],
    }
    const model = completeModelFromDdl(emptyModelSpec(), genericContext)
    expect(model.entities.some(entity => entity.entityCode === "widget_state")).toBe(true)
    expect(model.entities.some(entity => entity.entityCode === "widget_identity")).toBe(true)
    const physical = model.entities.find(entity => entity.representedBy.includes(genericTable))!
    expect(physical.domainCodes).toEqual([])
    expect(model.domains).toHaveLength(0)
  })

  it("补齐漏报表/漏列/自然键/业务域与外键证据", () => {
    const initial: ModelSpec = normalizeModelSpec({
      entities: [{ entityCode: "order", name: "订单", representedBy: [TABLE], attributes: [] }],
      relations: [],
    })
    const model = completeModelFromDdl(initial, context)
    expect(model.entities).toHaveLength(2)
    const order = model.entities.find(entity => entity.entityCode === "order")!
    const item = model.entities.find(entity => entity.representedBy.includes(ITEM_TABLE))!
    expect(order.attributes).toHaveLength(2)
    expect(order.attributes.every(attribute => attribute.sourceFieldId)).toBe(true)
    expect(order.naturalKey).toEqual(["order_id"])
    // 非数仓规范表名不用于猜测业务域，避免把 olist 等前缀误当业务域。
    expect(order.domainCodes).toEqual([])
    expect(model.domains).toHaveLength(0)
    expect(item.attributes).toHaveLength(2)
    const relation = model.relations.find(candidate => candidate.fromEntity === item.entityCode && candidate.toEntity === "order")
    expect(relation?.evidence[0]?.fromColumns).toEqual(["order_id"])
  })
})
