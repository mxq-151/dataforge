/** 协议管线单测：formula / specDigest / 抽取映射 / 反向渲染 round-trip / DDL / schema 编译。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { assertBusinessDomains, businessDomainCodes, collectRegisteredDomains, groupFieldsByTable, renderDdl, tableTypeOf, type FieldEntity, type TableEntity } from "../../src/core/protocol/ddl"
import { extractToEntities, tableRows } from "../../src/core/protocol/extract"
import { parseFormula, validateComputation } from "../../src/core/protocol/formula"
import { renderFence, yamlLinesOf } from "../../src/core/protocol/render"
import { specDigest } from "../../src/core/protocol/spec-digest"
import { compileSchemas } from "../../src/core/gateway/schema-sync"
import type { SchemaReleaseVO } from "../../src/core/gateway/client"
import { VdsStore } from "../../src/core/vds/store"
import { workspaceLayout } from "../../src/sdk/workspace"

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "proto-test-"))
}

function storeWithDoc(doc: string): { store: VdsStore; root: string; artifact: string } {
  const root = tmpRoot()
  fs.mkdirSync(path.join(root, "docs"), { recursive: true })
  const artifact = "docs/DOC.v1.md"
  fs.writeFileSync(path.join(root, artifact), doc, "utf8")
  return { store: new VdsStore({ layout: workspaceLayout(root) }), root, artifact }
}

describe("formula 解析器", () => {
  it("合法表达式解析出标识符", () => {
    const parsed = parseFormula("(N + M) / D - 0.5")
    expect(parsed.ok).toBe(true)
    expect(parsed.identifiers).toEqual(["N", "M", "D"])
  })
  it("非法语法报错", () => {
    expect(parseFormula("N +").ok).toBe(false)
    expect(parseFormula("n1 + N").ok).toBe(false) // IDENT 必须大写开头
    expect(parseFormula("(N").ok).toBe(false)
  })
  it("R-M2：标识符 ⊆ operands；除法需 nullHandling", () => {
    let issues = validateComputation({ kind: "expr", formula: "N / D", operands: { N: { fromField: ["t/a"] }, X: { fromField: ["t/b"] } } })
    expect(issues.some((i) => i.message.includes("X 不在") || i.message.includes("D 不在"))).toBe(true)
    issues = validateComputation({ kind: "expr", formula: "N / D", operands: { N: { fromField: ["t/a"] }, D: { fromField: ["t/b"] } } })
    expect(issues.some((i) => i.rule === "R-M2" && i.message.includes("nullHandling"))).toBe(true)
  })
  it("R-M3：跨表缺 joinPath 报错；R-M9：join 缺 cardinality warn", () => {
    const issues = validateComputation({
      kind: "expr",
      formula: "N / D",
      operands: { N: { fromField: ["t1/a"] }, D: { fromField: ["t2/b"] } },
      nullHandling: "exclude",
    })
    expect(issues.some((i) => i.rule === "R-M3")).toBe(true)
    const issues2 = validateComputation({
      kind: "expr",
      formula: "N / D",
      operands: { N: { fromField: ["t1/a"] }, D: { fromField: ["t2/b"] } },
      nullHandling: "exclude",
      joinPath: { joins: [{ leftTable: "t1", rightTable: "t2" }] },
    })
    expect(issues2.some((i) => i.rule === "R-M9" && i.level === "warn")).toBe(true)
  })
})

describe("specDigest", () => {
  it("规则顺序无关、键序无关，内容变化则变", () => {
    const a = specDigest([
      { ruleCode: "r2", executionOrder: 20, action: "dedupe" },
      { ruleCode: "r1", executionOrder: 10, action: "fill" },
    ])
    const b = specDigest([
      { executionOrder: 10, action: "fill", ruleCode: "r1" },
      { executionOrder: 20, ruleCode: "r2", action: "dedupe" },
    ])
    expect(a).toBe(b)
    const c = specDigest([{ ruleCode: "r1", executionOrder: 10, action: "fill" }])
    expect(c).not.toBe(a)
    expect(a.startsWith("sha256:")).toBe(true)
  })
})

const DOC = `## N1 数仓分层与表清单

| entityId | layerCode | engine | tableKind |
|---|---|---|---|
| dwd_order | dwd | hive | detail |

## N2 建表语句

\`\`\`df-entity SourceEntity dwd_order
table: dwd_order
engine: hive
tableKind: detail
layerCode: dwd
fields:
  - column: pay_amt
    type: DECIMAL(18,2)
    name: 支付金额
  - column: user_id
    type: BIGINT
\`\`\`

\`\`\`df-entity Metric metric_gmv
name: 订单成交总额
computation:
  kind: agg
  fn: sum
  fromField: [dwd_order/pay_amt]
additivity: additive
\`\`\`

## N5 指标口径明细

| entityId | 名称 | 单位 |
|---|---|---|
| metric_gmv | 订单成交总额 | 元 |
`

describe("抽取映射", () => {
  it("围栏 + 表格 → EntityCommit[]；fields → SourceField", () => {
    const { store, artifact } = storeWithDoc(DOC)
    const result = extractToEntities(store, { artifact })
    const types = result.entities.map((e) => e.entityType)
    expect(types).toContain("SourceEntity")
    expect(types).toContain("Metric")
    const metric = result.entities.find((e) => e.entityId === "metric_gmv")!
    expect(metric.payload["computation"]).toEqual({ kind: "agg", fn: "sum", fromField: ["dwd_order/pay_amt"] })
    // 锚定映射
    expect(result.anchors.get("metric_gmv")).toContain("#N2#fence-2")
    expect(result.docLines.get("metric_gmv")).toBeGreaterThan(0)
  })

  it("N2 声明式建表围栏 → SourceEntity + SourceField[]（entityId={表}/{列}）", () => {
    const { store, artifact } = storeWithDoc(DOC)
    const result = extractToEntities(store, { artifact, module: "N2" })
    const fieldIds = result.entities.filter((e) => e.entityType === "SourceField").map((e) => e.entityId)
    expect(fieldIds).toEqual(["dwd_order/pay_amt", "dwd_order/user_id"])
  })

  it("specDigest 注入：CleaningVersion 围栏抽取消除手填 digest", () => {
    const doc = `## N3 清洗

\`\`\`df-entity CleaningVersion cleanver_x_v1
sourceTable: t1
specDigest: sha256:FAKE
rules:
  - ruleCode: r1
    executionOrder: 10
\`\`\`
`
    const { store, artifact } = storeWithDoc(doc)
    const result = extractToEntities(store, { artifact })
    const cv = result.entities.find((e) => e.entityType === "CleaningVersion")!
    expect(cv.payload["specDigest"]).not.toBe("sha256:FAKE")
    expect(cv.payload["specDigest"]).toMatch(/^sha256:/)
  })

  it("formula 违规带 blockId + docLine 定位", () => {
    const bad = `## N5

\`\`\`df-entity Metric metric_bad
computation:
  kind: expr
  formula: "N / D"
  operands:
    N: {kind: agg, fn: sum, fromField: [t/a]}
additivity: additive
\`\`\`
`
    const { store, artifact } = storeWithDoc(bad)
    const result = extractToEntities(store, { artifact })
    expect(result.violations.some((v) => v.rule === "R-M2" && v.blockId?.includes("fence") && (v.docLine ?? 0) > 1)).toBe(true)
  })

  it("表格行映射：中文表头别名 → payload", () => {
    const doc = `## N4 质检

| entityId | 规则类型 | 检测对象 | 检测列 | 失败处置 |
|---|---|---|---|---|
| qr_t1_amt | not_null | t1 | amt | quarantine |
`
    const { store, artifact } = storeWithDoc(doc)
    const result = extractToEntities(store, { artifact })
    const qr = result.entities.find((e) => e.entityType === "QualityRule")
    expect(qr?.payload["ruleType"]).toBe("not_null")
    expect((qr?.payload as Record<string, Record<string, unknown>>)["remediation"]?.["action"]).toBe("quarantine")
  })

  it("R-L3：层码未闭合预检", () => {
    const { store, artifact } = storeWithDoc(DOC)
    const result = extractToEntities(store, { artifact, layerCodes: ["ods", "dwd"] })
    expect(result.violations.filter((v) => v.rule === "PC_LAYER_NOT_CLOSED")).toHaveLength(0)
    const result2 = extractToEntities(store, { artifact, layerCodes: ["ods"] })
    expect(result2.violations.filter((v) => v.rule === "PC_LAYER_NOT_CLOSED").length).toBeGreaterThan(0)
  })
})

describe("tableRows 表头判定", () => {
  it("分隔行不入块，中文表头识别", () => {
    const doc = `## N4\n\n| 规则类型 | 检测对象 |\n|---|---|\n| not_null | t1 |\n| range | t2 |\n`
    const { store, artifact } = storeWithDoc(doc)
    const parsed = store.parse(artifact, store.readArtifact(artifact))
    const rows = tableRows(parsed.blocks, doc.split("\n"))
    expect([...rows.values()].map((r) => r.cells)).toEqual([
      { ruleType: "not_null", "relations.on": "t1" },
      { ruleType: "range", "relations.on": "t2" },
    ])
  })
})

describe("反向渲染 round-trip", () => {
  it("YAML → EntityCommit → YAML 结果不变", () => {
    const original = [
      "```df-entity Metric m1",
      "additivity: additive",
      "computation:",
      "  fn: sum",
      "  fromField:",
      "    - t/a",
      "  kind: agg",
      "name: GMV",
      "relations:",
      "  usesCleaning:",
      "    - c1",
      "```",
    ]
    const { store, artifact } = storeWithDoc(`## N5\n\n${original.join("\n")}\n`)
    const result = extractToEntities(store, { artifact })
    const entity = result.entities.find((e) => e.entityId === "m1")!
    const rendered = renderFence(entity)
    expect(rendered).toEqual(original)
  })
  it("yamlLinesOf 键序规范化", () => {
    expect(yamlLinesOf({ b: 1, a: { d: 2, c: 3 } })).toEqual(["a:", "  c: 3", "  d: 2", "b: 1"])
  })
})

describe("DDL 渲染", () => {
  const table: TableEntity = {
    entityId: "dwd_order",
    payload: {
      table: "dwd_order",
      engine: "hive",
      layerCode: "dwd",
      partitionKeys: ["dt"],
      uniqueKeys: [{ fields: ["order_id"], enforced: false }],
    },
  }
  const fields: FieldEntity[] = [
    { entityId: "dwd_order/order_id", payload: { column: "order_id", type: "BIGINT", name: "订单ID" } },
    { entityId: "dwd_order/pay_amt", payload: { column: "pay_amt", type: "DECIMAL(18,2)", comment: "支付金额" } },
    { entityId: "dwd_order/dt", payload: { column: "dt", type: "STRING" } },
  ]

  it("hive：PARTITIONED BY + STORED AS PARQUET，分区列不在数据列", () => {
    const ddl = renderDdl(table, fields, "hive")
    expect(ddl).toContain("PARTITIONED BY (")
    expect(ddl).toContain("dt STRING")
    expect(ddl).toContain("STORED AS PARQUET")
    expect(ddl).toContain("order_id BIGINT")
    expect(ddl).not.toMatch(/\(\s*\n\s+order_id[^;]*dt STRING,\n\)/)
  })
  it("hive：TBLPROPERTIES 输出复合主键、多外键、业务域与表类型", () => {
    const rich: TableEntity = {
      entityId: "dwd_sales_order_d",
      payload: {
        table: "dwd_sales_order_d",
        engine: "hive",
        layerCode: "dwd",
        businessDomains: ["sales", "cust"],
        partitionKeys: ["dt"],
        keyFields: ["order_id", "order_line_id"],
        foreignKeys: [
          { fields: ["user_id"], refTable: "dim_user", refDb: "dim", refColumns: ["user_id"] },
          { columns: ["product_id"], refTable: "dim_product", refFields: ["product_id"] },
        ],
      },
    }
    const richFields: FieldEntity[] = [
      { entityId: "dwd_sales_order_d/order_id", payload: { column: "order_id", type: "BIGINT" } },
      { entityId: "dwd_sales_order_d/order_line_id", payload: { column: "order_line_id", type: "BIGINT" } },
      { entityId: "dwd_sales_order_d/user_id", payload: { column: "user_id", type: "BIGINT" } },
      { entityId: "dwd_sales_order_d/product_id", payload: { column: "product_id", type: "BIGINT" } },
      { entityId: "dwd_sales_order_d/dt", payload: { column: "dt", type: "STRING" } },
    ]
    const ddl = renderDdl(rich, richFields, "hive")
    expect(ddl).toContain("TBLPROPERTIES (")
    expect(ddl).toContain("'primary_key' = 'order_id,order_line_id'")
    expect(ddl).toContain("'foreign_key.1' = 'user_id -> dim.dim_user(user_id)'")
    expect(ddl).toContain("'foreign_key.2' = 'product_id -> dim_product(product_id)'")
    expect(ddl).toContain("'business_domains' = 'sales,cust'")
    expect(ddl).toContain("'table_type' = 'fact'")
    // 主键不再降级为注释
    expect(ddl).not.toContain("-- uniqueKeys")
  })
  it("table_type 按层映射，已发布 tableKind 优先", () => {
    expect(tableTypeOf({ entityId: "t", payload: { layerCode: "dwd" } })).toBe("fact")
    expect(tableTypeOf({ entityId: "t", payload: { layerCode: "dim" } })).toBe("dim")
    expect(tableTypeOf({ entityId: "t", payload: { layerCode: "dws" } })).toBe("other")
    expect(tableTypeOf({ entityId: "t", payload: { layerCode: "ads" } })).toBe("other")
    expect(tableTypeOf({ entityId: "t", payload: { layerCode: "dwd", tableKind: "dim" } })).toBe("dim")
    expect(tableTypeOf({ entityId: "t", payload: { layerCode: "dwd", tableKind: "unknown" } })).toBe("fact")
  })
  it("业务域兼容 businessDomains / domainCodes / domainCode 三种 payload 写法", () => {
    expect(businessDomainCodes({ entityId: "t", payload: { businessDomains: [" sales ", "cust", "sales", ""] } }))
      .toEqual(["sales", "cust"])
    expect(businessDomainCodes({ entityId: "t", payload: { domainCodes: ["cust"] } })).toEqual(["cust"])
    expect(businessDomainCodes({ entityId: "t", payload: { domainCode: "sales" } })).toEqual(["sales"])
  })
  it("业务域门禁：清单为空、表未声明、域未注册均报错", () => {
    const withDomain = (domains: string[]): TableEntity => ({ entityId: "dwd_order", payload: { businessDomains: domains } })
    expect(() => assertBusinessDomains(withDomain(["sales"]), [])).toThrowError(/未注册任何业务域/)
    expect(() => assertBusinessDomains(withDomain([]), [{ code: "sales" }])).toThrowError(/未声明业务域/)
    expect(() => assertBusinessDomains(withDomain(["unknown"]), [{ code: "sales" }])).toThrowError(/未在本体注册/)
    expect(assertBusinessDomains(withDomain(["sales"]), [{ code: "sales" }, { code: "cust" }])).toEqual(["sales"])
  })
  it("已注册业务域采集：只收 BusinessDomain 且按 domainCode 去重", () => {
    const domains = collectRegisteredDomains([
      { entityType: "BusinessDomain", payload: { domainCode: "sales", name: "交易" } },
      { entityType: "BusinessDomain", payload: { code: "cust" } },
      { entityType: "BusinessDomain", payload: { domainCode: "sales", name: "重复" } },
      { entityType: "Metric", payload: { domainCode: "sales" } },
    ])
    expect(domains).toEqual([{ code: "sales", name: "交易" }, { code: "cust", name: "cust" }])
  })
  it("doris：UNIQUE KEY 模型 + DISTRIBUTED BY HASH", () => {
    const ddl = renderDdl(table, fields, "doris")
    expect(ddl).toContain("UNIQUE KEY")
    expect(ddl).toContain("DISTRIBUTED BY HASH(`order_id`)")
  })
  it("spark：USING PARQUET", () => {
    expect(renderDdl(table, fields, "spark")).toContain("USING PARQUET")
  })
  it("flink：PRIMARY KEY NOT ENFORCED + WITH 子句", () => {
    const ddl = renderDdl(table, fields, "flink")
    expect(ddl).toContain("PRIMARY KEY (order_id) NOT ENFORCED")
    expect(ddl).toContain("'connector'")
  })
  it("空字段表报错", () => {
    expect(() => renderDdl(table, [], "hive")).toThrowError(/无 SourceField/)
  })
  it("按发布态实体 id（table:engine/db/tbl/col）分组到表", () => {
    const published: FieldEntity[] = [
      { entityId: "table:hive/olist_ods/olist_orders/order_id", payload: { column: "order_id", type: "STRING" } },
      { entityId: "table:hive/olist_ods/olist_orders/order_status", payload: { column: "order_status", type: "STRING" } },
      { entityId: "table:hive/olist_ods/olist_customers/customer_id", payload: { column: "customer_id", type: "STRING" } },
    ]
    const grouped = groupFieldsByTable(published)
    expect(grouped.get("table:hive/olist_ods/olist_orders")?.length).toBe(2)
    expect(grouped.get("table:hive/olist_ods/olist_customers")?.length).toBe(1)
  })
})

describe("schema 同步器编译", () => {
  const release: SchemaReleaseVO = {
    releaseVersion: "v1.23",
    vocabulary: {
      entityClasses: [
        { name: "Metric", label: "指标", relations: ["usesCleaning", "sliceableBy"] },
        { name: "SourceEntity", label: "表" },
      ],
      relations: [
        { name: "usesCleaning", domain: "Metric", range: "CleaningVersion", multiValued: true },
        { name: "sliceableBy", domain: "Metric", range: "Dimension", multiValued: true },
      ],
      vocabularies: { engines: ["hive", "doris", "spark", "flink"] },
    },
    constraints: [{ entityType: "SourceEntity", required: ["table", "engine"] }],
  }
  it("每 entityType 一份 schema + computation oneOf + relations", () => {
    const compiled = compileSchemas(release)
    const metric = compiled.cards.get("Metric")!
    expect(metric.schema["properties"]).toHaveProperty("computation")
    const oneOf = (metric.schema["properties"] as Record<string, { oneOf?: unknown[] }>)["computation"]?.oneOf
    expect(oneOf?.length).toBe(3)
    const se = compiled.cards.get("SourceEntity")!
    expect(se.schema["required"]).toEqual(expect.arrayContaining(["table", "engine"]))
    expect(compiled.relationTable.get("usesCleaning")?.range).toBe("CleaningVersion")
    expect(compiled.vocabularies["engines"]).toBeDefined()
    expect(metric.summary).toContain("Metric")
  })
  it("persist/load round-trip", async () => {
    const root = tmpRoot()
    const { persistSchemas, loadSchemas } = await import("../../src/core/gateway/schema-sync")
    const compiled = compileSchemas(release)
    persistSchemas(path.join(root, ".schema-cache"), compiled)
    const loaded = loadSchemas(path.join(root, ".schema-cache"))
    expect(loaded?.releaseVersion).toBe("v1.23")
    expect(loaded?.cards.get("Metric")?.schema).toEqual(compiled.cards.get("Metric")?.schema)
    fs.rmSync(root, { recursive: true, force: true })
  })
})
