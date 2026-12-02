/**
 * S4 查询计划（确定性代码）。
 *
 * 规则（docs/qa-agent-design.md §3.3 S4）：
 * - 事实表 = 指标 sourceTables 与可查询目标（permitted）的交集；
 * - join 只允许 join.status=RESOLVED 且无推理域/枚举冲突的边；
 * - 时间过滤优先用 timeBinding；维度过滤只允许 dimensionCodes/枚举个体；
 * - 一律 LIMIT，默认 200；所有字段解析结果写进 columnRefs，后续 SQL 只认它。
 *
 * 本模块不访问网络、不写文件，纯函数，便于单测。
 */
import type {
  SemanticEntityVO,
  SemanticMetricVO,
  SemanticRelationVO,
} from "../../shared/lib/ontology"
import { QA_ERROR } from "./errors"
import type {
  QaFilter,
  QaFilterValue,
  QaJoin,
  QaPlanContext,
  QaQueryPlan,
  QaTargets,
  SemanticFact,
} from "./types"

export type PlanFilterInput = {
  field: string
  op?: string
  value: QaFilterValue
  valueBasis?: string
}

export type PlanRequest = {
  metric: SemanticMetricVO
  targets: QaTargets
  context?: QaPlanContext | null
  facts?: SemanticFact[]
  factTable?: string
  filters?: PlanFilterInput[]
  timeRange?: { from: string; to: string; field?: string } | null
  groupBy?: string[]
  orderBy?: Array<{ field: string; direction?: "asc" | "desc" }>
  limit?: number
  requireTime?: boolean
}

export type PlanOutcome =
  | { ok: true; plan: QaQueryPlan; warnings: string[] }
  | { ok: false; code: string; message: string; detail?: unknown }

type ColumnRef = { table: string; column: string }

type TableEntry = {
  datasourceId: number
  dialect?: string | null
  physicalId: string
  permitted: boolean
  denyReason?: string | null
  sensitivityLevel?: string | null
}

const OPS = new Set(["=", "!=", ">", ">=", "<", "<=", "in", "like"])
const AGG_FN = new Set(["sum", "count", "avg", "min", "max"])
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}(?:[ T].*)?$/

const normTable = (value: string): string => value.trim().toLowerCase()
const clampLimit = (value: number | undefined): number => Math.min(1000, Math.max(1, Math.floor(value ?? 200)))

function tableIndex(targets: QaTargets): Map<string, TableEntry> {
  const out = new Map<string, TableEntry>()
  for (const target of targets.targets ?? []) {
    for (const table of target.tables ?? []) {
      out.set(normTable(table.physicalId), {
        datasourceId: target.datasourceId,
        dialect: target.dialect,
        physicalId: table.physicalId,
        permitted: table.permitted === true,
        denyReason: table.denyReason ?? null,
        sensitivityLevel: table.sensitivityLevel ?? null,
      })
    }
  }
  return out
}

function splitField(field: string): { table?: string; column: string } {
  const parts = field
    .split(".")
    .map((item) => item.trim())
    .filter(Boolean)
  if (parts.length >= 2) return { table: parts[parts.length - 2], column: parts[parts.length - 1] }
  return { column: field.trim() }
}

function resolveColumn(field: string, request: PlanRequest, tables: Map<string, TableEntry>): ColumnRef | null {
  const { table, column } = splitField(field)
  if (!column) return null
  if (table) {
    const entry = tables.get(normTable(table))
    if (!entry || !entry.permitted) return null
    return { table: entry.physicalId, column }
  }

  const entities: SemanticEntityVO[] = request.context?.entities ?? []
  for (const entity of entities) {
    for (const attribute of entity.attributes ?? []) {
      const source = attribute.source ?? {}
      if (source.column !== column && attribute.code !== column && attribute.name !== column) continue
      const sourceTable = source.table ? tables.get(normTable(source.table)) : undefined
      if (sourceTable?.permitted) return { table: sourceTable.physicalId, column }
      for (const tableName of entity.physical?.tables ?? []) {
        const entry = tables.get(normTable(tableName))
        if (entry?.permitted) return { table: entry.physicalId, column: source.column ?? column }
      }
    }
  }

  for (const fieldSource of request.metric.sourceFields ?? []) {
    if (fieldSource.column === column) {
      const entry = tables.get(normTable(fieldSource.table))
      if (entry?.permitted) return { table: entry.physicalId, column }
    }
  }

  return null
}

