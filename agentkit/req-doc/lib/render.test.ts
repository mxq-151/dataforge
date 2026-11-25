import { describe, expect, it } from "vitest"
import { buildDomainView } from "./model"
import { renderDomainDoc, splitChapters } from "./render"
import { salesDataset } from "./testdata"

function render() {
  const dataset = salesDataset()
  const view = buildDomainView(dataset, dataset.domains[0], "销售")
  return { dataset, view, doc: renderDomainDoc(view, dataset, { generatedAt: "2026-11-25T00:00:00.000Z" }) }
}

describe("9 章渲染", () => {
  it("输出固定 9 章标题与数据版本头", () => {
    const { doc } = render()
    for (const [index, title] of [
      "需求背景",
      "可分析场景",
      "数据指标",
      "数据范围与加工逻辑",
      "数据时效要求",
      "数据输出方式",
      "质量检查要求",
      "优先级与验收标准",
      "待确认问题",
    ].entries()) {
      expect(doc).toContain(`## ${index + 1}. ${title}`)
    }
    expect(doc).toContain("snapshot `snap-1`")
    expect(doc).toContain("manifest 门禁 ok")
  })

  it("第 3 章使用契约规定的列顺序并带实例 ID", () => {
    const { doc } = render()
    expect(doc).toContain("| 指标名称 | 实例 ID | 口径 | 聚合方式 | 来源列（fromField） | 单位 | 维度 | 更新频率 |")
    expect(doc).toContain("| 成交总额 | `m:gmv` | 支付成功订单金额之和 | sum | dw.orders.amount | 元 | 渠道 | T+1 |")
    expect(doc).toContain("### 含除法的表达式指标（除零语义）")
    expect(doc).toContain("空值处理：分母为 0 时置空")
  })

  it("第 4 章按表给出字段清单，加工步骤留待用户输入", () => {
    const { doc } = render()
    expect(doc).toContain("### dw.orders（fact）")
    expect(doc).toContain("| order_id | bigint | 否 | 订单ID |")
    expect(doc).toContain("### 加工步骤")
    expect(doc).toContain("需用户提供该章节内容")
  })

  it("第 9 章按固定分类顺序渲染并标注阻断", () => {
    const { doc } = render()
    const section = splitChapters(doc).get(9)!
    expect(section.indexOf("### 口径定义")).toBeGreaterThan(0)
    expect(section).toContain("【阻断】")
    expect(section).toContain("渠道口径是否包含自然流量？")
    expect(section).toContain("影响：渠道")
  })

  it("非 ok 快照在文档头保留未验证提示", () => {
    const dataset = salesDataset()
    dataset.status = "partial"
    dataset.gating = "partial"
    dataset.issues = [{ code: "E_UNVERIFIED_SCOPE", severity: "warning", message: "1 个实体失效暂缓", entityIds: ["t:orders"] }]
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    const doc = renderDomainDoc(view, dataset, { generatedAt: "2026-11-25T00:00:00.000Z" })
    expect(doc).toContain("未达到 ok 状态")
    expect(doc).toContain("E_UNVERIFIED_SCOPE")
  })

  it("重复渲染同样输入得到逐章一致的内容", () => {
    const first = render().doc
    const second = render().doc
    expect(splitChapters(first)).toEqual(splitChapters(second))
  })
})
