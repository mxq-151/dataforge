import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { codeContextManager } from "../code-agent/context"
import { buildRequirementSlice } from "../code-agent/lib/requirement-slice"

const document = [
  "## 1. 文档信息\n| 问题编号 | 问题 |\n| --- | --- |\n| Q01 | 汇率字段待确认 |",
  "## 2. 业务背景与目标\n背景",
  "## 3. 数据现状与数据探索\n现状",
  "## 4. 业务域与主题划分\nsales",
  "## 5. 指标定义",
  "| 指标编码 | 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 统计粒度 | 时间维度 | 可下钻维度 | 过滤条件 | 数据来源 | 单位 | 精度 | 负责人 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| M_GMV | 销售额 | 支付金额 | sales | SUM(payment_value) | 天 | dt | 区域 | status='paid' | table:orders | 元 | 2位 | 张三 |",
  "| M_OTHER | 其他 | 其他 | sales | COUNT(1) | 天 | dt | 区域 | 1=1 | table:orders | 个 | 整数 | 张三 |",
  "## 6. 数据清洗规则",
  "| 规则编码 | 阶段 | 动作 | 目标 | 规则表达式 | 异常处理 | 优先级 | 生效版本 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  "| C_PAID | dwd | 过滤 | dwd_orders.status | status='paid' | 保留 | P0 | v1 |",
  "## 7. 数据质检规则",
  "| 规则编码 | 规则类型 | 目标 | 严重级别 | 规则表达式 | 处理方式 | 负责人 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  "| Q_NOT_NULL | 非空 | dwd_orders.order_id | error | order_id IS NOT NULL | 阻断 | 李四 |",
  "## 8. 数据模型与数仓分层设计",
  "| 目标表 | 分层 | 字段映射 | 粒度 | 分区 | 调度 | 指标落位 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  "| dwd_orders | DWD | orders.* → dwd_orders.* | order_id | dt | ods→dwd | M_GMV/C_PAID/Q_NOT_NULL |",
  "## 9. 交付计划与验收标准\n验收",
].join("\n")

const facts = {
  docPath: "docs/sales/sales.md",
  docHash: "hash",
  plan: {
    tables: ["dwd_orders"],
    metrics: ["M_GMV"],
    requirementIds: ["M_GMV", "C_PAID", "Q_NOT_NULL", "dwd_orders"],
    files: ["sqls/dwd/dwd_orders.sql"],
  },
}

describe("requirement slice", () => {
  it("只选择计划指标，但带齐相关规则、设计映射和未决假设", () => {
    const slice = buildRequirementSlice({ document, docHash: "hash", plan: facts.plan, facts })
    expect(slice.metrics.map((item) => item.code)).toEqual(["M_GMV"])
    expect(slice.metrics[0]).toMatchObject({ caliber: "SUM(payment_value)", filter: "status='paid'", source: "table:orders" })
    expect(slice.cleaningRules.map((item) => item.code)).toEqual(["C_PAID"])
    expect(slice.qualityRules.map((item) => item.code)).toEqual(["Q_NOT_NULL"])
    expect(slice.designMappings[0]).toMatchObject({ table: "dwd_orders", mapping: "orders.* → dwd_orders.*" })
    expect(slice.openQuestions[0]?.code).toBe("Q01")
  })
})

describe("code subagent input", () => {
  it("首次完整、后续仅引用且保留原始 requestText", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-slice-"))
    const docPath = path.join(workspace, facts.docPath)
    fs.mkdirSync(path.dirname(docPath), { recursive: true })
    fs.writeFileSync(docPath, document)
    const parentInput = { requestText: "实现销售指标", domain: "sales" }
    const first = codeContextManager.buildInput({
      parentInput,
      instruction: "实现 SQL",
      facts: { ...facts, docHash: createHash("sha256").update(document).digest("hex") },
      workspace,
      priorTargetRuns: 0,
      objective: "实现销售指标",
    })
    expect(first.requestText).toBe("实现销售指标")
    expect(first.objective).toBe("实现销售指标")
    expect(first.instruction).toBe("实现 SQL")
    expect((first.metrics as unknown[]).length).toBe(1)
    expect(first.cleaningRules).toBeDefined()
    expect(first.designMappings).toBeDefined()

    const later = codeContextManager.buildInput({
      parentInput,
      instruction: "修复 issues",
      facts: { ...facts, docHash: createHash("sha256").update(document).digest("hex") },
      workspace,
      priorTargetRuns: 1,
      objective: "实现销售指标",
    })
    expect(later.metrics).toBeUndefined()
    expect(later.cleaningRules).toBeUndefined()
    expect(later.requirementRefs).toContain("M_GMV")
    expect(later.planRef).toBeDefined()
    expect(later.plan).toBeUndefined()
    fs.rmSync(workspace, { recursive: true, force: true })
  })
})