function relationMatches(relation: SemanticRelationVO, fromTable: string, toTable: string): boolean {
  const join = relation.join
  if (!join?.fromTable || !join?.toTable) return false
  const a = normTable(join.fromTable)
  const b = normTable(join.toTable)
  return (a === normTable(fromTable) && b === normTable(toTable)) || (a === normTable(toTable) && b === normTable(fromTable))
}

function illegalRelationFacts(relationCode: string, facts: SemanticFact[]): SemanticFact[] {
  return facts.filter(
    (fact) =>
      fact.confidence >= 0.6 &&
      (fact.rule === "RDFS_DOMAIN" || fact.rule === "ENUM_NOT_MEMBER") &&
      (fact.predicate === relationCode || fact.subject === relationCode),
  )
}

type JoinOutcome = { ok: true; join: QaJoin } | { ok: false; code: string; message: string; detail?: unknown }

function buildJoin(
  fromTable: string,
  toTable: string,
  context: QaPlanContext | null | undefined,
  facts: SemanticFact[],
): JoinOutcome {
  const relation = (context?.relations ?? []).find((item) => relationMatches(item, fromTable, toTable))
  if (!relation) {
    return {
      ok: false,
      code: QA_ERROR.JOIN_UNRESOLVED,
      message: `无法确定 ${fromTable} 与 ${toTable} 的关联：发布版内没有可用的关系或 join 证据，不做猜测。`,
      detail: { fromTable, toTable },
    }
  }
  if (relation.join.status !== "RESOLVED") {
    return {
      ok: false,
      code: QA_ERROR.JOIN_UNRESOLVED,
      message: `${relation.relationCode} 的 join 未解析（${relation.join.issue ?? "NO_EVIDENCE"}）。请改用单表指标或先补齐外键元数据。`,
      detail: { relationCode: relation.relationCode, issue: relation.join.issue ?? null },
    }
  }
  const illegal = illegalRelationFacts(relation.relationCode, facts)
  if (illegal.length > 0) {
    return {
      ok: false,
      code: QA_ERROR.JOIN_ILLEGAL,
      message: `关系 ${relation.relationCode} 未通过 domain/range 或枚举一致性校验，拒绝该 join。`,
      detail: { relationCode: relation.relationCode, facts: illegal },
    }
  }
  const fromColumns = relation.join.fromColumns ?? []
  const toColumns = relation.join.toColumns ?? []
  if (fromColumns.length === 0 || fromColumns.length !== toColumns.length) {
    return {
      ok: false,
      code: QA_ERROR.JOIN_UNRESOLVED,
      message: `${relation.relationCode} 缺少成对的连接列（fromColumns/toColumns），无法生成 join。`,
      detail: { relationCode: relation.relationCode },
    }
  }
  const forward = normTable(relation.join.fromTable ?? "") === normTable(fromTable)
  const on: Array<[string, string]> = fromColumns.map((column, index) =>
    forward ? [column, toColumns[index]] : [toColumns[index], column],
  )
  return {
    ok: true,
    join: {
      relationCode: relation.relationCode,
      fromTable,
      toTable,
      on,
      cardinality: relation.cardinality ?? null,
      status: "RESOLVED",
    },
  }
}

