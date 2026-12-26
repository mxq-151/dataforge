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

  it("ddlColumns 支持反引号列名并跳过各引擎约束行", () => {
    const ddl = `CREATE TABLE olist_dwd.dwd_order_d (
  \`order_id\` VARCHAR(64) COMMENT '订单ID',
  \`price\` DECIMAL(18, 2),
  PRIMARY KEY (\`order_id\`),
  CONSTRAINT \`fk_1\` FOREIGN KEY (\`customer_id\`) REFERENCES \`olist_dim\`.\`dim_customer\` (\`customer_id\`)
) ENGINE=InnoDB`

    expect(ddlColumns(ddl)).toEqual(["order_id", "price"])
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

  it("scanDdl 扫描 ddl/{engine}/{db}/ 与 sql 产物并保留表字段、库名与引擎约束", () => {
    const root = tempRoot()
    const ddlDir = path.join(root, "ddl", "hive", "olist_dwd")
    const sqlDir = path.join(root, "sql", "mysql", "ods")
    fs.mkdirSync(ddlDir, { recursive: true })
    fs.mkdirSync(sqlDir, { recursive: true })
    fs.writeFileSync(path.join(ddlDir, "dwd_order_d.sql"), `CREATE TABLE olist_dwd.dwd_order_d (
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
    expect(artifacts.tableDatabases.dwd_order_d).toBe("olist_dwd")
    expect(artifacts.tableDdlProperties.dwd_order_d).toMatchObject({
      primaryKey: "order_id",
      tableType: "fact",
      businessDomains: ["sales"],
    })
    expect(artifacts.tableDdlProperties.ods_customer).toEqual({})
  })

  it("scanDdl 支持单文件多表目标 DDL（ddl/hive/<域>_<层>.sql）", () => {
    const root = tempRoot()
    const ddlDir = path.join(root, "ddl", "hive")
    fs.mkdirSync(ddlDir, { recursive: true })
    fs.writeFileSync(path.join(ddlDir, "olist_dwd.sql"), `CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_order_item_sales_d (
  order_id STRING,
  order_purchase_date TIMESTAMP,
  price DOUBLE
)
PARTITIONED BY (dt STRING)
STORED AS PARQUET
TBLPROPERTIES (
  'primary_key'='order_id',
  'table_type'='fact',
  'business_domains'='order,product'
);

CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_customer_d (
  customer_id STRING,
  customer_state STRING
)
PARTITIONED BY (dt STRING)
STORED AS PARQUET
TBLPROPERTIES (
  'primary_key'='customer_id',
  'table_type'='fact',
  'business_domains'='customer'
);`)

    const artifacts = scanDdl(root)
    expect(artifacts.tables.sort()).toEqual(["dwd_olist_customer_d", "dwd_olist_order_item_sales_d"])
    expect(artifacts.tableFields.dwd_olist_order_item_sales_d).toEqual(["order_id", "order_purchase_date", "price", "dt"])
    expect(artifacts.tableFields.dwd_olist_customer_d).toEqual(["customer_id", "customer_state", "dt"])
    expect(artifacts.tableDatabases.dwd_olist_order_item_sales_d).toBe("olist_dwd")
    expect(artifacts.tableDdlProperties.dwd_olist_order_item_sales_d).toMatchObject({
      primaryKey: "order_id",
      tableType: "fact",
      businessDomains: ["order", "product"],
    })
    expect(artifacts.tableDdlProperties.dwd_olist_customer_d).toMatchObject({
      primaryKey: "customer_id",
      tableType: "fact",
      businessDomains: ["customer"],
    })
  })

  it("scanDdl 支持多引擎目标表 DDL（ddl/{engine}/{db}/：doris / clickhouse / mysql / pg）", () => {
    const root = tempRoot()
    const dorisDir = path.join(root, "ddl", "doris", "olist_dwd")
    const clickhouseDir = path.join(root, "ddl", "clickhouse", "olist_dws")
    const mysqlDir = path.join(root, "ddl", "mysql", "olist_dim")
    const pgDir = path.join(root, "ddl", "pg", "olist_ads")
    for (const dir of [dorisDir, clickhouseDir, mysqlDir, pgDir]) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dorisDir, "dwd_olist_order_d.sql"), `CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_order_d (
  \`order_id\` VARCHAR(64),
  \`price\` DECIMAL(18, 2)
) ENGINE=OLAP
UNIQUE KEY (\`order_id\`)
DISTRIBUTED BY HASH(\`order_id\`) BUCKETS 10
PROPERTIES (
  "business_domains" = "order",
  "table_type" = "fact"
);`)
    fs.writeFileSync(path.join(clickhouseDir, "dws_olist_trade_d.sql"), `CREATE TABLE IF NOT EXISTS olist_dws.dws_olist_trade_d (
  order_id String
) ENGINE = MergeTree()
ORDER BY (order_id)
COMMENT '{"business_domains":["order"],"table_type":"other"}';`)
    fs.writeFileSync(path.join(mysqlDir, "dim_olist_customer.sql"), `CREATE TABLE IF NOT EXISTS olist_dim.dim_olist_customer (
  \`customer_id\` VARCHAR(64),
  PRIMARY KEY (\`customer_id\`)
) ENGINE=InnoDB COMMENT='{"business_domains":["customer"],"table_type":"dim"}';`)
    fs.writeFileSync(path.join(pgDir, "ads_olist_report_d.sql"), `CREATE TABLE IF NOT EXISTS olist_ads.ads_olist_report_d (
  order_id VARCHAR(64),
  PRIMARY KEY (order_id)
);
COMMENT ON TABLE olist_ads.ads_olist_report_d IS '{"business_domains":["order"],"table_type":"other"}';`)

    const artifacts = scanDdl(root)
    expect(artifacts.tables.sort()).toEqual([
      "ads_olist_report_d",
      "dim_olist_customer",
      "dwd_olist_order_d",
      "dws_olist_trade_d",
    ])
    expect(artifacts.tableDatabases).toEqual({
      ads_olist_report_d: "olist_ads",
      dim_olist_customer: "olist_dim",
      dwd_olist_order_d: "olist_dwd",
      dws_olist_trade_d: "olist_dws",
    })
    expect(artifacts.tableDdlProperties.dwd_olist_order_d).toMatchObject({
      primaryKey: "order_id",
      tableType: "fact",
      businessDomains: ["order"],
    })
    expect(artifacts.tableDdlProperties.dws_olist_trade_d).toMatchObject({
      primaryKey: "order_id",
      tableType: "other",
      businessDomains: ["order"],
    })
    expect(artifacts.tableDdlProperties.dim_olist_customer).toMatchObject({
      primaryKey: "customer_id",
      tableType: "dim",
      businessDomains: ["customer"],
    })
    expect(artifacts.tableDdlProperties.ads_olist_report_d).toMatchObject({
      primaryKey: "order_id",
      tableType: "other",
      businessDomains: ["order"],
    })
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
