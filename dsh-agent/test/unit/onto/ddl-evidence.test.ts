import { describe, expect, it } from "vitest"
import type { DdlContext, DdlContextTable } from "../../../src/core/onto/model-spec"
import {
  foreignKeyCardinality,
  foreignKeyOptional,
  foreignKeysOf,
  primaryKeyColumns,
  semanticJoinCandidates,
} from "../../../src/core/onto/ddl-evidence"

function table(
  tableName: string,
  columns: Array<{ name: string; nullable?: boolean; primaryKey?: boolean }>,
  constraints: DdlContextTable["constraints"] = [],
): DdlContextTable {
  return {
    tableAssetId: `table:${tableName}`,
    tableName,
    columns: columns.map((column, index) => ({
      name: column.name,
      type: "string",
      nullable: column.nullable ?? false,
      primaryKey: column.primaryKey ?? false,
      fieldAssetId: `field:${tableName}:${column.name}:${index}`,
    })),
    constraints,
  }
}

describe("DDL 有效主键", () => {
  it("列标记缺失时从主键约束恢复复合主键", () => {
    const item = table("app_order_line", [
      { name: "order_id" },
      { name: "line_no" },
    ], [{ type: "PRIMARY_KEY", name: "pk_order_line", columns: ["order_id", "line_no"] }])
    expect(primaryKeyColumns(item)).toEqual(["order_id", "line_no"])
  })

  it("约束优先于不完整列标记并去重", () => {
    const item = table("app_order_line", [
      { name: "order_id", primaryKey: true },
      { name: "line_no" },
    ], [{ type: "PRIMARY_KEY", columns: ["order_id", "line_no"] }])
    expect(primaryKeyColumns(item)).toEqual(["order_id", "line_no"])
  })
})

describe("外键基数与可空性", () => {
  it("非主键外键为 many_to_one，可空列对应 optional=true", () => {
    const child = table("app_ticket", [
      { name: "ticket_id" },
      { name: "customer_id", nullable: true },
    ], [
      { type: "PRIMARY_KEY", columns: ["ticket_id"] },
      { type: "FOREIGN_KEY", name: "fk_ticket_customer", columns: ["customer_id"], refTable: "app_customer", refColumns: ["customer_id"] },
    ])
    const fk = foreignKeysOf(child)[0]!
    expect(foreignKeyCardinality(child, fk)).toBe("many_to_one")
    expect(foreignKeyOptional(child, fk)).toBe(true)
  })

  it("复合外键与主键列顺序不同仍可判一对一", () => {
    const child = table("app_line_ext", [
      { name: "order_id" },
      { name: "line_no" },
    ], [
      { type: "PRIMARY_KEY", columns: ["order_id", "line_no"] },
      { type: "FOREIGN_KEY", name: "fk_line_unique_pair", columns: ["line_no", "order_id"], refTable: "app_line", refColumns: ["order_id", "line_no"] },
    ])
    const fk = foreignKeysOf(child)[0]!
    expect(foreignKeyCardinality(child, fk)).toBe("one_to_one")
  })

  it("名称含 unique 的外键不会被当成 UNIQUE 约束", () => {
    const child = table("app_ticket", [
      { name: "ticket_id", primaryKey: true },
      { name: "customer_id" },
    ], [
      { type: "PRIMARY_KEY", columns: ["ticket_id"] },
      { type: "FOREIGN_KEY", name: "fk_unique_customer", columns: ["customer_id"], refTable: "app_party", refColumns: ["party_id"] },
    ])
    const fk = foreignKeysOf(child)[0]!
    expect(foreignKeyCardinality(child, fk)).toBe("many_to_one")
  })

  it("备用 UNIQUE 键也支持一对一，而不是只看首个主键", () => {
    const child = table("app_account_profile", [
      { name: "profile_id" },
      { name: "account_code" },
    ], [
      { type: "PRIMARY_KEY", columns: ["profile_id"] },
      { type: "UNIQUE", name: "uk_account_code", columns: ["account_code"] },
      { type: "FOREIGN_KEY", name: "fk_account_code", columns: ["account_code"], refTable: "app_account", refColumns: ["account_code"] },
    ])
    const fk = foreignKeysOf(child)[0]!
    expect(foreignKeyCardinality(child, fk)).toBe("one_to_one")
  })

  it("父表备用 UNIQUE 业务编码也能产生共享键候选", () => {
    const party = table("app_party", [
      { name: "party_id", primaryKey: true },
      { name: "party_code" },
    ], [
      { type: "PRIMARY_KEY", columns: ["party_id"] },
      { type: "UNIQUE", name: "uk_party_code", columns: ["party_code"] },
    ])
    const ticket = table("app_ticket", [
      { name: "ticket_id", primaryKey: true },
      { name: "party_code", nullable: true },
    ], [{ type: "PRIMARY_KEY", columns: ["ticket_id"] }])
    const candidates = semanticJoinCandidates({ tables: [party, ticket] })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      fromTableAssetId: "table:app_ticket",
      toTableAssetId: "table:app_party",
      columns: ["party_code"],
    })
  })

  it("外键列构成主键时为 one_to_one，主键列不因 nullable=true 变成 optional", () => {
    const child = table("app_ticket_detail", [
      { name: "ticket_id", nullable: true },
      { name: "detail", nullable: true },
    ], [
      { type: "PRIMARY_KEY", columns: ["ticket_id"] },
      { type: "FOREIGN_KEY", name: "fk_detail_ticket", columns: ["ticket_id"], refTable: "app_ticket", refColumns: ["ticket_id"] },
    ])
    const fk = foreignKeysOf(child)[0]!
    expect(foreignKeyCardinality(child, fk)).toBe("one_to_one")
    expect(foreignKeyOptional(child, fk)).toBe(false)
  })
})

describe("无外键共享键候选", () => {
  it("父表主键与子表普通列同名时给出候选及理由", () => {
    const customer = table("app_party", [{ name: "party_id", primaryKey: true }], [
      { type: "PRIMARY_KEY", columns: ["party_id"] },
    ])
    const order = table("app_ticket", [{ name: "ticket_id", primaryKey: true }, { name: "party_id", nullable: true }], [
      { type: "PRIMARY_KEY", columns: ["ticket_id"] },
    ])
    const context: DdlContext = { tables: [customer, order] }
    const candidates = semanticJoinCandidates(context)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      fromTableAssetId: "table:app_ticket",
      toTableAssetId: "table:app_party",
      columns: ["party_id"],
      cardinality: "many_to_one",
      optional: true,
    })
    expect(candidates[0]?.reason).toContain("主键/唯一键")
  })

  it("状态/类型/普通名称与完全无共享键的孤立表不产生候选", () => {
    const first = table("app_ticket", [{ name: "ticket_status" }, { name: "title" }])
    const second = table("app_region", [{ name: "region_name" }])
    expect(semanticJoinCandidates({ tables: [first, second] })).toEqual([])
  })
})
