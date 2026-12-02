/**
 * 问数套件的领域类型（确定性代码与工具共享）。
 *
 * 关键纪律：QueryPlan 的字段解析结果（columnRefs）由 qa-plan 钉死，
 * qa-sql 只按它拼模板，不允许 LLM 直接写表名/列名/整段 SQL。
 */
import type {
  QueryResultVO,
  QueryTargetsVO,
  QueryValidationVO,
  SemanticContextVO,
  SemanticEntityVO,
  SemanticMetricVO,
  SemanticRelationVO,
} from "../../shared/lib/ontology"
import type { QaBudget } from "./budget"

export type QaStage = "S0" | "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7" | "S8" | "S9"

/** 推理结论（每条必须带 rule + basis，basis 为空只留证据、不进答案）。 */
export type SemanticFact = {
  subject: string
  predicate: string
  object: string
  subjectType?: string | null
  objectType?: string | null
  confidence: number
  origin: string
  rule: string
  basis: string[]
  explanation: string
}

export type QaFilterValue = string | number | boolean | Array<string | number | boolean>

export type QaFilter = {
  field: string
  op: string
  value: QaFilterValue
  /** value-resolution / user-literal */
  valueBasis: string
}

export type QaTimeRange = {
  field: string
  from: string
  to: string
}

export type QaJoin = {
  relationCode?: string
  fromTable: string
  toTable: string
  on: Array<[string, string]>
  cardinality?: string | null
  status: "RESOLVED" | "UNRESOLVED"
}

export type QaPlanMetric = {
  metricCode: string
  /** agg=单列聚合；expr=公式。 */
  agg: string
  /** 聚合列所在承载表（物理名）。 */
  table: string
  column: string
  /** 公式表达式（仅 kind=expr/derived 时给出）。 */
  formula?: string | null
}

export type QaQueryPlan = {
  factTable: string
  datasourceId: number
  dialect?: string | null
  metric: QaPlanMetric
  joins: QaJoin[]
  timeRange: QaTimeRange | null
  filters: QaFilter[]
  groupBy: string[]
  orderBy: Array<{ field: string; direction: "asc" | "desc" }>
  limit: number
  /** 字段 → 物理落点；qa-sql 只认这里的映射。 */
  columnRefs: Record<string, { table: string; column: string }>
  warnings: string[]
}

export type QaSql = {
  sql: string
  params: Array<string | number | boolean>
  dialect: string
  /** 生成时使用的计划快照（超时缩窗重试需要）。 */
  plan?: QaQueryPlan
}

export type QaValidation = QueryValidationVO & {
  attempts: number
  normalizedSql?: string | null
}

export type QaResult = {
  queryId: string
  datasourceId: number
  columns: QueryResultVO["columns"]
  rows: Array<Record<string, unknown>>
  rowCount: number
  truncated: boolean
  elapsedMs: number
  executedAt?: string
  warnings: string[]
  /** 超时/空结果是否已自动重试。 */
  retried: boolean
}

export type QaRunState = {
  version: 1
  runId: string
  question: string
  createdAt: string
  updatedAt: string
  stage: QaStage
  publishVersion: number
  schemaVersion: string | null
  capabilities: {
    engine?: string
    intents?: string[]
    maxDepth?: number
    maxLimit?: number
    available: boolean
  } | null
  cardinality: { entityCount: number; relationCount: number; violationCount: number } | null
  budget: QaBudget
  metricAssetId: string | null
  metricContracts: Record<string, SemanticMetricVO>
  facts: SemanticFact[]
  plan: QaQueryPlan | null
  sql: QaSql | null
  validation: QaValidation | null
  result: QaResult | null
  queryId: string | null
  warnings: string[]
  counters: Record<string, number>
}

export type QaPlanContext = {
  entities: SemanticEntityVO[]
  relations: SemanticRelationVO[]
}

export type QaTargets = QueryTargetsVO
export type QaSemanticContext = SemanticContextVO
