import { describe, expect, it } from "vitest"
import { prepareProposals, type ProposeEntityInput } from "./propose"
import type { OntologyDataset } from "../../shared/lib/dataset"

const domain = {
  entityId: "domain:test_db/customer",
  entityType: "SubjectDomain",
  domainCode: "customer",
  name: "客户",
  payload: { db: "test_db", domainCode: "customer", name: "客户" },
  relations: { contains: ["table:customer"] },
}

const customerField = {
  entityId: "table:customer/customer_id",
  entityType: "SourceField",
  domainCode: "customer",
  payload: { column: "customer_id" },
}

function dataset(entities: unknown[] = [domain, { entityId: "table:customer", entityType: "SourceEntity", domainCode: "customer", payload: {} }, customerField]): OntologyDataset {
  return {
    projectKey: "test_project",
    snapshotId: "snap-1",
    instanceVersion: 4,
    entityCount: entities.length,
    resolvedBy: "manual",
    entities: entities as OntologyDataset["entities"],
    manifest: null,
    issues: [],
    integrity: "ok",
    gating: "unknown",
    status: "unknown",
    usable: true,
    domains: [
      { code: "customer", name: "客户", weak: false, weakReasons: [], tableIds: ["table:customer"], hasDomainEntity: true, db: "test_db" },
      { code: "sales", name: "销售事实", weak: false, weakReasons: [], tableIds: [], hasDomainEntity: false, db: "test_db" },
    ],
  }
}

const goal: ProposeEntityInput = {
  entityType: "BusinessGoal",
  domainCode: "customer",
  name: "看清客户结构与价值",
  payload: { code: "customer-structure", description: "支撑客户运营决策" },
}

const scene: ProposeEntityInput = {
  entityType: "AnalyticScene",
  domainCode: "customer",
  name: "客户画像分析",
  payload: { code: "customer-profile", description: "按人口属性刻画客户" },
  relations: { supports: "goal:test_db/customer-structure" },
}

const metric: ProposeEntityInput = {
  entityType: "Metric",
  domainCode: "customer",
  name: "客户数",
  payload: {
    code: "customer-count",
    caliber: "客户主表去重客户数",
    unit: "人",
    sourceTable: "customer",
    computation: { kind: "agg", fn: "count" },
  },
  relations: { fromField: "table:customer/customer_id", inDomain: "domain:test_db/customer" },
}

describe("prepareProposals", () => {
  it("生成身份、按域分组、关系目标在本批内可解析", () => {
    const prepared = prepareProposals(dataset(), [goal, { ...scene, relations: { supports: "goal:test_db/customer-structure" } }, metric])
    expect(prepared.errors).toEqual([])
    expect(prepared.groups).toHaveLength(1)
    const group = prepared.groups[0]
    expect(group.subjectKey).toBe("domain:test_db/customer")
    expect(group.specs.map((spec) => spec.entityId)).toEqual([
      "goal:test_db/customer-structure",
      "scene:test_db/customer-profile",
      "metric:test_db/customer-count",
    ])
    // 批内引用：scene.supports → 本批 goal
    expect(group.specs[1].relations.supports).toEqual(["goal:test_db/customer-structure"])
    expect(group.specs[2].relations.fromField).toEqual(["table:customer/customer_id"])
    expect(group.specs[2].relations.inDomain).toEqual(["domain:test_db/customer"])
  })

  it("Metric 缺 caliber/sourceTable/computation 时给 warning 不阻断", () => {
    const prepared = prepareProposals(dataset(), [{ ...metric, payload: { code: "customer-count" } }])
    expect(prepared.errors).toEqual([])
    expect(prepared.warnings.join("\n")).toContain("payload.caliber")
    expect(prepared.warnings.join("\n")).toContain("payload.computation")
  })

  it("快照不存在的关系目标直接报错", () => {
    const prepared = prepareProposals(dataset(), [{ ...metric, relations: { fromField: "table:customer/not_there" } }])
    expect(prepared.groups).toEqual([])
    expect(prepared.errors.join("\n")).toContain("table:customer/not_there")
  })

  it("批内前向引用可解析：被引用的实体排在引用方之后", () => {
    // scene 引用 goal，但 goal 在数组后位——旧实现只认已遍历实体，误报「目标不存在」
    const prepared = prepareProposals(dataset(), [scene, goal])
    expect(prepared.errors).toEqual([])
    expect(prepared.groups).toHaveLength(1)
    expect(prepared.groups[0].specs[0].relations.supports).toEqual(["goal:test_db/customer-structure"])
  })

  it("inDomain 关系错误提示用 domainCode 字段表达", () => {
    const bad = prepareProposals(dataset(), [{ ...goal, relations: { inDomain: "domain:test_db/customer" } }])
    expect(bad.errors.join("\n")).toContain("domainCode 字段表达")
  })

  it("不在词表里的关系与未知域报错", () => {
    const bad = prepareProposals(dataset(), [{ ...goal, relations: { supports: "goal:test_db/customer-structure" } }])
    expect(bad.errors.join("\n")).toContain("不在词表 BusinessGoal 的允许列表")
    const unknownDomain = prepareProposals(dataset(), [{ ...goal, domainCode: "nope" }])
    expect(unknownDomain.errors.join("\n")).toContain("nope")
  })

  it("单值关系多目标、重复 id、纯中文名无 code 报错", () => {
    const multi = prepareProposals(dataset(), [
      { ...scene, relations: { supports: ["goal:test_db/a", "goal:test_db/b"] } },
    ])
    expect(multi.errors.join("\n")).toContain("单值关系")
    const dup = prepareProposals(dataset(), [goal, goal])
    expect(dup.errors.join("\n")).toContain("entityId 重复")
    const noCode = prepareProposals(dataset(), [
      { entityType: "AnalyticScene", domainCode: "customer", name: "纯中文名", payload: {}, relations: {} },
    ])
    expect(noCode.errors.join("\n")).toContain("payload.code")
  })
})
