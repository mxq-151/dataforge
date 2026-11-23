/**
 * req-doc 工具级验证：finalize-doc 同时落正文与交付映射；映射不完整时不落盘。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { seedRun, testWorkPath } from "../test-helpers"
import finalizeDoc from "../tool/finalize-doc"

const metric = (delivery: unknown) => ({
  name: "支付金额",
  domain: "交易域",
  definition: "支付成功且未全额退款的订单金额之和",
  caliber: {
    objectScope: "按订单计，一个订单一行",
    counting: "按订单号去重后求和",
    timeBasis: "按支付时间，Asia/Shanghai，自然日",
    validity: "支付成功且未全额退款",
    attribution: "按订单主类目归属",
  },
  filter: "",
  dimensions: "时间（日→周）",
  scenario: "日常经营日报",
  delivery,
})

const sections = (delivery: unknown) => ({
  1: {
    requirementId: "REQ-001",
    dataOwner: "交易数据组",
    businessGoal: "看清交易",
    audiences: ["运营"],
    decisionScenes: ["日报"],
    expectedValue: "提效",
  },
  2: {
    scenes: [{ name: "日常经营", purpose: "看趋势", dimensions: ["时间"], granularity: "按天" }],
    deliveryDimensions: [{ name: "时间", shortName: "date" }],
  },
  3: [metric(delivery)],
  4: {
    timeRange: "近 3 年",
    sourceSystems: [{ name: "订单中心", businessObject: "订单明细", verification: "工单" }],
    processingSteps: ["取订单明细", "汇总支付金额"],
    deliveryObjects: [{ name: "订单明细", shortName: "order_detail", domainCode: "trade", layer: "dwd" }],
  },
  5: { frequency: "daily", latestAvailableTime: "次日 08:00 前", historyBackfill: "近 3 年" },
  6: { outputs: [{ type: "看板", consumer: "运营", access: "看板" }] },
  7: { rules: [{ ruleType: "PRIMARY_KEY_UNIQUE", description: "主键唯一", tolerance: "重复率 0" }] },
  8: { priority: "P0", criteria: ["支付金额可复算"] },
  9: { questions: [] },
})

function workspace(payload: ReturnType<typeof sections>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "req-finalize-"))
  seedRun(root)
  for (const [id, value] of Object.entries(payload)) {
    fs.writeFileSync(
      path.join(root, `.work/sec${id}.json`),
      JSON.stringify({ chapter: Number(id), payload: value, submittedAt: "t", revision: 1 }),
    )
  }
  fs.writeFileSync(path.join(root, ".work/logic-errors.json"), JSON.stringify({ issues: [] }))
  return root
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("finalize-doc 按域写正文与交付映射", () => {
  it("正文与按域交付映射同批落盘", async () => {
    const root = workspace(
      sections({
        shortName: "pay_amt",
        domainCode: "trade",
        layer: "dws",
        formula: "支付成功订单金额 / 支付成功订单数",
        unit: "元",
        precision: 2,
        nullHandling: "exclude",
        dedupRule: "按订单号去重",
        timeField: "支付时间",
        sla: "T+1 08:00 前",
        owner: "交易数据组",
      }),
    )
    tempDirs.push(root)

    const output = JSON.parse(String(await finalizeDoc.execute({ businessName: "交易域" }, { directory: root } as never)))
    expect(output.ok, JSON.stringify(output)).toBe(true)
    expect(output.target).toBe("requirement-docs/")
    expect(output.domainCount).toBe(1)
    expect(output.domains[0]).toMatchObject({ name: "待定", dir: "requirement-docs/待定/" })
    expect(output.chapters).toHaveLength(9)
    expect(output.delivery).toContain("/outputs/domains/待定/delivery-map.json")
    expect(output.handoff).toContain("/req-doc/handoff.json")

    const dir = path.join(root, "requirement-docs/待定")
    const chapter1 = fs.readFileSync(path.join(dir, "01_需求背景.md"), "utf8")
    expect(chapter1).toContain("# 待定 开发需求")
    expect(chapter1).toContain("> 业务名称：交易域")
    expect(chapter1).toContain("**需求编号**：REQ-001")
    const chapter5 = fs.readFileSync(path.join(dir, "05_数据时效要求.md"), "utf8")
    expect(chapter5).toContain("**更新频率**：日")
    const chapter7 = fs.readFileSync(path.join(dir, "07_质量检查要求.md"), "utf8")
    expect(chapter7).toContain("规则类型：主键唯一性")

    // 域目录只允许 9 个章节 md，不放索引/交付映射/审查报告。
    const names = fs.readdirSync(dir).sort()
    expect(names).toEqual([
      "01_需求背景.md",
      "02_可分析场景梳理.md",
      "03_数据指标.md",
      "04_数据范围与加工逻辑.md",
      "05_数据时效要求.md",
      "06_数据输出方式.md",
      "07_质量检查要求.md",
      "08_优先级与验收标准.md",
      "09_待确认问题.md",
    ])

    const map = JSON.parse(fs.readFileSync(output.delivery, "utf8"))
    expect(map).toMatchObject({
      requirementId: "REQ-001",
      owner: "交易数据组",
      domainName: "待定",
      sourceDoc: "requirement-docs/待定/",
      refresh: { frequency: "daily", sync: "df", window: "1d" },
    })
    expect(map.metrics[0]).toMatchObject({
      name: "支付金额",
      shortName: "pay_amt",
      domainCode: "trade",
      layer: "dws",
      formula: "支付成功订单金额 / 支付成功订单数",
      unit: "元",
      precision: 2,
      nullHandling: "exclude",
      dedupRule: "按订单号去重",
      timeField: "支付时间",
      sla: "T+1 08:00 前",
      owner: "交易数据组",
      filter: "",
      scenario: "日常经营日报",
    })
    expect(map.dimensions[0]).toMatchObject({ name: "时间", shortName: "date" })
    expect(map.qualityRules[0]).toMatchObject({ type: "PRIMARY_KEY_UNIQUE", dwRuleType: "pk_unique" })

    const handoff = JSON.parse(fs.readFileSync(output.handoff, "utf8"))
    expect(handoff).toMatchObject({ version: 2, businessName: "交易域", docDir: "requirement-docs" })
    expect(handoff.domains[0]).toMatchObject({ name: "待定", dir: "requirement-docs/待定", deliveryPath: output.delivery })
  })

  it("同一域重复定稿按章合并保留已有内容", async () => {
    const root = workspace(
      sections({
        shortName: "pay_amt",
        domainCode: "trade",
        layer: "dws",
        formula: "A/B",
        unit: "元",
        precision: 2,
        nullHandling: "exclude",
        dedupRule: "按订单号去重",
        timeField: "支付时间",
        sla: "T+1 08:00 前",
        owner: "交易数据组",
      }),
    )
    tempDirs.push(root)

    const first = JSON.parse(String(await finalizeDoc.execute({ businessName: "交易域" }, { directory: root } as never)))
    expect(first.ok).toBe(true)
    const second = JSON.parse(String(await finalizeDoc.execute({ businessName: "交易域" }, { directory: root } as never)))
    expect(second.ok, JSON.stringify(second)).toBe(true)
    expect(second.domains[0].mode).toBe("merged")

    const dir = path.join(root, "requirement-docs/待定")
    const chapter1 = fs.readFileSync(path.join(dir, "01_需求背景.md"), "utf8")
    expect(chapter1.match(/^## 1\. 需求背景/gm)).toHaveLength(1)
    expect(chapter1.match(/\*\*需求编号\*\*：REQ-001/g)).toHaveLength(1)
    const chapter3 = fs.readFileSync(path.join(dir, "03_数据指标.md"), "utf8")
    expect(chapter3.match(/支付金额/g)).toHaveLength(1)
  })

  it("业务改名只重写元数据行，不覆盖正文也不产生第二套目录", async () => {
    const root = workspace(
      sections({
        shortName: "pay_amt",
        domainCode: "trade",
        layer: "dws",
        formula: "A/B",
        unit: "元",
        precision: 2,
        nullHandling: "exclude",
        dedupRule: "按订单号去重",
        timeField: "支付时间",
        sla: "T+1 08:00 前",
        owner: "交易数据组",
      }),
    )
    tempDirs.push(root)

    expect(JSON.parse(String(await finalizeDoc.execute({ businessName: "交易域" }, { directory: root } as never))).ok).toBe(true)
    const renamed = JSON.parse(String(await finalizeDoc.execute({ businessName: "会员域" }, { directory: root } as never)))
    expect(renamed.ok, JSON.stringify(renamed)).toBe(true)
    expect(renamed.domainCount).toBe(1)

    const docsDir = path.join(root, "requirement-docs")
    expect(fs.readdirSync(docsDir)).toEqual(["待定"])
    const chapter1 = fs.readFileSync(path.join(docsDir, "待定/01_需求背景.md"), "utf8")
    expect(chapter1).toContain("# 待定 开发需求")
    expect(chapter1).toContain("> 业务名称：会员域")
    expect(chapter1).not.toContain("> 业务名称：交易域")
    expect(chapter1).toContain("**需求编号**：REQ-001")
  })

  it("指标缺 delivery 时 R19 阻断且不落盘", async () => {
    const root = workspace(sections(undefined))
    tempDirs.push(root)

    const output = JSON.parse(String(await finalizeDoc.execute({ businessName: "交易域" }, { directory: root } as never)))
    expect(output.ok).toBe(false)
    expect(output.wrote).toBe(false)
    expect(output.blocking.some((item: any) => item.code === "E19_DELIVERY_INCOMPLETE")).toBe(true)
    expect(fs.existsSync(path.join(root, "requirement-docs/待定/01_需求背景.md"))).toBe(false)
    expect(fs.existsSync(path.join(root, "requirement-docs"))).toBe(false)
  })

  it("一次 finalize 按多个主题域各写一套完整 9 章，指标与交付对象按域归属", async () => {
    const seed = (domainCode: string, shortName: string) => ({
      shortName,
      domainCode,
      layer: "dws",
      formula: "A/B",
      unit: "元",
      precision: 2,
      nullHandling: "exclude",
      dedupRule: "按主键去重",
      timeField: "业务时间",
      sla: "T+1 08:00 前",
      owner: "数据组",
    })
    const metric = (name: string, domain: string, delivery: unknown) => ({
      name,
      domain,
      definition: `${name}的业务定义`,
      caliber: {
        objectScope: "按天聚合",
        counting: "按主键去重",
        timeBasis: "自然日",
        validity: "有效记录",
        attribution: "按域归属",
      },
      filter: "",
      dimensions: "时间（日）",
      scenario: "经营分析",
      delivery,
    })
    const root = workspace({
      1: {
        requirementId: "REQ-001",
        dataOwner: "数据组",
        businessGoal: "看清经营",
        audiences: ["运营"],
        decisionScenes: ["日报"],
        expectedValue: "提效",
      },
      2: {
        scenes: [{ name: "经营分析", purpose: "看趋势", dimensions: ["时间"], granularity: "按天" }],
        deliveryDimensions: [{ name: "时间", shortName: "date" }],
      },
      3: [
        metric("门店销售额", "销售域", seed("sales", "store_amt")),
        metric("客户数", "客户域", seed("crm", "customer_cnt")),
      ],
      4: {
        timeRange: "近 3 年",
        sourceSystems: [{ name: "业务中心", businessObject: "交易与客户", verification: "工单" }],
        processingSteps: ["取明细", "按域汇总"],
        deliveryObjects: [
          { name: "门店销售明细", shortName: "store_sales_detail", domainCode: "trade", layer: "dwd" },
          { name: "客户明细", shortName: "customer_detail", domainCode: "crm", layer: "dim" },
        ],
      },
      5: { frequency: "daily", latestAvailableTime: "次日 08:00 前", historyBackfill: "近 3 年" },
      6: { outputs: [{ type: "看板", consumer: "运营", access: "看板" }] },
      7: { rules: [{ ruleType: "PRIMARY_KEY_UNIQUE", description: "主键唯一", tolerance: "重复率 0" }] },
      8: { priority: "P0", criteria: ["指标可复算"] },
      9: { questions: [] },
    })
    tempDirs.push(root)
    fs.writeFileSync(
      testWorkPath(root, "data-inventory.json"),
      JSON.stringify({
        status: "ok",
        tables: [
          { id: 1, ref: "test_db.store_sales", comment: "门店渠道销售事实表" },
          { id: 2, ref: "test_db.store_returns", comment: "门店渠道退货事实表" },
          { id: 3, ref: "test_db.store", comment: "门店维度表" },
          { id: 4, ref: "test_db.customer", comment: "客户维度表" },
          { id: 5, ref: "test_db.customer_address", comment: "客户地址维度表" },
          { id: 6, ref: "test_db.customer_demographics", comment: "客户人口统计维度表" },
        ],
        candidates: [],
      }),
    )

    const output = JSON.parse(String(await finalizeDoc.execute({ businessName: "零售业务" }, { directory: root } as never)))
    expect(output.ok, JSON.stringify(output)).toBe(true)
    expect(output.domainCount).toBe(2)
    const names = output.domains.map((item: any) => item.name).sort()
    expect(names).toEqual(["客户与会员", "销售渠道"])

    for (const domain of output.domains) {
      const dir = path.join(root, "requirement-docs", domain.name)
      expect(fs.readdirSync(dir).filter((name) => /^\d{2}_.+\.md$/.test(name))).toHaveLength(9)
      const chapter1 = fs.readFileSync(path.join(dir, "01_需求背景.md"), "utf8")
      expect(chapter1).toContain(`# ${domain.name} 开发需求`)
      expect(chapter1).toContain("> 业务名称：零售业务")
    }

    const salesDoc = fs.readFileSync(path.join(root, "requirement-docs/销售渠道/03_数据指标.md"), "utf8")
    expect(salesDoc).toContain("门店销售额")
    expect(salesDoc).not.toContain("客户数")
    const customerDoc = fs.readFileSync(path.join(root, "requirement-docs/客户与会员/03_数据指标.md"), "utf8")
    expect(customerDoc).toContain("客户数")
    expect(customerDoc).not.toContain("门店销售额")

    const handoff = JSON.parse(fs.readFileSync(output.handoff, "utf8"))
    expect(handoff.version).toBe(2)
    expect(handoff.deliveryPath).toBeNull()
    expect(handoff.domains).toHaveLength(2)
    expect(handoff.domains.every((item: any) => Boolean(item.deliveryPath))).toBe(true)
  })


  it("小域并入「其他数据」：保留来源域、标 weak，仍每域 9 章", async () => {
    const root = workspace(
      sections({
        shortName: "pay_amt",
        domainCode: "trade",
        layer: "dws",
        formula: "A/B",
        unit: "元",
        precision: 2,
        nullHandling: "exclude",
        dedupRule: "按订单号去重",
        timeField: "支付时间",
        sla: "T+1 08:00 前",
        owner: "交易数据组",
      }),
    )
    tempDirs.push(root)
    fs.writeFileSync(
      testWorkPath(root, "data-inventory.json"),
      JSON.stringify({
        status: "ok",
        tables: [
          { id: 1, ref: "test_db.store_sales", comment: "门店渠道销售事实表" },
          { id: 2, ref: "test_db.customer", comment: "客户维度表" },
        ],
        candidates: [],
      }),
    )

    const output = JSON.parse(String(await finalizeDoc.execute({ businessName: "零售业务" }, { directory: root } as never)))
    expect(output.ok, JSON.stringify(output)).toBe(true)
    expect(output.domainCount).toBe(1)
    const domain = output.domains[0]
    expect(domain).toMatchObject({ name: "其他数据", tableCount: 2, weak: true })
    expect(domain.weakReason).toContain("少于下限 3 张")
    expect(domain.mergedFrom).toEqual(expect.arrayContaining(["销售渠道", "客户与会员"]))
    expect(domain.tables.map((table: any) => table.sourceDomain)).toEqual(["客户与会员", "销售渠道"])
    expect(domain.chapters).toHaveLength(9)

    const dir = path.join(root, "requirement-docs/其他数据")
    expect(fs.readdirSync(dir).filter((name) => /^\d{2}_.+\.md$/.test(name))).toHaveLength(9)
    expect(fs.readFileSync(path.join(dir, "01_需求背景.md"), "utf8")).toContain("# 其他数据 开发需求")

    const handoff = JSON.parse(fs.readFileSync(output.handoff, "utf8"))
    expect(handoff.domains).toHaveLength(1)
    expect(handoff.domains[0]).toMatchObject({ name: "其他数据", weak: true })
    expect(handoff.deliveryPath).toBe(output.delivery)
  })
});
