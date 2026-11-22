/**
 * 工具层公共助手：工作区根、统一返回体、错误收窄。
 * 工具只做参数编排，判定逻辑全部在 lib/。
 */
import { toolFail, toolOk, type ToolResultOptions } from "../../shared/lib/http"
import type { Finding } from "./schema"

export type ToolContext = { directory?: string; worktree?: string }

export function resolveRoot(context: ToolContext): string {
  return context.directory || context.worktree || process.cwd()
}

/** 统一成功信封，与其它 kit 一致。 */
export function ok(value: Record<string, unknown>, options?: ToolResultOptions): string {
  return toolOk(value, options)
}

/**
 * 统一失败信封：`message` 为规范字段，`error` 保留为兼容字段，
 * 避免现有提示词/脚本按 `error` 解析时失效。
 */
export function fail(error: unknown, options?: ToolResultOptions): string {
  const record = error as { code?: string; message?: string }
  const message = record?.message ?? String(error)
  return toolFail(record?.code ?? "W00_TOOL_ERROR", message, { error: message }, options)
}

export function blockers(findings: Finding[]): Finding[] {
  return findings.filter((finding) => finding.level === "blocker")
}

export function findingSummary(findings: Finding[], limit = 20): Array<{ code: string; rule: string; msg: string; path?: string; line?: number }> {
  const seen = new Set<string>()
  const output: Array<{ code: string; rule: string; msg: string; path?: string; line?: number }> = []
  for (const finding of findings) {
    const key = `${finding.code}|${finding.path ?? ""}|${finding.line ?? ""}|${finding.msg}`
    if (seen.has(key)) continue
    seen.add(key)
    output.push({ code: finding.code, rule: finding.rule, msg: finding.msg, path: finding.path, line: finding.line })
    if (output.length >= limit) break
  }
  return output
}

export function verdictOf(findings: Finding[]): "pass" | "fail" | "unverified" {
  if (blockers(findings).length > 0) return "fail"
  if (findings.some((finding) => finding.code.startsWith("M0") || finding.code === "W13_UNVERIFIED")) return "unverified"
  return "pass"
}

export function requireArg<T>(value: T | undefined, name: string): T {
  if (value === undefined || value === null || value === "") throw new Error(`缺少参数 ${name}`)
  return value
}
