/** data-analysis 的路径、命名与错误码常量。 */
import path from "node:path"
import { procsRoot } from "../../shared/lib/procs"

export const REPORT_DIR = "analysis"
export const REPORT_PREFIX = "AN-"

/** 分析问题类型：只用于报告标注与子代理路由，不决定数据通道（本套件没有执行通道）。 */
export const ANALYSIS_TYPES = [
  "trend",
  "compare",
  "attribution",
  "integrity",
  "reconcile",
  "profile",
] as const

export type AnalysisType = (typeof ANALYSIS_TYPES)[number]

export const ANALYSIS_TYPE_TITLES: Record<AnalysisType, string> = {
  trend: "趋势",
  compare: "对比",
  attribution: "归因",
  integrity: "完整性",
  reconcile: "口径对账",
  profile: "分布画像",
}

export function isAnalysisType(value: string | undefined): value is AnalysisType {
  return Boolean(value && (ANALYSIS_TYPES as readonly string[]).includes(value))
}

export function procsAnalysisRoot(root: string): string {
  return path.join(procsRoot(root), "data-analysis")
}

export function statePath(root: string): string {
  return path.join(procsAnalysisRoot(root), "state.json")
}

export function handoffPath(root: string): string {
  return path.join(procsAnalysisRoot(root), "handoff.json")
}

export function makeRunId(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(
    now.getMinutes(),
  )}${pad(now.getSeconds())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `${REPORT_PREFIX}${stamp}-${rand}`
}

/** 报告文件名：`analysis/AN-xxx_问题摘要.md`。 */
export function reportPath(root: string, runId: string, question: string): string {
  const slug = question
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 24)
  return path.join(root, REPORT_DIR, `${runId}${slug ? `_${slug}` : ""}.md`)
}

export function safeIdent(raw: string, fallback = "m"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
  if (cleaned === "") return fallback
  return /^[a-z]/.test(cleaned) ? cleaned : `${fallback}_${cleaned}`
}
