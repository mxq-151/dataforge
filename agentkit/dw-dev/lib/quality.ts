/**
 * DQC 样例规则执行（设计文档 3.6 / 5.3 quality_check）。
 *
 * 样例约定：`<runRoot>/dw-dev/sample/{table}.json`，内容为行数组，或
 * `{ "rows": [...], "history": [{"dt":"...","row_count":N}, ...] }`。
 * 无样例不是“通过”，而是 unverified——G6 未通过，需要 --force 放行。
 * reconcile 在样例模式按文档跳过。
 */
import fs from "node:fs"
import path from "node:path"
import { CODES, runDir } from "./constants"
import { columnNames } from "./contract"
import type { Contract, ContractTable, Finding, QualityRule } from "./schema"

export type RuleStatus = "pass" | "fail" | "skipped" | "unverified"

export type RuleResult = {
  table: string
  rule: string
  status: RuleStatus
  detail: string
  value?: number
  threshold?: number
}

export type SamplePayload = { rows: Record<string, unknown>[]; history: number[]; present: boolean }

export function loadSample(sampleDir: string, table: ContractTable): SamplePayload {
  const candidates = [
    path.join(sampleDir, `${table.fqn.split(".").pop()}.json`),
    path.join(sampleDir, `${table.fqn.split(".").join("__")}.json`),
  ]
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
      if (Array.isArray(parsed)) return { rows: parsed as Record<string, unknown>[], history: [], present: true }
      if (parsed && typeof parsed === "object") {
        const record = parsed as { rows?: unknown; history?: unknown }
        const rows = Array.isArray(record.rows) ? (record.rows as Record<string, unknown>[]) : []
        const history = Array.isArray(record.history)
          ? (record.history as Array<Record<string, unknown>>).map((item) => Number(item.row_count ?? item.count ?? 0)).filter(Number.isFinite)
          : []
        return { rows, history, present: true }
      }
    } catch {
      return { rows: [], history: [], present: false }
    }
  }
  return { rows: [], history: [], present: false }
}

function ruleThreshold(rule: QualityRule, fallback: number): number {
  return typeof rule.threshold === "number" ? rule.threshold : Number(rule.params.threshold ?? fallback)
}

function expectedKeys(rule: QualityRule, table: ContractTable): string[] {
  const keys = rule.params.keys
  if (Array.isArray(keys) && keys.length > 0) return keys.map(String)
  return [...table.grain]
}

