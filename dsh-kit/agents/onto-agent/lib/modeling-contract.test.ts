import { describe, expect, it, vi } from "vitest"
import { stageModelingContract, type ModelingVocabulary } from "./modeling-contract"

const vocabulary: ModelingVocabulary = {
  source: "server",
  entityKinds: ["master", "event", "reference", "relationship", "kind_from_server"],
  entityNatures: ["physical", "derived", "enumerated", "role", "abstract"],
  derivations: ["declared_fk", "identity_merge", "value_enum", "geo_rollup", "business_inference"],
  attributeRoles: ["natural_key", "descriptor", "measure", "role_from_server"],
  cardinalities: ["one_to_one", "one_to_many", "many_to_one", "many_to_many"],
  warnings: [],
}

describe("stage modeling contract", () => {
  it("只向对应阶段下发相关词表，关系阶段给出通用抽取类型", () => {
    const entities = stageModelingContract("entities", vocabulary)
    expect(entities.entityKinds).toContain("kind_from_server")
    expect(entities.attributeRoles).toBeUndefined()
    expect(entities.relationTypes).toBeUndefined()

    const attributes = stageModelingContract("attributes", vocabulary)
    expect(attributes.attributeRoles).toContain("role_from_server")
    expect(attributes.cardinalities).toBeUndefined()

    const relations = stageModelingContract("relations", vocabulary)
    expect(relations.cardinalities).toHaveLength(4)
    expect(relations.relationTypes?.map(item => item.code)).toContain("declared_fk")
    expect(relations.relationTypes?.every(item => !/order|customer|seller|订单|客户|卖家/i.test(item.guide))).toBe(true)
    expect(relations.relationExtraction?.join("\n")).toContain("引用关系")
    expect(relations.relationExtraction?.join("\n")).toContain("过程关系")
    expect(relations.relationRepresentation?.inverseOf).toContain("inverseOf")
  })

  it("词表读取保留服务端新增枚举，缺组时明确标记兜底", async () => {
    vi.resetModules()
    vi.doMock("../../../shared/lib/server-contract", () => ({
      loadServerContract: vi.fn(async () => ({
        vocabulary: { businessEntityKinds: ["master", "new_kind"] },
        warnings: ["schema partial"],
      })),
    }))
    try {
      const { loadModelingVocabulary } = await import("./modeling-contract")
      const loaded = await loadModelingVocabulary(7)
      expect(loaded.source).toBe("mixed")
      expect(loaded.entityKinds).toEqual(["master", "new_kind"])
      expect(loaded.attributeRoles.length).toBeGreaterThan(0)
      expect(loaded.warnings.join("\n")).toContain("schema partial")
      expect(loaded.warnings.join("\n")).toContain("本地 schema 兜底")
    } finally {
      vi.doUnmock("../../../shared/lib/server-contract")
      vi.resetModules()
    }
  })
})
