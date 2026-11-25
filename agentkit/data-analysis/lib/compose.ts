/**
 * 指标计算契约 → 只读查询草案。
 *
 * 硬约束：本函数只拼 SELECT，不执行、不落库；所有无法确定的部分（维度物理列、
 * 比率空值处理、派生指标展开）都进 caveats，绝不用模型常识补全。
 */
import { type OntologyDataset } from "../../shared/lib/dataset"
import { resolveMetric, type MetricDetail } from "./index"
import { safeIdent } from "./constants"

export type TimeWindow = { start?: string; end?: string }

export type ComposeInput = {
  metricCodes: string[]
  dimensions?: string[]
  timeField?: string
  timeWindow?: TimeWindow
  filter?: string
  limit?: number
}

export type MetricSql = {
  code: string
  sql?: string
  caveats: string[]
}

export type ComposeOutput = {
  /** 多指标可合并时给出单条 SQL；否则为 undefined，见 perMetric。 */
  sql?: string
  perMetric: MetricSql[]
  metrics: MetricDetail[]
  assumptions: string[]
  caveats: string[]
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/

function fromOf(metric: MetricDetail): { from?: string; caveat?: string } {
  if (metric.computation.kind === "ratio") {
    if (!metric.computation.joinPath) return { caveat: "E_COMPOSE_RATIO_SOURCE: 比率指标缺少关联路径" }
    return { from: metric.computation.joinPath }
  }
  const field = metric.sourceFields[0]
  if (!field?.table) return { caveat: "E_COMPOSE_NO_SOURCE: 指标缺少来源表" }
  return { from: field.db ? `${field.db}.${field.table}` : field.table }
}

function expressionOf(metric: MetricDetail, caveats: string[]): string | undefined {
  const computation = metric.computation
  if (computation.kind === "agg") {
    const field = metric.sourceFields.find((item) => item.column !== metric.timeField)
    if (!computation.agg || !field) {
      caveats.push(`E_COMPOSE_AGG_INCOMPLETE: ${metric.code} 缺少聚合函数或来源列`)
      return undefined
    }
    return `${computation.agg}(${field.column}) AS ${safeIdent(metric.code)}`
  }
  if (computation.kind === "ratio") {
    const { numerator, denominator, nullHandling } = computation
    if (!numerator || !denominator) {
      caveats.push(`E_COMPOSE_RATIO_INCOMPLETE: ${metric.code} 缺少分子/分母`)
      return undefined
    }
    if (!nullHandling) caveats.push(`E_COMPOSE_RATIO_NULL: ${metric.code} 未声明空值处理，草案未包 NULLIF`)
    const divisor = nullHandling ? `NULLIF(${denominator}, 0)` : denominator
    return `(${numerator}) * 1.0 / ${divisor} AS ${safeIdent(metric.code)}`
  }
  if (computation.kind === "derived") {
    caveats.push(
      `E_COMPOSE_DERIVED_MANUAL: ${metric.code} 是派生指标（${computation.derivedFromCodes.join("、") || "来源未知"}），需先落地上游指标`,
    )
    return undefined
  }
  if (computation.kind === "expr") {
    caveats.push(`E_COMPOSE_EXPR_MANUAL: ${metric.code} 的表达式/操作数需人工映射到物理列`)
    return undefined
  }
  caveats.push(`E_COMPOSE_NO_COMPUTATION: ${metric.code} 缺少可用的计算契约`)
  return undefined
}

function dimensionColumns(metric: MetricDetail, wanted: string[], caveats: string[]): string[] {
  const columns: string[] = []
  for (const name of wanted) {
    const needle = name.toLowerCase()
    const hit = metric.dimensions.find(
      (dimension) => dimension.column
        && ((dimension.code ?? "").toLowerCase() === needle || dimension.name.toLowerCase() === needle),
    )
    if (!hit) {
      caveats.push(`E_COMPOSE_DIM_UNRESOLVED: 维度 ${name} 未登记物理列，未加入 SELECT/GROUP BY`)
      continue
    }
    if (!columns.includes(hit.column as string)) columns.push(hit.column as string)
  }
  return columns
}

function timePredicate(timeField: string | undefined, window: TimeWindow | undefined, caveats: string[]): string | undefined {
  if (!window || (!window.start && !window.end)) return undefined
  if (!timeField) {
    caveats.push("E_COMPOSE_TIME_NO_FIELD: 未确定时间字段，时间窗未加入")
    return undefined
  }
  const parse = (raw: string | undefined, label: string): string | undefined => {
    if (!raw) return undefined
    if (!DATE_RE.test(raw)) {
      caveats.push(`E_COMPOSE_TIME_INVALID: ${label} "${raw}" 不是 yyyy-MM-dd[ HH:mm[:ss]] 格式，已忽略`)
      return undefined
    }
    return raw
  }
  const start = parse(window.start, "起始时间")
  const end = parse(window.end, "结束时间")
  const predicates: string[] = []
  if (start) predicates.push(`${timeField} >= '${start}'`)
  if (end) predicates.push(`${timeField} < '${end}'`)
  return predicates.length > 0 ? predicates.join(" AND ") : undefined
}

function renderSelect(input: {
  timeField?: string
  columns: string[]
  expressions: string[]
  from: string
  predicates: string[]
  group: string[]
  limit: number
}): string {
  const select = [
    ...(input.timeField ? [`  ${input.timeField},`] : []),
    ...input.columns.map((column) => `  ${column},`),
    ...input.expressions.map((expression, index) =>
      `  ${expression}${index === input.expressions.length - 1 ? "" : ","}`,
    ),
  ]
  const lines = ["SELECT", ...select, `FROM ${input.from}`]
  if (input.predicates.length > 0) lines.push(`WHERE ${input.predicates.join(" AND ")}`)
  if (input.group.length > 0) lines.push(`GROUP BY ${input.group.join(", ")}`)
  if (input.timeField) lines.push(`ORDER BY ${input.timeField}`)
  lines.push(`LIMIT ${input.limit}`)
  return `${lines.join("\n")};`
}

export function composeSql(dataset: OntologyDataset, input: ComposeInput): ComposeOutput {
  const caveats: string[] = []
  const assumptions: string[] = [
    "本套件不执行 SQL：以下为只读查询草案，结果需在平台查询后回填。",
  ]
  const metrics: MetricDetail[] = []
  for (const code of input.metricCodes) {
    const resolved = resolveMetric(dataset, code)
    if (!resolved.metric) {
      caveats.push(
        `E_METRIC_NOT_FOUND: ${code}${resolved.candidates.length > 0 ? `；候选：${resolved.candidates.map((item) => item.code ?? item.name).join("、")}` : ""}`,
      )
      continue
    }
    metrics.push(resolved.metric)
  }
  if (metrics.length === 0) {
    return { perMetric: [], metrics, assumptions, caveats }
  }

  const perMetric: MetricSql[] = []
  const composed: Array<{ metric: MetricDetail; expression: string; from: string }> = []
  for (const metric of metrics) {
    const localCaveats: string[] = []
    const expression = expressionOf(metric, localCaveats)
    const from = fromOf(metric)
    if (from.caveat) localCaveats.push(from.caveat)
    if (expression && from.from) {
      composed.push({ metric, expression, from: from.from })
      perMetric.push({ code: metric.code, caveats: localCaveats })
    } else {
      perMetric.push({ code: metric.code, caveats: localCaveats })
    }
    caveats.push(...localCaveats)
  }

  if (composed.length === 0) {
    assumptions.push("没有任何指标能自动生成 SQL，请按 caveats 人工补全。")
    return { perMetric, metrics, assumptions, caveats: [...new Set(caveats)] }
  }

  const limit = Math.min(Math.max(input.limit ?? 200, 1), 1000)
  const fromSet = new Set(composed.map((item) => item.from))
  const timeFields = new Set(composed.map((item) => item.metric.timeField ?? ""))
  const wanted = input.dimensions ?? []
  const columns = dimensionColumns(composed[0].metric, wanted, caveats)
  const timeField = input.timeField ?? composed[0].metric.timeField
  for (const metric of composed.map((item) => item.metric)) {
    if (metric !== composed[0].metric && metric.dimensions.length > 0 && wanted.length === 0) {
      // 多指标合并时维度口径可能不同，明确提示而不是静默丢弃
      caveats.push(`E_COMPOSE_DIM_DEFAULT: ${metric.code} 自带维度，但本次未指定 dimensions，草案未带维度列`)
    }
  }

  if (fromSet.size > 1 || timeFields.size > 1) {
    caveats.push("E_COMPOSE_MULTI_SOURCE: 指标来源表或时间字段不一致，无法合并为单条 SQL，已分别给出草案")
    for (const item of composed) {
      const predicates: string[] = []
      if (item.metric.filterExpr && composed.length === 1) predicates.push(item.metric.filterExpr)
      const window = timePredicate(item.metric.timeField, input.timeWindow, caveats)
      if (window) predicates.push(window)
      const sql = renderSelect({
        timeField: item.metric.timeField,
        columns,
        expressions: [item.expression],
        from: item.from,
        predicates,
        group: [...(item.metric.timeField ? [item.metric.timeField] : []), ...columns],
        limit,
      })
      const index = perMetric.findIndex((entry) => entry.code === item.metric.code)
      if (index >= 0) perMetric[index] = { ...perMetric[index], sql }
    }
    return { perMetric, metrics, assumptions, caveats: [...new Set(caveats)] }
  }

  const predicates: string[] = []
  const withOwnFilter = composed.filter((item) => item.metric.filterExpr)
  if (withOwnFilter.length === 1) {
    predicates.push(withOwnFilter[0].metric.filterExpr as string)
  } else if (withOwnFilter.length > 1) {
    caveats.push("E_COMPOSE_METRIC_FILTER: 多个指标各自声明了过滤条件，合并 SQL 只保留显式 filter 参数")
  }
  if (input.filter && input.filter.trim() !== "") {
    predicates.push(input.filter.trim())
    assumptions.push("filter 原样拼入 WHERE，请确认其只读且不含子查询外的写操作。")
  }
  const window = timePredicate(timeField, input.timeWindow, caveats)
  if (window) predicates.push(window)

  const sql = renderSelect({
    timeField,
    columns,
    expressions: composed.map((item) => item.expression),
    from: composed[0].from,
    predicates,
    group: [...(timeField ? [timeField] : []), ...columns],
    limit,
  })
  for (const item of composed) {
    const index = perMetric.findIndex((entry) => entry.code === item.metric.code)
    if (index >= 0) perMetric[index] = { ...perMetric[index], sql }
  }
  return { sql, perMetric, metrics, assumptions, caveats: [...new Set(caveats)] }
}
