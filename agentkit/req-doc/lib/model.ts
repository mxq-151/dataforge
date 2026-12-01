/**
 * 本体模型 → 单文档渲染视图（对齐本体词表 v1.22）。
 *
 * 词表 v1.22 的 24 个具体实体类都会参与文档：库表/字段（含 PK/FK/分层/业务域归属）、
 * 指标（口径/计算契约/可切分维度）、维度、业务目标、可分析场景、业务实体/业务关系、
 * 血缘边、清洗规则/版本、质量规则、交付对象、验收项、待确认问题、数据任务拓扑，以及
 * G2 业务域/术语。这里只做「投影」：所有取值都来自 loadModel 装载的清单；任何缺失用
 * gap 显式暴露，不编造。发布版号是 run 内部事实，视图层不持有，也不得渲染进文档。
 */
import { asObject, bool, num, str } from "../../shared/lib/dataset"
import type { ForeignKeyModel, NarrativeAssetModel, OntologyModel, TableModel } from "./assets-load"
import { normalizeCategory, type QuestionCategory } from "./constants"

export type FieldView = {
  id: string
  column: string
  type?: string
  nullable?: boolean
  isPrimaryKey?: boolean
  isPartition?: boolean
  sensitivityLevel?: string
  comment?: string
  ordinal?: number
  referencedTable?: string
  referencedColumn?: string
}

export type TableView = {
  id: string
  db?: string
  name: string
  display: string
  comment?: string
  kind?: string
  layerCode?: string
  sensitivityLevel?: string
  uniquenessEvidence?: string
  businessDomains: string[]
  foreignKeys: ForeignKeyModel[]
  fields: FieldView[]
}

export type ComputationView = {
  kind: "agg" | "derived" | "expr" | "unknown"
  agg?: string
  formula?: string
  nullHandling?: string
  operands?: Record<string, unknown>
}

export type MetricView = {
  id: string
  code: string
  name: string
  caliber?: string
  unit?: string
  refresh?: string
  indicatorKind?: string
  grain?: string
  timeField?: string
  additivity?: string
  direction?: string
  sourceTable?: string
  sourceFields: string[]
  dimensionIds: string[]
  computation: ComputationView
}

export type GoalView = {
  id: string
  code: string
  name: string
  description?: string
}

export type SceneView = {
  id: string
  name: string
  description?: string
  goalIds: string[]
  dimensionIds: string[]
}

export type DimensionView = {
  id: string
  code: string
  name: string
  dimType?: string
  levels: string[]
}

export type QualityRuleView = {
  id: string
  ruleType?: string
  remediation?: string
  targets: string[]
}

export type AcceptanceItemView = {
  id: string
  criterion: string
  target?: string
  priority?: string
  verification?: string
  owner?: string
  metricIds: string[]
  /** 被验收的交付对象（relations.accepts，v1.22 新增锚点）。 */
  deliveryObjects: string[]
}

export type DeliveryObjectView = {
  id: string
  name: string
  layerCode?: string
  metricIds: string[]
  /** 承载物理表（relations.deliveredTable，v1.22 新增 L3→L0 锚点）。 */
  deliveredTables: string[]
}

export type DomainMetaView = {
  code: string
  name: string
  description?: string
}

/** 业务实体（v1.22 L1）：身份独立于物理表，经 representedBy 锚定承载表。 */
export type BusinessEntityView = {
  id: string
  code: string
  name: string
  description?: string
  entityKind?: string
  domainCodes: string[]
  representedTables: string[]
  attributeCount: number
}

/** 业务关系（v1.22 L1）：fromEntity / toEntity 连接两个业务实体。 */
export type BusinessRelationView = {
  id: string
  code: string
  name: string
  description?: string
  cardinality?: string
  fromEntity?: string
  toEntity?: string
  domainCodes: string[]
  confidence?: string
}

/** 表级血缘边（v1.22 L3）：upstreamTable → downstreamTable，producedBy 指向任务。 */
export type LineageEdgeView = {
  id: string
  code: string
  upstreamTable?: string
  downstreamTable?: string
  lineageType?: string
  lineageSource?: string
  lineageConfidence?: string
  producedBy?: string
}

