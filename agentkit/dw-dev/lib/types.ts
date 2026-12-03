/** dw-dev 领域类型：contract、spec 视图、写回单元与 run 状态。 */
import type { Layer, WritebackEntityType } from "./constants"
import type { DwIssue } from "./errors"

export type JsonObject = Record<string, unknown>

// ── requirement spec ─────────────────────────────────────────────────────

export type SpecItemKind =
  | "metric"
  | "cleaning"
  | "quality"
  | "freshness"
  | "delivery"
  | "acceptance"
  | "question"
  | "dimension"

export type SpecItem = { ref: string; kind: SpecItemKind; raw: JsonObject }

export type RequirementSpec = {
  schemaVersion?: string
  specId?: string
  specVersion?: number
  status?: string
  requirement?: JsonObject
  binding?: JsonObject
  metrics?: JsonObject[]
  cleaningRules?: JsonObject[]
  qualityRules?: JsonObject[]
  freshness?: JsonObject[]
  dimensions?: JsonObject[]
  delivery?: JsonObject[]
  acceptance?: JsonObject[]
  openQuestions?: JsonObject[]
  trace?: JsonObject
  [key: string]: unknown
}

export type HandoffProposal = {
  reqRef: string
  kind: "cleaning" | "quality" | "question" | string
  proposedId: string
  status: "not-pushed" | "pushed" | "approval-pending" | "published" | string
  approvalIds?: number[]
  assetId?: string | null
  assetVersion?: number | null
  updatedAt?: string
}

export type HandoffV3 = {
  version: number
  kit: string
  handoffId: string
  runId: string
  status?: string
  requirement: {
    specId: string
    specVersion: number
    /** req-doc spec 产物指针（SQLite）。旧 handoff 仍可能只带 specPath，读取时兼容。 */
    specArtifactId?: number
    specArtifactVersion?: number
    specPath?: string
    specHash: string
    docPath: string
    docHash: string
    /** req-doc 交付映射产物指针（SQLite）。 */
    deliveryArtifactId?: number
    deliveryArtifactVersion?: number
    deliveryMapPath?: string
    businessName?: string
    domainCodes?: string[]
  }
  binding: {
    publishVersionRef?: string | number
    publishVersion?: number
    contentHash?: string
    schemaRelease?: string
    assetCount?: number
  }
  coverage?: {
    blockingOpenQuestions?: number
    [key: string]: unknown
  }
  proposals?: HandoffProposal[]
  readiness?: { dwDev?: "ready" | "partial" | "blocked"; blockers?: string[]; warnings?: string[] }
  /** 版本契约未定稿时的显式通道：允许顶层直接给数字版本，仍需用户/上游明确提供。 */
  publishVersion?: number
  [key: string]: unknown
}

// ── contract ─────────────────────────────────────────────────────────────

export type ContractSource = {
  handoffId: string
  runId: string
  specId: string
  specVersion: number
  specHash: string
  docHash: string
  contentHash?: string
  schemaRelease?: string
  publishVersionRef: "run"
}

export type ContractScope = {
  businessName: string
  domainCodes: string[]
  layers: Layer[]
  targetEngine: "spark" | "pyspark" | "starrocks" | "hive" | "mysql" | string
  targetDatabase: string
  defaultPartition: string
  timezone: string
}

export type SourceBinding = {
  reqRef: string
  kind: SpecItemKind
  assetId?: string | null
  proposedId?: string | null
  sourceTables: string[]
  fields: string[]
  status: "RESOLVED" | "DEGRADED" | "UNRESOLVED"
  notes?: string
}

export type TargetColumn = {
  name: string
  type: string
  nullable: boolean
  default?: string | null
  comment?: string
  sourceField?: string | null
  technical?: boolean
  ordinal?: number
}

