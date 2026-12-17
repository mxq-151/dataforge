/**
 * 业务本体建模 v2 共享契约类型。
 *
 * 纯 TypeScript，不依赖 Node API / 网络，可在 dsh-agent 与 theia-ext 渲染进程复用。
 */

// ---------------------------------------------------------------------------
// DdlContext（与后端 DdlContextVO 对齐）
// ---------------------------------------------------------------------------

export interface DdlContextColumn {
  name: string
  type?: string | null
  comment?: string | null
  nullable?: boolean
  primaryKey?: boolean
  fieldAssetId: string
}

export interface DdlContextConstraint {
  type?: string | null
  name?: string | null
  columns?: string[]
  refTable?: string | null
  refColumns?: string[]
  confidence?: string | null
}

export interface DdlContextEntityRef {
  entityCode: string
  name: string
  entityKind?: string | null
  domainCodes?: string[]
}

export interface DdlContextTable {
  tableAssetId: string
  sourceAssetVersion?: number | null
  databaseName?: string
  tableName: string
  tableComment?: string | null
  tableKind?: string | null
  businessDomains?: string[]
  columns: DdlContextColumn[]
  constraints?: DdlContextConstraint[]
  existingEntities?: DdlContextEntityRef[]
  normalizedDdl?: string | null
}

export interface DdlContextReferencedTable {
  tableAssetId: string
  tableName: string
  existingEntities?: DdlContextEntityRef[]
}

export interface DdlContextDomain {
  domainCode: string
  name: string
}

export interface DdlContext {
  digest?: string
  datasourceId?: number
  databaseName?: string
  tables: DdlContextTable[]
  referencedTables?: DdlContextReferencedTable[]
  existingDomains?: DdlContextDomain[]
}

// ---------------------------------------------------------------------------
// 枚举
// ---------------------------------------------------------------------------

export type EntityKind = 'subject' | 'event' | 'reference' | 'detail' | 'aggregate'
export type AttributeRole = 'key' | 'dimension' | 'measure'
export type AttributeSemanticType =
  | 'identifier' | 'code' | 'name' | 'status' | 'category' | 'time'
  | 'geo' | 'amount' | 'quantity' | 'rate' | 'score' | 'flag' | 'text' | 'reference' | 'other'
export type Aggregation = 'sum' | 'avg' | 'count' | 'min' | 'max' | 'none' | 'unknown'
export type Additivity = 'additive' | 'semi_additive' | 'non_additive' | 'ratio' | 'unknown'
export type RelationKind = 'reference' | 'composition' | 'association' | 'classification' | 'derived'
export type Cardinality = 'one_to_one' | 'one_to_many' | 'many_to_one' | 'many_to_many'
export type BindingType = 'declared_fk' | 'join_key' | 'comment_inferred'
export type TableRole = 'carrier' | 'aggregate' | 'ignored'
export type TableIgnoredReason = 'temp' | 'backup' | 'log' | 'staging' | 'duplicate' | 'out_of_scope' | 'other'
export type ColumnIgnoredReason = 'technical' | 'audit' | 'partition' | 'pii' | 'redundant' | 'raw_payload' | 'other'
export type EvidenceType =
  | 'ddl_constraint' | 'ddl_comment' | 'ddl_type' | 'ddl_structure'
  | 'naming' | 'join_key' | 'dictionary_table' | 'business_inference'
  | 'manual_confirmed' | 'data_profile'
export type OpenQuestionCategory =
  | 'identity' | 'grain' | 'relation' | 'value_domain' | 'semantics' | 'coverage' | 'other'
export type OpenQuestionStatus = 'open' | 'resolved' | 'deferred' | 'accepted_risk'

export const MODEL_SCHEMA_VERSION = 'business-model/v2'
export const BLUEPRINT_SCHEMA_VERSION = 'blueprint/v2'
export const FACT_SCHEMA_VERSION = 'fact-base/v1'
export const WORKSPACE_SCHEMA_VERSION = 'onto-workspace/v1'
export const CODE_PATTERN = /^[a-z][a-z0-9_]*$/