export type TermView = {
  code: string
  name: string
  domainCode?: string
  ambiguous?: boolean
}

export type CleaningRuleView = {
  id: string
  entityType?: string
  ruleCode?: string
  action?: string
  phase?: string
  target?: string
  sourceTable?: string
  rulesetCode?: string
  cleaningVersion?: string
  scope?: string
  outputTable?: string
  materialization?: string
  targetsFieldIds: string[]
  payload: Record<string, unknown>
}

export type TaskView = {
  id: string
  jobId?: Record<string, unknown>
  taskType?: string
  description?: string
  reads: string[]
  writes: string[]
  dependsOn: string[]
}

export type QuestionView = {
  id?: string
  code?: string
  question: string
  category: QuestionCategory
  blocking: boolean
  affects: string[]
  /** OpenQuestion payload.status：open/answered/deferred。 */
  status?: string
  impact?: string
  source: "ontology" | "derived"
}

export type DocGap = {
  code: string
  category: QuestionCategory
  blocking: boolean
  question: string
  affects: string[]
}

export type DocView = {
  dirName: string
  tables: TableView[]
  metrics: MetricView[]
  cleaningRules: CleaningRuleView[]
  tasks: TaskView[]
  domains: DomainMetaView[]
  terms: TermView[]
  goals: GoalView[]
  scenes: SceneView[]
  businessEntities: BusinessEntityView[]
  businessRelations: BusinessRelationView[]
  lineageEdges: LineageEdgeView[]
  dimensions: DimensionView[]
  qualityRules: QualityRuleView[]
  acceptanceItems: AcceptanceItemView[]
  deliveryObjects: DeliveryObjectView[]
  questions: QuestionView[]
  gaps: DocGap[]
}

export function tableViewOf(table: TableModel): TableView {
  return {
    id: table.assetId,
    db: table.db,
    name: table.name,
    display: table.display,
    comment: table.comment,
    kind: table.kind,
    layerCode: table.layerCode,
    sensitivityLevel: table.sensitivityLevel,
    uniquenessEvidence: table.uniquenessEvidence,
    businessDomains: [...table.businessDomains],
    foreignKeys: table.foreignKeys.map((fk) => ({ ...fk })),
    fields: table.fields
      .map((field) => ({ ...field }))
      .sort(
        (a, b) =>
          (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER) ||
          a.column.localeCompare(b.column),
      ),
  }
}

export function metricViewOf(metric: {
  assetId: string
  code: string
  name: string
  caliber?: string
  unit?: string
  refresh?: string
  indicatorKind?: string
  grain?: string
  timeField?: string
  additivity?: string
  direction?: string
  sourceTable?: string
  sourceFields: string[]
  dimensionIds?: string[]
  computation: { kind: "agg" | "derived" | "expr" | "unknown"; agg?: string; formula?: string; nullHandling?: string; operands?: Record<string, unknown> }
}): MetricView {
  return {
    id: metric.assetId,
    code: metric.code,
    name: metric.name,
    caliber: metric.caliber,
    unit: metric.unit,
    refresh: metric.refresh,
    indicatorKind: metric.indicatorKind,
    grain: metric.grain,
    timeField: metric.timeField,
    additivity: metric.additivity,
    direction: metric.direction,
    sourceTable: metric.sourceTable,
    sourceFields: metric.sourceFields,
    dimensionIds: metric.dimensionIds ?? [],
    computation: metric.computation,
  }
}

/** 资产 id 末段：用于关系引用（goal/scene/dimension id）在表格里显示为可读码。 */
function refCode(assetId: string): string {
  const body = assetId.includes(":") ? assetId.slice(assetId.indexOf(":") + 1) : assetId
  const segments = body.split("/").filter(Boolean)
  return segments[segments.length - 1] ?? assetId
}

function relationValuesOf(asset: NarrativeAssetModel, key: string): string[] {
  const value = asset.relations[key]
  return Array.isArray(value) ? value : []
}

