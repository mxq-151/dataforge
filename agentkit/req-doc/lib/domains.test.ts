/**
 * 主题域划分：以真实 test_db（TPC-DS 子集）的 25 张表注释为样本，
 * 验证「按数据划分、每张表都有归属依据、无 topic/domainCode 时按注释聚类」。
 */
import { describe, expect, it } from "vitest"
import { MIN_DOMAIN_TABLES, bestDomainFor, groupInventoryDomains } from "./domains"

const TEST_DB_TABLES = [
  ["test_db.call_center", "呼叫中心维度表"],
  ["test_db.catalog_page", "目录页维度表"],
  ["test_db.catalog_returns", "目录渠道退货事实表"],
  ["test_db.catalog_sales", "目录渠道销售事实表"],
  ["test_db.customer", "客户维度表"],
  ["test_db.customer_address", "客户地址维度表"],
  ["test_db.customer_demographics", "客户人口统计维度表"],
  ["test_db.date_dim", "日期维度表（覆盖 1900-01-02 至 2100-01-01，共 73049 天）"],
  ["test_db.dbgen_version", "数据生成器版本信息表（记录造数工具版本、生成时间与命令行参数）"],
  ["test_db.household_demographics", "家庭人口统计维度表"],
  ["test_db.income_band", "收入区间维度表"],
  ["test_db.inventory", "库存快照事实表（日期×商品×仓库）"],
  ["test_db.item", "商品维度表"],
  ["test_db.promotion", "促销维度表"],
  ["test_db.reason", "退货原因维度表"],
  ["test_db.ship_mode", "配送方式维度表"],
  ["test_db.store", "门店维度表"],
  ["test_db.store_returns", "门店渠道退货事实表"],
  ["test_db.store_sales", "门店渠道销售事实表"],
  ["test_db.time_dim", "时间维度表（一天 86400 秒，秒级粒度）"],
  ["test_db.warehouse", "仓库维度表"],
  ["test_db.web_page", "网页维度表"],
  ["test_db.web_returns", "网络渠道退货事实表"],
  ["test_db.web_sales", "网络渠道销售事实表"],
  ["test_db.web_site", "网站维度表"],
] as const

const tables = TEST_DB_TABLES.map(([ref, comment], index) => ({ id: index + 1, ref, comment }))

describe("groupInventoryDomains：按真实表注释划分主题域", () => {
  const domains = groupInventoryDomains(tables)

  it("默认下限 3：25 张表切成 4 个域，表数守恒", () => {
    expect(MIN_DOMAIN_TABLES).toBe(3)
    expect(domains.map((domain) => [domain.name, domain.tables.length])).toEqual([
      ["销售渠道", 11],
      ["客户与会员", 5],
      ["商品与库存", 5],
      ["其他数据", 4],
    ])
    expect(domains.reduce((sum, domain) => sum + domain.tables.length, 0)).toBe(25)
  })

  it("少于下限的域不单独成目录，并入「其他数据」并保留来源域", () => {
    const names = domains.map((domain) => domain.name)
    expect(names).not.toContain("时间与日历")
    expect(names).not.toContain("客户服务")
    const other = domains.find((domain) => domain.name === "其他数据")!
    expect(other.mergedFrom).toEqual(expect.arrayContaining(["时间与日历", "客户服务", "其他数据"]))
    const callCenter = other.tables.find((table) => table.ref === "test_db.call_center")
    expect(callCenter).toMatchObject({ sourceDomain: "客户服务", basis: "comment" })
    expect(callCenter?.reason).toContain("原主题域「客户服务」")
    expect(other.tables.find((table) => table.ref === "test_db.dbgen_version")).toMatchObject({
      sourceDomain: "其他数据",
    })
  })

  it("每张表都带归属依据，表数少时标 weak 而不是丢表", () => {
    const all = domains.flatMap((domain) => domain.tables)
    expect(all).toHaveLength(25)
    for (const table of all) {
      expect(table.ref).toMatch(/^test_db\./)
      expect(table.reason.length).toBeGreaterThan(0)
    }
    expect(domains.find((domain) => domain.name === "销售渠道")?.weak).toBeUndefined()
    expect(domains.find((domain) => domain.name === "其他数据")?.weak).toBeUndefined()
  })

  it("下限可配置：调高阈值会继续合并，调低则不合并", () => {
    const strict = groupInventoryDomains(tables, { minTableCount: 6 })
    expect(strict.map((domain) => [domain.name, domain.tables.length])).toEqual([
      ["其他数据", 14],
      ["销售渠道", 11],
    ])
    const loose = groupInventoryDomains(tables, { minTableCount: 1 })
    expect(loose.map((domain) => domain.name)).toContain("时间与日历")
    expect(loose.map((domain) => domain.name)).toContain("客户服务")
  })

  it("合并后总数仍不足下限：只保留一个合并域并标 weak", () => {
    const tiny = groupInventoryDomains([
      { ref: "db.a", comment: "客户维度表" },
      { ref: "db.b", comment: "商品维度表" },
    ])
    expect(tiny).toHaveLength(1)
    expect(tiny[0]).toMatchObject({ name: "其他数据", weak: true })
    expect(tiny[0].weakReason).toContain("少于下限 3 张")
    expect(tiny[0].tables).toHaveLength(2)
    expect(tiny[0].tables.map((table) => table.sourceDomain)).toEqual(["客户与会员", "商品与库存"])
  })

  it("topic / domainCode 优先于关键词聚类", () => {
    const withTopic = groupInventoryDomains(
      [
        { ref: "db.a", comment: "客户维度表", topic: "会员主题" },
        { ref: "db.b", comment: "商品维度表", topic: "会员主题" },
        { ref: "db.c", comment: "客户维度表", domainCode: "crm" },
      ],
      { minTableCount: 1 },
    )
    expect(withTopic.find((domain) => domain.name === "会员主题")?.tables).toHaveLength(2)
    expect(withTopic.find((domain) => domain.name === "crm")?.tables).toHaveLength(1)
  })

  it("没有任何线索时用「待定」兜底", () => {
    const fallback = groupInventoryDomains([])
    expect(fallback).toHaveLength(1)
    expect(fallback[0].name).toBe("待定")
    expect(fallback[0].tables).toHaveLength(0)
  })

  it("指标按域关键词归属；无命中时返回 null 视为跨域共享", () => {
    const sales = domains.find((domain) => domain.name === "销售渠道")!
    expect(bestDomainFor("渠道销售额", domains)?.name).toBe("销售渠道")
    expect(bestDomainFor("客户流失率", domains)?.name).toBe("客户与会员")
    expect(bestDomainFor("总销售额", domains)?.name).toBe(sales.name)
    expect(bestDomainFor("整体健康度", domains)).toBeNull()
  })
})
