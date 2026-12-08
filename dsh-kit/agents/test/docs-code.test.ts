import { describe, expect, it } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { validateDocument, DOC_CHAPTERS } from "../docs-agent/docs-agent"
import { codeAgent } from "../code-agent/code-agent"
import { sha256 } from "../../shared/lib/util"

function validDocument(): string {
  // 按章切片校验：字段必须写在对应章节内（旧 fixture 把所有内容堆在第 9 章后，
  // 在新语义下会被判 E_*_FIELD，因此按章组织内容）。
  return [
    `## 1. 文档信息`,
    `文档版本：v1`,
    ``,
    `## 2. 业务背景与目标`,
    `销售额域的开发需求。`,
    ``,
    `## 3. 数据现状与数据探索`,
    `现有 sales.orders 明细表。`,
    ``,
    `## 4. 业务域与主题划分`,
    `业务域：sales。`,
    ``,
    `## 5. 指标定义`,
    `指标编码：M001`,
    `指标名称：销售额`,
    `业务含义：支付成功的订单金额`,
    `所属业务域：sales`,
    `计算口径：SUM(amount)`,
    `统计粒度：天`,
    `时间维度：order_date`,
    `可下钻维度：业务日期、业务域`,
    `过滤条件：status='paid'`,
    `数据来源：sales.orders`,
    `单位：元`,
    `精度：两位小数`,
    `负责人：张三`,
    ``,
    `## 6. 数据清洗规则`,
    `规则编码：C001`,
    `阶段：ods`,
    `动作：去重`,
    `目标：sales.orders.order_id`,
    `规则表达式：ROW_NUMBER()=1`,
    `异常处理：保留最新`,
    `优先级：1`,
    `生效版本：v1`,
    ``,
    `## 7. 数据质检规则`,
    `质检规则编码：Q001`,
    `规则类型：非空`,
    `目标：sales.orders.order_id`,
    `严重级别：error`,
    `规则表达式：order_id IS NOT NULL`,
    `处理方式：阻断`,
    `负责人：李四`,
    ``,
    `## 8. 数据模型与数仓分层设计`,
    `分层：ODS/DWD/DWS/ADS`,
    `表设计：dwd_orders`,
    `字段来源映射：sales.orders → dwd_orders`,
    `粒度：order_id`,
    `分区：按天`,
    `调度依赖：ods_orders → dwd_orders`,
    ``,
    `## 9. 交付计划与验收标准`,
    `交付内容：需求文档与数仓设计。`,
  ].join("\n")
}

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agents-docs-"))
}

describe("docs-agent 文档校验", () => {
  it("9 章 + 指标 13 项 + 清洗规则齐全时通过", () => {
    const result = validateDocument(validDocument())
    expect(result.ok).toBe(true)
    expect(result.chapterCount).toBe(9)
    expect(result.metricCount).toBeGreaterThan(0)
    expect(result.cleaningRuleCount).toBeGreaterThan(0)
  })

  it("缺清洗规则时失败", () => {
    const result = validateDocument(validDocument().replace("规则编码：C001", ""))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.code === "E_CLEANING_EMPTY")).toBe(true)
  })
})

describe("code-agent 交接指纹", () => {
  it("文档指纹不一致时直接失败", async () => {
    const workspace = tempWorkspace()
    fs.mkdirSync(path.join(workspace, "docs/sales"), { recursive: true })
    const docPath = "docs/sales/sales_开发需求.md"
    fs.writeFileSync(path.join(workspace, docPath), "# doc\n")
    const load = codeAgent.tools.find((tool) => tool.name === "code-load-doc")
    expect(load).toBeTruthy()
    let error: { code?: string } | undefined
    try {
      await load!.execute(
        { docPath, expectedDocHash: sha256("other") },
        {
          sessionId: "s",
          runId: "r",
          agentId: "code-agent",
          state: "load-doc",
          workspace,
          backend: undefined,
        },
      )
    } catch (value) {
      error = value as { code?: string }
    }
    expect(error?.code).toBe("DOC_HASH_MISMATCH")
  })
})