/** payload 数组字段 → 去空字符串列表。 */
function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : []
}

/** 业务域引用 bdomain:{code} → code。 */
function stripDomainRef(value: string): string {
  return value.startsWith("bdomain:") ? value.slice("bdomain:".length) : value
}

function goalViewOf(asset: NarrativeAssetModel): GoalView {
  const payload = asset.payload
  const code = str(payload.code) ?? refCode(asset.assetId)
  return {
    id: asset.assetId,
    code,
    name: str(payload.name) ?? code,
    description: str(payload.description) ?? str(payload.definition),
  }
}

function sceneViewOf(asset: NarrativeAssetModel): SceneView {
  return {
    id: asset.assetId,
    name: str(asset.payload.name) ?? refCode(asset.assetId),
    description: str(asset.payload.description),
    goalIds: relationValuesOf(asset, "supports").map(refCode),
    dimensionIds: relationValuesOf(asset, "usesDimension").map(refCode),
  }
}

function dimensionViewOf(asset: NarrativeAssetModel): DimensionView {
  const code = str(asset.payload.code) ?? refCode(asset.assetId)
  return {
    id: asset.assetId,
    code,
    name: str(asset.payload.name) ?? code,
    dimType: str(asset.payload.dimType),
    levels: relationValuesOf(asset, "hasLevel").map(refCode),
  }
}

function qualityRuleViewOf(asset: NarrativeAssetModel): QualityRuleView {
  return {
    id: asset.assetId,
    ruleType: str(asset.payload.ruleType),
    remediation: str(asset.payload.remediation),
    targets: relationValuesOf(asset, "on").map(refCode),
  }
}

function acceptanceItemViewOf(
  asset: NarrativeAssetModel,
  deliveryNameById: Map<string, string>,
): AcceptanceItemView {
  return {
    id: asset.assetId,
    criterion: str(asset.payload.criterion) ?? refCode(asset.assetId),
    target: str(asset.payload.target),
    priority: str(asset.payload.priority),
    verification: str(asset.payload.verification),
    owner: str(asset.payload.owner),
    metricIds: relationValuesOf(asset, "covers").map(refCode),
    deliveryObjects: relationValuesOf(asset, "accepts").map(
      (id) => deliveryNameById.get(id) ?? refCode(id),
    ),
  }
}

function deliveryObjectViewOf(
  asset: NarrativeAssetModel,
  tableDisplayById: Map<string, string>,
): DeliveryObjectView {
  return {
    id: asset.assetId,
    name: str(asset.payload.name) ?? refCode(asset.assetId),
    layerCode: str(asset.payload.layerCode),
    metricIds: relationValuesOf(asset, "materializes").map(refCode),
    deliveredTables: relationValuesOf(asset, "deliveredTable").map(
      (id) => tableDisplayById.get(id) ?? refCode(id),
    ),
  }
}

function businessEntityViewOf(
  asset: NarrativeAssetModel,
  tableDisplayById: Map<string, string>,
): BusinessEntityView {
  const payload = asset.payload
  const code = str(payload.entityCode) ?? refCode(asset.assetId)
  const domainValues = [
    ...strList(payload.domainCodes),
    ...relationValuesOf(asset, "inBusinessDomain").map(stripDomainRef),
  ]
  const attributes = Array.isArray(payload.attributes) ? payload.attributes : []
  return {
    id: asset.assetId,
    code,
    name: str(payload.name) ?? code,
    description: str(payload.description),
    entityKind: str(payload.entityKind),
    domainCodes: [...new Set(domainValues.filter(Boolean))],
    representedTables: relationValuesOf(asset, "representedBy").map(
      (id) => tableDisplayById.get(id) ?? refCode(id),
    ),
    attributeCount: attributes.length,
  }
}

