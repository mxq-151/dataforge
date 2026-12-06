import { describe, expect, it } from "vitest"
import { validateOutput, type ServerContract } from "../../shared/lib/server-contract"

const contract: ServerContract = {
  vocabulary: {
    businessEntityKinds: ["master", "event"],
    businessEntityNatures: ["physical", "derived"],
    businessDerivations: ["declared_fk"],
    attributeRoles: ["natural_key", "descriptor"],
    relationCardinalities: ["many_to_one", "one_to_many"],
    metricUnits: ["元", "单"],
    refreshFrequencies: ["daily"],
    timeGrains: ["day"],
    cleaningActions: ["dedupe"],
    cleaningTargetLevels: ["row"],
    qualityRuleTypes: ["not_null"],
    verdictCategories: ["RESOURCE", "CODE"],
    verdictLevels: ["L1", "L2"],
  },
  entityClasses: ["SourceEntity", "Metric"],
  relations: ["hasField"],
  warnings: [],
}

describe("服务端输出契约校验", () => {
  it("onto-agent 的枚举必须来自服务端词表", () => {
    const issues = validateOutput(
      "onto-agent",
      {
        model: {
          entities: [{ entityKind: "master", entityNature: "magic", attributes: [{ role: "descriptor" }] }],
          relations: [{ cardinality: "many_to_one", derivation: "declared_fk" }],
        },
      },
      contract,
    )
    expect(issues.some((issue) => issue.includes("businessEntityNatures"))).toBe(true)
    expect(issues.some((issue) => issue.includes("entityKind"))).toBe(false)
  })

  it("docs-agent 的单位/刷新/粒度按服务端词表校验", () => {
    const issues = validateOutput(
      "docs-agent",
      { metrics: [{ unit: "吨", refresh: "daily", grain: "day" }] },
      contract,
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("metricUnits")
  })

  it("task-agent 的类别/等级按服务端词表校验", () => {
    const issues = validateOutput(
      "task-agent",
      { verdict: { category: "NETWORK", level: "L1" } },
      contract,
    )
    expect(issues.some((issue) => issue.includes("verdictCategories"))).toBe(true)
  })
})