// ---------------------------------------------------------------------------
// Evidence / ValueDomain / OpenQuestion
// ---------------------------------------------------------------------------

export interface DataProfileEvidenceDetail {
  profileId: string
  template: string
  sql?: string
  datasourceId?: number
  datasourceName?: string
  databaseName?: string
  tableAssetId?: string
  column?: string
  executionId?: string
  executedAt?: string
  rowCount?: number
  sampleSize?: number
  metrics?: Record<string, unknown>
}

export interface Evidence {
  type: EvidenceType
  quote?: string
  tableAssetId?: string
  column?: string
  constraintName?: string
  note?: string
  confirmedBy?: string
  confirmedAt?: string
  dataProfile?: DataProfileEvidenceDetail
}

export interface DataProfileQuery {
  profileId: string
  purpose: string
  template: string
  sql: string
  questionIds: string[]
  entityCode?: string
  attributeCode?: string
  relationCode?: string
  tableAssetId?: string
  tableName?: string
  column?: string
  columns?: string[]
}

export interface DataProfileQueryResult {
  profileId: string
  ok: boolean
  error?: string
  executionId?: string
  rows?: Array<Record<string, unknown>>
  metrics?: Record<string, unknown>
  rowCount?: number
}

export interface DataProfileSummary {
  queryCount: number
  succeeded: number
  failed: number
  resolvedQuestionIds: string[]
  remainingQuestionIds: string[]
  queries: Array<{
    profileId: string
    purpose: string
    template: string
    questionIds: string[]
    ok: boolean
    error?: string
    metrics?: Record<string, unknown>
  }>
}

export interface ValueDomainAllowedValue {
  code: string
  label?: string
  description?: string
  terminal?: boolean
}

export interface ValueDomainRange {
  min?: string
  max?: string
  includeMin?: boolean
  includeMax?: boolean
  kind: 'declared' | 'comment_mentioned'
}

export interface ValueDomainSourceRef {
  tableAssetId: string
  valueColumn: string
  labelColumn?: string
}

export interface ValueDomain {
  values?: ValueDomainAllowedValue[]
  range?: ValueDomainRange
  source: 'ddl_comment' | 'dictionary_table' | 'manual_confirmed'
  sourceRef?: ValueDomainSourceRef
  confirmed?: boolean
}

export type OpenQuestionTarget =
  | { kind: 'entity'; entityCode: string }
  | { kind: 'attribute'; entityCode: string; attributeCode: string }
  | { kind: 'relation'; relationCode: string }
  | { kind: 'table'; tableAssetId: string }
  | { kind: 'column'; tableAssetId: string; column: string }
  | { kind: 'relation_candidate'; candidateId: string }
  | { kind: 'model' }

export interface OpenQuestionAcceptedRisk {
  reason: string
  acceptedBy?: string
  acceptedAt?: string
}

export interface OpenQuestion {
  id: string
  target?: OpenQuestionTarget
  question: string
  category: OpenQuestionCategory
  blocking: boolean
  status: OpenQuestionStatus
  resolution?: string
  /** 基于数据画像/推理给出的建议（未解决时展示，不替代人工确认）。 */
  recommendation?: string
  evidence?: Evidence[]
  acceptedRisk?: OpenQuestionAcceptedRisk
}

// ---------------------------------------------------------------------------
// BusinessModel v2
// ---------------------------------------------------------------------------

export interface Domain {
  code: string
  name: string
  definition?: string
  aliases?: string[]
}

export interface Attribute {
  code: string
  name: string
  role: AttributeRole
  semanticType: AttributeSemanticType
  required?: boolean
  definition?: string
  aliases?: string[]
  unit?: string | null
  aggregation?: Aggregation | null
  additivity?: Additivity | null
  valueDomain?: ValueDomain | null
  derived?: boolean
  caveats?: string[]
  evidence: Evidence[]
}

export interface Entity {
  code: string
  name: string
  kind: EntityKind
  domainCode: string
  aliases?: string[]
  definition?: string
  grain: string
  identityAttributes?: string[]
  attributes: Attribute[]
  caveats?: string[]
  evidence: Evidence[]
}