export function evaluateTable(table: ContractTable, sample: SamplePayload): RuleResult[] {
  const results: RuleResult[] = []
  const rows = sample.rows

  for (const rule of table.quality_rules) {
    const type = rule.rule_type
    if (type === "reconcile") {
      results.push({ table: table.fqn, rule: type, status: "skipped", detail: "样例模式跳过 reconcile（3.6）" })
      continue
    }
    if (!sample.present) {
      results.push({ table: table.fqn, rule: type, status: "unverified", detail: "缺少样例数据" })
      continue
    }

    if (type === "pk_unique") {
      const keys = expectedKeys(rule, table)
      if (keys.length === 0) {
        results.push({ table: table.fqn, rule: type, status: "unverified", detail: "规则未声明 keys 且表无 grain" })
        continue
      }
      const seen = new Set<string>()
      let duplicate = 0
      for (const row of rows) {
        const key = keys.map((name) => String(row[name] ?? "∅")).join("\u0001")
        if (seen.has(key)) duplicate += 1
        else seen.add(key)
      }
      const rate = rows.length === 0 ? 0 : duplicate / rows.length
      results.push({
        table: table.fqn,
        rule: type,
        status: rate === 0 ? "pass" : "fail",
        detail: rate === 0 ? `keys=${keys.join(",")} 无重复` : `重复 ${duplicate}/${rows.length}，重复率 ${rate.toFixed(4)}`,
        value: rate,
        threshold: 0,
      })
      continue
    }

    if (type === "row_count_fluctuation") {
      const days = Number(rule.params.days ?? 7)
      const history = sample.history.slice(0, Math.max(1, days))
      if (history.length < 2) {
        results.push({
          table: table.fqn,
          rule: type,
          status: "unverified",
          detail: `需要前 ${days} 天历史行数，实际 ${history.length} 条`,
        })
        continue
      }
      const average = history.reduce((sum, value) => sum + value, 0) / history.length
      const threshold = ruleThreshold(rule, 0.5)
      if (average === 0) {
        results.push({
          table: table.fqn,
          rule: type,
          status: rows.length === 0 ? "pass" : "fail",
          detail: `历史均值为 0，当前 ${rows.length} 行`,
          value: rows.length,
          threshold,
        })
        continue
      }
      const deviation = Math.abs(rows.length - average) / average
      results.push({
        table: table.fqn,
        rule: type,
        status: deviation <= threshold ? "pass" : "fail",
        detail: `当前 ${rows.length} 行，前 ${history.length} 天均值 ${average.toFixed(2)}，偏差 ${(deviation * 100).toFixed(2)}%`,
        value: deviation,
        threshold,
      })
      continue
    }

    if (type === "null_rate") {
      const columns = Array.isArray(rule.columns) && rule.columns.length > 0
        ? rule.columns
        : table.columns.filter((column) => column.binding === "output").map((column) => column.fqn.split(".").pop() as string)
      if (columns.length === 0) {
        results.push({ table: table.fqn, rule: type, status: "unverified", detail: "未指定需要检查空值率的列" })
        continue
      }
      const threshold = ruleThreshold(rule, 0.01)
      let worst = 0
      let worstColumn = columns[0]
      for (const column of columns) {
        const nulls = rows.filter((row) => row[column] === null || row[column] === undefined || row[column] === "").length
        const rate = rows.length === 0 ? 0 : nulls / rows.length
        if (rate > worst) {
          worst = rate
          worstColumn = column
        }
      }
      results.push({
        table: table.fqn,
        rule: type,
        status: worst <= threshold ? "pass" : "fail",
        detail: `列 ${worstColumn} 空值率 ${(worst * 100).toFixed(2)}%（阈值 ${(threshold * 100).toFixed(2)}%）`,
        value: worst,
        threshold,
      })
      continue
    }

    if (type === "value_range") {
      const allowed = rule.params.values ?? rule.params.enum ?? rule.params["枚举"]
      const column = String(rule.params.column ?? (Array.isArray(rule.columns) ? rule.columns[0] : ""))
      if (!column || !Array.isArray(allowed) || allowed.length === 0) {
        results.push({ table: table.fqn, rule: type, status: "unverified", detail: "value_range 需要 params.column 与 params.values" })
        continue
      }
      const allowedSet = new Set(allowed.map(String))
      const illegal = rows.filter((row) => row[column] !== null && row[column] !== undefined && !allowedSet.has(String(row[column])))
      results.push({
        table: table.fqn,
        rule: type,
        status: illegal.length === 0 ? "pass" : "fail",
        detail: illegal.length === 0 ? `列 ${column} 全部落在枚举内` : `列 ${column} 有 ${illegal.length} 行越界`,
        value: illegal.length,
        threshold: 0,
      })
      continue
    }

    results.push({ table: table.fqn, rule: type, status: "unverified", detail: `未知规则 ${type}` })
  }

  if (table.quality_rules.length === 0 && !table.external) {
    results.push({ table: table.fqn, rule: "quality_rules", status: "fail", detail: "非 external 表没有 quality_rules" })
  }
  return results
}

export function checkQuality(contract: Contract, sampleDir: string): { results: RuleResult[]; findings: Finding[] } {
  const results: RuleResult[] = []
  const findings: Finding[] = []
  for (const table of contract.tables) {
    if (table.external) continue
    const sample = loadSample(sampleDir, table)
    const tableResults = evaluateTable(table, sample)
    results.push(...tableResults)
    for (const result of tableResults) {
      if (result.status === "fail") {
        findings.push({
          level: "blocker",
          code: CODES.QUALITY_THRESHOLD,
          rule: `DQC ${result.rule}`,
          msg: `${table.fqn}: ${result.detail}`,
        })
      } else if (result.status === "unverified") {
        findings.push({
          level: "warning",
          code: CODES.QUALITY_SAMPLE,
          rule: `DQC ${result.rule} 未验证`,
          msg: `${table.fqn}: ${result.detail}`,
        })
      }
    }
  }
  return { results, findings }
}

export function defaultSampleDir(root: string, runId: string): string {
  return `${runDir(root, runId)}/sample`
}

export function tableColumnSet(table: ContractTable): Set<string> {
  return new Set(columnNames(table))
}
