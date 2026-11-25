/**
 * 本体实体 → 单主题域渲染视图。
 *
 * 这里只做「投影」：实体、关系、payload 字段到文档章节需要的结构，所有取值都来自快照；
 * 任何缺失都用 gap 显式暴露，不编造表、列、指标或口径（design §7）。
 */
import {
  asArray,
  asObject,
  bool,
  domainCodeOf,
  entityById,
  num,
  payloadOf,
  relationTargets,
  str,
  tableEntitiesOfDomain,
  type DatasetIssue,
  type DomainInfo,
  type OntologyDataset,
  type OntologyEntityVO,
} from "../../shared/lib/dataset"
import { normalizeCategory, type QuestionCategory } from "./constants"

export type FieldView = {
  id: string
  column: string
  type?: string
  nullable?: boolean
  comment?: string
  ordinal?: number
}

export type TableView = {
  id: string
  db?: string
  name: string
  display: string
  comment?: string
  kind?: string
  fields: FieldView[]
}

export type FieldRef = {
  id: string
  tableId: string
  tableName: string
  column: string
  display: string
}

export type ComputationView = {
  /** v0.4 起 computationKinds = [agg, derived, expr]；ratio 已移除（旧形态读作 unknown）。 */
  kind: "agg" | "derived" | "expr" | "unknown"
  agg?: string
  formula?: string
  joinPath?: string
  numerator?: string
  denominator?: string
  nullHandling?: string
  derivedFrom?: string[]
  operands?: Record<string, unknown>
  raw?: Record<string, unknown>
}

export type MetricView = {
  id: string
  code: string
  name: string
  shortName: string
  domainCode?: string
  caliber?: string
  unit?: string
  refresh?: string
  sourceTable?: string
  grain?: string
  timeField?: string
  sla?: string
  computation: ComputationView
  sourceFields: FieldRef[]
  dimensions: DimensionView[]
  scenes: string[]
}

export type DimensionView = {
  id: string
  code: string
  name: string
  dimType?: string
  description?: string
  resolvesTo: string[]
}

export type DeliveryObjectView = {
  id: string
  code: string
  name: string
  layer?: string
  description?: string
  metricIds: string[]
}

export type QualityRuleView = {
  id: string
  ruleType?: string
  severity?: string
  description?: string
  targetIds: string[]
  remediation: {
    action?: string
    scope?: string
    trigger?: string
    fallback?: string
    escalation?: string
    defaultValue?: string
  }
}

export type AcceptanceView = {
  id: string
  code: string
  name: string
  criterion?: string
  threshold?: string
  priority?: string
  metricIds: string[]
}

export type GoalView = {
  id: string
  code: string
  name: string
  description?: string
  users?: string[]
  scenarios?: string[]
}

export type SceneView = {
  id: string
  code: string
  name: string
  description?: string
  goalIds: string[]
  dimensionIds: string[]
}

export type QuestionView = {
  id?: string
  code?: string
  question: string
  category: QuestionCategory
  blocking: boolean
  owner?: string
  escalation?: string
  affects: string[]
  source: "ontology" | "derived"
}

export type TimeRequirementView = {
  id: string
  code?: string
  deadline?: string
  refresh?: string
  latency?: string
  description?: string
}

export type DomainGap = {
  code: string
  category: QuestionCategory
  blocking: boolean
  question: string
  affects: string[]
}

export type DomainView = {
  code: string
  name: string
  description?: string
  db?: string
  weak: boolean
  weakReasons: string[]
  dirName: string
  tables: TableView[]
  metrics: MetricView[]
  dimensions: DimensionView[]
  deliveryObjects: DeliveryObjectView[]
  goals: GoalView[]
  scenes: SceneView[]
  qualityRules: QualityRuleView[]
  acceptance: AcceptanceView[]
  questions: QuestionView[]
  timeRequirements: TimeRequirementView[]
  gaps: DomainGap[]
}