export interface RelationBinding {
  bindingId: string
  fromTableAssetId: string
  fromColumns: string[]
  fromFieldAssetIds: string[]
  toTableAssetId: string
  toColumns: string[]
  toFieldAssetIds: string[]
  type: BindingType
  constraintName?: string
  note?: string
}

export interface Relation {
  code: string
  name: string
  fromEntity: string
  toEntity: string
  fromRole?: string
  toRole?: string
  kind: RelationKind
  cardinality: Cardinality
  optional: boolean
  definition?: string
  bindings: RelationBinding[]
  evidence: Evidence[]
}

export interface ColumnBinding {
  column: string
  fieldAssetId: string
  entityCode: string
  attributeCode: string
}

export interface IgnoredColumn {
  column: string
  reason: ColumnIgnoredReason
  note?: string
}

export interface TableMapping {
  tableAssetId: string
  tableName: string
  role: TableRole
  entityCodes: string[]
  rowGrain?: string
  ignoredReason?: TableIgnoredReason
  ignoredNote?: string
  columnBindings: ColumnBinding[]
  ignoredColumns: IgnoredColumn[]
  evidence: Evidence[]
}

export interface RelationCandidateLedgerEntry {
  candidateId: string
  reason?: string
  note?: string
}

export interface OpenQuestionCandidateLedgerEntry {
  candidateId: string
  openQuestionId: string
}

export interface RelationLedger {
  ignoredCandidates: RelationCandidateLedgerEntry[]
  openQuestionCandidates: OpenQuestionCandidateLedgerEntry[]
}

export interface TableOverrideLedgerEntry {
  tableAssetId: string
  reason: string
  evidence: Evidence[]
}

export interface TableLedger {
  carrierOverrides: TableOverrideLedgerEntry[]
}

export interface ModelStats {
  tables: number
  columns: number
  ignoredTables: number
  ignoredColumns: number
  entities: number
  attributes: number
  relations: number
  openQuestions: number
}

export interface ModelMeta {
  modelKey: string
  sourceDigest?: string
  databaseName?: string
  blueprintRevision: number
  generatedAt?: string
  stats: ModelStats
  relationLedger: RelationLedger
  tableLedger: TableLedger
}

export interface BusinessModel {
  schemaVersion: typeof MODEL_SCHEMA_VERSION
  meta: ModelMeta
  domains: Domain[]
  entities: Entity[]
  relations: Relation[]
  tableMappings: TableMapping[]
  openQuestions: OpenQuestion[]
}

// ---------------------------------------------------------------------------
// Blueprint
// ---------------------------------------------------------------------------

export interface BlueprintIdentityHint {
  tableAssetId: string
  column: string
  note?: string
  evidenceSummary?: string
}

export interface BlueprintAggregateOverride {
  reason: string
  evidence: Evidence[]
}

export interface BlueprintEntity {
  code: string
  name: string
  kind: EntityKind
  domainCode: string
  definition?: string
  grain: string
  aliases?: string[]
  identityHints?: BlueprintIdentityHint[]
  caveats?: string[]
  evidence: Evidence[]
  reason?: string
}

export interface BlueprintTableDisposition {
  tableAssetId: string
  tableName: string
  role: TableRole
  entityCodes?: string[]
  rowGrain?: string
  reason?: string
  ignoredReason?: TableIgnoredReason
  ignoredNote?: string
  aggregateOverride?: BlueprintAggregateOverride
  evidence: Evidence[]
}

export interface BlueprintRelation {
  code: string
  name: string
  fromEntity: string
  toEntity: string
  fromRole?: string
  toRole?: string
  kind: RelationKind
  cardinalityHint?: Cardinality
  optionalHint?: boolean
  definition?: string
  candidateIds?: string[]
}

export interface BlueprintGlossaryEntry {
  term: string
  canonical: string
  aliases?: string[]
  definition?: string
}

