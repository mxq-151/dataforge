/**
 * 本体发布版的只读索引：关键词检索与指标口径解析。
 *
 * 所有字段都来自发布版实体本身；解析不到的部分进 caveats，不从模型常识补口径。
 */
import {
  asArray,
  asObject,
  entityById,
  payloadOf,
  relationTargets,
  str,
  type DomainInfo,
  type OntologyDataset,
  type OntologyEntityVO,
} from "../../shared/lib/dataset"

export type IndexEntry = {
  entityId: string
  entityType: string
  code?: string
  name: string
  domainCode?: string
  summary?: string
}

const CORE_TYPES = new Set([
  "SubjectDomain",
  "SourceEntity",
  "Metric",
  "Dimension",
  "DeliveryObject",
  "AnalyticScene",
  "BusinessGoal",
  "QualityRule",
  "TimeRequirement",
  "AcceptanceItem",
  "OpenQuestion",
])

function entityName(entity: OntologyEntityVO): string {
  const payload = payloadOf(entity)
  return str(payload.name) ?? str(payload.table) ?? str(payload.question) ?? entity.name ?? ""
}

function entityCode(entity: OntologyEntityVO): string | undefined {
  const payload = payloadOf(entity)
  return str(payload.code)
}

function entryOf(entity: OntologyEntityVO): IndexEntry {
  const payload = payloadOf(entity)
  const summary = str(payload.caliber)
    ?? str(payload.description)
    ?? str(payload.question)
    ?? str(payload.comment)
    ?? str(payload.table)
  return {
    entityId: entity.entityId,
    entityType: entity.entityType,
    code: entityCode(entity),
    name: entityName(entity),
    domainCode: entity.domainCode,
    summary,
  }
}

export type SearchInput = {
  query?: string
  types?: string[]
  domainCode?: string
  limit?: number
}

export type SearchResult = {
  entries: IndexEntry[]
  total: number
  truncated: boolean
}

function scoreOf(entry: IndexEntry, tokens: string[]): number {
  if (tokens.length === 0) return 1
  const name = entry.name.toLowerCase()
  const code = (entry.code ?? "").toLowerCase()
  const summary = (entry.summary ?? "").toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (name === token || code === token) score += 100
    else if (name.startsWith(token) || code.startsWith(token)) score += 50
    else if (name.includes(token) || code.includes(token)) score += 20
    else if (summary.includes(token)) score += 5
  }
  return score
}

export function search(dataset: OntologyDataset, input: SearchInput = {}): SearchResult {
  const query = (input.query ?? "").trim().toLowerCase()
  const tokens = query.split(/\s+/).filter(Boolean)
  const types = input.types && input.types.length > 0 ? new Set(input.types) : null
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
  const candidates = dataset.entities.filter((entity) => {
    if (input.domainCode && entity.domainCode !== input.domainCode) return false
    if (types) return types.has(entity.entityType)
    if (tokens.length === 0) return CORE_TYPES.has(entity.entityType)
    return true
  })
  const scored = candidates
    .map((entity) => entryOf(entity))
    .map((entry) => ({ entry, score: scoreOf(entry, tokens) }))
    .filter((item) => tokens.length === 0 || item.score > 0)
    // 并列时按 entityId 排序：localeCompare 的中文序依赖 ICU（有/无 full-icu 结果不同），不可移植。
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.entry.entityId.localeCompare(b.entry.entityId) ||
        a.entry.name.localeCompare(b.entry.name),
    )
  const entries = scored.slice(0, limit).map((item) => item.entry)
  return { entries, total: scored.length, truncated: scored.length > entries.length }
}

export type FieldRef = { entityId: string; tableId?: string; table?: string; db?: string; column: string; display: string }

function tableOfField(dataset: OntologyDataset, fieldId: string): OntologyEntityVO | undefined {
  return dataset.entities.find(
    (entity) => entity.entityType === "SourceEntity" && relationTargets(entity, "hasField").includes(fieldId),
  )
}

