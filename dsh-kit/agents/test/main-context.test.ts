import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { codeContextManager } from "../code-agent/context"
import { docsContextManager } from "../docs-agent/context"
import { buildContextBundle, renderContextBundle } from "../../shared/context-bundle"

describe("共享 ContextBundle", () => {
  it("生成来源/hash/省略清单，并按层预算裁剪", () => {
    const bundle = buildContextBundle(
      [
        { key: "base", sourceId: "doc", layer: "baseline", required: true, value: { path: "docs/a.md" } },
        { key: "issues", sourceId: "check", layer: "stage", required: true, value: Array.from({ length: 50 }, (_, i) => ({ code: `E${i}`, message: "x".repeat(100) })) },
        { key: "noise", sourceId: "old-tool", layer: "history", value: "z".repeat(5_000) },
      ],
      { totalChars: 1_200, baselineRatio: 0.2, stageRatio: 0.5, historyRatio: 0.3 },
    )
    expect(bundle.sections.map((section) => section.key)).toEqual(["base", "issues", "noise"])
    expect(bundle.sections.every((section) => section.hash.startsWith("sha256:"))).toBe(true)
    const issues = bundle.sections.find((section) => section.key === "issues")!
    expect(issues.truncated).toBe(true)
    expect(issues.omittedCount).toBeGreaterThan(0)
    expect(bundle.text).toContain("### issues")
    expect(renderContextBundle(bundle)).toContain("## 阶段上下文")
  })

  it("空候选不产生提示词章节", () => {
    const bundle = buildContextBundle([])
    expect(bundle.text).toBe("")
    expect(renderContextBundle(bundle)).toBe("")
  })
})

describe("code-agent 主上下文策略", () => {
  it("intake 只给范围与建账要求，不提前注入 review/plan", () => {
    const bundle = codeContextManager.main!.buildStageContext({
      state: "intake",
      facts: { docPath: "docs/sales/sales_开发需求.md", lastCheck: { issues: [{ code: "OLD" }] } },
      input: { docPath: "docs/sales/sales_开发需求.md" },
    })
    expect(bundle.sections.map((section) => section.key)).toContain("code.intake")
    expect(bundle.text).not.toContain("code.plan")
    expect(bundle.text).not.toContain("code.last-check")
  })

  it("review 注入计划、文件与聚合问题摘要，限制 issues 数量", () => {
    const issues = Array.from({ length: 30 }, (_, index) => ({
      code: `E${index}`,
      message: `问题 ${index}`,
      ownerStage: index % 2 ? "coding" : "app-design",
      noise: "should-not-leak",
    }))
    const bundle = codeContextManager.main!.buildStageContext({
      state: "review",
      facts: {
        docPath: "docs/sales/sales_开发需求.md",
        metricCodes: ["M001", "M002"],
        plan: { tables: ["dwd_order"], metrics: ["M001"], steps: ["sql"] },
        files: [{ path: "sqls/dwd/dwd_order.sql", hash: "h1", content: "full body should not be repeated" }],
        lastCheck: { ok: false, issues },
        lastPlanIssues: [{ code: "P1", message: "plan" }],
        reviewAttempts: 1,
      },
      input: {},
    })
    expect(bundle.text).toContain("code.plan")
    expect(bundle.text).toContain("code.files")
    expect(bundle.text).toContain("code.last-check")
    expect(bundle.text).toContain("code.plan-issues")
    expect(bundle.text).toContain("code.review-gate")
    expect(bundle.text).not.toContain("should-not-leak")
    expect(bundle.text).not.toContain("full body should not be repeated")
    const check = bundle.sections.find((section) => section.key === "code.last-check")
    expect(check?.returnedCount).toBeLessThanOrEqual(12)
  })

  it("buildInput 携带计划/指标/文件与最近问题，保持 expectedTables 兼容", () => {
    const input = codeContextManager.buildInput({
      parentInput: { expectedTables: ["dwd_order"] },
      instruction: "修复 SQL",
      facts: {
        docPath: "docs/sales/sales_开发需求.md",
        docHash: "h1",
        plan: { tables: ["dwd_order"] },
        metricCodes: ["M001"],
        files: [{ path: "sqls/dwd/dwd_order.sql" }],
        lastCheck: { issues: [{ code: "E1", message: "bad" }] },
      },
    })
    expect(input).toMatchObject({
      instruction: "修复 SQL",
      docHash: "h1",
      plan: { tables: ["dwd_order"] },
      metricCodes: ["M001"],
      expectedTables: ["dwd_order"],
    })
    expect(input.previousIssues).toEqual([expect.objectContaining({ code: "E1" })] )
  })
})

describe("docs-agent 主上下文策略", () => {
  it("读取文档 hash 与九章骨架，但不注入全文", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "docs-context-"))
    const relative = "docs/sales/sales_开发需求.md"
    const file = path.join(workspace, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, [
      "# 需求",
      "## 1. 文档信息",
      "## 2. 业务背景与目标",
      "## 5. 指标定义",
      "完整正文里的敏感细节不应进入上下文",
    ].join("\n"))
    try {
      const bundle = docsContextManager.main!.buildStageContext({
        state: "req-review",
        facts: { artifactPath: relative, docHash: "wrong-hash", lastReviewIssues: [{ code: "D1", message: "缺规则" }] },
        input: {},
        workspace,
      })
      expect(bundle.text).toContain("docs.snapshot")
      expect(bundle.text).toContain("hashMatches")
      expect(bundle.text).toContain('"title": "文档信息"')
      expect(bundle.text).toContain("docs.last-review")
      expect(bundle.text).not.toContain("完整正文里的敏感细节不应进入上下文")
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })

  it("designing 注入设计资产，finalize 才注入契约数组", () => {
    const facts = {
      tables: [{ name: "dwd_order", grain: "order" }],
      ddls: [{ path: "ddls/hive/dwd_order.sql" }],
      metrics: [{ code: "M001", unit: "元" }],
      cleaningRules: [{ code: "C001" }],
      qaRules: [{ type: "not_null" }],
    }
    const designing = docsContextManager.main!.buildStageContext({ state: "designing", facts, input: {} })
    expect(designing.text).toContain("docs.design-assets")
    expect(designing.text).not.toContain("docs.finalize-contract-data")

    const finalizing = docsContextManager.main!.buildStageContext({ state: "finalize", facts, input: {} })
    expect(finalizing.text).toContain("docs.finalize-contract-data")
    expect(finalizing.text).toContain("M001")
  })
})