function fieldEntityMap(dataset: OntologyDataset): Map<string, { field: OntologyEntityVO; table: OntologyEntityVO }> {
  const map = new Map<string, { field: OntologyEntityVO; table: OntologyEntityVO }>()
  for (const entity of dataset.entities) {
    if (entity.entityType !== "SourceEntity") continue
    for (const fieldId of relationTargets(entity, "hasField")) {
      const field = entityById(dataset, fieldId)
      if (field) map.set(fieldId, { field, table: entity })
    }
  }
  return map
}

function tableName(entity: OntologyEntityVO): string {
  const payload = payloadOf(entity)
  return str(payload.table) ?? str(payload.physicalTable) ?? entity.shortName ?? entity.name ?? entity.entityId
}

function fieldView(entity: OntologyEntityVO): FieldView {
  const payload = payloadOf(entity)
  return {
    id: entity.entityId,
    column: str(payload.column) ?? str(payload.name) ?? entity.shortName ?? entity.name ?? entity.entityId,
    type: str(payload.type) ?? str(payload.dataType),
    nullable: bool(payload.nullable),
    comment: str(payload.comment) ?? str(payload.description),
    ordinal: num(payload.ordinal),
  }
}

function buildTables(dataset: OntologyDataset, domain: DomainInfo): TableView[] {
  const fieldMap = fieldEntityMap(dataset)
  const tables = tableEntitiesOfDomain(dataset, domain.code)
  const byTable = new Map(tables.map((table) => [table.entityId, table]))
  const ordered: OntologyEntityVO[] = []
  for (const id of domain.tableIds) {
    const table = byTable.get(id)
    if (table) {
      ordered.push(table)
      byTable.delete(id)
    }
  }
  ordered.push(...byTable.values())

  return ordered
    .map((table) => {
      const payload = payloadOf(table)
      const fields = relationTargets(table, "hasField")
        .map((id) => fieldMap.get(id)?.field)
        .filter((field): field is OntologyEntityVO => Boolean(field))
        .map(fieldView)
        .sort((a, b) => (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER) || a.column.localeCompare(b.column))
      const name = tableName(table)
      const db = str(payload.db) ?? str(payload.database)
      return {
        id: table.entityId,
        db,
        name,
        display: db ? `${db}.${name}` : name,
        comment: str(payload.comment) ?? str(payload.description),
        kind: str(payload.tableKind) ?? str(payload.kind),
        fields,
      } satisfies TableView
    })
    .sort((a, b) => a.display.localeCompare(b.display))
}

function fieldRefs(dataset: OntologyDataset, entity: OntologyEntityVO, relation: string): FieldRef[] {
  const fieldMap = fieldEntityMap(dataset)
  return relationTargets(entity, relation)
    .map((id) => {
      const hit = fieldMap.get(id)
      if (!hit) return null
      const column = str(payloadOf(hit.field).column) ?? hit.field.shortName ?? hit.field.name ?? id
      const table = tableName(hit.table)
      const db = str(payloadOf(hit.table).db)
      return {
        id,
        tableId: hit.table.entityId,
        tableName: table,
        column,
        display: db ? `${db}.${table}.${column}` : `${table}.${column}`,
      } satisfies FieldRef
    })
    .filter((item): item is FieldRef => item !== null)
}

function computationOf(entity: OntologyEntityVO): ComputationView {
  const payload = payloadOf(entity)
  const raw = asObject(payload.computation ?? payload.calculation)
  const kindRaw = str(raw.kind) ?? str(payload.agg)
  const derived = relationTargets(entity, "derivedFrom")
  if (!kindRaw && Object.keys(raw).length === 0 && derived.length === 0) {
    return { kind: "unknown", derivedFrom: derived }
  }
  // v0.4：ratio 不再是合法 kind——旧形态读作 unknown（缺口提示改写为 expr）。
  const kind: ComputationView["kind"] =
    kindRaw === "agg" || kindRaw === "derived" || kindRaw === "expr"
      ? kindRaw
      : payload.agg
        ? "agg"
        : derived.length > 0
          ? "derived"
          : "unknown"
  return {
    kind,
    agg: str(raw.fn) ?? str(payload.agg),
    formula: str(raw.formula) ?? str(payload.formula),
    joinPath: str(raw.joinPath),
    numerator: str(raw.numerator),
    denominator: str(raw.denominator),
    nullHandling: str(raw.nullHandling),
    derivedFrom: derived.length > 0 ? derived : asArray<string>(raw.derivedFrom),
    operands: asObject(raw.operands),
    raw,
  }
}

