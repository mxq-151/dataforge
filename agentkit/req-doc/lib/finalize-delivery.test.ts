/**
 * req-doc 工具级验证：finalize-doc 同时落正文与交付映射；映射不完整时不落盘。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { seedRun } from "../test-helpers"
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

describe("finalize-doc writes delivery map", () => {
  it("正文与交付映射同批落盘", async () => {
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
    expect(output.chapters).toHaveLength(9)
    expect(output.delivery).toContain("/outputs/delivery-map.json")
    expect(output.handoff).toContain("/req-doc/handoff.json")

    const chapter1 = fs.readFileSync(path.join(root, "requirement-docs/01_需求背景.md"), "utf8")
    expect(chapter1).toContain("**需求编号**：REQ-001")
    const chapter5 = fs.readFileSync(path.join(root, "requirement-docs/05_数据时效要求.md"), "utf8")
    expect(chapter5).toContain("**更新频率**：日")
    const chapter7 = fs.readFileSync(path.join(root, "requirement-docs/07_质量检查要求.md"), "utf8")
    expect(chapter7).toContain("规则类型：主键唯一性")

    // 最终目录只允许 9 个章节 md，不放索引/交付映射/审查报告。
    const names = fs.readdirSync(path.join(root, "requirement-docs")).sort()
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
    expect(names.some((name) => name.endsWith(".json"))).toBe(false)

    const map = JSON.parse(fs.readFileSync(output.delivery, "utf8"))
    expect(map).toMatchObject({
      requirementId: "REQ-001",
      owner: "交易数据组",
      sourceDoc: "requirement-docs/",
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
    expect(handoff).toMatchObject({ businessName: "交易域", docDir: "requirement-docs", deliveryPath: output.delivery })
  })

  it("同一业务重复定稿不产生重复章节，按章合并保留已有内容", async () => {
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
    expect(second.mode).toBe("merged")

    const chapter1 = fs.readFileSync(path.join(root, "requirement-docs/01_需求背景.md"), "utf8")
    expect(chapter1.match(/^## 1\. 需求背景/gm)).toHaveLength(1)
    expect(chapter1.match(/\*\*需求编号\*\*：REQ-001/g)).toHaveLength(1)
    const chapter3 = fs.readFileSync(path.join(root, "requirement-docs/03_数据指标.md"), "utf8")
    expect(chapter3.match(/支付金额/g)).toHaveLength(1)
  })

  it("另一业务定稿视为改名：只重写标题，不覆盖正文也不产生第二套文档", async () => {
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
    expect(renamed.mode).toBe("merged")

    const dir = path.join(root, "requirement-docs")
    const files = fs.readdirSync(dir).filter((file) => /^\d{2}_.+\.md$/.test(file))
    expect(files).toHaveLength(9)
    expect(files.some((file) => file.includes("会员域"))).toBe(false)
    expect(fs.readFileSync(path.join(dir, "01_需求背景.md"), "utf8")).toContain("# 会员域 开发需求")
  })

  it("指标缺 delivery 时 R19 阻断且不落盘", async () => {
    const root = workspace(sections(undefined))
    tempDirs.push(root)

    const output = JSON.parse(String(await finalizeDoc.execute({ businessName: "交易域" }, { directory: root } as never)))
    expect(output.ok).toBe(false)
    expect(output.wrote).toBe(false)
    expect(output.blocking.some((item: any) => item.code === "E19_DELIVERY_INCOMPLETE")).toBe(true)
    expect(fs.existsSync(path.join(root, "requirement-docs/01_需求背景.md"))).toBe(false)
    expect(fs.existsSync(path.join(root, "requirement-docs"))).toBe(false)
  })
})