export interface Blueprint {
  schemaVersion: typeof BLUEPRINT_SCHEMA_VERSION
  revision: number
  status: 'draft' | 'confirmed'
  domains: Domain[]
  entities: BlueprintEntity[]
  tableDispositions: BlueprintTableDisposition[]
  relations: BlueprintRelation[]
  ignoredRelationCandidates?: RelationCandidateLedgerEntry[]
  glossary?: BlueprintGlossaryEntry[]
  openQuestions?: OpenQuestion[]
}

// ---------------------------------------------------------------------------
// FactBase
// ---------------------------------------------------------------------------

export interface CommentRangeFact {
  min?: string
  max?: string
  kind: 'declared' | 'comment_mentioned'
}

export interface CommentValueFact {
  code: string
  label?: string
  terminal?: boolean
}

export interface CommentFacts {
  title?: string
  definition?: string
  values?: CommentValueFact[]
  range?: CommentRangeFact | null
  unit?: string | null
  caveats: string[]
  identityHints: string[]
  formulaHints: string[]
  timeHints: string[]
}

export interface ColumnFact {
  fieldAssetId: string
  name: string
  type: string
  comment: string | null
  nullable: boolean
  primaryKey: boolean
  commentFacts: CommentFacts | null
}

export interface ForeignKeyFact {
  constraintName: string
  constraintType: string
  columns: string[]
  refTable: string
  refTableName: string
  refColumns: string[]
  confidence: string | null
  toTableAssetId: string | null
  toFieldAssetIds: string[]
}

export interface TableFact {
  tableAssetId: string
  tableName: string
  tableComment: string | null
  tableKind: string | null
  businessDomains: string[]
  columns: ColumnFact[]
  constraints: DdlContextConstraint[]
  primaryKeyColumns: string[]
  uniqueKeys: string[][]
  foreignKeys: ForeignKeyFact[]
  tableCommentFacts: CommentFacts | null
  familyKey: string
  isTransient: boolean
  isAggregateCandidate: boolean
  isReferenceCandidate: boolean
  rowGrainHint: string | null
  tableTypeHint: string | null
  columnCount: number
  commentCoverage: number
}

export interface RelationCandidate {
  candidateId: string
  kind: 'declared_fk'
  fromTableAssetId: string
  fromColumns: string[]
  fromFieldAssetIds: string[]
  toTableAssetId: string | null
  toRefTableName: string
  toColumns: string[]
  toFieldAssetIds: string[]
  constraintName: string | null
  constraintConfidence: string | null
  derivedCardinality: 'one_to_one' | 'many_to_one'
  derivedOptional: boolean
  resolvableToTable: boolean
  evidenceSummary: string
}

export interface RelationshipHint {
  hintId: string
  kind: 'join_key' | 'comment_inferred'
  fromTableAssetId: string
  fromColumns: string[]
  toTableAssetId: string
  toColumns: string[]
  reason: string
  derivedCardinality: 'one_to_one' | 'many_to_one' | 'one_to_many' | 'many_to_many'
  derivedOptional: boolean
}

export interface FamilyCluster {
  familyKey: string
  tableAssetIds: string[]
  memberRoles: Array<{ tableAssetId: string; roleCandidate: string }>
}

export interface QualitySignal {
  code: string
  tableAssetId?: string
  column?: string
  message: string
}

export interface CatalogEntry {
  tableAssetId: string
  tableName: string
  tableComment: string | null
  tableTypeHint: string | null
  rowGrainHint: string | null
  businessDomains: string[]
  familyKey: string
  roleCandidate: TableRole
  columnCount: number
  primaryKeyColumns: string[]
  foreignKeySummary: string[]
  identityHints: Array<{ column: string; note: string }>
  measureCandidates: Array<{ column: string; unit?: string; definition?: string }>
  timeColumns: string[]
}

export interface FactBase {
  schemaVersion: typeof FACT_SCHEMA_VERSION
  digest?: string
  databaseName?: string
  selectedTableIds: string[]
  tables: TableFact[]
  relationCandidates: RelationCandidate[]
  relationshipHints: RelationshipHint[]
  familyClusters: FamilyCluster[]
  existingDomains: DdlContextDomain[]
  qualitySignals: QualitySignal[]
  catalog: CatalogEntry[]
}