function fieldRef(dataset: OntologyDataset, fieldId: string): FieldRef | null {
  const field = entityById(dataset, fieldId)
  if (!field) return null
  const payload = payloadOf(field)
  const table = tableOfField(dataset, fieldId)
  const tablePayload = table ? payloadOf(table) : {}
  const column = str(payload.column) ?? str(payload.field) ?? field.name ?? ""
  if (!column) return null
  const tableName = str(tablePayload.table) ?? str(tablePayload.name) ?? table?.name
  const db = str(tablePayload.db) ?? str(tablePayload.schema)
  return {
    entityId: fieldId,
    tableId: table?.entityId,
    table: tableName,
    db,
    column,
    display: tableName ? `${db ? `${db}.` : ""}${tableName}.${column}` : column,
  }
}

export type MetricComputation = {
  /** v0.4 起 computationKinds = [agg, derived, expr]；ratio 已移除（旧形态读作 unknown）。 */
  kind: "agg" | "derived" | "expr" | "unknown"
  agg?: string
  formula?: string
  joinPath?: string
  /** v0.4 旧形态残留（ratio 已移除）：仅用于把「需要改写为 expr」的缺口讲清楚。 */
  numerator?: string
  denominator?: string
  nullHandling?: string
  derivedFromIds: string[]
  derivedFromCodes: string[]
  /** expr 操作数标识符（v0.4 operands 为对象，这里取键名）。 */
  operands: string[]
}

export function computationOf(dataset: OntologyDataset, entity: OntologyEntityVO): MetricComputation {
  const payload = payloadOf(entity)
  const raw = asObject(payload.computation)
  const kindRaw = str(raw.kind) ?? str(raw.type) ?? ""
  const aggBlock = asObject(raw.agg)
  const ratioBlock = asObject(raw.ratio)
  const derivedBlock = asObject(raw.derived)
  const operandsBlock = asObject(raw.operands)
  const agg = str(raw.agg) ?? str(aggBlock.fn) ?? str(aggBlock.function)
  const derivedFromIds = [
    ...relationTargets(entity, "derivedFrom"),
    ...asArray<string>(derivedBlock.derivedFrom).filter((item): item is string => typeof item === "string"),
  ]
  // v0.4：ratio 不再是合法 kind——旧形态一律读作 unknown（哪怕带 formula 也不猜成 expr），
  // 由调用方（compose）提示改写为 expr。
  const known = ["agg", "derived", "expr"].includes(kindRaw)
  const formula = str(raw.formula) ?? str(ratioBlock.formula) ?? str(derivedBlock.formula)
  const kind: MetricComputation["kind"] = kindRaw === "ratio"
    ? "unknown"
    : known
      ? (kindRaw as MetricComputation["kind"])
      : agg
        ? "agg"
        : derivedFromIds.length > 0
          ? "derived"
          : formula
            ? "expr"
            : "unknown"
  return {
    kind,
    agg: agg ?? undefined,
    formula,
    joinPath: str(raw.joinPath) ?? str(ratioBlock.joinPath),
    numerator: str(raw.numerator) ?? str(ratioBlock.numerator),
    denominator: str(raw.denominator) ?? str(ratioBlock.denominator),
    nullHandling: str(raw.nullHandling) ?? str(ratioBlock.nullHandling),
    derivedFromIds,
    derivedFromCodes: derivedFromIds
      .map((id) => entityById(dataset, id))
      .map((target) => (target ? entityCode(target) ?? entityName(target) : id))
      .filter(Boolean),
    operands: operandsBlock
      ? Object.keys(operandsBlock)
      : asArray<string>(raw.operands).filter((item): item is string => typeof item === "string"),
  }
}

export type MetricDetail = {
  entityId: string
  code: string
  name: string
  shortName?: string
  caliber?: string
  unit?: string
  refresh?: string
  grain?: string
  timeField?: string
  filterExpr?: string
  sla?: string
  computation: MetricComputation
  dimensions: Array<{ code?: string; name: string; column?: string }>
  sourceFields: FieldRef[]
  deliveryObjects: Array<{ code?: string; name: string; table?: string; layer?: string }>
  scenes: Array<{ code?: string; name: string }>
  goals: Array<{ code?: string; name: string }>
  qualityRules: Array<{ ruleType?: string; severity?: string; description?: string }>
  openQuestions: Array<{ code?: string; question: string; blocking: boolean }>
  domains: Array<{ code: string; name: string; db?: string }>
  caveats: string[]
}