function metricAggregation(metric: SemanticMetricVO): { ok: true; agg: string; column: string; formula: string | null } | { ok: false; message: string } {
  const computation = metric.computation ?? { kind: "unknown" }
  const kind = String(computation.kind ?? "unknown")
  if (kind === "agg" || computation.fn) {
    const fn = String(computation.fn ?? "").trim().toLowerCase()
    if (!AGG_FN.has(fn)) return { ok: false, message: `指标 ${metric.metricCode} 的聚合函数不受支持：${fn || "(空)"}` }
    const fromField = Array.isArray(computation.fromField)
      ? computation.fromField
      : computation.fromField
        ? [computation.fromField]
        : []
    const column = fromField[0] ?? metric.sourceFields[0]?.column ?? ""
    if (!column) return { ok: false, message: `指标 ${metric.metricCode} 缺聚合列（fromField/sourceFields）` }
    return { ok: true, agg: fn, column, formula: null }
  }
  if (kind === "expr" || kind === "derived") {
    const formula = computation.formula?.trim() ?? ""
    if (!formula) return { ok: false, message: `指标 ${metric.metricCode} 是表达式指标但缺少 formula` }
    return { ok: true, agg: "expr", column: "", formula }
  }
  return { ok: false, message: `指标 ${metric.metricCode} 没有可生成的聚合口径（computation.kind=${kind}）` }
}

function enumOptionsForField(field: string, entities: SemanticEntityVO[]): string[] {
  const { column } = splitField(field)
  for (const entity of entities) {
    const matchesEntity = entity.entityCode === field || entity.name === field
    const matchesAttribute = (entity.attributes ?? []).some(
      (attribute) =>
        attribute.code === column || attribute.name === column || attribute.source?.column === column,
    )
    if (!matchesEntity && !matchesAttribute) continue
    const options = (entity.enumIndividuals ?? [])
      .map((item) => item.label || item.code || "")
      .filter((item): item is string => Boolean(item))
    if (options.length > 0) return options
  }
  return []
}

function matchesEnumFact(fact: SemanticFact, value: string): boolean {
  if (fact.predicate !== "enumOf") return false
  return fact.subject === value || fact.object === value
}

function resolveValueBasis(
  filter: PlanFilterInput,
  request: PlanRequest,
): { ok: true; basis: string } | { ok: false; message: string; options: string[] } {
  const values = (Array.isArray(filter.value) ? filter.value : [filter.value]).map((item) => String(item))
  const facts = (request.facts ?? []).filter((fact) => fact.basis.length > 0)
  const matched = values.every((value) => facts.some((fact) => matchesEnumFact(fact, value)))
  if (filter.valueBasis === "value-resolution") {
    if (!matched) {
      return {
        ok: false,
        message: `过滤值 ${values.join("、")} 声明为 value-resolution，但推理未命中登记枚举值；请确认或改用已登记值。`,
        options: [],
      }
    }
    return { ok: true, basis: "value-resolution" }
  }
  if (filter.valueBasis) return { ok: true, basis: filter.valueBasis }
  if (matched) return { ok: true, basis: "value-resolution" }
  const options = enumOptionsForField(filter.field, request.context?.entities ?? [])
  if (options.length > 0) {
    return {
      ok: false,
      message: `过滤值 ${values.join("、")} 不是字段 ${filter.field} 的登记枚举值；请确认是否模糊匹配。`,
      options,
    }
  }
  return { ok: true, basis: "user-literal" }
}