export type TargetTable = {
  tableId: string
  name: string
  layer: Layer
  grain: string
  primaryKey: string[]
  partition: { field: string; type: string; granularity: string }
  columns: TargetColumn[]
  lifecycle: { ttlDays: number; archivePolicy: string }
  reqRefs: string[]
  status: "existing" | "proposed"
  sourceTable?: string | null
  comment?: string
}

export type ColumnMapping = {
  targetTable: string
  targetColumn: string
  source: { table?: string | null; field?: string | null; assetId?: string | null }
  expr: string
  reqRef: string
  nullHandling?: string
  enumConstraint?: string[]
  technical?: boolean
}

export type MetricBinding = {
  reqRef: string
  assetId: string
  target: { table: string; column: string }
  formula: string
  grain: string
  timeWindow?: { type: string; days?: number; field?: string } | null
  nullHandling?: string
  unit?: string
  status: "BOUND" | "UNRESOLVED"
}

export type CleaningBinding = {
  reqRef: string
  ruleId: string
  assetId?: string | null
  proposedId?: string | null
  target: { table: string; fields: string[] }
  phase: string
  action: string
  execution: { stage: string; task: string | null; materialized: boolean; outputTable?: string | null }
  params: JsonObject
  idempotency: string
  status: "BOUND" | "UNRESOLVED"
}

export type QualityBinding = {
  reqRef: string
  ruleId: string
  assetId?: string | null
  proposedId?: string | null
  ruleType: string
  targets: string[]
  implementation: { task: string | null; sqlRef: string | null; failurePolicy: string }
  severity: "P0" | "P1" | "P2" | string
  status: "BOUND" | "UNRESOLVED"
}

export type FreshnessBinding = {
  reqRef: string
  appliesTo: string[]
  refresh: string
  schedule: { cron: string; timezone: string; window: string }
  dependsOnTasks: string[]
  sla: JsonObject
  feasible: boolean
  reason?: string
  status: "BOUND" | "INFEASIBLE" | "UNRESOLVED"
}

export type JoinBinding = {
  id: string
  left: string
  right: string
  on: Array<{ leftField: string; rightField: string }>
  type: string
  cardinality: string
  status: "RESOLVED" | "UNRESOLVED"
  reqRefs: string[]
  source: string
}

export type DwTask = {
  taskId: string
  assetId: string
  jobName: string
  namespace: string
  taskType: "SPARK_SQL" | "PYSPARK" | "SHELL" | string
  reads: string[]
  writes: string[]
  dependsOn: string[]
  schedule: { cron: string; timezone: string; window: string }
  codePath: string
  reqRefs: string[]
  dqc?: string[]
}

export type LineageBinding = {
  id: string
  upstream: string
  downstream: string
  lineageType: string
  lineageSource: string
  lineageConfidence: string
  producedBy: string
  reqRefs: string[]
}

export type DeliveryObject = {
  reqRef: string
  assetId: string
  name: string
  layerCode: string
  deliveredTable: string
  metrics: string[]
  task: string | null
  status: "BOUND" | "UNRESOLVED"
}

export type ContractGap = {
  ref?: string
  code: string
  message: string
  source?: string
  blocking?: boolean
}

export type DwContract = {
  schemaVersion: string
  contractId: string
  contractVersion: number
  status: "draft" | "frozen" | "stale"
  source: ContractSource
  scope: ContractScope
  sourceBindings: SourceBinding[]
  targetTables: TargetTable[]
  columnMappings: ColumnMapping[]
  metricBindings: MetricBinding[]
  cleaningBindings: CleaningBinding[]
  qualityBindings: QualityBinding[]
  freshnessBindings: FreshnessBinding[]
  joins: JoinBinding[]
  tasks: DwTask[]
  lineage: LineageBinding[]
  deliveryObjects: DeliveryObject[]
  writebackPlan: JsonObject[]
  gaps: ContractGap[]
  trace: { generatedAt: string; generator: string; contractHash?: string }
}

