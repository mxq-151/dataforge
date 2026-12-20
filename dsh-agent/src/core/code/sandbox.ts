/** 沙箱（02 §3.3/§10）：SQL dry-run / 样例执行 / DQ 规则样例。
 * 方言按文件所属引擎目录解析（sql/{engine}/…）；引擎 CLI 缺失时降级静态 lint
 * 并显式标注 verified=false + SB_UNAVAILABLE（02 §10 预案）。
 * 质检规则样例解析 sql/{engine}/quality/*.sql 的 -- @quality 锚点。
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

export interface QualityRuleAnchor {
  ruleCode: string
  type?: string
  metricRef?: string
  /** 锚点后的完整检查 SQL（统计异常行数；PRIMARY_KEY_UNIQUE 为重复键检查组）。 */
  sql: string
  line: number
}

/** 解析 sql/{engine}/quality/*.sql 中的 -- @quality: <ruleCode> type=<ruleType> [metricRef=<metricCode>] 锚点。 */
export function parseQualityAnchors(content: string): QualityRuleAnchor[] {
  const lines = content.split("\n")
  const anchors: QualityRuleAnchor[] = []
  const anchorLine = /^\s*--\s*@quality\s*:?\s*(.*)$/i
  const nextAnchor = /^\s*--\s*@(?:quality|segment|metric|metric-binding|cleaning|rule)\b/i
  for (let i = 0; i < lines.length; i += 1) {
    const match = anchorLine.exec(lines[i] ?? "")
    if (!match) continue
    const parsed = parseQualityAnchorValue((match[1] ?? "").trim())
    if (!parsed.ruleCode) continue
    const sqlLines: string[] = []
    let j = i + 1
    for (; j < lines.length; j += 1) {
      const next = lines[j] ?? ""
      if (nextAnchor.test(next)) break
      sqlLines.push(next)
    }
    const sql = sqlLines.join("\n").trim().replace(/;\s*$/, "")
    anchors.push({ ...parsed, ruleCode: parsed.ruleCode, sql, line: i + 1 })
    i = j - 1
  }
  return anchors
}

function parseQualityAnchorValue(restRaw: string): { ruleCode: string; type?: string; metricRef?: string } {
  const rest = restRaw.replace(/^:\s*/, "").trim()
  if (rest.startsWith("{")) {
    try {
      const json = JSON.parse(rest) as Record<string, unknown>
      const code = typeof json.code === "string" ? json.code : typeof json.ruleCode === "string" ? json.ruleCode : ""
      return {
        ruleCode: code.trim(),
        ...(typeof json.type === "string" && json.type.trim() ? { type: json.type.trim().toUpperCase() } : {}),
        ...(typeof json.metricRef === "string" && json.metricRef.trim() ? { metricRef: json.metricRef.trim() } : {}),
      }
    } catch {
      return { ruleCode: "" }
    }
  }
  const positional: string[] = []
  const options: Record<string, string> = {}
  for (const token of rest.split(/\s+/).filter(Boolean)) {
    const kv = /^([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(token)
    if (kv) options[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, "")
    else positional.push(token.replace(/^[:：,]+|[:：,]+$/g, ""))
  }
  const ruleCode = (options["code"] ?? positional[0] ?? "").trim()
  return {
    ruleCode,
    ...(options["type"] ? { type: options["type"].toUpperCase() } : {}),
    ...(options["metricref"] ? { metricRef: options["metricref"] } : {}),
  }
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
    if (/^\s*--\s*@rule\s*:/i.test(raw)) {
      errors.push({
        docLine: i + 1,
        message: "旧 @rule 锚点已废弃：质检 SQL 请下沉 sql/hive/quality/*.sql 并使用 -- @quality: <ruleCode> type=<ruleType>",
      })
    }
    if (/^\s*--\s*@segment\s+dq\b/i.test(raw)) {
      errors.push({
        docLine: i + 1,
        message: "旧 @segment dq 已移除：质检 SQL 请下沉 sql/hive/quality/*.sql 并使用 -- @quality 锚点",
      })
    }
    if (/^\s*--\s*@metric\s*:/i.test(raw)) {
      errors.push({
        docLine: i + 1,
        message: "持久化 SQL 不允许 -- @metric: 锚点（仅设计文档解析器内存合成允许），指标物化请使用 -- @metric-binding:",
      })
    }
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

interface FixtureTable {
  header: string[]
  rows: string[][]
}

function readFixture(path: string): FixtureTable {
  const lines = fs.readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "")
  const header = (lines[0] ?? "").replace(/^\uFEFF/, "").split(",").map((h) => h.trim().toLowerCase())
  const rows = lines.slice(1).map((line) => line.split(",").map((c) => c.trim()))
  return { header, rows }
}

function cellIsNull(cell: string | undefined): boolean {
  const value = (cell ?? "").trim()
  return value === "" || /^null$/i.test(value)
}

function cellNumber(cell: string | undefined): number | undefined {
  if (cellIsNull(cell)) return undefined
  const value = Number(cell)
  return Number.isFinite(value) ? value : undefined
}

interface Comparison {
  column: string
  operator: string
  literal: number
}

function nullCheckColumns(sql: string): string[] {
  const cols = new Set<string>()
  const patterns = [
    /([A-Za-z_][\w]*)\s+IS\s+NULL/gi,
    /TRIM\(\s*([A-Za-z_][\w]*)\s*\)\s*=\s*''/gi,
    /([A-Za-z_][\w]*)\s*=\s*''/gi,
  ]
  for (const pattern of patterns) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(sql)) !== null) {
      const col = match[1]?.toLowerCase()
      if (col && !["select", "where", "and", "or"].includes(col)) cols.add(col)
    }
  }
  return [...cols]
}

