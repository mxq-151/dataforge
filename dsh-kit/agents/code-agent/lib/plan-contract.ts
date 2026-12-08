/**
 * DataFrame 执行计划报告的契约与校验器。
 *
 * 契约（plans/plan-report.json，由 harness 在项目自己的 Spark/Flink 运行时里
 * 遍历 logical plan 产出——计划树是 Catalyst/Table API 结构化访问，比正则可靠）：
 * {
 *   "source": "etl.SalesDailyEtl.build",
 *   "tables":  ["orders", "order_item"],                     // UnresolvedRelation 表引用
 *   "joins":   [{"leftTable":"orders","leftColumn":"order_id",
 *                "rightTable":"order_item","rightColumn":"order_id"}],
 *   "outputs": ["sql/dwd_orders_daily.sql"],                 // 可选：写目标
 *   "analysisError": null                                    // 可选：分析期异常文本
 * }
 *
 * 校验（validatePlanReport）：
 * - tables ⊆ 表白名单（发布版资产 ∪ 文档设计表）：strict（expectedTables 已交接）
 *   时越界 → E_PLAN_TABLE_NOT_IN_WHITELIST（error）；否则 warning；
 * - joins ↔ 本体语义 JOIN 证据：表对已建模但键不匹配 → E_PLAN_JOIN_KEY_NOT_IN_ONTOLOGY
 *   （error）；表对无建模关系 → W_PLAN_JOIN_PAIR_UNMODELED；证据不可用 →
 *   W_PLAN_EVIDENCE_UNAVAILABLE（跳过一次说明）。
 */
import { normalizeTableName, tableViolations } from "./whitelist"
import { joinPairVerdict, type JoinEvidenceIndex } from "./ontology-evidence"

export interface PlanReportJoin {
  leftTable: string
  leftColumn: string
  rightTable: string
  rightColumn: string
}

export interface PlanReport {
  source?: string
  tables: string[]
  joins: PlanReportJoin[]
  outputs?: string[]
  analysisError?: string | null
}

export type PlanIssue = { code: string; severity: "error" | "warning"; message: string }

export function parsePlanReport(text: string): { ok: true; report: PlanReport } | { ok: false; message: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, message: `计划报告不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: "计划报告必须是 JSON 对象（含 tables/joins 字段）" }
  }
  const record = parsed as Record<string, unknown>
  const readTables = (): string[] | null => {
    const value = record.tables
    if (!Array.isArray(value)) return null
    return value
      .map((item) =>
        typeof item === "string" ? item : typeof item === "object" && item ? String((item as Record<string, unknown>).name ?? "") : "",
      )
      .filter(Boolean)
  }
  const tables = readTables()
  if (tables === null) return { ok: false, message: "计划报告缺少 tables 数组（harness 未按契约产出）" }
  const rawJoins = record.joins
  if (rawJoins !== undefined && !Array.isArray(rawJoins)) {
    return { ok: false, message: "计划报告 joins 必须是数组" }
  }
  const joins: PlanReportJoin[] = []
  for (const item of (rawJoins ?? []) as unknown[]) {
    if (!item || typeof item !== "object") continue
    const join = item as Record<string, unknown>
    const leftTable = String(join.leftTable ?? "")
    const leftColumn = String(join.leftColumn ?? "")
    const rightTable = String(join.rightTable ?? "")
    const rightColumn = String(join.rightColumn ?? "")
    if (leftTable && leftColumn && rightTable && rightColumn) {
      joins.push({ leftTable, leftColumn, rightTable, rightColumn })
    }
  }
  const outputs = Array.isArray(record.outputs)
    ? (record.outputs as unknown[]).filter((item): item is string => typeof item === "string")
    : undefined
  return {
    ok: true,
    report: {
      source: typeof record.source === "string" ? record.source : undefined,
      tables,
      joins,
      outputs,
      analysisError: typeof record.analysisError === "string" ? record.analysisError : null,
    },
  }
}

export function validatePlanReport(
  report: PlanReport,
  opts: { tables: Set<string>; strict: boolean; evidence?: JoinEvidenceIndex | null },
): { ok: boolean; issues: PlanIssue[] } {
  const issues: PlanIssue[] = []
  if (report.analysisError && report.analysisError.trim()) {
    issues.push({
      code: "E_PLAN_ANALYSIS",
      severity: "error",
      message: `harness 未能生成可分析的执行计划：${report.analysisError.trim().slice(0, 1000)}`,
    })
  }
  // 表引用 ⊆ 白名单：报告里的表是计划树真实引用，比 plan 声明更接近事实。
  const violations = tableViolations(report.tables, opts.tables)
  for (const table of violations) {
    issues.push({
      code: opts.strict ? "E_PLAN_TABLE_NOT_IN_WHITELIST" : "W_PLAN_TABLE_NOT_IN_WHITELIST",
      severity: opts.strict ? "error" : "warning",
      message: `执行计划引用了白名单外的表：${table}${opts.strict ? "" : "；未交接 expectedTables，仅警告"}`,
    })
  }
  if (opts.evidence) {
    let unmodeledNotified = false
    for (const join of report.joins) {
      const verdict = joinPairVerdict(
        { tableA: join.leftTable, columnA: join.leftColumn, tableB: join.rightTable, columnB: join.rightColumn },
        opts.evidence,
      )
      if (verdict === "ok") continue
      const described = `${join.leftTable}.${join.leftColumn} = ${join.rightTable}.${join.rightColumn}`
      if (verdict === "mismatch") {
        issues.push({
          code: "E_PLAN_JOIN_KEY_NOT_IN_ONTOLOGY",
          severity: "error",
          message: `执行计划的 JOIN 键对 ${described} 不在本体已建模的关系证据中`,
        })
      } else if (!unmodeledNotified) {
        // 未建模表对批量归并成一条 warning，避免长计划刷屏。
        unmodeledNotified = true
        issues.push({
          code: "W_PLAN_JOIN_PAIR_UNMODELED",
          severity: "warning",
          message: `执行计划存在本体未建模的 JOIN 表对（如 ${join.leftTable} ↔ ${join.rightTable}）；可能是本体缺口或设计期新表`,
        })
      }
    }
  } else if (report.joins.length > 0) {
    issues.push({
      code: "W_PLAN_EVIDENCE_UNAVAILABLE",
      severity: "warning",
      message: "发布版本体业务 Schema 不可用，跳过执行计划的 JOIN 键对齐校验",
    })
  }
  return { ok: !issues.some((issue) => issue.severity === "error"), issues }
}

/** 归一化对外报告（便于 finalize 摘要）。 */
export function summarizePlanReport(report: PlanReport): { tables: string[]; joinCount: number; outputs: string[] } {
  return {
    tables: report.tables.map((table) => normalizeTableName(table).short),
    joinCount: report.joins.length,
    outputs: report.outputs ?? [],
  }
}