export type ContractModel = Pick<
  DwContract,
  | "sourceBindings"
  | "targetTables"
  | "columnMappings"
  | "metricBindings"
  | "cleaningBindings"
  | "qualityBindings"
  | "freshnessBindings"
  | "joins"
  | "tasks"
  | "lineage"
  | "deliveryObjects"
  | "gaps"
>

export type ValidateResult = { issues: DwIssue[]; coverage: CoverageSummary }

export type CoverageSummary = {
  reqItems: number
  bound: number
  metricBindings: number
  cleaningBindings: number
  qualityBindings: number
  freshnessBindings: number
  deliveryObjects: number
  targetTables: number
  tasks: number
  lineageEdges: number
}

// ── writeback ────────────────────────────────────────────────────────────

export type WritebackAction =
  | "create-draft"
  | "update-draft"
  | "machine-commit"
  | "skip"
  | "bind-only"
  | "defer"
  | "deny"

export type WritebackUnit = {
  assetId: string
  entityType: WritebackEntityType | string
  action: WritebackAction
  ruleId?: string
  sourceReqRefs: string[]
  approvalRequired: boolean
  content: { payload: JsonObject; relations: Record<string, string[]> }
  contentHash: string
  expectedContentHash?: string | null
  assetVersion?: number | null
  reason?: string
}

export type WritebackManifest = {
  schemaVersion: string
  batchId: string
  contractId: string
  contractHash: string
  mode: "drafts" | "mixed" | "machine-commit"
  units: WritebackUnit[]
  excluded: Array<{ assetId: string; entityType: string; reason: string; code?: string; ruleId?: string; pendingApproval?: boolean }>
  precheck: {
    schema: "pass" | "fail"
    relations: "pass" | "fail"
    semantic: "pass" | "fail"
    conflict: "pass" | "fail"
    issues: DwIssue[]
  }
  blockers: DwIssue[]
  createdAt: string
}

export type WritebackReceiptUnit = {
  assetId: string
  entityType: string
  action: WritebackAction | "rolled-back"
  assetVersion?: number | null
  contentHash?: string
  status: "drafted" | "committed" | "skipped" | "pending-approval" | "deferred" | "failed" | "rolled-back"
  code?: string
  message?: string
}

export type WritebackReceipt = {
  schemaVersion: string
  batchId: string
  contractId: string
  contractHash: string
  mode: string
  units: WritebackReceiptUnit[]
  summary: {
    drafted: number
    committed: number
    skipped: number
    denied: number
    failed: number
    pendingApproval: number
  }
  precheck: WritebackManifest["precheck"]
  rollback: { discardDrafts: string[]; restore: string[] }
  createdAt: string
}

// ── run state ────────────────────────────────────────────────────────────

export type DwStage = "G0" | "G1" | "G2" | "G3" | "G4" | "G5" | "G6" | "G7"

export type DwRunState = {
  version: 1
  kit: "dw-dev"
  runId: string
  createdAt: string
  updatedAt: string
  stage: DwStage
  status: "running" | "completed" | "failed"
  handoffId: string
  sourceRunId: string
  requirement: {
    specId: string
    specVersion: number
    specArtifactId?: number
    specArtifactVersion?: number
    specPath?: string
    specHash: string
    docPath: string
    docHash: string
    businessName: string
    domainCodes: string[]
  }
  publishVersion: number
  schemaRelease?: string
  artifactRoot: string
  contractPath?: string
  contractVersion?: number
  contractHash?: string
  contractStatus?: "draft" | "frozen" | "stale"
  stages: Record<string, { status: "passed" | "failed" | "running"; at: string; detail?: string }>
  warnings: string[]
  blockers: string[]
  model?: ContractModel
  contract?: DwContract
  alignment?: unknown
  context?: JsonObject
  proposals?: HandoffProposal[]
  reopenPending?: boolean
  writeback?: { manifestPath?: string; receiptPath?: string; pendingApproval?: number }
  deliverables?: { designDoc?: string; ddl: string[]; code: string[]; tests: string[] }
}