function businessRelationViewOf(
  asset: NarrativeAssetModel,
  entityLabelById: Map<string, string>,
): BusinessRelationView {
  const payload = asset.payload
  const code = str(payload.relationCode) ?? refCode(asset.assetId)
  const domainValues = [
    ...strList(payload.domainCodes),
    ...relationValuesOf(asset, "inBusinessDomain").map(stripDomainRef),
  ]
  const from = relationValuesOf(asset, "fromEntity")[0]
  const to = relationValuesOf(asset, "toEntity")[0]
  return {
    id: asset.assetId,
    code,
    name: str(payload.name) ?? code,
    description: str(payload.description),
    cardinality: str(payload.cardinality),
    fromEntity: from ? (entityLabelById.get(from) ?? refCode(from)) : undefined,
    toEntity: to ? (entityLabelById.get(to) ?? refCode(to)) : undefined,
    domainCodes: [...new Set(domainValues.filter(Boolean))],
    confidence: str(payload.confidence),
  }
}

function lineageEdgeViewOf(
  asset: NarrativeAssetModel,
  tableDisplayById: Map<string, string>,
  taskLabelById: Map<string, string>,
): LineageEdgeView {
  const payload = asset.payload
  const code = str(payload.lineageCode) ?? refCode(asset.assetId)
  const upstream = relationValuesOf(asset, "upstreamTable")[0]
  const downstream = relationValuesOf(asset, "downstreamTable")[0]
  const task = relationValuesOf(asset, "producedBy")[0]
  return {
    id: asset.assetId,
    code,
    upstreamTable: upstream ? (tableDisplayById.get(upstream) ?? refCode(upstream)) : undefined,
    downstreamTable: downstream ? (tableDisplayById.get(downstream) ?? refCode(downstream)) : undefined,
    lineageType: str(payload.lineageType),
    lineageSource: str(payload.lineageSource),
    lineageConfidence: str(payload.lineageConfidence),
    producedBy: task ? (taskLabelById.get(task) ?? refCode(task)) : undefined,
  }
}

const COMPUTATION_KINDS = new Set(["agg", "derived", "expr"])

/** 模型级缺口：装载 issues 里影响文档可信度的部分（第 9 章与审查报告共用）。 */
export function modelGaps(model: OntologyModel): DocGap[] {
  const gaps: DocGap[] = []
  for (const issue of model.issues) {
    if (
      issue.code === "E_TABLES_TRUNCATED" ||
      issue.code === "E_METRICS_TRUNCATED" ||
      issue.code === "E_NARRATIVE_TRUNCATED" ||
      issue.code === "E_NARRATIVE_DETAILS_PARTIAL" ||
      issue.code === "E_METRIC_DETAILS_PARTIAL"
    ) {
      gaps.push({
        code: issue.code,
        category: "data-availability",
        blocking: false,
        question: issue.message,
        affects: issue.assetIds ?? [],
      })
    }
    if (issue.code === "E_MODEL_EMPTY_SCOPE") {
      gaps.push({
        code: issue.code,
        category: "data-availability",
        blocking: true,
        question: issue.message,
        affects: [],
      })
    }
    const retrievalGap = RETRIEVAL_GAP_CATEGORIES[issue.code]
    if (retrievalGap) {
      gaps.push({
        code: issue.code,
        category: retrievalGap.category,
        blocking: retrievalGap.blocking,
        question: issue.message,
        affects: issue.assetIds ?? [],
      })
    }
  }
  return gaps
}

/**
 * 检索命中/降级类 issue → 第 9 章分类。
 *
 * 这些条目必须进 §9：检索范围是文档的事实边界（NOT_FOUND 无资源、relaxed 降级、
 * 截断），只写在工具返回里会被写作阶段丢掉。
 */