function domainInfos(dataset: OntologyDataset, code: string | undefined): Array<{ code: string; name: string; db?: string }> {
  if (!code) return []
  const domain: DomainInfo | undefined = dataset.domains.find((item) => item.code === code)
  return [{ code, name: domain?.name ?? code, db: domain?.db }]
}

function collectScenes(dataset: OntologyDataset, metric: OntologyEntityVO): Array<{ code?: string; name: string }> {
  const sceneIds = relationTargets(metric, "serves")
  const scenes = sceneIds
    .map((id) => entityById(dataset, id))
    .filter((entity): entity is OntologyEntityVO => entity?.entityType === "AnalyticScene")
  if (scenes.length === 0) {
    const domain = metric.domainCode
    return dataset.entities
      .filter((entity) => entity.entityType === "AnalyticScene" && entity.domainCode === domain)
      .map((entity) => ({ code: entityCode(entity), name: entityName(entity) }))
  }
  return scenes.map((entity) => ({ code: entityCode(entity), name: entityName(entity) }))
}

function collectGoals(dataset: OntologyDataset, scenes: Array<{ code?: string; name: string }>): Array<{ code?: string; name: string }> {
  const ids = new Set<string>()
  for (const entity of dataset.entities.filter((item) => item.entityType === "AnalyticScene")) {
    const name = entityName(entity)
    if (!scenes.some((scene) => scene.name === name || (scene.code && scene.code === entityCode(entity)))) continue
    for (const goalId of relationTargets(entity, "supports")) ids.add(goalId)
  }
  return [...ids]
    .map((id) => entityById(dataset, id))
    .filter((entity): entity is OntologyEntityVO => Boolean(entity))
    .map((entity) => ({ code: entityCode(entity), name: entityName(entity) }))
}

export function metricDetailByEntity(dataset: OntologyDataset, metric: OntologyEntityVO): MetricDetail {
  const payload = payloadOf(metric)
  const computation = computationOf(dataset, metric)
  const sourceFields = [
    ...new Set([
      ...relationTargets(metric, "fromField"),
      ...relationTargets(metric, "timeField"),
    ]),
  ]
    .map((id) => fieldRef(dataset, id))
    .filter((ref): ref is FieldRef => Boolean(ref))
  const dimensions = relationTargets(metric, "hasDimension")
    .map((id) => entityById(dataset, id))
    .filter((entity): entity is OntologyEntityVO => entity?.entityType === "Dimension")
    .map((entity) => ({
      code: entityCode(entity),
      name: entityName(entity),
      column: str(payloadOf(entity).column),
    }))
  const deliveryObjects = dataset.entities
    .filter((entity) => entity.entityType === "DeliveryObject" && relationTargets(entity, "materializes").includes(metric.entityId))
    .map((entity) => ({
      code: entityCode(entity),
      name: entityName(entity),
      table: str(payloadOf(entity).table) ?? str(payloadOf(entity).targetTable),
      layer: str(payloadOf(entity).layer),
    }))
  const scenes = collectScenes(dataset, metric)
  const goals = collectGoals(dataset, scenes)
  const fieldIds = new Set(sourceFields.map((field) => field.entityId))
  const qualityRules = dataset.entities
    .filter((entity) => entity.entityType === "QualityRule")
    .filter((entity) => {
      const targets = relationTargets(entity, "on")
      return targets.includes(metric.entityId) || targets.some((id) => fieldIds.has(id))
        || targets.some((id) => sourceFields.some((field) => field.tableId === id))
    })
    .map((entity) => ({
      ruleType: str(payloadOf(entity).ruleType),
      severity: str(payloadOf(entity).severity),
      description: str(payloadOf(entity).description),
    }))
  const openQuestions = dataset.entities
    .filter((entity) => entity.entityType === "OpenQuestion")
    .filter((entity) => {
      const targets = [...relationTargets(entity, "affects"), ...relationTargets(entity, "affectsAttribute")]
      return targets.includes(metric.entityId) || targets.some((id) => fieldIds.has(id))
    })
    .map((entity) => ({
      code: entityCode(entity),
      question: str(payloadOf(entity).question) ?? entityName(entity),
      blocking: payloadOf(entity).blocking === true,
    }))

  const caveats: string[] = []
  if (!str(payload.caliber)) caveats.push("E_METRIC_NO_CALIBER: 未登记口径")
  if (!str(payload.unit)) caveats.push("E_METRIC_NO_UNIT: 未登记单位")
  if (!str(payload.refresh)) caveats.push("E_METRIC_NO_REFRESH: 未登记刷新频率")
  const timeFieldId = relationTargets(metric, "timeField")[0]
  if (!timeFieldId) caveats.push("E_METRIC_NO_TIME_FIELD: 未登记时间字段")
  if (relationTargets(metric, "fromField").length === 0) caveats.push("E_METRIC_NO_SOURCE_FIELD: 未登记来源字段")
  if (computation.kind === "unknown") caveats.push("E_METRIC_NO_COMPUTATION: 无可用的计算契约")
  if (computation.kind === "unknown" && (computation.numerator || computation.denominator)) {
    caveats.push(
      "E_METRIC_LEGACY_RATIO: metric-contract v0.4 已移除 ratio 旧形态，请改写为 expr{formula, operands, joinPath, nullHandling} 后重新发布本体",
    )
  }
  if (computation.kind === "expr" && (computation.formula ?? "").includes("/") && !computation.nullHandling) {
    caveats.push("E_METRIC_EXPR_NULL_HANDLING: 公式含除法（/）但未声明 nullHandling（除零语义）")
  }
  if (computation.kind === "derived" && computation.derivedFromIds.length === 0) {
    caveats.push("E_DERIVED_NO_SOURCE: 派生指标未登记 derivedFrom")
  }
  if (deliveryObjects.length === 0) caveats.push("E_METRIC_NOT_MATERIALIZED: 未被任何交付对象物化")

  return {
    entityId: metric.entityId,
    code: entityCode(metric) ?? metric.entityId,
    name: entityName(metric),
    shortName: str(payload.shortName),
    caliber: str(payload.caliber),
    unit: str(payload.unit),
    refresh: str(payload.refresh),
    grain: str(payload.grain),
    timeField: timeFieldId ? fieldRef(dataset, timeFieldId)?.column : undefined,
    filterExpr: str(payload.filterExpr),
    sla: str(payload.sla),
    computation,
    dimensions,
    sourceFields,
    deliveryObjects,
    scenes,
    goals,
    qualityRules,
    openQuestions,
    domains: domainInfos(dataset, metric.domainCode),
    caveats,
  }
}

