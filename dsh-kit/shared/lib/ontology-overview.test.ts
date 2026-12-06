/**
 * ontology-overview 纯函数单测。
 *
 * 夹具以 publish-3（TPC-H 八表）的真实 payload 形态为蓝本：
 * 表/字段带中文注释、声明外键（refTable/refFields）、pkColumns/columnCount/type。
 * 「有哪些数据指标」聚焦模式用 0 指标的真实状态 + 假设态指标 payload 双向覆盖。
 */
import { describe, expect, it } from "vitest"
import {
  buildOntologyOverview,
  briefOf,
  chineseTail,
  nameOfAsset,
  payloadOf,
  recognizeStructure,
  type OverviewAssetRecord,
  type OverviewBucket,
  type OverviewEntityType,
} from "./ontology-overview"

// ── 夹具 ────────────────────────────────────────────────────────────

type TableFixture = {
  table: string
  comment: string
  columns: number
  pk: string[]
  fks: Array<{ fields: string[]; refTable: string }>
}

const TABLE_FIXTURES: TableFixture[] = [
  { table: "customer", comment: "CUSTOMER 客户", columns: 8, pk: ["c_custkey"], fks: [{ fields: ["c_nationkey"], refTable: "nation" }] },
  {
    table: "lineitem",
    comment: "LINEITEM 订单明细",
    columns: 16,
    pk: ["l_orderkey", "l_linenumber"],
    fks: [
      { fields: ["l_orderkey"], refTable: "orders" },
      { fields: ["l_partkey"], refTable: "part" },
      { fields: ["l_suppkey"], refTable: "supplier" },
    ],
  },
  { table: "nation", comment: "NATION 国家", columns: 4, pk: ["n_nationkey"], fks: [{ fields: ["n_regionkey"], refTable: "region" }] },
  { table: "orders", comment: "ORDERS 订单", columns: 9, pk: ["o_orderkey"], fks: [{ fields: ["o_custkey"], refTable: "customer" }] },
  { table: "part", comment: "PART 零件", columns: 9, pk: ["p_partkey"], fks: [] },
  {
    table: "partsupp",
    comment: "PARTSUPP 零件供应",
    columns: 5,
    pk: ["ps_partkey", "ps_suppkey"],
    fks: [
      { fields: ["ps_partkey"], refTable: "part" },
      { fields: ["ps_suppkey"], refTable: "supplier" },
    ],
  },
  { table: "region", comment: "REGION 地区", columns: 3, pk: ["r_regionkey"], fks: [] },
  { table: "supplier", comment: "SUPPLIER 供应商", columns: 7, pk: ["s_suppkey"], fks: [{ fields: ["s_nationkey"], refTable: "nation" }] },
]

type FieldFixture = { table: string; column: string; comment: string; type: string }

const FIELD_FIXTURES: FieldFixture[] = [
  { table: "customer", column: "c_custkey", comment: "客户键", type: "integer" },
  { table: "customer", column: "c_acctbal", comment: "账户余额", type: "decimal(15,2)" },
  { table: "orders", column: "o_orderkey", comment: "订单键", type: "integer" },
  { table: "orders", column: "o_orderdate", comment: "下单日期", type: "date" },
  { table: "orders", column: "o_totalprice", comment: "订单总金额", type: "decimal(15,2)" },
  { table: "lineitem", column: "l_orderkey", comment: "订单键", type: "integer" },
  { table: "lineitem", column: "l_shipdate", comment: "发货日期", type: "date" },
  { table: "lineitem", column: "l_commitdate", comment: "提交日期", type: "date" },
  { table: "lineitem", column: "l_receiptdate", comment: "收货日期", type: "date" },
  { table: "lineitem", column: "l_extendedprice", comment: "扩展价格", type: "decimal(15,2)" },
  { table: "nation", column: "n_nationkey", comment: "国家键", type: "integer" },
  { table: "region", column: "r_regionkey", comment: "地区键", type: "integer" },
  { table: "supplier", column: "s_suppkey", comment: "供应商键", type: "integer" },
  { table: "supplier", column: "s_acctbal", comment: "账户余额", type: "decimal(15,2)" },
  { table: "part", column: "p_partkey", comment: "零件键", type: "integer" },
  { table: "part", column: "p_retailprice", comment: "零售价格", type: "decimal(15,2)" },
  { table: "partsupp", column: "ps_partkey", comment: "零件键", type: "integer" },
  { table: "partsupp", column: "ps_availqty", comment: "可用数量", type: "integer" },
]