const RETRIEVAL_GAP_CATEGORIES: Record<string, { category: QuestionCategory; blocking: boolean }> = {
  E_RETRIEVAL_NOT_FOUND: { category: "data-availability", blocking: true },
  E_RETRIEVAL_NO_TERMS: { category: "scope", blocking: true },
  E_RETRIEVAL_UNAVAILABLE: { category: "data-availability", blocking: false },
  E_RETRIEVAL_AMBIGUOUS: { category: "scope", blocking: false },
  E_RETRIEVAL_PARTIAL: { category: "data-availability", blocking: false },
  E_RETRIEVAL_UNMAPPED: { category: "scope", blocking: false },
  E_RETRIEVAL_RELAXED: { category: "scope", blocking: false },
  E_RETRIEVAL_INDEX_STALE: { category: "data-availability", blocking: false },
  E_RETRIEVAL_TRUNCATED: { category: "data-availability", blocking: false },
  E_RETRIEVAL_VERSION_UNSUPPORTED: { category: "data-availability", blocking: false },
  E_RETRIEVAL_SCOPE_IGNORED: { category: "scope", blocking: false },
  E_TABLE_DETAILS_TRUNCATED: { category: "data-availability", blocking: false },
  E_TABLE_EXPANSION_TRUNCATED: { category: "data-availability", blocking: false },
  E_CLEANING_DETAILS_PARTIAL: { category: "data-quality", blocking: false },
  E_ASSET_TYPE_UNEXPECTED: { category: "data-availability", blocking: false },
}

