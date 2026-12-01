import { describe, expect, it } from "vitest"
import { buildDocView } from "./model"
import { renderDocDoc, splitChapters } from "./render"
import { salesModel } from "./testdata"

function render() {
  const model = salesModel()
  const view = buildDocView(model, "销售")
  return { model, view, doc: renderDocDoc(view, model, { generatedAt: "2026-11-26T00:00:00.000Z" }) }
}

describe("9 章渲染", () => {
  it("输出固定 9 章标题与状态修订头", () => {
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
    // 发布版号不得进入文档（文档会被 LLM 阅读）；只保留内容指纹与固定版本声明。
    expect(doc).not.toContain("publishVersion")
    expect(doc).toContain("contentHash `sha256:abc`")
    expect(doc).toContain("本次运行固定使用开始时的发布版")
  })

  it("第 3 章使用契约规定的列顺序并带资产 ID", () => {
    const { doc } = render()
    expect(doc).toContain("| 指标名称 | 指标类型 | 资产 ID | 口径 | 计算方式 | 来源表 | 来源列 | 单位 | 更新频率 |")
    expect(doc).toContain("| 成交总额 | atomic | `metric:dw/gmv` | 支付成功订单金额之和 | sum | orders | amount | 元 | T+1 |")
    expect(doc).toContain("### 含除法的表达式指标（除零语义）")
    expect(doc).toContain("空值处理：分母为 0 时置空")
  })

  it("第 4 章按库分组给出字段清单（含主键标注），加工步骤留待用户输入", () => {
    const { doc } = render()
    expect(doc).toContain("### 库 dw")
    expect(doc).toContain("#### dw.orders（fact）")
    expect(doc).toContain("| order_id | bigint | 否 | PK；订单ID |")
    expect(doc).toContain("| dt | date | 否 | 分区；日期分区 |")
    expect(doc).toContain("### 现有加工任务拓扑（DataTask）")
    expect(doc).toContain("### 加工步骤")
    expect(doc).toContain("需用户提供该章节内容")
  })

  it("第 1/2/7 章使用业务域/业务实体与关系/清洗规则素材", () => {
    const { doc } = render()
    expect(doc).toContain("| sales | 销售 | 成交与支付 |")
    expect(doc).toContain("| order | 订单 | event | sales | dw.orders | 客户下单形成的事件实体 |")
    expect(doc).toContain("| order-customer | 订单-客户 | many_to_one | 订单 | 客户 | sales |")
    expect(doc).toContain("cleaning:dw/order-cleanup/v1/rule-1")
  })

  it("第 4 章渲染表级血缘，第 6/8 章带承载表与验收交付对象（v1.22 锚点）", () => {
    const { doc } = render()
    expect(doc).toContain("### 现有表级血缘（LineageEdge）")
    expect(doc).toContain("| orders-to-payment-summary | dw.orders | payment_summary | aggregation | high | dolphinscheduler/payment_daily_etl |")
    expect(doc).toContain("| 销售看板 | ads | dw.orders | gmv |")
    expect(doc).toContain("| GMV 与源表日汇总一致 | 误差 < 0.1% | P0 | 对账 | — | gmv | 销售看板 |")
  })

  it("第 9 章按固定分类顺序渲染并标注阻断", () => {
    const { doc } = render()
    const section = splitChapters(doc).get(9)!
    expect(section).toContain("本期无待确认问题")

    const broken = salesModel({
      issues: [{ code: "E_MODEL_EMPTY_SCOPE", severity: "blocking", message: "装载结果没有任何库表与指标" }],
    })
    const brokenDoc = renderDocDoc(buildDocView(broken, "销售"), broken, { generatedAt: "2026-11-26T00:00:00.000Z" })
    const brokenSection = splitChapters(brokenDoc).get(9)!
    expect(brokenSection).toContain("【阻断】")
    expect(brokenSection).toContain("E_MODEL_EMPTY_SCOPE")
  })

  it("装载有告警/截断时文档头保留未完整提示，issue 进入第 9 章", () => {
    const model = salesModel({
      truncated: true,
      issues: [{ code: "E_TABLES_TRUNCATED", severity: "warning", message: "库表清单共 500 张，本次只装载 200 张" }],
    })
    const view = buildDocView(model, "销售")
    const doc = renderDocDoc(view, model, { generatedAt: "2026-11-26T00:00:00.000Z" })
    expect(doc).toContain("截断或未完整读取的范围")
    expect(doc).toContain("E_TABLES_TRUNCATED")
  })

  it("重复渲染同样输入得到逐章一致的内容", () => {
    const first = render().doc
    const second = render().doc
    expect(splitChapters(first)).toEqual(splitChapters(second))
  })
})
