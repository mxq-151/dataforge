import { describe, expect, it } from "vitest"
import { mergeModelSpec } from "./merge"
import type { ModelSpec } from "./model-spec"

const base: ModelSpec = {
  specVersion: "model-spec/v1",
  domains: [{ domainCode: "sales", name: "销售" }],
  entities: [
    {
      entityCode: "order",
      name: "订单",
      entityKind: "event",
      domainCodes: ["sales"],
      representedBy: ["table:fact_order"],
      naturalKey: ["order_id"],
      attributes: [{ attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", role: "natural_key", required: true }],
    },
    {
      entityCode: "region_placeholder",
      name: "区域",
      entityKind: "reference",
      domainCodes: [],
      representedBy: ["table:ext_region"],
      naturalKey: [],
      attributes: [],
    },
  ],
  relations: [
    {
      relationCode: "order_to_region",
      name: "订单归属区域",
      fromEntity: "order",
      toEntity: "region_placeholder",
      cardinality: "many_to_one",
      evidence: [{ tableAssetId: "table:fact_order", fromColumns: ["region_id"], toColumns: ["region_id"] }],
    },
  ],
  terms: [],
  openQuestions: [],
}

const fragment: ModelSpec = {
  specVersion: "model-spec/v1",
  domains: [{ domainCode: "region", name: "区域域", owner: "zhangsan" }],
  entities: [
    {
      entityCode: "dim_region",
      name: "区域",
      entityKind: "master",
      domainCodes: ["region"],
      representedBy: ["table:ext_region"],
      naturalKey: ["region_id"],
      attributes: [{ attributeCode: "region_id", name: "区域ID", sourceFieldId: "field:region_id", role: "natural_key", required: true }],
    },
    {
      entityCode: "order",
      name: "订单（不应覆盖）",
      entityKind: "event",
      domainCodes: ["sales"],
      representedBy: ["table:fact_order"],
      naturalKey: ["order_id"],
      attributes: [],
    },
  ],
  relations: [
    {
      relationCode: "order_to_region",
      name: "重复关系",
      fromEntity: "order",
      toEntity: "dim_region",
      cardinality: "many_to_one",
      evidence: [{ tableAssetId: "table:fact_order", fromColumns: ["region_id"], toColumns: ["region_id"] }],
    },
    {
      relationCode: "order_created_by",
      name: "订单创建人",
      fromEntity: "order",
      toEntity: "dim_region",
      cardinality: "many_to_one",
      evidence: [{ tableAssetId: "table:fact_order", fromColumns: ["creator_region_id"], toColumns: ["region_id"] }],
    },
  ],
  terms: [],
  openQuestions: [{ question: "region 口径待确认", category: "caliber" }],
}

describe("mergeModelSpec", () => {
  it("占位实体被真实实体替换，关系端点同步改指向", () => {
    const merged = mergeModelSpec(base, fragment)
    const codes = merged.entities.map((entity) => entity.entityCode)
    expect(codes).not.toContain("region_placeholder")
    expect(codes).toContain("dim_region")
    const relation = merged.relations.find((item) => item.relationCode === "order_to_region")!
    expect(relation.toEntity).toBe("dim_region")
  })

  it("同一编码以更早批次为准", () => {
    const merged = mergeModelSpec(base, fragment)
    const order = merged.entities.find((entity) => entity.entityCode === "order")!
    expect(order.name).toBe("订单")
  })

  it("关系按两端 + 证据列对去重", () => {
    const merged = mergeModelSpec(base, fragment)
    const keys = merged.relations.map(
      (relation) => `${relation.fromEntity}->${relation.toEntity}#${relation.evidence.map((item) => `${item.tableAssetId}:${item.fromColumns.join(",")}`).join("|")}`,
    )
    expect(new Set(keys).size).toBe(keys.length)
    expect(merged.relations.map((relation) => relation.relationCode)).toEqual([
      "order_to_region",
      "order_created_by",
    ])
  })

  it("域按编码合并并补齐缺失字段，openQuestions 去重追加", () => {
    const merged = mergeModelSpec(base, fragment)
    expect(merged.domains).toEqual([
      { domainCode: "sales", name: "销售" },
      { domainCode: "region", name: "区域域", owner: "zhangsan" },
    ])
    expect(merged.openQuestions).toHaveLength(1)
  })
})

describe("mergeModelSpec 阶段合并", () => {
  const entityStageBase: ModelSpec = {
    specVersion: "model-spec/v1",
    domains: [{ domainCode: "sales", name: "销售" }],
    entities: [
      {
        entityCode: "order",
        name: "订单",
        entityKind: "event",
        domainCodes: ["sales"],
        representedBy: ["table:fact_order"],
        naturalKey: [],
        attributes: [],
      },
    ],
    relations: [
      {
        relationCode: "order_to_customer",
        name: "订单归属客户",
        fromEntity: "order",
        toEntity: "customer",
        cardinality: "many_to_one",
        evidence: [],
      },
    ],
    terms: [],
    openQuestions: [],
  }

  it("实体阶段更新实体类定义，但保留已回填的属性与关系", () => {
    const merged = mergeModelSpec(entityStageBase, {
      specVersion: "model-spec/v1",
      domains: [],
      entities: [
        {
          entityCode: "order",
          name: "订单（新名）",
          entityKind: "event",
          domainCodes: ["sales"],
          representedBy: ["table:fact_order"],
          naturalKey: ["order_id"],
          attributes: [{ attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", role: "natural_key", required: true }],
        },
      ],
      relations: [{ relationCode: "stale", name: "陈旧关系", fromEntity: "order", toEntity: "customer", cardinality: "many_to_one", evidence: [] }],
      terms: [],
      openQuestions: [],
    }, { stage: "entities" })
    const order = merged.entities.find((entity) => entity.entityCode === "order")!
    expect(order.name).toBe("订单（新名）")
    expect(order.attributes).toHaveLength(1)
    expect(merged.relations.map((relation) => relation.relationCode)).toEqual(["order_to_customer"])
  })

  it("属性阶段把属性回填到已有实体，不覆盖实体类元数据，可新增派生概念", () => {
    const merged = mergeModelSpec(entityStageBase, {
      specVersion: "model-spec/v1",
      domains: [],
      entities: [
        {
          entityCode: "order",
          name: "不应覆盖",
          entityKind: "master",
          domainCodes: [],
          representedBy: [],
          naturalKey: ["order_id"],
          attributes: [
            { attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", role: "natural_key", required: true },
            { attributeCode: "amount", name: "金额", sourceFieldId: "field:amount", role: "measure", required: true },
          ],
        },
        {
          entityCode: "order_status",
          name: "订单状态",
          entityKind: "reference",
          entityNature: "enumerated",
          derivationKind: "value_enum",
          derivationNote: "由 status 枚举提升",
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [],
          enumIndividuals: [{ code: "created", label: "已创建" }],
        },
      ],
      relations: [],
      terms: [],
      openQuestions: [],
    }, { stage: "attributes" })
    const order = merged.entities.find((entity) => entity.entityCode === "order")!
    expect(order.name).toBe("订单")
    expect(order.entityKind).toBe("event")
    expect(order.representedBy).toEqual(["table:fact_order"])
    expect(order.attributes.map((attribute) => attribute.attributeCode)).toEqual(["order_id", "amount"])
    expect(order.naturalKey).toEqual(["order_id"])
    expect(merged.entities.some((entity) => entity.entityCode === "order_status")).toBe(true)
    expect(merged.relations.map((relation) => relation.relationCode)).toEqual(["order_to_customer"])
  })

  it("关系阶段按编码覆盖重跑结果并追加新关系", () => {
    const merged = mergeModelSpec(entityStageBase, {
      specVersion: "model-spec/v1",
      domains: [],
      entities: [],
      relations: [
        {
          relationCode: "order_to_customer",
          name: "订单创建客户",
          fromEntity: "order",
          toEntity: "customer",
          cardinality: "many_to_one",
          evidence: [{ tableAssetId: "table:fact_order", fromColumns: ["customer_id"], toColumns: ["customer_id"] }],
        },
        {
          relationCode: "customer_orders",
          name: "客户订单",
          fromEntity: "customer",
          toEntity: "order",
          cardinality: "one_to_many",
          inverseOf: "order_to_customer",
          evidence: [],
        },
      ],
      terms: [],
      openQuestions: [],
    }, { stage: "relations" })
    expect(merged.relations.map((relation) => relation.relationCode)).toEqual([
      "order_to_customer",
      "customer_orders",
    ])
    expect(merged.relations[0].name).toBe("订单创建客户")
    expect(merged.relations[0].evidence).toHaveLength(1)
  })
})