function numericComparisons(sql: string): Comparison[] {
  const out: Comparison[] = []
  const pattern = /([A-Za-z_][\w]*)\s*(<=|>=|<>|!=|=|<|>)\s*(-?\d+(?:\.\d+)?)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(sql)) !== null) {
    const column = match[1]!.toLowerCase()
    if (column === "select") continue
    out.push({ column, operator: match[2]!, literal: Number(match[3]) })
  }
  return out
}

function groupByColumns(sql: string): string[] {
  const match = /GROUP\s+BY\s+([\s\S]+?)(?:\s+HAVING\b|;|$)/i.exec(sql)
  if (!match) return []
  return match[1]!
    .split(",")
    .map((token) => token.trim().replace(/[`"]/g, "").toLowerCase())
    .map((token) => {
      const parts = token.split(/\s+/)[0] ?? ""
      return parts.includes(".") ? parts.slice(parts.lastIndexOf(".") + 1) : parts
    })
    .filter(Boolean)
}

function evaluateComparisons(value: number, comparisons: Comparison[]): boolean {
  return comparisons.some(({ operator, literal }) => {
    switch (operator) {
      case "<": return value < literal
      case "<=": return value <= literal
      case ">": return value > literal
      case ">=": return value >= literal
      case "=": return value === literal
      case "!=":
      case "<>": return value !== literal
      default: return false
    }
  })
}

/** 基于 fixture 的确定性规则评估（NOT_NULL / VALUE_RANGE / PRIMARY_KEY_UNIQUE）。 */
function evaluateQualityFixture(
  anchor: QualityRuleAnchor,
  table: FixtureTable,
): number {
  const type = (anchor.type ?? "").toUpperCase()
  const sql = anchor.sql
  if (type === "NOT_NULL" || (type === "VALUE_RANGE" && nullCheckColumns(sql).length > 0)) {
    const nullCols = nullCheckColumns(sql)
    const comparisons = type === "VALUE_RANGE" ? numericComparisons(sql) : []
    let violations = 0
    for (const row of table.rows) {
      let bad = false
      for (const col of nullCols) {
        const idx = table.header.indexOf(col)
        if (idx >= 0 && cellIsNull(row[idx])) bad = true
      }
      for (const comparison of comparisons) {
        const idx = table.header.indexOf(comparison.column)
        if (idx < 0) continue
        const value = cellNumber(row[idx])
        if (value !== undefined && evaluateComparisons(value, [comparison])) bad = true
      }
      if (bad) violations += 1
    }
    return violations
  }
  if (type === "VALUE_RANGE") {
    const comparisons = numericComparisons(sql)
    let violations = 0
    for (const row of table.rows) {
      let bad = false
      for (const comparison of comparisons) {
        const idx = table.header.indexOf(comparison.column)
        if (idx < 0) continue
        const value = cellNumber(row[idx])
        if (value !== undefined && evaluateComparisons(value, [comparison])) bad = true
      }
      if (bad) violations += 1
    }
    return violations
  }
  if (type === "PRIMARY_KEY_UNIQUE") {
    const keys = groupByColumns(sql)
    if (keys.length === 0) return 0
    const indexes = keys.map((key) => table.header.indexOf(key))
    if (indexes.some((idx) => idx < 0)) return 0
    const counts = new Map<string, number>()
    for (const row of table.rows) {
      const groupKey = indexes.map((idx) => row[idx] ?? "").join("\u0001")
      counts.set(groupKey, (counts.get(groupKey) ?? 0) + 1)
    }
    let duplicates = 0
    for (const count of counts.values()) {
      if (count > 1) duplicates += count - 1
    }
    return duplicates
  }
  return 0
}

/** sandbox_runDqRule：解析 sql/{engine}/quality/*.sql 的 @quality 锚点；fixture 可用时做确定性规则评估。 */
export function runDqRule(store: VdsStore, root: string, dqFile: string, ruleId: string, fixtureId?: string): SandboxResult {
  const content = readSandboxFile(store, root, dqFile)
  const anchors = parseQualityAnchors(content)
  const anchor = anchors.find((item) => item.ruleCode === ruleId)
    ?? anchors.find((item) => item.ruleCode.includes(ruleId))
  if (!anchor) {
    const legacy = /^\s*--\s*@rule\s*:/im.test(content)
    return {
      ok: false,
      verified: false,
      warning: legacy
        ? `未找到 @quality 锚点 ${ruleId}（检测到旧 @rule 锚点，请迁移到 sql/hive/quality/*.sql 并改写为 -- @quality: <ruleCode> type=<ruleType>）`
        : `DQ 规则 @quality 锚点未找到: ${ruleId}`,
      errors: [],
    }
  }
  const fixturePath = resolveInsideWorkspace(root, `sandbox/fixtures/${fixtureId ?? "default"}.csv`)
  if (!fs.existsSync(fixturePath)) {
    return {
      ok: true,
      verified: false,
      warning: `DQ 规则 ${ruleId}（${anchor.type ?? "UNKNOWN"}）已静态解析；无 fixture，未执行样例`,
      errors: [],
    }
  }
  const table = readFixture(fixturePath)
  const violations = evaluateQualityFixture(anchor, table)
  return { ok: true, verified: true, errors: [], metrics: { violations } }
}