function tableRecords(): OverviewAssetRecord[] {
  return TABLE_FIXTURES.map((fixture) => ({
    assetId: `table:kyuubi-local/_unset/tpch_ods_test/${fixture.table}`,
    payload: {
      payload: {
        comment: fixture.comment,
        columnCount: fixture.columns,
        pkColumns: fixture.pk,
        tableKind: "other",
        foreignKeys: fixture.fks.map((fk) => ({
          confidence: "declared",
          enforced: false,
          fields: fk.fields,
          name: `FOREIGN_KEY:${fk.fields[0]}`,
          refFields: [],
          refTable: fk.refTable,
          source: "INFORMATIONAL",
        })),
      },
      relations: {},
    },
  }))
}

function fieldRecords(): OverviewAssetRecord[] {
  return FIELD_FIXTURES.map((fixture) => ({
    assetId: `table:kyuubi-local/_unset/tpch_ods_test/${fixture.table}/${fixture.column}`,
    payload: { payload: { column: fixture.column, comment: fixture.comment, name: fixture.column, type: fixture.type, isPrimaryKey: false } },
  }))
}

function bucket(entityType: OverviewEntityType, total: number, records: OverviewAssetRecord[]): OverviewBucket {
  return { entityType, total, records }
}

const PUBLISH = { publishedAt: "2026-11-29T10:01:03.000Z" }

// ── 基础工具 ────────────────────────────────────────────────────────

describe("payloadOf / nameOfAsset / chineseTail", () => {
  it("payloadOf 兼容双包、平铺与空值", () => {
    expect(payloadOf({ assetId: "x", payload: { payload: { comment: "a" } } })).toEqual({ comment: "a" })
    expect(payloadOf({ assetId: "x", payload: { comment: "b" } })).toEqual({ comment: "b" })
    expect(payloadOf({ assetId: "x", payload: null })).toEqual({})
    expect(payloadOf({ assetId: "x" })).toEqual({})
  })

  it("nameOfAsset 取 assetId 尾段（兼容 table: 前缀）", () => {
    expect(nameOfAsset("table:kyuubi-local/_unset/db/customer")).toBe("customer")
    expect(nameOfAsset("metric:42")).toBe("42")
    expect(nameOfAsset("plain")).toBe("plain")
  })

  it("chineseTail 取中文注释（无中文返回原文，空返回 null）", () => {
    expect(chineseTail("CUSTOMER 客户")).toBe("客户")
    expect(chineseTail("LINEITEM 订单明细")).toBe("订单明细")
    expect(chineseTail("plain English")).toBe("plain English")
    expect(chineseTail("")).toBeNull()
    expect(chineseTail(undefined)).toBeNull()
  })
})

describe("briefOf 类型摘要", () => {
  it("表：列数 + 主键", () => {
    expect(briefOf("SourceEntity", { columnCount: 8, pkColumns: ["c_custkey"] })).toBe("8 列 · 主键 c_custkey")
  })

  it("字段：类型", () => {
    expect(briefOf("SourceField", { type: "decimal(15,2)" })).toBe("decimal(15,2)")
    expect(briefOf("SourceField", { type: "integer", isPrimaryKey: true })).toBe("integer · 主键")
  })

  it("指标：口径 + v1.17 computation 判别联合", () => {
    expect(briefOf("Metric", { caliber: "复购率", computation: "repeat_count / user_count" })).toBe(
      "口径：复购率；计算式：repeat_count / user_count",
    )
    expect(briefOf("Metric", { caliber: "成交总额", computation: { kind: "agg", fn: "sum" } })).toBe(
      "口径：成交总额；计算：agg/sum",
    )
    expect(briefOf("Metric", {})).toBeNull()
  })

  it("质检规则：规则 + 级别", () => {
    expect(briefOf("QualityRule", { ruleType: "NOT_NULL", remediation: "回填并告警" })).toBe("规则：NOT_NULL · 补救：回填并告警")
  })
})

// ── 结构识别 ────────────────────────────────────────────────────────