// ---------------------------------------------------------------------------
// Unit input / output
// ---------------------------------------------------------------------------

export interface UnitScopeOrder {
  tableAssetId: string
  columns: string[]
}

export interface UnitInputEntity {
  code: string
  name: string
  kind: EntityKind
  domainCode: string
  definition?: string
  grain: string
  aliases?: string[]
  identityHints?: BlueprintIdentityHint[]
  caveats?: string[]
  evidence: Evidence[]
  isPrimaryBatchFor?: string[]
}

export interface UnitInputTableColumn {
  fieldAssetId: string
  name: string
  type: string
  nullable: boolean
  primaryKey: boolean
  comment: string | null
  commentFacts: CommentFacts | null
}

export interface UnitInputTable {
  tableAssetId: string
  tableName: string
  tableComment: string | null
  role: TableRole
  rowGrain?: string
  constraints: DdlContextConstraint[]
  columns: UnitInputTableColumn[]
}

export interface UnitInputRelationEndpointSide {
  entityCode: string
  header: UnitInputEntity
  tables: UnitInputTable[]
}

export interface UnitInputRelationEndpoint {
  relationCode: string
  fromEntity: string
  toEntity: string
  candidateIds?: string[]
  fromSide: UnitInputRelationEndpointSide
  toSide: UnitInputRelationEndpointSide
}

export interface CrossTableColumnHint {
  normalizedColumn: string
  columns: Array<{ tableAssetId: string; column: string; fieldAssetId: string }>
}

/** 由 DDL 结构/注释确定性识别的业务派生属性候选（业务抽象线索）。 */
export interface DerivedAttributeHint {
  tableAssetId: string
  entityCode?: string
  code: string
  name: string
  role: 'measure' | 'dimension'
  semanticType: AttributeSemanticType
  definition: string
  unit?: string
  aggregation?: Aggregation
  additivity?: Additivity
  sourceColumns: string[]
  formulaNote: string
  evidence: Evidence[]
}

export interface UnitInput {
  runId: string
  blueprintRevision: number
  unitId: string
  batchIndex: number
  batchCount: number
  entities: UnitInputEntity[]
  /** 实体 → 该实体映射的全部表（供证据归属校验；可能大于本批次 columnScope）。 */
  entityTables?: Record<string, string[]>
  columnScope: UnitScopeOrder[]
  tables: UnitInputTable[]
  relationCandidates: RelationCandidate[]
  relationEndpoints: UnitInputRelationEndpoint[]
  crossTableColumnHints: CrossTableColumnHint[]
  derivedAttributeHints?: DerivedAttributeHint[]
  glossary: BlueprintGlossaryEntry[]
  blueprintSlice: { relations: BlueprintRelation[] }
  instruction?: string
}

export interface UnitOutputEntity {
  code: string
  identityAttributes?: string[]
  caveats?: string[]
  evidence?: Evidence[]
}

export interface UnitOutputAttribute extends Omit<Attribute, 'code'> {
  entityCode: string
  code: string
}

export interface UnitOutputBinding extends ColumnBinding {
  tableAssetId: string
}

export interface UnitOutputIgnoredColumn extends IgnoredColumn {
  tableAssetId: string
}

export interface BlueprintAmendment {
  id: string
  op:
    | 'set_metadata' | 'add_entity' | 'merge_entity' | 'split_entity'
    | 'reassign_table' | 'ignore_table' | 'add_relation' | 'remove_relation'
  target?: OpenQuestionTarget
  payload?: Record<string, unknown>
  reason: string
  evidence?: Evidence[]
}

export interface UnitOutput {
  runId: string
  blueprintRevision: number
  unitId: string
  entities: UnitOutputEntity[]
  attributes: UnitOutputAttribute[]
  columnBindings: UnitOutputBinding[]
  ignoredColumns: UnitOutputIgnoredColumn[]
  relations: Relation[]
  tableEvidence?: Array<{ tableAssetId: string; evidence: Evidence[] }>
  blueprintAmendments?: BlueprintAmendment[]
  openQuestions?: OpenQuestion[]
}

