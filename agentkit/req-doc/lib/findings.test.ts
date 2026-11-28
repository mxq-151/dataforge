import { describe, expect, it } from "vitest"
import { summarizeFindings, type Finding } from "./findings"

function finding(overrides: Partial<Finding> & { code: string; severity: "error" | "warning"; message: string }): Finding {
  return { domain: "sales", ...overrides }
}

describe("summarizeFindings：req-validate 返回体聚合", () => {
  it("error 逐条保留，warning 按 code 合并计数并留样例", () => {
    const findings: Finding[] = [
      finding({ code: "E_NO_METRIC", severity: "error", message: "没有指标" }),
      finding({ code: "E_GRAPH_VIOLATION", severity: "warning", message: "指标未声明 usesCleaning（A）" }),
      finding({ code: "E_GRAPH_VIOLATION", severity: "warning", message: "指标未声明 usesCleaning（B）" }),
      finding({ code: "E_GRAPH_VIOLATION", severity: "warning", message: "未声明 timeBinding" }),
      finding({ code: "E_MANIFEST_MISSING", severity: "warning", message: "发布版无 manifest" }),
    ]
    const summary = summarizeFindings(findings)
    expect(summary.errorTotal).toBe(1)
    expect(summary.errors).toEqual([findings[0]])
    expect(summary.warningsTotal).toBe(4)
    expect(summary.warningGroups).toEqual([
      { code: "E_GRAPH_VIOLATION", count: 3, sample: ["指标未声明 usesCleaning（A）", "指标未声明 usesCleaning（B）", "未声明 timeBinding"] },
      { code: "E_MANIFEST_MISSING", count: 1, sample: ["发布版无 manifest"] },
    ])
  })

  it("error 超过 40 条时截断列出，errorTotal 保留真实数量", () => {
    const findings: Finding[] = Array.from({ length: 45 }, (_, index) =>
      finding({ code: `E_X_${index}`, severity: "error", message: `问题 ${index}` }),
    )
    const summary = summarizeFindings(findings)
    expect(summary.errors).toHaveLength(40)
    expect(summary.errorTotal).toBe(45)
  })

  it("每组样例最多 3 条", () => {
    const findings: Finding[] = Array.from({ length: 10 }, (_, index) =>
      finding({ code: "E_GRAPH_VIOLATION", severity: "warning", message: `违规 ${index}` }),
    )
    const [group] = summarizeFindings(findings).warningGroups
    expect(group.count).toBe(10)
    expect(group.sample).toHaveLength(3)
  })
})