function dimensionOf(dataset: OntologyDataset, entity: OntologyEntityVO): DimensionView {
  const payload = payloadOf(entity)
  return {
    id: entity.entityId,
    code: str(payload.code) ?? entity.shortName ?? entity.entityId,
    name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
    dimType: str(payload.dimType) ?? str(payload.type),
    description: str(payload.description),
    resolvesTo: relationTargets(entity, "resolvesTo")
      .map((id) => entityById(dataset, id))
      .filter((item): item is OntologyEntityVO => Boolean(item))
      .map((item) => tableName(item)),
  }
}

function metricOf(dataset: OntologyDataset, entity: OntologyEntityVO): MetricView {
  const payload = payloadOf(entity)
  const sourceFields = fieldRefs(dataset, entity, "fromField")
  const timeFields = fieldRefs(dataset, entity, "timeField")
  const dimensions = relationTargets(entity, "hasDimension")
    .map((id) => entityById(dataset, id))
    .filter((item): item is OntologyEntityVO => Boolean(item))
    .map((item) => dimensionOf(dataset, item))
    .sort((a, b) => a.code.localeCompare(b.code))
  const code = str(payload.code) ?? entity.shortName ?? entity.entityId
  return {
    id: entity.entityId,
    code,
    name: str(payload.name) ?? entity.name ?? code,
    shortName: entity.shortName ?? str(payload.shortName) ?? str(payload.name) ?? code,
    domainCode: domainCodeOf(entity),
    caliber: str(payload.caliber) ?? str(payload.definition),
    unit: str(payload.unit),
    refresh: str(payload.refresh),
    sourceTable: str(payload.sourceTable) ?? sourceFields[0]?.tableName,
    grain: str(payload.grain) ?? str(payload.granularity),
    timeField: timeFields[0]?.display ?? str(payload.timeField),
    sla: str(payload.sla),
    computation: computationOf(entity),
    sourceFields,
    dimensions,
    scenes: relationTargets(entity, "serves"),
  }
}

function targetsDisplay(dataset: OntologyDataset, ids: string[]): string[] {
  return ids.map((id) => {
    const entity = entityById(dataset, id)
    if (!entity) return id
    return str(payloadOf(entity).name) ?? entity.name ?? entity.shortName ?? id
  })
}

function inDomain(entity: OntologyEntityVO, domain: DomainInfo, domainEntityId?: string): boolean {
  if (domainCodeOf(entity) === domain.code) return true
  if (domainEntityId && relationTargets(entity, "inDomain").includes(domainEntityId)) return true
  return false
}

function questionViews(dataset: OntologyDataset, entities: OntologyEntityVO[]): QuestionView[] {
  return entities
    .map((entity) => {
      const payload = payloadOf(entity)
      const affects = [...relationTargets(entity, "affects"), ...relationTargets(entity, "affectsAttribute")]
      return {
        id: entity.entityId,
        code: str(payload.code) ?? entity.shortName,
        question: str(payload.question) ?? str(payload.description) ?? str(payload.text) ?? "(本体未填写问题描述)",
        category: normalizeCategory(payload.category),
        blocking: bool(payload.blocking) === true,
        owner: str(payload.owner),
        escalation: str(payload.escalation),
        affects,
        source: "ontology" as const,
      }
    })
    .sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.question.localeCompare(b.question))
}

const COMPUTATION_KINDS = new Set(["agg", "derived", "expr"])

