import { describe, expect, it } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { validateDocument, DOC_CHAPTERS } from "../docs-agent/docs-agent"
import { codeAgent } from "../code-agent/code-agent"
import { sha256 } from "../shared/lib/util"

function validDocument(): string {
  return [
    ...DOC_CHAPTERS.map((chapter) => `## ${chapter.no}. ${chapter.title}\n`),
    "指标编码：M001",
    "指标名称：销售额",
    "业务含义：支付成功的订单金额",
    "所属业务域：sales",
    "计算口径：SUM(amount)",
    "统计粒度：天",
    "时间维度：order_date",
    "过滤条件：status='paid'",
    "数据来源：sales.orders",
    "单位：元",
    "精度：两位小数",
    "负责人：张三",
    "规则编码：C001",
    "阶段：ods",
    "动作：去重",
    "目标：sales.orders.order_id",
    "规则表达式：ROW_NUMBER()=1",
    "异常处理：保留最新",
    "优先级：1",
    "生效版本：v1",
    "规则类型：非空",
    "严重级别：error",
    "处理方式：阻断",
  ].join("\n")
}

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agents-docs-"))
}

describe("docs-agent 文档校验", () => {
  it("9 章 + 指标 12 项 + 清洗规则齐全时通过", () => {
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
