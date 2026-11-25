/**
 * req-validate 返回体的聚合层（L3 优化）：error 逐条列出（上限内），warning 按 code
 * 合并计数 + 样例。落盘的 review.json / review-report.md 仍保留全量明细，这里只裁剪
 * 进入模型上下文的返回体。
 */

export type Finding = {
  code: string
  severity: "error" | "warning"
  domain: string
  message: string
  affects?: string[]
}

export type WarningGroup = { code: string; count: number; sample: string[] }

/** 返回体里逐条列出的 error 上限；超出部分只在 errorTotal 体现（明细看 review.json）。 */
export const MAX_LISTED_ERRORS = 40
/** 每个 warning 分组保留的样例条数。 */
export const WARN_GROUP_SAMPLES = 3

export type FindingsSummary = {
  errors: Finding[]
  errorTotal: number
  warningGroups: WarningGroup[]
  warningsTotal: number
}

export function summarizeFindings(findings: Finding[]): FindingsSummary {
  const errors = findings.filter((item) => item.severity === "error")
  const warnings = findings.filter((item) => item.severity === "warning")
  const groups = new Map<string, WarningGroup>()
  for (const item of warnings) {
    const group = groups.get(item.code) ?? { code: item.code, count: 0, sample: [] }
    group.count += 1
    if (group.sample.length < WARN_GROUP_SAMPLES) group.sample.push(item.message)
    groups.set(item.code, group)
  }
  return {
    errors: errors.slice(0, MAX_LISTED_ERRORS),
    errorTotal: errors.length,
    warningGroups: [...groups.values()],
    warningsTotal: warnings.length,
  }
}