function gapsOf(view: Omit<DomainView, "gaps">): DomainGap[] {
  const gaps: DomainGap[] = []
  const push = (gap: DomainGap) => {
    if (!gaps.some((item) => item.code === gap.code && item.question === gap.question)) gaps.push(gap)
  }

  if (view.weak) {
    push({
      code: "E_WEAK_DOMAIN",
      category: "source-attribution",
      blocking: false,
      question: `主题域「${view.name}」在生成期标记为 weak：${view.weakReasons.join("；") || "未给出原因"}。需确认域归属是否成立。`,
      affects: [view.code],
    })
  }
  if (view.goals.length === 0) {
    push({
      code: "E_NO_GOAL",
      category: "scope",
      blocking: false,
      question: "本体中该主题域尚未登记业务目标（BusinessGoal），第 1 章需求背景缺少依据，需补目标与使用对象。",
      affects: [view.code],
    })
  }
  if (view.scenes.length === 0) {
    push({
      code: "E_NO_SCENE",
      category: "scope",
      blocking: false,
      question: "本体中尚未登记可分析场景（AnalyticScene），第 2 章无法给出场景清单。",
      affects: [view.code],
    })
  }
  if (view.metrics.length === 0) {
    push({
      code: "E_NO_METRIC",
      category: "caliber",
      blocking: true,
      question: "本体中该主题域没有任何指标（Metric），数据指标章节无法落地；需先定义指标口径与计算契约。",
      affects: [view.code],
    })
  }
  for (const metric of view.metrics) {
    if (!COMPUTATION_KINDS.has(metric.computation.kind)) {
      push({
        code: "E_METRIC_NO_COMPUTATION",
        category: "caliber",
        blocking: true,
        question: `指标「${metric.name}」缺少可执行的计算契约（computation），口径无法机读复算。`,
        affects: [metric.id],
      })
    }
    if (metric.sourceFields.length === 0) {
      push({
        code: "E_METRIC_NO_SOURCE_FIELD",
        category: "data-availability",
        blocking: true,
        question: `指标「${metric.name}」没有 fromField 来源列，无法定位取数位置。`,
        affects: [metric.id],
      })
    }
    if (metric.computation.kind === "expr" && (metric.computation.formula ?? "").includes("/")
        && !metric.computation.nullHandling) {
      push({
        code: "E_EXPR_DIVISION_NULL",
        category: "caliber",
        blocking: true,
        question: `表达式指标「${metric.name}」公式含除法（/），必须显式声明 nullHandling（除零语义）。`,
        affects: [metric.id],
      })
    }
    if (!metric.unit) {
      push({
        code: "E_METRIC_NO_UNIT",
        category: "caliber",
        blocking: false,
        question: `指标「${metric.name}」未声明计量单位（unit）。`,
        affects: [metric.id],
      })
    }
    if (!metric.refresh) {
      push({
        code: "E_METRIC_NO_REFRESH",
        category: "sla",
        blocking: false,
        question: `指标「${metric.name}」未声明更新频率（refresh）。`,
        affects: [metric.id],
      })
    }
  }
  if (view.deliveryObjects.length === 0) {
    push({
      code: "E_NO_DELIVERY_OBJECT",
      category: "scope",
      blocking: false,
      question: "本体中尚未登记交付对象（DeliveryObject），第 6 章输出方式为空。",
      affects: [view.code],
    })
  }
  const materialized = new Set(view.deliveryObjects.flatMap((item) => item.metricIds))
  const uncovered = view.metrics.filter((metric) => !materialized.has(metric.id))
  if (view.deliveryObjects.length > 0 && uncovered.length > 0) {
    push({
      code: "E_METRIC_NOT_MATERIALIZED",
      category: "scope",
      blocking: false,
      question: `以下指标没有物化到任何交付对象：${uncovered.map((item) => item.name).join("、")}。`,
      affects: uncovered.map((item) => item.id),
    })
  }
  if (view.timeRequirements.length === 0) {
    push({
      code: "E_NO_TIME_REQUIREMENT",
      category: "sla",
      blocking: false,
      question: "该主题域没有时效要求（TimeRequirement），第 5 章只能展示指标级 SLA，需补充域级产出时限。",
      affects: [view.code],
    })
  }
  if (view.qualityRules.length === 0) {
    push({
      code: "E_NO_QUALITY_RULE",
      category: "data-quality",
      blocking: false,
      question: "该主题域没有质量检查规则（QualityRule），第 7 章为空；质量要求需与交付物同时确认。",
      affects: [view.code],
    })
  }
  if (view.acceptance.length === 0) {
    push({
      code: "E_NO_ACCEPTANCE",
      category: "scope",
      blocking: false,
      question: "该主题域没有验收项（AcceptanceItem），第 8 章无法给出验收门槛。",
      affects: [view.code],
    })
  }
  for (const table of view.tables) {
    if (table.fields.length === 0) {
      push({
        code: "E_TABLE_NO_FIELD",
        category: "data-availability",
        blocking: false,
        question: `表 ${table.display} 没有 SourceField，字段清单无法生成。`,
        affects: [table.id],
      })
    }
    const incomplete = table.fields.filter((field) => !field.type || !field.comment)
    if (incomplete.length > 0) {
      push({
        code: "E_FIELD_INCOMPLETE",
        category: "data-quality",
        blocking: false,
        question: `表 ${table.display} 有 ${incomplete.length} 个字段缺类型或注释，需补齐元数据后重跑生成。`,
        affects: [table.id],
      })
    }
  }
  if (view.tables.length === 0) {
    push({
      code: "E_EMPTY_DOMAIN",
      category: "data-availability",
      blocking: true,
      question: "该主题域没有包含任何来源表（contains），无法产出需求文档。",
      affects: [view.code],
    })
  }

  return gaps
}

