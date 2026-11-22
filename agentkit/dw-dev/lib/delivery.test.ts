/**
 * dw-dev 消费 req-doc 交付映射的单测：路径推导、文档指标解析、字段补齐、三方对账。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  applyDeliveryToReqSpec,
  parseDocMetricNames,
  readDelivery,
  reconcileDelivery,
  resolveDeliveryPath,
  validateDeliveryInContract,
  validateDeliveryMetricSpec,
  type DeliveryMap,
} from "./delivery"

const DOC = `# 交易域 开发需求

## 1. 需求背景

## 3. 数据指标

| 指标名称 | 主题域 | 业务定义 | 计算口径 | 过滤条件 | 下钻维度 | 应用场景 |
| --- | --- | --- | --- | --- | --- | --- |
| 支付金额 | 交易域 | 支付成功金额 | … | 空 | 时间 | 日报 |
| 退款金额 | 交易域 | 退款金额 | … | 空 | 时间 | 日报 |

## 4. 数据范围与加工逻辑
`

const delivery: DeliveryMap = {
  version: 1,
  businessName: "交易域",
  requirementId: "REQ-001",
  owner: "交易数据组",
  metrics: [
    {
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
    },
    {
      name: "退款金额",
      shortName: "refund_amt",
      domainCode: "trade",
      layer: "dws",
      formula: "退款成功金额之和",
      unit: "元",
      precision: 2,
      nullHandling: "zero",
      dedupRule: "按退款单号去重",
      timeField: "退款时间",
      sla: "T+1 08:00 前",
      owner: "交易数据组",
      filter: "退款状态=成功",
      scenario: "退款分析",
    },
  ],
  businessObjects: [{ name: "订单明细", shortName: "order_detail", domainCode: "trade", layer: "dwd" }],
  dimensions: [{ name: "时间", shortName: "date" }],
  refresh: { frequency: "daily" },
  qualityRules: [{ type: "PRIMARY_KEY_UNIQUE", label: "主键唯一性", dwRuleType: "pk_unique" }],
}

const reqSpec = {
  requirements: [
    {
      id: "",
      owner: "",
      acceptance: "T+1 08:00 前产出",
      business_objects: [{ short_name: "", definition: "订单明细", domain: "" }],
      metrics: [
        { short_name: "", cn_name: "支付金额", definition: "支付成功金额" },
        { short_name: "", cn_name: "退款金额", definition: "退款金额" },
      ],
      dimensions: [{ cn_name: "时间", short_name: "", definition: "业务时间" }],
    },
  ],
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("dw-dev delivery consumption", () => {
  it("由需求文档推导同名交付映射路径", () => {
    expect(resolveDeliveryPath("docs/交易域_开发需求.md")).toBe("docs/交易域_交付映射.json")
    expect(resolveDeliveryPath("docs/其他.md")).toBeNull()
  })

  it("解析第 3 章指标表名称", () => {
    expect(parseDocMetricNames(DOC)).toEqual(["支付金额", "退款金额"])
  })

  it("用映射补齐 owner/需求编号/短名/域码，且不覆盖已有值", () => {
    const applied = applyDeliveryToReqSpec(reqSpec, delivery)
    const requirement = (applied.spec as any).requirements[0]
    expect(requirement.id).toBe("REQ-001")
    expect(requirement.owner).toBe("交易数据组")
    expect(requirement.metrics.map((item: any) => item.short_name)).toEqual(["pay_amt", "refund_amt"])
    expect(requirement.business_objects[0]).toMatchObject({ short_name: "order_detail", domain: "trade" })
    expect(requirement.metrics[0].domain).toBe("trade")
    expect(requirement.metrics[0]).toMatchObject({
      formula: "支付成功订单金额 / 支付成功订单数",
      unit: "元",
      precision: 2,
      null_handling: "exclude",
      dedup_rule: "按订单号去重",
      time_field: "支付时间",
      sla: "T+1 08:00 前",
      owner: "交易数据组",
      scenario: "日常经营日报",
    })
    expect(requirement.dimensions[0]).toMatchObject({ cn_name: "时间", short_name: "date" })
  })

  it("B5/B6：metrics.yaml 必须逐项等于交付映射", () => {
    const values: Record<string, Record<string, unknown>> = {
      支付金额: {
        formula: "支付成功订单金额 / 支付成功订单数",
        null_handling: "exclude",
        dedup_rule: "按订单号去重",
        time_field: "支付时间",
      },
      退款金额: {
        formula: "退款成功金额之和",
        null_handling: "zero",
        dedup_rule: "按退款单号去重",
        time_field: "退款时间",
      },
    }
    const spec = (name: string, extra: Record<string, unknown> = {}) => ({
      metric_code: `M_TRADE_${name}_D`,
      metric_name: name,
      cn_name: name,
      domain: "trade",
      business_process: "pay",
      caliber: "支付成功",
      grain: "day",
      dimensions: [],
      unit: "元",
      precision: 2,
      sla: "T+1 08:00 前",
      owner: "交易数据组",
      filter: "",
      scenario: "日常经营日报",
      ...values[name],
      ...extra,
    })
    const good = [spec("支付金额"), spec("退款金额", { filter: "退款状态=成功", scenario: "退款分析", null_handling: "zero" })]
    expect(validateDeliveryMetricSpec(good as any, delivery)).toEqual([])

    const drifted = [spec("支付金额", { formula: "G2 临时推导" }), good[1]]
    const findings = validateDeliveryMetricSpec(drifted as any, delivery)
    expect(findings.some((item) => item.level === "blocker" && /口径不一致/.test(item.rule))).toBe(true)
  })

  it("三方对账：漏指标是 blocker，齐全时通过", () => {
    const applied = applyDeliveryToReqSpec(reqSpec, delivery).spec as any
    expect(reconcileDelivery(delivery, parseDocMetricNames(DOC), applied)).toEqual([])

    const partial = structuredClone(applied)
    partial.requirements[0].metrics.pop()
    const findings = reconcileDelivery(delivery, parseDocMetricNames(DOC), partial)
    expect(findings.some((item) => item.level === "blocker" && /退款金额/.test(item.msg))).toBe(true)

    const extraDoc = parseDocMetricNames(
      DOC.replace("\n## 4.", "\n| 新增指标 | 交易域 | x | x | 空 | 时间 | 日报 |\n\n## 4."),
    )
    const mismatch = reconcileDelivery(delivery, extraDoc, applied)
    expect(mismatch.some((item) => item.level === "blocker" && /文档→映射/.test(item.rule))).toBe(true)
  })

  it("G3 契约对账：短名缺失只告警，落地后无告警", () => {
    const empty = { tables: [] } as any
    expect(validateDeliveryInContract(empty, delivery).length).toBeGreaterThan(0)

    const contract = {
      tables: [
        {
          fqn: "dw.dws_trade_pay_amt_1d",
          layer: "dws",
          columns: [{ fqn: "dw.dws_trade_pay_amt_1d.pay_amt", binding: "output" }],
          quality_rules: [{ rule_type: "pk_unique" }],
        },
      ],
    } as any
    const findings = validateDeliveryInContract(contract, delivery)
    expect(findings.every((item) => item.level === "warning")).toBe(true)
    expect(findings.some((item) => /refund_amt/.test(item.msg))).toBe(true)
    expect(findings.some((item) => /质量规则/.test(item.msg))).toBe(false)
  })

  it("B8：有损质量规则必须在契约写 business_rule_type", () => {
    const lossy = {
      ...delivery,
      qualityRules: [
        { type: "ROW_COUNT_MOM", label: "行数环比", dwRuleType: "row_count_fluctuation", lossy: true },
      ],
    } as DeliveryMap
    const contract = {
      tables: [
        {
          fqn: "dw.dws.dws_trade_order_agg_1d",
          layer: "dws",
          columns: [],
          quality_rules: [{ rule_type: "row_count_fluctuation" }],
        },
      ],
    } as any

    expect(validateDeliveryInContract(contract, lossy).some((item) => item.rule === "有损质量规则")).toBe(true)
    contract.tables[0].quality_rules[0].business_rule_type = "ROW_COUNT_MOM"
    expect(validateDeliveryInContract(contract, lossy).some((item) => item.rule === "有损质量规则")).toBe(false)
  })

  it("映射缺失返回 present=false；坏 JSON 记为 blocker", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-delivery-"))
    tempDirs.push(dir)

    const absent = readDelivery(dir, "docs/交易域_开发需求.md")
    expect(absent.present).toBe(false)
    expect(absent.delivery).toBeNull()

    fs.mkdirSync(path.join(dir, "docs"), { recursive: true })
    fs.writeFileSync(path.join(dir, "docs/交易域_交付映射.json"), "{ bad json")
    const broken = readDelivery(dir, "docs/交易域_开发需求.md")
    expect(broken.present).toBe(true)
    expect(broken.findings.some((item) => item.level === "blocker")).toBe(true)
  })
})