describe("recognizeStructure（声明外键 + 字段类型）", () => {
  const tables = bucket("SourceEntity", 8, tableRecords())
  const fields = bucket("SourceField", FIELD_FIXTURES.length, fieldRecords())

  it("TPC-H 八表：事实=含日期且有出边；维表=被引用；其余=业务主体", () => {
    const structure = recognizeStructure(tables, fields)
    expect(structure).not.toBeNull()
    expect(structure!.reliable).toBe(true)
    expect(structure!.facts).toEqual(["lineitem（订单明细）", "orders（订单）"])
    expect(structure!.dims).toEqual([
      "customer（客户）",
      "nation（国家）",
      "part（零件）",
      "region（地区）",
      "supplier（供应商）",
    ])
    expect(structure!.subjects).toEqual(["partsupp（零件供应）"])
    expect(structure!.summary).toContain("星型模型")
    expect(structure!.summary).toContain("事实表 lineitem（订单明细）、orders（订单）")
  })

  it("字段明细缺失：不区分事实与主体（reliable=false）", () => {
    const structure = recognizeStructure(tables, null)
    expect(structure!.reliable).toBe(false)
    expect(structure!.facts).toEqual([])
    expect(structure!.dims).toContain("customer（客户）")
    expect(structure!.subjects).toContain("partsupp（零件供应）")
  })

  it("字段明细截断但表完整：事实保留（加法证据），reliable=false + caveat", () => {
    const structure = recognizeStructure(tables, bucket("SourceField", 5000, fieldRecords()))
    expect(structure!.facts).toEqual(["lineitem（订单明细）", "orders（订单）"]) // 已见字段仍可加法判定
    expect(structure!.reliable).toBe(false)
    expect(structure!.summary).toContain("字段明细被截断")
  })

  it("无表资产：返回 null", () => {
    expect(recognizeStructure(null, fields)).toBeNull()
    expect(recognizeStructure(bucket("SourceEntity", 0, []), fields)).toBeNull()
  })

  it("表清单截断（500 张只回 30 张）：返回 null——抽样不做结构叙事", () => {
    const sample = tableRecords().slice(0, 30)
    expect(recognizeStructure(bucket("SourceEntity", 500, sample), fields)).toBeNull()
  })
})

// ── 全量概况 ────────────────────────────────────────────────────────

describe("buildOntologyOverview 全量模式", () => {
  const buckets = {
    SourceEntity: bucket("SourceEntity", 8, tableRecords()),
    SourceField: bucket("SourceField", 61, fieldRecords()),
    Metric: bucket("Metric", 0, []),
    CleaningRule: bucket("CleaningRule", 0, []),
    QualityRule: bucket("QualityRule", 0, []),
    BusinessDomain: bucket("BusinessDomain", 0, []),
  }

  it("计数与总数（不携带发布版号）", () => {
    const overview = buildOntologyOverview(PUBLISH, buckets)
    expect(overview).not.toHaveProperty("publishVersion")
    expect(overview.publishedAt).toBe("2026-11-29T10:01:03.000Z")
    expect(overview.totalAssets).toBe(69)
    expect(overview.focus).toBeNull()
    expect(overview.counts.find((c) => c.entityType === "SourceEntity")?.total).toBe(8)
    expect(overview.counts.find((c) => c.entityType === "Metric")?.total).toBe(0)
  })

  it("表组：名单带中文注释与摘要，字段组截断标注", () => {
    const overview = buildOntologyOverview(PUBLISH, buckets)
    const tables = overview.groups.find((g) => g.entityType === "SourceEntity")!
    expect(tables.label).toBe("表")
    expect(tables.truncated).toBe(false)
    const customer = tables.items.find((item) => item.name === "customer")!
    expect(customer.comment).toBe("客户")
    expect(customer.brief).toBe("8 列 · 主键 c_custkey")
    const fieldsGroup = overview.groups.find((g) => g.entityType === "SourceField")!
    expect(fieldsGroup.truncated).toBe(true) // 61 > 18（夹具只造 18 条记录）
    expect(fieldsGroup.items).toHaveLength(18)
  })

  it("结构 + 场景：趋势/排行/履约（结构驱动，不臆造口径）", () => {
    const overview = buildOntologyOverview(PUBLISH, buckets)
    expect(overview.structure!.facts).toEqual(["lineitem（订单明细）", "orders（订单）"])
    expect(overview.scenarios).toContain("趋势分析：orders（订单） 按下单日期观察走势")
    expect(overview.scenarios).toContain("排行/画像：orders（订单） 关联 customer（客户） 做汇总与主体分析")
    expect(overview.scenarios).toContain("趋势分析：lineitem（订单明细） 按发货日期观察走势")
    expect(overview.scenarios).toContain("履约/时效：lineitem（订单明细） 的 发货日期 → 提交日期 差值")
    expect(overview.scenarios.length).toBeLessThanOrEqual(6)
  })

  it("缺口与 next：0 指标/域/规则如实提示", () => {
    const overview = buildOntologyOverview(PUBLISH, buckets)
    expect(overview.gaps).toHaveLength(3)
    expect(overview.gaps[0]).toContain("尚未发布数据指标")
    expect(overview.next[0]).toContain("onto-retrieve")
  })

  it("名单截断上限 30（非聚焦）", () => {
    const overview = buildOntologyOverview(PUBLISH, buckets, { itemLimit: 5 })
    expect(overview.groups.find((g) => g.entityType === "SourceEntity")!.items).toHaveLength(5)
  })
})

// ── 聚焦模式（「有哪些数据指标」）───────────────────────────────────