export type ResolveMetric = {
  metric?: MetricDetail
  candidates: Array<{ entityId: string; code?: string; name: string; domainCode?: string }>
}

/** ref 支持实体 ID / 指标编码 / 指标名称（大小写不敏感）。 */
export function resolveMetric(dataset: OntologyDataset, ref: string): ResolveMetric {
  const needle = ref.trim().toLowerCase()
  const metrics = dataset.entities.filter((entity) => entity.entityType === "Metric")
  const exact = metrics.find((entity) => {
    const code = entityCode(entity)
    return entity.entityId === ref
      || (code ? code.toLowerCase() === needle : false)
      || entityName(entity).toLowerCase() === needle
  })
  if (exact) return { metric: metricDetailByEntity(dataset, exact), candidates: [] }
  const candidates = metrics
    .filter((entity) => {
      const code = (entityCode(entity) ?? "").toLowerCase()
      return code.includes(needle) || entityName(entity).toLowerCase().includes(needle)
    })
    .map((entity) => ({ entityId: entity.entityId, code: entityCode(entity), name: entityName(entity), domainCode: entity.domainCode }))
    .slice(0, 10)
  return { candidates }
}

export function sceneSummary(dataset: OntologyDataset, domainCode?: string): Array<{
  entityId: string
  code?: string
  name: string
  domainCode?: string
  goals: Array<{ code?: string; name: string }>
}> {
  return dataset.entities
    .filter((entity) => entity.entityType === "AnalyticScene" && (!domainCode || entity.domainCode === domainCode))
    .map((entity) => ({
      entityId: entity.entityId,
      code: entityCode(entity),
      name: entityName(entity),
      domainCode: entity.domainCode,
      goals: relationTargets(entity, "supports")
        .map((id) => entityById(dataset, id))
        .filter((goal): goal is OntologyEntityVO => Boolean(goal))
        .map((goal) => ({ code: entityCode(goal), name: entityName(goal) })),
    }))
}
