/**
 * 本体模型 → 单文档渲染视图。
 *
 * 2026-11-26 模型改版后不再有 SubjectDomain/contains/inDomain 与需求侧实体
 * （BusinessGoal/AnalyticScene/Dimension/DeliveryObject/QualityRule/AcceptanceItem/
 * OpenQuestion/TimeRequirement 均未注册）。这里只做「投影」：库表/字段（含 PK/FK）、
 * 指标（口径/计算契约）、清洗规则、数据任务拓扑、G2 业务域/业务过程/术语到 9 章结构，
 * 所有取值都来自 loadModel 装载的清单；任何缺失用 gap 显式暴露，不编造。
 */
import { asObject, bool, num, str } from "../../shared/lib/dataset"
import type { OntologyModel, TableModel } from "./model-load"
import { normalizeCategory, type QuestionCategory } from "./constants"

export type FieldView = {
  id: string
  column: string
  type?: string
  nullable?: boolean
  isPrimaryKey?: boolean
  isPartition?: boolean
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
  grain?: string
  timeField?: string
  sla?: string
  additivity?: string
  sourceTable?: string
  sourceFields: string[]
  computation: ComputationView
}

export type DomainMetaView = {
  code: string
  name: string
  description?: string
}

export type ProcessView = {
  code: string
  name: string
  description?: string
  domainCodes: string[]
  producesMetrics: string[]
  termAnchors: string[]
}

export type TermView = {
  code: string
  name: string
  domainCode?: string
  ambiguous?: boolean
}

export type CleaningRuleView = {
  id: string
  payload: Record<string, unknown>
}

export type TaskView = {
  id: string
  jobId?: Record<string, unknown>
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
  modelVersion: number
  tables: TableView[]
  metrics: MetricView[]
  cleaningRules: CleaningRuleView[]
  tasks: TaskView[]
  domains: DomainMetaView[]
  processes: ProcessView[]
  terms: TermView[]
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
  grain?: string
  timeField?: string
  sla?: string
  additivity?: string
  sourceTable?: string
  sourceFields: string[]
  computation: { kind: "agg" | "derived" | "expr" | "unknown"; agg?: string; formula?: string; nullHandling?: string; operands?: Record<string, unknown> }
}): MetricView {
  return {
    id: metric.assetId,
    code: metric.code,
    name: metric.name,
    caliber: metric.caliber,
    unit: metric.unit,
    refresh: metric.refresh,
    grain: metric.grain,
    timeField: metric.timeField,
    sla: metric.sla,
    additivity: metric.additivity,
    sourceTable: metric.sourceTable,
    sourceFields: metric.sourceFields,
    computation: metric.computation,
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
      issue.code === "E_PINNED_HISTORY" ||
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
 * 检索五态/降级类 issue → 第 9 章分类。
 *
 * 这些条目必须进 §9：检索范围是文档的事实边界（AMBIGUOUS 未收敛、PARTIAL 有缺口、
 * NOT_FOUND 无资源），只写在工具返回里会被写作阶段丢掉。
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
  if (view.processes.length === 0) {
    push({
      code: "E_NO_PROCESS",
      category: "scope",
      blocking: false,
      question: "本体平台尚未登记业务过程（G2 business-processes），第 2 章场景清单只能依据用户需求拟写并标注待确认。",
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
      question: `表 ${noFieldTables[0].display} 没有字段信息，字段清单无法生成；可在平台「库表信息」手动补录（POST /tables）。`,
      affects: [noFieldTables[0].id],
    })
  } else if (noFieldTables.length > 1) {
    const sample = noFieldTables.slice(0, 8).map((table) => table.display).join("、")
    push({
      code: "E_TABLE_NO_FIELD",
      category: "data-availability",
      blocking: false,
      question: `${noFieldTables.length} 张表没有字段信息（${sample}${noFieldTables.length > 8 ? ` 等 ${noFieldTables.length} 张` : ""}），字段清单无法生成；可在平台「库表信息」手动补录（POST /tables）。`,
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
  if (view.cleaningRules.length === 0) {
    push({
      code: "E_NO_CLEANING_RULE",
      category: "data-quality",
      blocking: false,
      question: "本体清单中没有清洗规则（CleaningRule），第 7 章质量要求需按用户需求拟写，推送后由后端生成清洗提案。",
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
  const processes: ProcessView[] = model.processes.map((process) => ({
    code: str(process.processCode) ?? str(process.id) ?? "",
    name: str(process.name) ?? str(process.processCode) ?? "",
    description: str(process.description),
    domainCodes: Array.isArray(process.domainCodes) ? process.domainCodes : [],
    producesMetrics: Array.isArray(process.producesMetrics) ? process.producesMetrics : [],
    termAnchors: Array.isArray(process.termAnchors) ? process.termAnchors : [],
  }))
  const terms: TermView[] = model.terms.map((term) => ({
    code: str(term.termCode) ?? String(term.id ?? ""),
    name: str(term.canonicalName) ?? str(term.termCode) ?? "",
    domainCode: str(term.domainCode),
    ambiguous: bool(term.ambiguityFlag),
  }))
  const cleaningRules: CleaningRuleView[] = model.cleaningRules.map((rule) => ({
    id: rule.assetId,
    payload: asObject(rule.payload) as Record<string, unknown>,
  }))
  const tasks: TaskView[] = model.tasks.map((task) => ({
    id: task.assetId,
    jobId: task.jobId as Record<string, unknown> | undefined,
    reads: task.reads,
    writes: task.writes,
    dependsOn: task.dependsOn,
  }))
  const questions: QuestionView[] = model.issues
    .filter((issue) => issue.severity === "blocking")
    .map((issue) => ({
      code: issue.code,
      question: issue.message,
      category: normalizeCategory("other"),
      blocking: true,
      affects: issue.assetIds ?? [],
      source: "ontology" as const,
    }))

  const base: Omit<DocView, "gaps"> = {
    dirName,
    modelVersion: model.modelVersion,
    tables,
    metrics,
    cleaningRules,
    tasks,
    domains,
    processes,
    terms,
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
 * 目的是把 req-context 返回体控制在 8KB 收窄线以内（大清单整份视图会被替换成截断提示）。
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
  const processes = cappedList(
    view.processes.map((process) => ({
      code: process.code,
      name: process.name,
      domainCodes: process.domainCodes,
      producesMetrics: process.producesMetrics.length,
    })),
  )
  return {
    dirName: view.dirName,
    modelVersion: view.modelVersion,
    domains: view.domains,
    processes: processes.items,
    processesTotal: processes.total,
    terms: view.terms.slice(0, SUMMARY_LIST_CAP),
    tables: tables.items,
    tablesTotal: tables.total,
    metrics: metrics.items,
    metricsTotal: metrics.total,
    cleaningRules: view.cleaningRules.map((rule) => rule.id),
    tasks: view.tasks.map((task) => task.id),
    questions: view.questions.length,
    gaps: view.gaps,
  }
}