export function buildQueryPlan(request: PlanRequest): PlanOutcome {
  const warnings: string[] = []
  const tables = tableIndex(request.targets)

  const aggregation = metricAggregation(request.metric)
  if (!aggregation.ok) {
    return { ok: false, code: QA_ERROR.METRIC_UNDEFINED, message: aggregation.message }
  }

  const sourceTables = (request.metric.sourceTables ?? []).map((item) => item.trim()).filter(Boolean)
  const requested = request.factTable?.trim()
  let factEntry: TableEntry | undefined
  if (requested) {
    factEntry = tables.get(normTable(requested))
  } else {
    for (const table of sourceTables) {
      const entry = tables.get(normTable(table))
      if (entry?.permitted) {
        factEntry = entry
        break
      }
    }
    if (!factEntry && sourceTables.length > 0) factEntry = tables.get(normTable(sourceTables[0]))
  }
  if (!factEntry) {
    return {
      ok: false,
      code: QA_ERROR.JOIN_UNRESOLVED,
      message: sourceTables.length
        ? `指标的承载表不在可查询目标中：${sourceTables.join("、")}`
        : `指标 ${request.metric.metricCode} 没有承载表（sourceTables 为空）。`,
      detail: { sourceTables },
    }
  }
  if (!factEntry.permitted) {
    return {
      ok: false,
      code: QA_ERROR.PERMISSION_DENIED,
      message: `无权查询 ${factEntry.physicalId}${factEntry.denyReason ? `：${factEntry.denyReason}` : "（表级权限或敏感级限制）"}。`,
      detail: { table: factEntry.physicalId, denyReason: factEntry.denyReason ?? null, sensitivityLevel: factEntry.sensitivityLevel ?? null },
    }
  }

  const factTable = factEntry.physicalId
  const columnRefs: Record<string, ColumnRef> = {}
  const joins: QaJoin[] = []
  const joinKeys = new Set<string>()

  const ensureJoin = (toTable: string): { ok: true } | { ok: false; code: string; message: string; detail?: unknown } => {
    if (normTable(toTable) === normTable(factTable)) return { ok: true }
    const key = `${normTable(factTable)}|${normTable(toTable)}`
    if (joinKeys.has(key)) return { ok: true }
    const outcome = buildJoin(factTable, toTable, request.context, request.facts ?? [])
    if (!outcome.ok) return outcome
    joins.push(outcome.join)
    joinKeys.add(key)
    return { ok: true }
  }

  // 分组维度（必须能定位到物理列，且经 RESOLVED join 才能跨表）。
  const groupBy = [...new Set((request.groupBy ?? []).map((item) => item.trim()).filter(Boolean))]
  for (const field of groupBy) {
    const ref = resolveColumn(field, request, tables)
    if (!ref) {
      return {
        ok: false,
        code: QA_ERROR.JOIN_UNRESOLVED,
        message: `无法定位分组字段 ${field} 的物理落点（发布版实体属性/指标来源字段中都没有）。`,
        detail: { field },
      }
    }
    columnRefs[field] = ref
    const join = ensureJoin(ref.table)
    if (!join.ok) return join
  }

  // 时间窗：有 timeBinding 但用户未给窗口时追问，不静默补默认值。
  const eventField =
    request.metric.timeBinding?.eventTimeField?.trim() ||
    request.metric.timeBinding?.partitionField?.trim() ||
    request.timeRange?.field?.trim() ||
    ""
  let timeRange: QaQueryPlan["timeRange"] = null
  if (request.timeRange) {
    const { from, to } = request.timeRange
    if (!DATE_SHAPE.test(from) || !DATE_SHAPE.test(to)) {
      return { ok: false, code: QA_ERROR.SQL_INVALID, message: "时间窗必须是 YYYY-MM-DD（可带时间）格式。" }
    }
    if (from.slice(0, 10) > to.slice(0, 10)) {
      return { ok: false, code: QA_ERROR.SQL_INVALID, message: "时间窗起点晚于终点。" }
    }
    if (!eventField) {
      return {
        ok: false,
        code: QA_ERROR.TIME_WINDOW_MISSING,
        message: `指标 ${request.metric.metricCode} 没有登记时间字段（timeBinding），无法按时间窗过滤。`,
      }
    }
    const ref = resolveColumn(eventField, request, tables)
    if (ref) columnRefs[eventField] = ref
    else {
      columnRefs[eventField] = { table: factTable, column: eventField }
      warnings.push(`时间字段 ${eventField} 未在实体属性中定位，按承载表 ${factTable} 处理，交由 SQL 校验确认。`)
    }
    const join = ensureJoin(columnRefs[eventField].table)
    if (!join.ok) return join
    timeRange = { field: eventField, from: from.slice(0, 10), to: to.slice(0, 10) }
  } else if (eventField && request.requireTime !== false) {
    return {
      ok: false,
      code: QA_ERROR.TIME_WINDOW_MISSING,
      message: `指标 ${request.metric.metricCode} 有时间字段 ${eventField}，但本次没有给出时间窗。请补充时间范围后再查询。`,
      detail: { field: eventField, suggestions: ["最近 7 天", "最近 30 天"] },
    }
  }

  // 过滤条件：值必须来自 value-resolution 或用户原文；枚举字段未命中要澄清。
  const filters: QaFilter[] = []
  for (const filter of request.filters ?? []) {
    const field = filter.field?.trim()
    if (!field) return { ok: false, code: QA_ERROR.INVALID_REQUEST, message: "过滤条件缺少 field。" }
    const op = (filter.op ?? "=").trim().toLowerCase()
    if (!OPS.has(op)) {
      return { ok: false, code: QA_ERROR.SQL_INVALID, message: `不支持的过滤操作符：${op}` }
    }
    const ref = resolveColumn(field, request, tables)
    if (!ref) {
      return {
        ok: false,
        code: QA_ERROR.JOIN_UNRESOLVED,
        message: `无法定位过滤字段 ${field} 的物理落点，不做猜测。`,
        detail: { field },
      }
    }
    columnRefs[field] = ref
    const join = ensureJoin(ref.table)
    if (!join.ok) return join
    const basis = resolveValueBasis(filter, request)
    if (!basis.ok) {
      return {
        ok: false,
        code: QA_ERROR.AMBIGUOUS_TERM,
        message: basis.message,
        detail: { field, options: basis.options },
      }
    }
    if (op === "like" && basis.basis !== "value-resolution") {
      warnings.push(`过滤 ${field} 使用 LIKE 模糊匹配，值不是登记枚举值，答案需声明该限制。`)
    }
    filters.push({ field, op, value: filter.value, valueBasis: basis.basis })
  }

  // 指标来源字段补进 columnRefs，供公式翻译与结果列定位。
  for (const field of request.metric.sourceFields ?? []) {
    if (!field.column) continue
    if (!columnRefs[field.column]) columnRefs[field.column] = { table: field.table, column: field.column }
  }

  const metricTable =
    (request.metric.sourceFields ?? []).find((field) => field.column === aggregation.column)?.table ?? factTable
  const metricTableEntry = tables.get(normTable(metricTable))
  if (metricTableEntry && !metricTableEntry.permitted) {
    return {
      ok: false,
      code: QA_ERROR.PERMISSION_DENIED,
      message: `无权读取指标聚合列所在的表 ${metricTableEntry.physicalId}。`,
      detail: { table: metricTableEntry.physicalId, denyReason: metricTableEntry.denyReason ?? null },
    }
  }
  if (metricTableEntry && normTable(metricTable) !== normTable(factTable)) {
    const join = ensureJoin(metricTableEntry.physicalId)
    if (!join.ok) return join
  }

  const groupSet = new Set(groupBy)
  const orderBy: QaQueryPlan["orderBy"] = []
  for (const item of request.orderBy ?? []) {
    if (item.field !== request.metric.metricCode && !groupSet.has(item.field)) {
      warnings.push(`排序字段 ${item.field} 不在分组项或指标内，已忽略。`)
      continue
    }
    orderBy.push({
      field: item.field,
      direction: item.direction ?? (item.field === request.metric.metricCode ? "desc" : "asc"),
    })
  }

  const plan: QaQueryPlan = {
    factTable,
    datasourceId: factEntry.datasourceId,
    dialect: factEntry.dialect ?? null,
    metric: {
      metricCode: request.metric.metricCode,
      agg: aggregation.agg,
      table: metricTableEntry?.physicalId ?? metricTable,
      column: aggregation.column,
      formula: aggregation.formula,
    },
    joins,
    timeRange,
    filters,
    groupBy,
    orderBy,
    limit: clampLimit(request.limit),
    columnRefs,
    warnings,
  }
  return { ok: true, plan, warnings }
}
