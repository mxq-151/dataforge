/** 沙箱（02 §3.3/§10）：SQL dry-run / 样例执行 / DQ 规则样例。
 * 方言按文件所属引擎目录解析（sql/{engine}/…）；引擎 CLI 缺失时降级静态 lint
 * 并显式标注 verified=false + SB_UNAVAILABLE（02 §10 预案）。
 */
import fs from "node:fs"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { VdsStore } from "../vds/store"
import { resolveInsideWorkspace } from "../../shared/workspace-paths"

export interface SandboxIssue {
  docLine?: number
  message: string
}

export interface SandboxResult {
  ok: boolean
  verified: boolean
  warning?: string
  errors: SandboxIssue[]
  metrics?: { rows?: number; violations?: number; elapsedMs?: number }
}

/** 引擎归属解析：sql/{engine}/… → engine；其余按扩展名猜测。 */
export function engineOf(file: string): string {
  const parts = file.split("/")
  if (parts[0] === "sql" || parts[0] === "ddl") return parts[1] ?? "hive"
  if (parts[0] === "spark-app") return "spark"
  if (parts[0] === "flink-app") return "flink"
  return "hive"
}

/** 引擎方言静态 lint：引号/括号配平、模板变量、语句完整性（无引擎 CLI 时的确定性降级）。 */
export function staticLint(content: string): SandboxIssue[] {
  const errors: SandboxIssue[] = []
  const lines = content.split("\n")
  let inSingle = false
  let parenDepth = 0
  let parenStartLine = 0
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? ""
    let inComment = false
    for (let j = 0; j < raw.length; j += 1) {
      const two = raw.slice(j, j + 2)
      if (!inSingle && (two === "--" || two === "//" || two === "#")) {
        inComment = true
        break
      }
      const ch = raw[j]
      if (ch === "'" && !inComment) {
        inSingle = !inSingle
        continue
      }
      if (inSingle) continue
      if (ch === "(") {
        if (parenDepth === 0) parenStartLine = i + 1
        parenDepth += 1
      } else if (ch === ")") {
        parenDepth -= 1
        if (parenDepth < 0) errors.push({ docLine: i + 1, message: "多余的右括号" })
      }
    }
    // 模板变量形态
    const badVar = /(?<!\$\{)\$\{[^}]*$/.exec(raw)
    if (badVar && i === lines.length - 1) errors.push({ docLine: i + 1, message: "模板变量未闭合" })
  }
  if (inSingle) errors.push({ message: "存在未闭合的单引号字符串" })
  if (parenDepth > 0) errors.push({ docLine: parenStartLine, message: `括号未闭合（起点行 ${parenStartLine}，嵌套差 ${parenDepth}）` })
  return errors
}

function readSandboxFile(store: VdsStore, root: string, file: string): string {
  const abs = resolveInsideWorkspace(root, file)
  if (!fs.existsSync(abs)) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `文件不存在: ${file}`)
  void store
  return fs.readFileSync(abs, "utf8")
}

/**
 * sandbox_sqlDryrun：当前只做确定性静态 lint。
 * 尚未接入真实引擎方言执行，因此无论宿主机是否安装 CLI，都不能标记 verified=true。
 */
export function sqlDryrun(store: VdsStore, root: string, file: string): SandboxResult {
  const content = readSandboxFile(store, root, file)
  const engine = engineOf(file)
  const errors = staticLint(content)
  return {
    ok: errors.length === 0,
    verified: false,
    warning: `沙箱引擎（${engine}）的真实 dry-run 尚未接入；结果仅为静态 lint（未验证），不满足三绿门`,
    errors,
  }
}

/** sandbox_runTest：样例执行（fixture 位于 sandbox/fixtures/）。无运行时时降级为 fixture 存在性 + lint。 */
export function runTest(store: VdsStore, root: string, file: string, fixtureId: string): SandboxResult {
  const fixture = resolveInsideWorkspace(root, `sandbox/fixtures/${fixtureId}.csv`)
  if (!fs.existsSync(fixture)) {
    return { ok: false, verified: false, warning: `fixture 不存在: sandbox/fixtures/${fixtureId}.csv`, errors: [] }
  }
  const dryrun = sqlDryrun(store, root, file)
  const rows = fs.readFileSync(fixture, "utf8").split("\n").filter((l) => l.trim() !== "").length - 1
  return {
    ...dryrun,
    ok: dryrun.ok,
    metrics: { rows: Math.max(0, rows) },
    warning: `${dryrun.warning ?? ""} 样例未真实执行（无引擎运行时），行数为 fixture 声明值`.trim(),
  }
}

/** sandbox_runDqRule：@rule 段样例评估；fixture 可用时做确定性规则评估（NOT_NULL/RANGE）。 */
export function runDqRule(store: VdsStore, root: string, dqFile: string, ruleId: string, fixtureId?: string): SandboxResult {
  const content = readSandboxFile(store, root, dqFile)
  const parsed = store.parse(dqFile, content)
  const segment = parsed.code!.segments.find((s) => s.rules.some((r) => r.includes(ruleId)) || s.entityAnchors.includes(ruleId))
  if (!segment) {
    return { ok: false, verified: false, warning: `DQ 规则段未找到: ${ruleId}`, errors: [] }
  }
  const ruleText = segment.rules[0] ?? ""
  const fixturePath = resolveInsideWorkspace(root, `sandbox/fixtures/${fixtureId ?? "default"}.csv`)
  if (!fs.existsSync(fixturePath)) {
    return { ok: true, verified: false, warning: `DQ 规则 ${ruleId} 已静态解析（${ruleText}）；无 fixture，未执行样例`, errors: [] }
  }
  // 确定性规则评估（NOT_NULL / RANGE）
  const rows = fs.readFileSync(fixturePath, "utf8").split("\n").filter((l) => l.trim() !== "")
  const header = (rows[0] ?? "").split(",").map((h) => h.trim())
  const violations = rows.slice(1).reduce((n, line) => {
    const cells = line.split(",").map((c) => c.trim())
    let bad = false
    const notNull = /NOT_NULL\((\w+)\)/.exec(ruleText)
    if (notNull) {
      const idx = header.indexOf(notNull[1]!)
      if (idx >= 0 && (cells[idx] === "" || cells[idx] === "NULL")) bad = true
    }
    const range = /RANGE\((\w+),\s*([-\d.]+),\s*([-\d.]+)\)/.exec(ruleText)
    if (range) {
      const idx = header.indexOf(range[1]!)
      const value = Number(cells[idx])
      if (idx >= 0 && Number.isFinite(value) && (value < Number(range[2]) || value > Number(range[3]))) bad = true
    }
    return n + (bad ? 1 : 0)
  }, 0)
  return { ok: true, verified: true, errors: [], metrics: { violations } }
}