describe("buildOntologyOverview 聚焦模式", () => {
  const buckets = {
    SourceEntity: bucket("SourceEntity", 8, tableRecords()),
    SourceField: bucket("SourceField", 61, fieldRecords()),
    Metric: bucket("Metric", 0, []),
    CleaningRule: bucket("CleaningRule", 0, []),
    QualityRule: bucket("QualityRule", 0, []),
    BusinessDomain: bucket("BusinessDomain", 0, []),
  }

  it("聚焦 Metric：只给指标名单（0 条），结构/场景不输出，缺口保留", () => {
    const overview = buildOntologyOverview(PUBLISH, buckets, { focus: "Metric" })
    expect(overview.focus).toBe("Metric")
    const metricGroup = overview.groups.find((g) => g.entityType === "Metric")!
    expect(metricGroup.items).toHaveLength(0)
    expect(metricGroup.total).toBe(0)
    expect(overview.groups.find((g) => g.entityType === "SourceEntity")!.items).toHaveLength(0)
    expect(overview.structure).toBeNull()
    expect(overview.scenarios).toEqual([])
    expect(overview.gaps).toContain("尚未发布数据指标——指标需在业务建模中定义、签核后进入发布版；发布后可直接进入需求文档流程")
  })

  it("聚焦 Metric（有指标时）：逐条带口径摘要，上限 50", () => {
    const metricRecords: OverviewAssetRecord[] = Array.from({ length: 52 }, (_, index) => ({
      assetId: `metric:${index + 1}`,
      payload: {
        payload: {
          name: `指标 ${index + 1}`,
          caliber: `第 ${index + 1} 个指标的释义`,
          computation: "sum(amount)",
        },
      },
    }))
    const withMetrics = { ...buckets, Metric: bucket("Metric", 52, metricRecords) }
    const overview = buildOntologyOverview(PUBLISH, withMetrics, { focus: "Metric" })
    const metricGroup = overview.groups.find((g) => g.entityType === "Metric")!
    expect(metricGroup.truncated).toBe(true) // 52 > 50
    expect(metricGroup.items).toHaveLength(50)
    expect(metricGroup.items[0].brief).toBe("口径：第 1 个指标的释义；计算式：sum(amount)")
    // 有指标后指标缺口消失、不再引导检索；域/规则缺口仍在
    expect(overview.gaps.every((gap) => !gap.includes("尚未发布数据指标"))).toBe(true)
    expect(overview.next.some((line) => line.includes("onto-retrieve"))).toBe(false)
  })
})

// ── 边界 ────────────────────────────────────────────────────────────

describe("buildOntologyOverview 500 张表场景", () => {
  it("表截断：结构/场景不输出，名单标截断，next 引导聚焦检索", () => {
    const buckets = {
      SourceEntity: bucket("SourceEntity", 500, tableRecords()), // 夹具 8 条 < 30 cap，模拟只回 30 张
      SourceField: bucket("SourceField", 5000, fieldRecords()),
      Metric: bucket("Metric", 0, []),
      CleaningRule: bucket("CleaningRule", 0, []),
      QualityRule: bucket("QualityRule", 0, []),
      BusinessDomain: bucket("BusinessDomain", 0, []),
    }
    // 夹具只有 8 条记录但 total=500 → 截断成立
    const overview = buildOntologyOverview(PUBLISH, buckets)
    expect(overview.counts.find((c) => c.entityType === "SourceEntity")?.total).toBe(500)
    const tables = overview.groups.find((g) => g.entityType === "SourceEntity")!
    expect(tables.truncated).toBe(true)
    expect(overview.structure).toBeNull() // 500 张表只回 8 张，抽样不叙事
    expect(overview.scenarios).toEqual([])
    const focusLine = overview.next.find((line) => line.includes("不要让用户逐张翻名单"))
    expect(focusLine).toContain("共 500 张")
    expect(focusLine).toContain("前 8 张")
    // 计数仍然准确
    expect(overview.totalAssets).toBe(5500)
  })
})

describe("buildOntologyOverview 边界", () => {
  it("六类型全 0：只报「没有任何表资产」并跳过其余缺口", () => {
    const overview = buildOntologyOverview(PUBLISH, {})
    expect(overview.totalAssets).toBe(0)
    expect(overview.gaps).toEqual(["发布版没有任何表资产——本体尚未盘点入库，请先完成库表采集与发布"])
    expect(overview.structure).toBeNull() // 无表资产时结构识别返回 null
    expect(overview.scenarios).toEqual([])
  })

  it("全资产齐备：gaps 为空", () => {
    const overview = buildOntologyOverview(PUBLISH, {
      SourceEntity: bucket("SourceEntity", 8, tableRecords()),
      SourceField: bucket("SourceField", 61, fieldRecords()),
      Metric: bucket("Metric", 3, []),
      CleaningRule: bucket("CleaningRule", 2, []),
      QualityRule: bucket("QualityRule", 1, []),
      BusinessDomain: bucket("BusinessDomain", 2, []),
    })
    expect(overview.gaps).toEqual([])
  })
})