export function buildDomainView(
  dataset: OntologyDataset,
  domain: DomainInfo,
  dirName: string,
): DomainView {
  const domainEntity = dataset.entities.find(
    (entity) => entity.entityType === "SubjectDomain" && domainCodeOf(entity) === domain.code,
  )
  const entities = dataset.entities
  const metrics = entities
    .filter((entity) => entity.entityType === "Metric" && inDomain(entity, domain, domainEntity?.entityId))
    .map((entity) => metricOf(dataset, entity))
    .sort((a, b) => a.code.localeCompare(b.code))
  const metricIds = new Set(metrics.map((metric) => metric.id))

  const dimensions = entities
    .filter((entity) => entity.entityType === "Dimension" && domainCodeOf(entity) === domain.code)
    .map((entity) => dimensionOf(dataset, entity))
    .sort((a, b) => a.code.localeCompare(b.code))

  const goals = entities
    .filter((entity) => entity.entityType === "BusinessGoal" && domainCodeOf(entity) === domain.code)
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        id: entity.entityId,
        code: str(payload.code) ?? entity.shortName ?? entity.entityId,
        name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
        description: str(payload.description),
        users: asArray<unknown>(payload.users).map(String),
        scenarios: asArray<unknown>(payload.scenarios ?? payload.decisionScenarios).map(String),
      } satisfies GoalView
    })
    .sort((a, b) => a.code.localeCompare(b.code))

  const sceneEntities = entities.filter(
    (entity) => entity.entityType === "AnalyticScene" && domainCodeOf(entity) === domain.code,
  )
  const scenes = sceneEntities
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        id: entity.entityId,
        code: str(payload.code) ?? entity.shortName ?? entity.entityId,
        name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
        description: str(payload.description),
        goalIds: relationTargets(entity, "supports"),
        dimensionIds: relationTargets(entity, "usesDimension"),
      } satisfies SceneView
    })
    .sort((a, b) => a.code.localeCompare(b.code))

  const deliveryObjects = entities
    .filter((entity) => entity.entityType === "DeliveryObject" && domainCodeOf(entity) === domain.code)
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        id: entity.entityId,
        code: str(payload.code) ?? entity.shortName ?? entity.entityId,
        name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
        layer: str(payload.layer),
        description: str(payload.description),
        metricIds: relationTargets(entity, "materializes"),
      } satisfies DeliveryObjectView
    })
    .sort((a, b) => a.code.localeCompare(b.code))

  const tables = buildTables(dataset, domain)
  const tableIds = new Set(tables.map((table) => table.id))

  const qualityRules = entities
    .filter((entity) => {
      if (entity.entityType !== "QualityRule") return false
      if (domainCodeOf(entity) === domain.code) return true
      const on = relationTargets(entity, "on")
      return on.some((id) => tableIds.has(id) || metricIds.has(id))
    })
    .map((entity) => {
      const payload = payloadOf(entity)
      const remediation = asObject(payload.remediation)
      return {
        id: entity.entityId,
        ruleType: str(payload.ruleType) ?? str(payload.type) ?? str(payload.ruleName),
        severity: str(payload.severity) ?? str(payload.level),
        description: str(payload.description) ?? str(payload.rule) ?? str(payload.expression),
        targetIds: relationTargets(entity, "on"),
        remediation: {
          action: str(remediation.action),
          scope: str(remediation.scope),
          trigger: str(remediation.trigger),
          fallback: str(remediation.fallback),
          escalation: str(remediation.escalation),
          defaultValue: str(remediation.defaultValue),
        },
      } satisfies QualityRuleView
    })
    .sort((a, b) => (a.ruleType ?? "").localeCompare(b.ruleType ?? "") || a.id.localeCompare(b.id))

  const acceptance = entities
    .filter((entity) => {
      if (entity.entityType !== "AcceptanceItem") return false
      if (domainCodeOf(entity) === domain.code) return true
      return relationTargets(entity, "covers").some((id) => metricIds.has(id))
    })
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        id: entity.entityId,
        code: str(payload.code) ?? entity.shortName ?? entity.entityId,
        name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
        criterion: str(payload.criterion) ?? str(payload.description),
        threshold: str(payload.threshold) ?? str(payload.target),
        priority: str(payload.priority),
        metricIds: relationTargets(entity, "covers"),
      } satisfies AcceptanceView
    })
    .sort((a, b) => a.code.localeCompare(b.code))

  const domainQuestionIds = new Set(
    entities
      .filter(
        (entity) =>
          entity.entityType === "OpenQuestion"
          && (domainCodeOf(entity) === domain.code
            || relationTargets(entity, "affects").some((id) => tableIds.has(id) || metricIds.has(id))),
      )
      .map((entity) => entity.entityId),
  )
  const questions = questionViews(
    dataset,
    entities.filter((entity) => entity.entityId && domainQuestionIds.has(entity.entityId)),
  )

  const timeRequirementIds = new Set<string>([
    ...(domainEntity ? relationTargets(domainEntity, "hasTimeRequirement") : []),
    ...entities
      .filter((entity) => entity.entityType === "TimeRequirement" && domainCodeOf(entity) === domain.code)
      .map((entity) => entity.entityId),
  ])
  const timeRequirements = entities
    .filter((entity) => timeRequirementIds.has(entity.entityId))
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        id: entity.entityId,
        code: str(payload.code) ?? entity.shortName,
        deadline: str(payload.deadline),
        refresh: str(payload.refresh),
        latency: str(payload.latency) ?? str(payload.maxLatency),
        description: str(payload.description),
      } satisfies TimeRequirementView
    })

  const view: Omit<DomainView, "gaps"> = {
    code: domain.code,
    name: domain.name,
    description: domain.description,
    db: domain.db,
    weak: domain.weak,
    weakReasons: domain.weakReasons,
    dirName,
    tables,
    metrics,
    dimensions,
    deliveryObjects,
    goals,
    scenes,
    qualityRules,
    acceptance,
    questions,
    timeRequirements,
  }
  return { ...view, gaps: gapsOf(view) }
}

