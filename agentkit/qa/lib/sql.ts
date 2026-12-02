/**
 * S5 SQL 生成（模板 + 参数化）。
 *
 * 只接受 qa-plan 产出的 QaQueryPlan：表/列全部来自 columnRefs，
 * 用户字面值一律走 `?` 参数绑定；LLM 不能在这里追加整段 SQL。
 * 方言只影响标识符引用符，参数占位统一 `?`（后端按方言转换）。
 */
import { QA_ERROR } from "./errors"
import type { QaQueryPlan } from "./types"

export type SqlBuildOutcome =
  | { ok: true; sql: string; params: Array<string | number | boolean>; dialect: string }
  | { ok: false; code: string; message: string }

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORMULA_CHARS = /^[A-Za-z0-9_\s(),.*+\-/%]+$/
const FORMULA_WORDS = new Set([
  "sum",
  "count",
  "avg",
  "min",
  "max",
  "coalesce",
  "nullif",
  "round",
  "abs",
  "cast",
  "as",
  "decimal",
  "numeric",
  "integer",
  "int",
  "double",
  "float",
  "date",
  "distinct",
  "case",
  "when",
  "then",
  "else",
  "end",
  "null",
  "and",
  "or",
  "not",
])

const BACKTICK_DIALECTS = new Set(["mysql", "doris", "starrocks"])
const QUOTE_DIALECTS = new Set([
  "postgres",
  "postgresql",
  "redshift",
  "hive",
  "spark",
  "sparksql",
  "sqlite",
  "clickhouse",
  "trino",
  "presto",
])

export function normalizeDialect(value: string | null | undefined): string | null {
  const dialect = (value ?? "").trim().toLowerCase()
  if (!dialect) return "mysql"
  if (BACKTICK_DIALECTS.has(dialect) || QUOTE_DIALECTS.has(dialect)) return dialect
  return null
}

function quoteIdent(dialect: string, name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`非法标识符：${name}`)
  return BACKTICK_DIALECTS.has(dialect) ? `\`${name}\`` : `"${name}"`
}

function quoteTable(dialect: string, table: string): string {
  const parts = table
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0 || parts.length > 4) throw new Error(`非法表名：${table}`)
  return parts.map((part) => quoteIdent(dialect, part)).join(".")
}

function escapeString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL"
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
  return escapeString(String(value))
}

/** 答案里展示用：把参数按顺序内联（执行仍走参数绑定）。 */
export function inlineParams(sql: string, params: Array<string | number | boolean>): string {
  let index = 0
  return sql.replace(/\?/g, () => (index < params.length ? literal(params[index++]) : "?"))
}

type ColumnMap = Map<string, { table: string; column: string }>

function columnMapOf(plan: QaQueryPlan): ColumnMap {
  const map: ColumnMap = new Map()
  for (const [key, ref] of Object.entries(plan.columnRefs ?? {})) {
    if (!map.has(key)) map.set(key, ref)
  }
  if (plan.metric.column && !map.has(plan.metric.column)) {
    map.set(plan.metric.column, { table: plan.metric.table, column: plan.metric.column })
  }
  return map
}

function translateFormula(
  formula: string,
  dialect: string,
  plan: QaQueryPlan,
  columns: ColumnMap,
  aliasFor: (table: string) => string,
): SqlBuildOutcome {
  if (!FORMULA_CHARS.test(formula) || formula.includes(";") || formula.includes("--")) {
    return { ok: false, code: QA_ERROR.SQL_INVALID, message: "指标公式包含不支持的字符，拒绝生成 SQL。" }
  }
  let failure: string | null = null
  const translated = formula.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (token) => {
    const lower = token.toLowerCase()
    if (FORMULA_WORDS.has(lower)) return token
    const ref = columns.get(token) ?? columns.get(lower)
    if (!ref) {
      failure = `指标公式引用了未知列：${token}（不在该指标的来源字段中）`
      return token
    }
    return `${quoteIdent(dialect, aliasFor(ref.table))}.${quoteIdent(dialect, ref.column)}`
  })
  if (failure) return { ok: false, code: QA_ERROR.SQL_INVALID, message: failure }
  return { ok: true, sql: translated, params: [], dialect }
}