function gapsOf(view: Omit<DocView, "gaps">): DocGap[] {
  const gaps: DocGap[] = []
  const push = (gap: DocGap) => {
    if (!gaps.some((item) => item.code === gap.code && item.question === gap.question)) gaps.push(gap)
  }

  if (view.domains.length === 0) {
    push({
      code: "E_NO_BUSINESS_DOMAIN",
      category: "source-attribution",
      blocking: false,
      question: "本体平台尚未登记业务域（G2 business-domains），第 1 章需求背景缺业务归属依据，需在对话中确认归属。",
      affects: [],
    })
  }
  if (view.businessEntities.length === 0 && view.scenes.length === 0) {
    push({
      code: "E_NO_BUSINESS_MODEL",
      category: "scope",
      blocking: false,
      question:
        "本体平台尚未登记业务实体（BusinessEntity）/业务关系（BusinessRelation）与可分析场景（AnalyticScene），第 2 章场景清单只能依据用户需求拟写并标注待确认。",
      affects: [],
    })
  }
  if (view.deliveryObjects.length === 0) {
    push({
      code: "E_NO_DELIVERY_OBJECT",
      category: "scope",
      blocking: false,
      question: "本体清单中没有交付对象（DeliveryObject），第 6 章输出方式需按用户需求补写并标注待确认。",
      affects: [],
    })
  }
  if (view.acceptanceItems.length === 0) {
    push({
      code: "E_NO_ACCEPTANCE_ITEM",
      category: "scope",
      blocking: false,
      question: "本体清单中没有验收项（AcceptanceItem），第 8 章验收标准需按用户需求补写并标注待确认。",
      affects: [],
    })
  }
  if (view.metrics.length === 0) {
    push({
      code: "E_NO_METRIC",
      category: "caliber",
      blocking: true,
      question: "本体清单中没有任何已发布指标（Metric），数据指标章节无法落地；推送后由后端按需求文档生成指标定义提案。",
      affects: [],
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
        question: `指标「${metric.name}」没有来源列（payload.fields），无法定位取数位置。`,
        affects: [metric.id],
      })
    }
    if (metric.computation.kind === "expr" && (metric.computation.formula ?? "").includes("/") && !metric.computation.nullHandling) {
      push({
        code: "E_EXPR_DIVISION_NULL",
        category: "caliber",
        blocking: true,
        question: `表达式指标「${metric.name}」公式含除法（/），必须显式声明空值处理（除零语义）。`,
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
    const sourceTable = metric.sourceTable
    if (sourceTable && !view.tables.some((table) => table.name === sourceTable || table.display === sourceTable)) {
      push({
        code: "E_METRIC_SOURCE_TABLE_UNKNOWN",
        category: "data-availability",
        blocking: false,
        question: `指标「${metric.name}」的 sourceTable=${sourceTable} 不在本次装载的表清单中（可能被过滤或尚未补录）。`,
        affects: [metric.id],
      })
    }
  }
  // 逐表派生 gap 按 code 聚合（2026-11-27）：24 张无字段表逐条罗列曾占据第 9 章
  // 约 5% 篇幅且全是重复句式，run.json/review.json/第 9 章渲染都以 gaps 为单一
  // 数据源，聚合在此处一次生效三处。
  const noFieldTables = view.tables.filter((table) => table.fields.length === 0)
  if (noFieldTables.length === 1) {
    push({
      code: "E_TABLE_NO_FIELD",
      category: "data-availability",
      blocking: false,
      question: `表 ${noFieldTables[0].display} 没有字段信息，字段清单无法生成；需先在平台补齐该表的字段资产。`,
      affects: [noFieldTables[0].id],
    })
  } else if (noFieldTables.length > 1) {
    const sample = noFieldTables.slice(0, 8).map((table) => table.display).join("、")
    push({
      code: "E_TABLE_NO_FIELD",
      category: "data-availability",
      blocking: false,
      question: `${noFieldTables.length} 张表没有字段信息（${sample}${noFieldTables.length > 8 ? ` 等 ${noFieldTables.length} 张` : ""}），字段清单无法生成；需先在平台补齐这些表的字段资产。`,
      affects: noFieldTables.map((table) => table.id),
    })
  }
  const incompleteByTable = view.tables
    .map((table) => ({ table, count: table.fields.filter((field) => !field.type || !field.comment).length }))
    .filter((item) => item.count > 0)
  if (incompleteByTable.length === 1) {
    push({
      code: "E_FIELD_INCOMPLETE",
      category: "data-quality",
      blocking: false,
      question: `表 ${incompleteByTable[0].table.display} 有 ${incompleteByTable[0].count} 个字段缺类型或注释，需补齐元数据后重跑。`,
      affects: [incompleteByTable[0].table.id],
    })
  } else if (incompleteByTable.length > 1) {
    const total = incompleteByTable.reduce((sum, item) => sum + item.count, 0)
    const sample = incompleteByTable.slice(0, 8).map((item) => item.table.display).join("、")
    push({
      code: "E_FIELD_INCOMPLETE",
      category: "data-quality",
      blocking: false,
      question: `${incompleteByTable.length} 张表共 ${total} 个字段缺类型或注释（${sample}${incompleteByTable.length > 8 ? ` 等 ${incompleteByTable.length} 张` : ""}），需补齐元数据后重跑。`,
      affects: incompleteByTable.map((item) => item.table.id),
    })
  }
  if (view.tables.length === 0) {
    push({
      code: "E_NO_TABLE",
      category: "data-availability",
      blocking: true,
      question: "本次装载没有库表（SourceEntity），数据范围章节无法产出；请调整过滤条件或先补录库表。",
      affects: [],
    })
  }
  const hasCleaningFacts = view.cleaningRules.some(
    (rule) => !rule.entityType || rule.entityType === "CleaningRule" || rule.entityType === "CleaningVersion",
  )
  if (!hasCleaningFacts && view.qualityRules.length === 0) {
    push({
      code: "E_NO_CLEANING_RULE",
      category: "data-quality",
      blocking: false,
      question:
        "本体清单中没有清洗规则（CleaningRule/CleaningVersion）与质量规则（QualityRule），第 7 章质量要求需按用户需求拟写，推送后由后端生成清洗/质检提案。",
      affects: [],
    })
  }
  return gaps
}

/** 单文档视图：一次 run 一份文档，dirName 由业务名派生。 */
export function buildDocView(model: OntologyModel, dirName: string): DocView {
  const tables = model.tables.map(tableViewOf)
  const metrics = model.metrics.map(metricViewOf)
  const domains: DomainMetaView[] = model.domains.map((domain) => ({
    code: str(domain.domainCode) ?? str(domain.id) ?? "",
    name: str(domain.name) ?? str(domain.domainCode) ?? "",
    description: str(domain.description),
  }))
  const terms: TermView[] = model.terms.map((term) => ({
    code: str(term.termCode) ?? String(term.id ?? ""),
    name: str(term.canonicalName) ?? str(term.termCode) ?? "",
    domainCode: str(term.domainCode),
    ambiguous: bool(term.ambiguityFlag),
  }))
  const cleaningRules: CleaningRuleView[] = model.cleaningRules.map((rule) => ({
    id: rule.assetId,
    entityType: rule.entityType,
    ruleCode: rule.ruleCode,
    action: rule.action,
    phase: rule.phase,
    target: rule.target,
    sourceTable: rule.sourceTable,
    rulesetCode: rule.rulesetCode,
    cleaningVersion: rule.cleaningVersion,
    scope: rule.scope,
    outputTable: rule.outputTable,
    materialization: rule.materialization,
    targetsFieldIds: rule.targetsFieldIds,
    payload: asObject(rule.payload) as Record<string, unknown>,
  }))
  const tasks: TaskView[] = model.tasks.map((task) => ({
    id: task.assetId,
    jobId: task.jobId as Record<string, unknown> | undefined,
    taskType: task.taskType,
    description: task.description,
    reads: task.reads,
    writes: task.writes,
    dependsOn: task.dependsOn,
  }))
  const goals = model.businessGoals.items.map(goalViewOf)
  const scenes = model.analyticScenes.items.map(sceneViewOf)
  const dimensions = model.dimensions.items.map(dimensionViewOf)
  const qualityRules = model.qualityRules.items.map(qualityRuleViewOf)

  // v1.22 L1/L3 跨实体名称解析：实体承载表 → 表展示名；业务关系端点 → 实体名；
  // 验收对象 → 交付对象名；血缘产出任务 → job 名。
  const tableDisplayById = new Map(tables.map((table) => [table.id, table.display]))
  const entityLabelById = new Map<string, string>(
    model.businessEntities.items.map((asset) => [
      asset.assetId,
      str(asset.payload.name) ?? str(asset.payload.entityCode) ?? refCode(asset.assetId),
    ]),
  )
  const deliveryNameById = new Map<string, string>(
    model.deliveryObjects.items.map((asset) => [
      asset.assetId,
      str(asset.payload.name) ?? refCode(asset.assetId),
    ]),
  )
  const taskLabelById = new Map<string, string>(
    model.tasks.map((task) => [
      task.assetId,
      task.jobId && (task.jobId.namespace || task.jobId.jobName)
        ? `${task.jobId.namespace ?? ""}/${task.jobId.jobName ?? ""}`
        : refCode(task.assetId),
    ]),
  )

  const acceptanceItems = model.acceptanceItems.items.map((asset) =>
    acceptanceItemViewOf(asset, deliveryNameById),
  )
  const deliveryObjects = model.deliveryObjects.items.map((asset) =>
    deliveryObjectViewOf(asset, tableDisplayById),
  )
  const businessEntities = model.businessEntities.items.map((asset) =>
    businessEntityViewOf(asset, tableDisplayById),
  )
  const businessRelations = model.businessRelations.items.map((asset) =>
    businessRelationViewOf(asset, entityLabelById),
  )
  const lineageEdges = model.lineageEdges.items.map((asset) =>
    lineageEdgeViewOf(asset, tableDisplayById, taskLabelById),
  )

  // 本体里已登记的待确认问题（OpenQuestion）优先展示；装载阻断项作为补充问题。
  const ontologyQuestions: QuestionView[] = model.openQuestions.items.map((asset) => ({
    id: asset.assetId,
    code: str(asset.payload.code) ?? refCode(asset.assetId),
    question: str(asset.payload.question) ?? str(asset.payload.name) ?? refCode(asset.assetId),
    category: normalizeCategory(asset.payload.category),
    blocking: asset.payload.blocking === true,
    affects: relationValuesOf(asset, "affects").map(refCode),
    status: str(asset.payload.status),
    impact: str(asset.payload.impact),
    source: "ontology" as const,
  }))
  const blockingQuestions: QuestionView[] = model.issues
    .filter((issue) => issue.severity === "blocking")
    .map((issue) => ({
      code: issue.code,
      question: issue.message,
      category: normalizeCategory("other"),
      blocking: true,
      affects: issue.assetIds ?? [],
      source: "ontology" as const,
    }))
  const questions = [...ontologyQuestions, ...blockingQuestions]

  const base: Omit<DocView, "gaps"> = {
    dirName,
    tables,
    metrics,
    cleaningRules,
    tasks,
    domains,
    terms,
    goals,
    scenes,
    businessEntities,
    businessRelations,
    lineageEdges,
    dimensions,
    qualityRules,
    acceptanceItems,
    deliveryObjects,
    questions,
  }
  return { ...base, gaps: [...gapsOf(base), ...modelGaps(model)] }
}

/** 兼容旧导出名：审查/渲染层用到的展示名解析（新模型只剩表名/指标名可解析）。 */
export function displayTargets(model: OntologyModel, ids: string[]): string[] {
  const byId = new Map<string, string>()
  for (const table of model.tables) byId.set(table.assetId, table.display)
  for (const metric of model.metrics) byId.set(metric.assetId, metric.name)
  return ids.map((id) => byId.get(id) ?? id)
}

/** 旧测试/工具兼容：字段序号读取。 */
export function fieldOrdinal(value: unknown): number | undefined {
  return num(value)
}

/** 精简视图里大数组的主动上限：避免精简体自身撞 8KB 收窄线后被框架把数组砍到 5 条。 */
const SUMMARY_LIST_CAP = 30

function cappedList<T>(items: T[]): { items: T[]; total: number } {
  return { items: items.slice(0, SUMMARY_LIST_CAP), total: items.length }
}

/**
 * 精简视图：名单 + 计数性信息 + 完整 gaps；不含字段明细、口径、任务拓扑。
 * 目的是把 onto-context 返回体控制在 8KB 收窄线以内（大清单整份视图会被替换成截断提示）。
 */
export function summarizeDocView(view: DocView): Record<string, unknown> {
  const tables = cappedList(
    view.tables.map((table) => ({
      id: table.id,
      display: table.display,
      kind: table.kind,
      db: table.db,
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
  const businessEntities = cappedList(
    view.businessEntities.map((entity) => ({
      id: entity.id,
      code: entity.code,
      name: entity.name,
      entityKind: entity.entityKind,
      domainCodes: entity.domainCodes,
    })),
  )
  const businessRelations = cappedList(
    view.businessRelations.map((relation) => ({
      id: relation.id,
      code: relation.code,
      name: relation.name,
      cardinality: relation.cardinality,
      fromEntity: relation.fromEntity,
      toEntity: relation.toEntity,
    })),
  )
  return {
    dirName: view.dirName,
    domains: view.domains,
    businessEntities: businessEntities.items,
    businessEntitiesTotal: businessEntities.total,
    businessRelations: businessRelations.items,
    businessRelationsTotal: businessRelations.total,
    lineageEdges: view.lineageEdges.map((edge) => edge.id),
    terms: view.terms.slice(0, SUMMARY_LIST_CAP),
    tables: tables.items,
    tablesTotal: tables.total,
    metrics: metrics.items,
    metricsTotal: metrics.total,
    cleaningRules: view.cleaningRules.map((rule) => rule.id),
    tasks: view.tasks.map((task) => task.id),
    goals: view.goals.map((goal) => ({ id: goal.id, code: goal.code, name: goal.name })),
    scenes: view.scenes.map((scene) => ({ id: scene.id, name: scene.name })),
    dimensions: view.dimensions.map((dimension) => ({ id: dimension.id, name: dimension.name, dimType: dimension.dimType })),
    qualityRules: view.qualityRules.map((rule) => ({ id: rule.id, ruleType: rule.ruleType })),
    acceptanceItems: view.acceptanceItems.map((item) => ({ id: item.id, criterion: item.criterion, priority: item.priority })),
    deliveryObjects: view.deliveryObjects.map((item) => ({ id: item.id, name: item.name, layerCode: item.layerCode })),
    questions: view.questions.length,
    gaps: view.gaps,
  }
}