/** 域级展示名解析（质量规则/验收项的作用对象）。 */
export function displayTargets(dataset: OntologyDataset, ids: string[]): string[] {
  return targetsDisplay(dataset, ids)
}

/** req-domain 默认返回的精简实体名单（不带字段/口径明细）。 */
export type DomainSummaryEntity = { id: string; code?: string; name: string }

export type DomainSummaryView = {
  code: string
  name: string
  db?: string
  weak: boolean
  weakReasons: string[]
  dirName: string
  description?: string
  tables: Array<{ id: string; display: string; kind?: string; fields: number }>
  tablesTotal: number
  metrics: Array<{ id: string; code: string; name: string; computation: string; sourceFields: number }>
  metricsTotal: number
  dimensions: DomainSummaryEntity[]
  deliveryObjects: DomainSummaryEntity[]
  goals: DomainSummaryEntity[]
  scenes: DomainSummaryEntity[]
  qualityRules: Array<{ id: string; ruleType?: string; severity?: string; targets: number }>
  acceptance: DomainSummaryEntity[]
  questions: number
  timeRequirements: DomainSummaryEntity[]
  gaps: DomainGap[]
}

/** 精简视图里大数组的主动上限：避免精简体自身撞 8KB 收窄线后被框架把数组砍到 5 条。 */
const SUMMARY_LIST_CAP = 30