function buildSqlImpl(plan: QaQueryPlan, dialectOverride?: string | null): SqlBuildOutcome {
  const dialect = normalizeDialect(dialectOverride ?? plan.dialect)
  if (!dialect) {
    return {
      ok: false,
      code: QA_ERROR.SQL_INVALID,
      message: `不支持的 SQL 方言：${dialectOverride ?? plan.dialect ?? "(空)"}；请切换方言模板后重试，不允许字符串拼接降级。`,
    }
  }

  const aliases = new Map<string, string>()
  const aliasFor = (table: string): string => {
    const key = table.trim().toLowerCase()
    const existing = aliases.get(key)
    if (existing) return existing
    const alias = `t${aliases.size}`
    aliases.set(key, alias)
    return alias
  }
  const factAlias = aliasFor(plan.factTable)
  const columns = columnMapOf(plan)
  const params: Array<string | number | boolean> = []

  // 1) 指标列
  let metricExpr: string
  if (plan.metric.agg === "expr") {
    if (!plan.metric.formula) {
      return { ok: false, code: QA_ERROR.SQL_INVALID, message: "表达式指标缺少 formula，无法生成 SQL。" }
    }
    const translated = translateFormula(plan.metric.formula, dialect, plan, columns, aliasFor)
    if (!translated.ok) return translated
    metricExpr = translated.sql
  } else {
    const agg = plan.metric.agg.trim().toLowerCase()
    if (!["sum", "count", "avg", "min", "max"].includes(agg)) {
      return { ok: false, code: QA_ERROR.SQL_INVALID, message: `不支持的聚合函数：${plan.metric.agg}` }
    }
    if (!plan.metric.column) {
      return { ok: false, code: QA_ERROR.SQL_INVALID, message: "聚合指标缺少列名，无法生成 SQL。" }
    }
    const columnRef = columns.get(plan.metric.column) ?? { table: plan.metric.table, column: plan.metric.column }
    metricExpr = `${agg.toUpperCase()}(${quoteIdent(dialect, aliasFor(columnRef.table))}.${quoteIdent(dialect, columnRef.column)})`
  }

  // 2) 分组列（别名去重，保证结果里能按列名取值）
  const usedAliases = new Set<string>([plan.metric.metricCode])
  const groupExpressions: string[] = []
  const groupAlias = new Map<string, string>()
  for (const field of plan.groupBy) {
    const ref = columns.get(field)
    if (!ref) {
      return { ok: false, code: QA_ERROR.SQL_INVALID, message: `分组字段 ${field} 缺少物理列映射。` }
    }
    let alias = ref.column
    if (usedAliases.has(alias)) {
      alias = `${aliasFor(ref.table)}_${ref.column}`
      let suffix = 2
      while (usedAliases.has(alias)) alias = `${aliasFor(ref.table)}_${ref.column}_${suffix++}`
    }
    usedAliases.add(alias)
    groupAlias.set(field, alias)
    groupExpressions.push(`${quoteIdent(dialect, aliasFor(ref.table))}.${quoteIdent(dialect, ref.column)} AS ${quoteIdent(dialect, alias)}`)
  }

  // 3) WHERE
  const where: string[] = []
  if (plan.timeRange) {
    const ref = columns.get(plan.timeRange.field) ?? { table: plan.factTable, column: plan.timeRange.field }
    const qualifier = `${quoteIdent(dialect, aliasFor(ref.table))}.${quoteIdent(dialect, ref.column)}`
    where.push(`${qualifier} >= ?`)
    where.push(`${qualifier} <= ?`)
    params.push(plan.timeRange.from, plan.timeRange.to)
  }
  for (const filter of plan.filters) {
    const ref = columns.get(filter.field)
    if (!ref) return { ok: false, code: QA_ERROR.SQL_INVALID, message: `过滤字段 ${filter.field} 缺少物理列映射。` }
    const qualifier = `${quoteIdent(dialect, aliasFor(ref.table))}.${quoteIdent(dialect, ref.column)}`
    if (filter.op === "in") {
      const values = Array.isArray(filter.value) ? filter.value : [filter.value]
      if (values.length === 0) {
        return { ok: false, code: QA_ERROR.SQL_INVALID, message: `过滤字段 ${filter.field} 的 IN 列表为空。` }
      }
      where.push(`${qualifier} IN (${values.map(() => "?").join(", ")})`)
      for (const value of values) params.push(value)
    } else if (filter.op === "like") {
      where.push(`${qualifier} LIKE ?`)
      params.push(String(Array.isArray(filter.value) ? filter.value[0] ?? "" : filter.value))
    } else {
      where.push(`${qualifier} ${filter.op} ?`)
      params.push(Array.isArray(filter.value) ? filter.value[0] : filter.value)
    }
  }

  // 4) JOIN（先按计划自带的边建，再补齐被 where/select 引用但没声明的表）
  const joinParts: string[] = []
  const joined = new Set<string>([plan.factTable.trim().toLowerCase()])
  for (const join of plan.joins) {
    const fromAlias = aliasFor(join.fromTable)
    const toAlias = aliasFor(join.toTable)
    const on = join.on
      .map(([left, right]) => `${quoteIdent(dialect, fromAlias)}.${quoteIdent(dialect, left)} = ${quoteIdent(dialect, toAlias)}.${quoteIdent(dialect, right)}`)
      .join(" AND ")
    if (!on) continue
    joinParts.push(`JOIN ${quoteTable(dialect, join.toTable)} AS ${quoteIdent(dialect, toAlias)} ON ${on}`)
    joined.add(join.toTable.trim().toLowerCase())
  }

  const orderBy = plan.orderBy
    .map((item) => {
      const alias = item.field === plan.metric.metricCode ? plan.metric.metricCode : groupAlias.get(item.field)
      if (!alias) return null
      return `${quoteIdent(dialect, alias)} ${item.direction === "desc" ? "DESC" : "ASC"}`
    })
    .filter((item): item is string => Boolean(item))

  const selectParts = [`${metricExpr} AS ${quoteIdent(dialect, plan.metric.metricCode)}`, ...groupExpressions]
  const lines = [`SELECT ${selectParts.join(", ")}`, `FROM ${quoteTable(dialect, plan.factTable)} AS ${quoteIdent(dialect, factAlias)}`]
  lines.push(...joinParts)
  if (where.length > 0) lines.push(`WHERE ${where.join(" AND ")}`)
  if (groupExpressions.length > 0) {
    lines.push(
      `GROUP BY ${plan.groupBy
        .map((field) => {
          const ref = columns.get(field)!
          return `${quoteIdent(dialect, aliasFor(ref.table))}.${quoteIdent(dialect, ref.column)}`
        })
        .join(", ")}`,
    )
  }
  if (orderBy.length > 0) lines.push(`ORDER BY ${orderBy.join(", ")}`)
  lines.push("LIMIT ?")
  params.push(plan.limit)

  return { ok: true, sql: `${lines.join("\n")}`, params, dialect }
}

/** 对外入口：标识符/公式校验失败统一转成可展示的失败结果，不抛异常。 */
export function buildSql(plan: QaQueryPlan, dialectOverride?: string | null): SqlBuildOutcome {
  try {
    return buildSqlImpl(plan, dialectOverride)
  } catch (error) {
    return {
      ok: false,
      code: QA_ERROR.SQL_INVALID,
      message: `生成 SQL 失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** 超时缩窗：把时间窗收窄到后半段；空结果放宽：把窗口扩到两倍。 */
export function shiftTimeRange(plan: QaQueryPlan, mode: "halve" | "double"): QaQueryPlan | null {
  if (!plan.timeRange) return null
  const fromMs = Date.parse(`${plan.timeRange.from}T00:00:00Z`)
  const toMs = Date.parse(`${plan.timeRange.to}T00:00:00Z`)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return null
  const span = toMs - fromMs
  const nextFrom = mode === "halve" ? toMs - Math.max(24 * 60 * 60 * 1000, Math.round(span / 2)) : toMs - span * 2
  const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
  return {
    ...plan,
    timeRange: { field: plan.timeRange.field, from: iso(nextFrom), to: plan.timeRange.to },
  }
}
