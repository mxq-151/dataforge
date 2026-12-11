import { describe, expect, it } from "vitest"
import { emptyModelSpec, normalizeModelSpec, type DdlContext, type ModelSpec } from "../../../src/core/onto/model-spec"
import { completeModelFromDdl } from "../../../src/core/onto/context-completion"
import { enumIndividualsFromComment } from "../../../src/core/onto/semantic-signals"
import type { ModelSpecRelation } from "../../../src/core/onto/model-spec"

const modelRelations = (model: ModelSpec, fromEntity: string, toEntity: string): ModelSpecRelation | undefined =>
  model.relations.find(relation => relation.fromEntity === fromEntity && relation.toEntity === toEntity && relation.evidence.length > 0)

const TABLE = "table:hive/olist_ods/olist_orders"
const ITEM_TABLE = "table:hive/olist_ods/olist_order_items"
const PARTY_TABLE = "table:app/core/app_party"
const TICKET_TABLE = "table:app/core/app_ticket"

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
    // order_id 同时是 order_item 的主键，按唯一性推导为 one_to_one；
    // 反向边必须复用源外键证据，才能通过后端 declared_fk 严格校验。
    expect(inverse?.cardinality).toBe("one_to_one")
    expect(inverse?.evidence).toHaveLength(1)
    expect(inverse?.evidence[0]?.fromColumns).toEqual(["order_id"])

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
    expect(enumIndividualsFromComment("订单状态。取值：1（已创建）、2（已支付）；其他说明").map(item => item.code)).toEqual(["1", "2"])
    expect(enumIndividualsFromComment("订单状态。取值：1=已创建,2=已支付").map(item => item.code)).toEqual(["1", "2"])
    expect(enumIndividualsFromComment("商品价格（度量）。取值 0.85~6735（源为浮点，DECIMAL 保证精度）")).toEqual([])
    expect(enumIndividualsFromComment("评分。取值范围 1-5（1 最差、5 最好）")).toEqual([])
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

  it("普通 unique_id/状态列只补属性值域，不自动生成重复派生实体或业务域", () => {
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
    expect(model.entities).toHaveLength(1)
    expect(model.entities.some(entity => entity.derivationKind === "value_enum")).toBe(false)
    expect(model.entities.some(entity => entity.derivationKind === "identity_merge")).toBe(false)
    const physical = model.entities.find(entity => entity.representedBy.includes(genericTable))!
    expect(physical.domainCodes).toEqual([])
    expect(model.domains).toHaveLength(0)
    const state = physical.attributes.find(attribute => attribute.attributeCode === "widget_state")
    expect(state?.valueDomain?.source).toBe("ddl_declared")
    expect(state?.valueDomain?.confirmed).toBeUndefined()
    expect(state?.valueDomain?.allowedValues?.map(value => value.code)).toEqual(["active", "disabled"])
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

  it("同一对实体的两条不同外键分别保留，正反关系重复补全不翻倍", () => {
    const multiFkContext: DdlContext = {
      databaseName: "app_core",
      tables: [
        {
          tableAssetId: PARTY_TABLE,
          tableName: "app_party",
          columns: [{ name: "party_id", fieldAssetId: `${PARTY_TABLE}/party_id`, primaryKey: true }],
          constraints: [{ type: "PRIMARY_KEY", columns: ["party_id"] }],
        },
        {
          tableAssetId: TICKET_TABLE,
          tableName: "app_ticket",
          columns: [
            { name: "ticket_id", fieldAssetId: `${TICKET_TABLE}/ticket_id`, primaryKey: true },
            { name: "reporter_id", fieldAssetId: `${TICKET_TABLE}/reporter_id`, nullable: false },
            { name: "assignee_id", fieldAssetId: `${TICKET_TABLE}/assignee_id`, nullable: true },
          ],
          constraints: [
            { type: "PRIMARY_KEY", columns: ["ticket_id"] },
            { type: "FOREIGN_KEY", name: "fk_ticket_reporter", columns: ["reporter_id"], refTable: "app_party", refColumns: ["party_id"] },
            { type: "FOREIGN_KEY", name: "fk_ticket_assignee", columns: ["assignee_id"], refTable: "app_party", refColumns: ["party_id"] },
          ],
        },
      ],
    }
    const initial: ModelSpec = normalizeModelSpec({
      entities: [
        { entityCode: "party", name: "参与者", representedBy: [PARTY_TABLE], attributes: [] },
        { entityCode: "ticket", name: "工单", representedBy: [TICKET_TABLE], attributes: [] },
      ],
      relations: [],
    })
    const once = completeModelFromDdl(initial, multiFkContext)
    const forward = once.relations.filter(relation => relation.fromEntity === "ticket"
      && relation.toEntity === "party" && relation.evidence.length > 0)
    expect(forward).toHaveLength(2)
    expect(forward.map(relation => relation.evidence[0]?.fromColumns[0]).sort()).toEqual(["assignee_id", "reporter_id"])
    expect(forward.find(relation => relation.evidence[0]?.fromColumns[0] === "reporter_id")?.optional).toBe(false)
    expect(forward.find(relation => relation.evidence[0]?.fromColumns[0] === "assignee_id")?.optional).toBe(true)
    expect(once.relations).toHaveLength(4)

    const twice = completeModelFromDdl(once, multiFkContext)
    expect(twice.relations).toHaveLength(4)
    for (const relation of twice.relations.filter(item => item.derivation === "declared_fk")) {
      expect(relation.evidence.length).toBeGreaterThan(0)
      expect(relation.inverseOf).toBeTruthy()
    }
  })
})
