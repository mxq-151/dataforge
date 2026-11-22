/**
 * req-doc 交付映射单测：正文之外的结构化交接产物必须完整、可被 dw-dev 机械消费。
 */
import { describe, expect, it } from "vitest"
import { buildDeliveryMap } from "./delivery"
import { Chapter1Schema, Chapter2Schema, Chapter4Schema, Chapter5Schema, Chapter7Schema, MetricSchema } from "./schema"

const deliverySeed = {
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
}

function metric(name = "支付金额", delivery: unknown = deliverySeed) {
  return {
    name,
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
  }
}

function sections(overrides: Record<string, unknown> = {}) {
  return {
    1: { requirementId: "REQ-001", dataOwner: "交易数据组", businessGoal: "看清交易", audiences: ["运营"], decisionScenes: ["日报"], expectedValue: "提效" },
    2: {
      scenes: [{ name: "日常经营", purpose: "看趋势", dimensions: ["时间"], granularity: "按天" }],
      deliveryDimensions: [{ name: "时间", shortName: "date" }],
    },
    3: [metric()],
    4: {
      timeRange: "近 3 年",
      sourceSystems: [{ name: "订单中心", businessObject: "订单明细", verification: "工单" }],
      processingSteps: ["取订单明细", "汇总支付金额"],
      deliveryObjects: [{ name: "订单明细", shortName: "order_detail", domainCode: "trade", layer: "dwd" }],
    },
    5: { frequency: "daily", latestAvailableTime: "次日 08:00 前", historyBackfill: "近 3 年" },
    6: { outputs: [{ type: "看板", consumer: "运营", access: "看板" }] },
    7: {
      rules: [
        { ruleType: "PRIMARY_KEY_UNIQUE", description: "主键唯一", tolerance: "重复率 0" },
        { ruleType: "ROW_COUNT_MOM", description: "行数环比", tolerance: "±20%" },
      ],
    },
    8: { priority: "P0", criteria: ["支付金额可复算"] },
    9: { questions: [] },
    ...overrides,
  }
}

describe("req-doc delivery map", () => {
  it("完整结构可生成映射，周期与质量规则都有明确映射", () => {
    const { map, issues } = buildDeliveryMap("交易域", sections() as never, "2026-01-01T00:00:00.000Z")
    expect(issues).toEqual([])
    expect(map?.requirementId).toBe("REQ-001")
    expect(map?.owner).toBe("交易数据组")
    expect(map?.refresh).toMatchObject({ frequency: "daily", sync: "df", window: "1d" })
    expect(map?.metrics[0]).toMatchObject({
      name: "支付金额",
      shortName: "pay_amt",
      domainCode: "trade",
      layer: "dws",
      formula: deliverySeed.formula,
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
    expect(map?.businessObjects[0]).toMatchObject({ shortName: "order_detail", layer: "dwd" })
    expect(map?.dimensions[0]).toMatchObject({ name: "时间", shortName: "date" })
    expect(map?.qualityRules[0]).toMatchObject({ type: "PRIMARY_KEY_UNIQUE", dwRuleType: "pk_unique", lossy: false })
    expect(map?.qualityRules[1]).toMatchObject({ type: "ROW_COUNT_MOM", dwRuleType: "row_count_fluctuation", lossy: true })
  })

  it("指标缺 delivery 或短名非法时按 R19 阻断", () => {
    const noDelivery = sections({ 3: [metric("支付金额", null)] })
    const first = buildDeliveryMap("交易域", noDelivery as never, "t")
    expect(first.map).toBeNull()
    expect(first.issues.some((item) => /缺少 delivery/.test(item.message))).toBe(true)

    const badName = sections({ 3: [metric("支付金额", { ...deliverySeed, shortName: "Pay-Amt" })] })
    const second = buildDeliveryMap("交易域", badName as never, "t")
    expect(second.issues.some((item) => /snake_case/.test(item.message))).toBe(true)
  })

  it("旧自由文本周期可推断；无法推断时阻断", () => {
    const legacy = sections({ 5: { updateFrequency: "每日 T+1", latestAvailableTime: "08:00", historyBackfill: "3 年" } })
    expect(buildDeliveryMap("交易域", legacy as never, "t").map?.refresh.frequency).toBe("daily")

    const unknown = sections({ 5: { updateFrequency: "按需", latestAvailableTime: "08:00", historyBackfill: "3 年" } })
    expect(buildDeliveryMap("交易域", unknown as never, "t").issues.some((item) => item.chapter === 5)).toBe(true)
  })

  it("章节 schema 接受新字段并拒绝词表外规则", () => {
    expect(Chapter1Schema.safeParse(sections()[1]).success).toBe(true)
    expect(Chapter2Schema.safeParse(sections()[2]).success).toBe(true)
    expect(Chapter4Schema.safeParse(sections()[4]).success).toBe(true)
    expect(Chapter5Schema.safeParse(sections()[5]).success).toBe(true)
    expect(Chapter7Schema.safeParse(sections()[7]).success).toBe(true)
    expect(Chapter7Schema.safeParse({ rules: [{ ruleType: "自定义规则", description: "x", tolerance: "0" }] }).success).toBe(false)
    expect(MetricSchema.safeParse(metric()).success).toBe(true)
  })
})
