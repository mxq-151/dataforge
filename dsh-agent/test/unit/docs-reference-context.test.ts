import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ddlColumns, ddlConstraints, mergePublishedFields, scanDdl } from "../../src/plugins/df-docs-mode/reference-context"

const tempRoots: string[] = []

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-reference-context-"))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe("docs DDL 引用上下文", () => {
  it("ddlColumns 解析普通列、注释行与分区列并去重", () => {
    const ddl = `CREATE TABLE dwd_order_d (
  order_id STRING,
  CUSTOMER_ID STRING COMMENT '客户',
  -- ignored_column STRING,
  amount DECIMAL(18, 2),
  dt STRING
)
PARTITIONED BY (dt STRING, region STRING)`

    expect(ddlColumns(ddl)).toEqual(["order_id", "customer_id", "amount", "dt", "region"])
  })

  it("ddlConstraints 按预检结构输出主键、表类型、业务域与外键", () => {
    const ddl = `CREATE TABLE dwd_order_d (
  order_id STRING,
  customer_id STRING
)
TBLPROPERTIES (
  'primary_key'='order_id,customer_id',
  'table_type'='fact',
  'business_domains'='sales,trade',
  'foreign_key.1'='customer_id -> dim_customer(customer_id)'
)`

    expect(ddlConstraints("hive", ddl)).toEqual({
      primaryKey: "order_id,customer_id",
      tableType: "fact",
      businessDomains: ["sales", "trade"],
      foreignKeys: ["customer_id -> dim_customer(customer_id)"],
    })
    expect(ddlConstraints("hive", "CREATE TABLE t (\n  id STRING\n)")).toEqual({})
  })

  it("scanDdl 扫描 ddl/sql 产物并保留表字段与引擎约束", () => {
    const root = tempRoot()
    const ddlDir = path.join(root, "ddl", "hive", "dwd")
    const sqlDir = path.join(root, "sql", "mysql", "ods")
    fs.mkdirSync(ddlDir, { recursive: true })
    fs.mkdirSync(sqlDir, { recursive: true })
    fs.writeFileSync(path.join(ddlDir, "dwd_order_d.ddl.sql"), `CREATE TABLE dwd_order_d (
  order_id STRING
)
TBLPROPERTIES (
  'primary_key'='order_id',
  'table_type'='fact',
  'business_domains'='sales'
)`)
    fs.writeFileSync(path.join(sqlDir, "ods_customer.ddl.sql"), `CREATE TABLE ods_customer (
  customer_id STRING
)`)
    fs.writeFileSync(path.join(ddlDir, "notes.sql"), "not a DDL artifact")

    const artifacts = scanDdl(root)

    expect(artifacts.tables.sort()).toEqual(["dwd_order_d", "ods_customer"])
    expect(artifacts.tableFields).toEqual({
      dwd_order_d: ["order_id"],
      ods_customer: ["customer_id"],
    })
    expect(artifacts.tableDdlProperties.dwd_order_d).toMatchObject({
      primaryKey: "order_id",
      tableType: "fact",
      businessDomains: ["sales"],
    })
    expect(artifacts.tableDdlProperties.ods_customer).toEqual({})
  })

  it("mergePublishedFields 合并发布字段、归一化列名且不修改原清单", () => {
    const base = { olist_orders: ["order_id"] }
    const merged = mergePublishedFields(base, [
      { entityId: "table:cluster/db/olist_orders/customer", payload: { name: "CUSTOMER_ID" } },
      { entityId: "table:cluster/db/olist_orders/ignored", payload: { columnName: "order_status" } },
      { entityId: "invalid" },
    ])

    expect(merged).toEqual({
      olist_orders: ["order_id", "customer_id", "order_status"],
    })
    expect(base).toEqual({ olist_orders: ["order_id"] })
  })
})