function cappedList<T>(items: T[]): { items: T[]; total: number } {
  return { items: items.slice(0, SUMMARY_LIST_CAP), total: items.length }
}

/**
 * 精简视图：实体名单 + 计数性信息 + 完整 gaps；不含字段明细、口径、关系展开。
 * 目的是把 req-domain 返回体控制在 8KB 收窄线以内（大域整份视图会被替换成截断提示）。
 */
export function summarizeDomainView(view: DomainView): DomainSummaryView {
  const tables = cappedList(
    view.tables.map((table) => ({
      id: table.id,
      display: table.display,
      kind: table.kind,
      fields: table.fields.length,
    })),
  )
  const metrics = cappedList(
    view.metrics.map((metric) => ({
      id: metric.id,
      code: metric.code,
      name: metric.name,
      computation: metric.computation.kind,
      sourceFields: metric.sourceFields.length,
    })),
  )
  return {
    code: view.code,
    name: view.name,
    db: view.db,
    weak: view.weak,
    weakReasons: view.weakReasons,
    dirName: view.dirName,
    description: view.description,
    tables: tables.items,
    tablesTotal: tables.total,
    metrics: metrics.items,
    metricsTotal: metrics.total,
    dimensions: view.dimensions.map((item) => ({ id: item.id, code: item.code, name: item.name })),
    deliveryObjects: view.deliveryObjects.map((item) => ({ id: item.id, code: item.code, name: item.name })),
    goals: view.goals.map((item) => ({ id: item.id, code: item.code, name: item.name })),
    scenes: view.scenes.map((item) => ({ id: item.id, code: item.code, name: item.name })),
    qualityRules: view.qualityRules.map((item) => ({
      id: item.id,
      ruleType: item.ruleType,
      severity: item.severity,
      targets: item.targetIds.length,
    })),
    acceptance: view.acceptance.map((item) => ({ id: item.id, code: item.code, name: item.name })),
    questions: view.questions.length,
    timeRequirements: view.timeRequirements.map((item) => ({ id: item.id, code: item.code, name: item.code ?? item.id })),
    gaps: view.gaps,
  }
}

/** 快照级缺口：不归属单域，但必须出现在每个域的待确认问题与审查报告中。 */
export function datasetGaps(dataset: OntologyDataset): DomainGap[] {
  const gaps: DomainGap[] = []
  for (const issue of dataset.issues as DatasetIssue[]) {
    if (issue.code === "E_UNVERIFIED_SCOPE" || issue.code === "E_QUARANTINED" || issue.code === "E_NOT_COVERED") {
      gaps.push({
        code: issue.code,
        category: "data-quality",
        blocking: false,
        question: `${issue.message}；受影响实体：${(issue.entityIds ?? []).slice(0, 12).join("、") || "见快照 manifest"}`,
        affects: issue.entityIds ?? [],
      })
    }
    if (issue.code === "E_MANIFEST_MISSING") {
      gaps.push({
        code: issue.code,
        category: "data-quality",
        blocking: false,
        question: "本次快照没有随附 manifest，quarantined/notCovered/未验证范围未知，文档不得宣称已全量校验。",
        affects: [dataset.snapshotId],
      })
    }
    if (issue.code === "E_DOMAIN_ENTITY_MISSING") {
      gaps.push({
        code: issue.code,
        category: "source-attribution",
        blocking: false,
        question: issue.message,
        affects: issue.entityIds ?? [],
      })
    }
  }
  return gaps
}
