/**
 * 产物扫描与期望覆盖（设计文档 4.5.6 / G4 / G7）。
 *
 * 以文件系统为事实源，state 只记录登记结果；扫描不修改文件。
 */
import fs from "node:fs"
import path from "node:path"
import { CODE_DIR, CONTRACT_DIR, DDL_DIR, DOCS_DIR, SCHEDULING_DIR, runDir } from "./constants"
import { expectedArtifacts, type Contract, type ExpectedArtifact } from "./contract"
import type { LintReport } from "./schema"

export type ScannedArtifact = { path: string; kind: string }

const SCAN_DIRS: Array<{ dir: string; kind: string }> = [
  { dir: CODE_DIR, kind: "code" },
  { dir: DDL_DIR, kind: "ddl" },
  { dir: SCHEDULING_DIR, kind: "scheduling" },
  { dir: CONTRACT_DIR, kind: "contract" },
  { dir: DOCS_DIR, kind: "doc" },
]

export function kindOfPath(relative: string): string | null {
  const normalized = relative.replace(/^\.\//, "")
  if (normalized.startsWith(`${CODE_DIR}/`)) {
    if (/_dqc\.[a-z]+$/.test(normalized)) return "dqc"
    return "code"
  }
  for (const item of SCAN_DIRS) {
    if (normalized.startsWith(`${item.dir}/`)) return item.kind
  }
  if (normalized.startsWith("runs/")) return "report"
  return null
}

export function scanArtifacts(root: string): ScannedArtifact[] {
  const output: ScannedArtifact[] = []
  for (const item of SCAN_DIRS) {
    const base = path.join(root, item.dir)
    if (!fs.existsSync(base)) continue
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else {
          const relative = path.relative(root, full).split(path.sep).join("/")
          output.push({ path: relative, kind: kindOfPath(relative) ?? item.kind })
        }
      }
    }
    walk(base)
  }
  return output.sort((a, b) => a.path.localeCompare(b.path))
}

export type Coverage = {
  expected: ExpectedArtifact[]
  present: string[]
  missing: ExpectedArtifact[]
  extra: ScannedArtifact[]
  ok: boolean
}

export function expectedCoverage(root: string, contract: Contract): Coverage {
  const expected = expectedArtifacts(contract)
  const scanned = scanArtifacts(root)
  const present = new Set(scanned.map((item) => item.path))
  const expectedPaths = new Set(expected.map((item) => item.path))
  const missing = expected.filter((item) => !present.has(item.path))
  const extra = scanned.filter((item) => !expectedPaths.has(item.path) && item.kind !== "report" && item.kind !== "contract" && item.kind !== "doc")
  return { expected, present: [...present], missing, extra, ok: missing.length === 0 }
}

export function writeLintReport(root: string, runId: string, reports: LintReport[]): string {
  const dir = path.join(runDir(root, runId))
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "lint_report.json")
  fs.writeFileSync(file, `${JSON.stringify({ generatedAt: new Date().toISOString(), reports }, null, 2)}\n`, "utf8")
  return path.relative(root, file).split(path.sep).join("/")
}

export function writeJsonReport(root: string, runId: string, name: string, value: unknown): string {
  const dir = path.join(runDir(root, runId))
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  return path.relative(root, file).split(path.sep).join("/")
}

/** 失败回传裁剪（R19）：每文件 <=20 条、按 rule 去重。 */
export function summarizeReports(reports: LintReport[], maxPerFile = 20): Array<{ file: string; issues: string[] }> {
  return reports
    .filter((report) => !report.passed)
    .map((report) => {
      const seen = new Set<string>()
      const issues: string[] = []
      for (const issue of report.issues) {
        const key = `${issue.rule}|${issue.line}`
        if (seen.has(key)) continue
        seen.add(key)
        issues.push(`L${issue.line} ${issue.rule}: ${issue.msg}${issue.fix ? `（修复：${issue.fix}）` : ""}`)
        if (issues.length >= maxPerFile) break
      }
      return { file: report.file, issues }
    })
}
