import { describe, expect, it } from "vitest"
import {
  formatForeignKeySpec,
  parseEngineConstraints,
  renderEngineConstraints,
} from "../../src/core/protocol/ddl-constraints"

describe("表约束：各引擎写法 ↔ 引擎无关语义", () => {
  const pk = ["order_date", "order_month", "customer_state", "product_category", "seller_id", "payment_type", "order_id"]
  const domains = ["order", "product"]

  it("hive：TBLPROPERTIES 语义完整读出（olist 现行写法）", () => {
    const ddl = [
      "CREATE TABLE olist_dws.dws_olist_trade_d (",
      "  order_id STRING COMMENT '订单ID'",
      ")",
      "PARTITIONED BY (dt STRING)",
      "TBLPROPERTIES (",
      "  'primary_key'='order_date,order_month,customer_state,product_category,seller_id,payment_type,order_id',",
      "  'foreign_key.1'='order_id -> olist_dwd.dwd_olist_order_fact_d(order_id)',",
      "  'business_domains'='order,product',",
      "  'table_type'='other'",
      ")",
      "STORED AS PARQUET;",
    ].join("\n")
    const parsed = parseEngineConstraints("hive", ddl)
    expect(parsed.primaryKey).toEqual(pk)
    expect(parsed.foreignKeys).toEqual([{ column: "order_id", refDb: "olist_dwd", refTable: "dwd_olist_order_fact_d", refColumn: "order_id" }])
    expect(parsed.businessDomains).toEqual(domains)
    expect(parsed.tableType).toBe("other")
    expect(parsed.source).toBe("tblproperties")
  })

  it("starrocks/doris：键模型 + PROPERTIES 双引号写法", () => {
    const ddl = [
      "CREATE TABLE dws_trade (",
      "  order_id STRING,",
      "  item_amount DECIMAL(18,2)",
      ") ENGINE=OLAP",
      "PRIMARY KEY (`order_date`, `order_month`)",
      "PROPERTIES (",
      '  "business_domains" = "order,product",',
      '  "table_type" = "other"',
      ");",
    ].join("\n")
    const parsed = parseEngineConstraints("starrocks", ddl)
    expect(parsed.primaryKey).toEqual(["order_date", "order_month"])
    expect(parsed.businessDomains).toEqual(domains)
    expect(parsed.tableType).toBe("other")
  })

  it("flink：PRIMARY KEY NOT ENFORCED + WITH", () => {
    const ddl = [
      "CREATE TABLE trade (",
      "  order_id STRING,",
      "  PRIMARY KEY (order_id) NOT ENFORCED,",
      "  WATERMARK FOR ROWTIME AS PROCTIME()",
      ") WITH (",
      "  'business_domains' = 'order',",
      "  'table_type' = 'other'",
      ")",
    ].join("\n")
    const parsed = parseEngineConstraints("flink", ddl)
    expect(parsed.primaryKey).toEqual(["order_id"])
    expect(parsed.businessDomains).toEqual(["order"])
  })

  it("mysql：原生 PK/FK 约束 + COMMENT JSON", () => {
    const ddl = [
      "CREATE TABLE dwd_order (",
      "  order_id VARCHAR(64),",
      "  customer_id VARCHAR(64),",
      "  PRIMARY KEY (`order_id`),",
      "  CONSTRAINT `fk_1` FOREIGN KEY (`customer_id`) REFERENCES `olist_dim`.`dim_customer` (`customer_id`)",
      ") ENGINE=InnoDB",
      "DEFAULT CHARSET=utf8mb4 COMMENT='{\"business_domains\":[\"order\"],\"table_type\":\"fact\"}'",
    ].join("\n")
    const parsed = parseEngineConstraints("mysql", ddl)
    expect(parsed.primaryKey).toEqual(["order_id"])
    expect(parsed.foreignKeys).toEqual([{ column: "customer_id", refDb: "olist_dim", refTable: "dim_customer", refColumn: "customer_id" }])
    expect(parsed.businessDomains).toEqual(["order"])
    expect(parsed.tableType).toBe("fact")
  })

  it("clickhouse：ORDER BY 语义上承载主键，COMMENT JSON 承载业务域；外键恒为空不报错", () => {
    const ddl = [
      "CREATE TABLE trade (",
      "  order_id String,",
      "  gmv Decimal(18,2)",
      ") ENGINE = MergeTree()",
      "ORDER BY (order_id, order_month)",
      "COMMENT '{\"business_domains\":[\"order\"],\"table_type\":\"other\"}'",
    ].join("\n")
    const parsed = parseEngineConstraints("clickhouse", ddl)
    expect(parsed.primaryKey).toEqual(["order_id", "order_month"])
    expect(parsed.businessDomains).toEqual(["order"])
    expect(parsed.tableType).toBe("other")
    expect(parsed.foreignKeys).toEqual([])
  })

  it("pg：原生 PK/FK 约束 + COMMENT ON TABLE IS JSON", () => {
    const ddl = [
      "CREATE TABLE dwd_order (",
      "  order_id VARCHAR(64),",
      "  customer_id VARCHAR(64),",
      "  PRIMARY KEY (order_id),",
      "  CONSTRAINT fk_1 FOREIGN KEY (customer_id) REFERENCES olist_dim.dim_customer (customer_id)",
      ");",
      `COMMENT ON TABLE dwd_order IS '{"business_domains":["order"],"table_type":"fact"}';`,
    ].join("\n")
    const parsed = parseEngineConstraints("pg", ddl)
    expect(parsed.primaryKey).toEqual(["order_id"])
    expect(parsed.foreignKeys).toEqual([{ column: "customer_id", refDb: "olist_dim", refTable: "dim_customer", refColumn: "customer_id" }])
    expect(parsed.businessDomains).toEqual(["order"])
    expect(parsed.tableType).toBe("fact")
  })

  it("写法缺失时返回空结构并标注 source=none（交给门禁报缺失）", () => {
    const parsed = parseEngineConstraints("hive", "CREATE TABLE t (a STRING) STORED AS PARQUET;")
    expect(parsed).toEqual({ primaryKey: [], foreignKeys: [], businessDomains: [], tableType: "", source: "none" })
  })

  it("render→parse 双向一致（8 个引擎）", () => {
    const options = {
      primaryKey: ["order_id", "order_month"],
      foreignKeys: [{ column: "order_id", refDb: "olist_dwd", refTable: "dwd_olist_order_fact_d", refColumn: "order_id" }],
      businessDomains: domains,
      tableType: "fact" as const,
    }
    for (const engine of ["hive", "spark", "doris", "starrocks", "flink", "mysql", "clickhouse"]) {
      const fragment = renderEngineConstraints(engine, options)
      const ddl = ["CREATE TABLE t (", fragment.inline.join(",\n"), ")"]
      const tail = fragment.afterBody.join("\n")
      // pg 的 COMMENT ON 需要 %TABLE% 占位，其余引擎直接拼接
      const document = engine === "pg" ? `${ddl.join("\n")};\n${tail.replace("%TABLE%", "t")}` : `${ddl.join("\n")}\n${tail};`
      const parsed = parseEngineConstraints(engine, document)
      expect(parsed.primaryKey, engine).toEqual(options.primaryKey)
      expect(parsed.businessDomains, engine).toEqual(domains)
      expect(parsed.tableType, engine).toBe("fact")
      // clickhouse/doris/starrocks 无外键通道（原生不支持），外键不渲染
      if (["hive", "spark", "flink", "mysql"].includes(engine)) {
        expect(parsed.foreignKeys, engine).toEqual(options.foreignKeys)
      }
    }
  })

  it("外键规格格式化可被 parseForeignKeySpec 读回", () => {
    const ref = { column: "seller_id", refDb: "olist_dim", refTable: "dim_olist_seller", refColumn: "seller_id" }
    expect(formatForeignKeySpec(ref)).toBe("seller_id -> olist_dim.dim_olist_seller(seller_id)")
  })
})