// ---------------------------------------------------------------------------
// Patch
// ---------------------------------------------------------------------------

export type PatchOperation =
  | {
      op: 'set_name' | 'set_aliases' | 'set_definition' | 'set_caveats' | 'set_grain'
      target: OpenQuestionTarget
      value: unknown
      reason?: string
      evidence: Evidence[]
    }
  | {
      op: 'update_relation_metadata'
      relationCode: string
      name?: string
      fromRole?: string
      toRole?: string
      kind?: RelationKind
      cardinality?: Cardinality
      optional?: boolean
      definition?: string
      reason?: string
      evidence: Evidence[]
    }
  | {
      op: 'resolve_open_question'
      openQuestionId: string
      resolution: string
      evidence?: Evidence[]
    }
  | {
      op: 'accept_open_question_risk'
      openQuestionId: string
      reason: string
      acceptedBy?: string
      acceptedAt?: string
    }
  | {
      op: 'add_open_question'
      question: string
      category: OpenQuestionCategory
      blocking: boolean
      target?: OpenQuestionTarget
      evidence?: Evidence[]
      reason?: string
    }
  | {
      op: 'apply_metadata_amendment'
      amendmentId: string
      reason?: string
      evidence?: Evidence[]
    }

export interface ReconciliationPatch {
  runId: string
  blueprintRevision: number
  patchVersion: number
  operations: PatchOperation[]
}

// ---------------------------------------------------------------------------
// Report / run state
// ---------------------------------------------------------------------------

export interface BuildReport {
  schemaVersion: 'build-report/v1'
  runId: string
  modelKey: string
  blueprintRevision: number
  stats: ModelStats
  validation: { ok: boolean; issues: OntologyIssue[] }
  ignoredTables: Array<{ tableAssetId: string; tableName: string; ignoredReason?: string; ignoredNote?: string }>
  ignoredColumns: Array<{ tableAssetId: string; tableName: string; column: string; reason: string; note?: string }>
  relationLedger: RelationLedger
  tableLedger: TableLedger
  openQuestions: OpenQuestion[]
  dataProfile?: DataProfileSummary
  attempts: Record<string, number>
  generatedAt?: string
}

export interface OntologyIssue {
  code: string
  severity: 'error' | 'warning' | 'conflict'
  path?: string
  message: string
  entityCode?: string
  relationCode?: string
  tableAssetId?: string
  column?: string
}

export interface RunError {
  code: string
  message: string
  stage: string
  taskId?: string
  unitId?: string
  retryable: boolean
  detail?: unknown
}

export interface TaskRecord {
  taskId: string
  taskType: 'blueprint' | 'group' | 'merge' | 'unit' | 'reconcile' | 'structuralRerun'
  runId: string
  blueprintRevision: number
  unitId?: string
  groupId?: string
  inputDigest: string
  taskDigest: string
  outputDigest?: string
  attempts: number
  status: 'pending' | 'running' | 'accepted' | 'failed'
  sessionId?: string
  startedAt?: string
  endedAt?: string
}

export interface RunState {
  runId: string
  modelKey: string
  ddlDigest: string
  status:
    | 'facts_running' | 'facts_ready' | 'blueprint_running' | 'awaiting_confirmation'
    | 'blueprint_confirmed' | 'units_running' | 'merging' | 'profiling' | 'reconciling'
    | 'validating' | 'succeeded' | 'failed' | 'cancelled'
  blueprintRevision: number
  createdAt: string
  updatedAt: string
  attempts: Record<string, number>
  errors: RunError[]
  lastError: RunError | null
  tasks: Record<string, TaskRecord>
}

export interface CompiledModelResult {
  model: BusinessModel
  issues: OntologyIssue[]
  conflicts: OntologyIssue[]
  report: BuildReport
}

export interface ValidationResult {
  ok: boolean
  issues: OntologyIssue[]
  summary: { errors: number; warnings: number; conflicts: number }
}
