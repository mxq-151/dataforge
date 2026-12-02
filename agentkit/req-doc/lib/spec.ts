/**
 * 需求规格（requirement-spec.json）核心模型：稳定 ID、固定字段、规范 JSON 与哈希、区块合并。
 *
 * 设计口径（docs/req-doc-agent-design.md 3.2–3.5）：
 * - 机器可读、唯一事实源；文档由 spec 渲染，不由 LLM 编造；
 * - ID 前缀固定且创建后不重排：M 指标 / C 清洗 / Q 质检 / F 时效 / D 交付对象 / A 验收 / S 待确认；
 * - `specHash = sha256(canonicalJson(spec 去掉 trace.specHash/docHash))`，`docHash` 在渲染后另算；
 * - 语义校验是纯函数：同样的 spec + 上下文必得同样的 findings，便于在工具层与测试层复用。
 */
import { createHash } from "node:crypto"

export const SPEC_SCHEMA_VERSION = "req-spec/1.0"

export type SpecStatus = "draft" | "reviewed" | "final" | "superseded"
export type ValidationStatus = "pass" | "warn" | "block" | "unverified"
export type CheckStatus = ValidationStatus
export type Confidence = "high" | "medium" | "low"

export type ValidationState = {
  status: ValidationStatus
  checks: Record<string, CheckStatus>
  notes: string[]
  evidence?: string[]
}

export type Provenance = {
  source: "ontology" | "user" | "inference" | "derived"
  basis: string[]
  confidence: Confidence
}

export type RequirementBlock = {
  title: string
  businessName: string
  domainCodes: string[]
  userRequirement: string
  requestedBy: string
  createdAt: string
}

export type RetrievalBlock = {
  status: string
  terms: string[]
  counts: Record<string, number>
  relaxed: boolean
  evidencePath?: string | null
}

export type ReasoningBlock = {
  intent: string
  ruleCounts: Record<string, number>
  evidencePath?: string | null
}

export type BindingBlock = {
  publishVersionRef: "run"
  contentHash: string
  schemaRelease: string
  assetCount: number
  retrieval: RetrievalBlock
  reasoning?: ReasoningBlock[]
}

export type TraceBlock = {
  docPath?: string | null
  deliveryMapPath?: string | null
  generatedAt?: string | null
  generator: string
  reviewRounds?: number
  reviewVerdict?: "pass" | "fail" | null
  specHash?: string | null
  docHash?: string | null
}

export type MetricComputation = {
  kind: "agg" | "derived" | "expr"
  fn?: string | null
  formula?: string | null
  operands?: string[] | null
  nullHandling?: string | null
}

export type MetricTimeBinding = {
  eventTimeField?: string | null
  grain?: string | null
  timezone?: string | null
  window?: { type?: string; days?: number } | null
  partitionField?: string | null
}

export type MetricSource = {
  table: string
  fields: string[]
  assetIds: string[]
}

export type MetricDimension = {
  code: string
  assetId?: string | null
  enumValues?: string[]
  resolution?: "ENUM_OK" | "NOT_REGISTERED" | "UNVERIFIED" | string
}

export type MetricSpec = {
  id: string
  assetId: string | null
  proposedId?: string | null
  status: "existing" | "proposed" | "deprecated"
  indicatorKind: "atomic" | "derived" | "composite"
  code: string
  name: string
  caliber: string
  computation: MetricComputation
  source: MetricSource
  timeBinding: MetricTimeBinding
  dimensions?: MetricDimension[]
  unit: string
  additivity: "additive" | "semi_additive" | "non_additive"
  direction?: "higher_better" | "lower_better" | "neutral" | "target_range" | string
  refresh: string
  owner?: string | null
  provenance: Provenance
  validation: ValidationState
}

export type CleaningTarget = {
  table: string
  fields: string[]
  assetIds: string[]
}

export type CleaningRuleSpec = {
  id: string
  assetId: string | null
  proposedId?: string | null
  status: "existing" | "proposed"
  ruleCode: string
  phase: string
  action: string
  target: CleaningTarget
  scope: "row" | "field" | "both"
  params: Record<string, unknown>
  idempotency: "idempotent" | "pin-required" | "non-idempotent"
  materialization: "logical" | "materialized"
  outputTable?: string | null
  dependsOn?: string[]
  provenance: Provenance
  validation: ValidationState
}

export type QualityTarget = {
  kind: "SourceEntity" | "SourceField" | "Metric" | "LineageEdge" | string
  assetId?: string | null
  ref?: string | null
}

export type QualityRuleSpec = {
  id: string
  assetId: string | null
  proposedId?: string | null
  status: "existing" | "proposed"
  ruleType: string
  targets: QualityTarget[]
  severity: "P0" | "P1" | "P2"
  expression?: string | null
  threshold?: string | number | null
  remediation: string
  trigger: "on-load" | "periodic"
  provenance: Provenance
  validation: ValidationState
}

export type FreshnessAppliesTo = { kind: "Metric" | "DeliveryObject"; ref: string }

export type FreshnessSpec = {
  id: string
  appliesTo: FreshnessAppliesTo[]
  refresh: string
  latency: { target: string; deadlineLocalTime: string; maxDelayMinutes: number }
  latencyText?: string | null
  availabilityWindow?: { start: string; end: string; timezone: string } | null
  partitionField?: string | null
  dependsOnTasks?: string[]
  sla?: { maxDelayMinutes?: number; retry?: number; alertChannel?: string } | null
  conflicts?: string[]
  validation: ValidationState
}

export type DimensionSpec = {
  code: string
  name: string
  assetId?: string | null
  enumValues?: string[]
  resolution?: string
}

export type DeliverySpec = {
  id: string
  assetId: string | null
  proposedId?: string | null
  status: "existing" | "proposed"
  name: string
  layerCode?: string | null
  deliveredTables: string[]
  metrics: string[]
  validation: ValidationState
}

export type AcceptanceSpec = {
  id: string
  criterion: string
  target?: string | null
  priority: "P0" | "P1" | "P2"
  verification?: string | null
  owner?: string | null
  metrics: string[]
  delivery: string[]
  validation: ValidationState
}

export type OpenQuestionSpec = {
  id: string
  question: string
  category: string
  blocking: boolean
  affects: string[]
  status?: "open" | "answered" | "deferred"
  proposedId?: string | null
  impact?: string | null
  source: "ontology" | "user" | "derived"
}

export type ReqSpec = {
  schemaVersion: typeof SPEC_SCHEMA_VERSION
  specId: string
  specVersion: number
  status: SpecStatus
  requirement: RequirementBlock
  binding: BindingBlock
  metrics: MetricSpec[]
  cleaningRules: CleaningRuleSpec[]
  qualityRules: QualityRuleSpec[]
  freshness: FreshnessSpec[]
  dimensions: DimensionSpec[]
  delivery: DeliverySpec[]
  acceptance: AcceptanceSpec[]
  openQuestions: OpenQuestionSpec[]
  trace: TraceBlock
}

export type SpecSection =
  | "requirement"
  | "metrics"
  | "cleaningRules"
  | "qualityRules"
  | "freshness"
  | "dimensions"
  | "delivery"
  | "acceptance"
  | "openQuestions"

export const FACT_SECTIONS: SpecSection[] = [
  "metrics",
  "cleaningRules",
  "qualityRules",
  "freshness",
  "dimensions",
  "delivery",
  "acceptance",
  "openQuestions",
]

/** 占位空校验状态：新条目在 req-align 前是 unverified，而不是假装 pass。 */
export function pendingValidation(checks: Record<string, CheckStatus> = {}): ValidationState {
  const normalized: Record<string, CheckStatus> = {}
  for (const [key, value] of Object.entries(checks)) normalized[key] = value
  return { status: deduceValidationStatus(normalized), checks: normalized, notes: [] }
}

/** 由逐项 check 推导条目总状态：block > warn > unverified > pass。 */
export function deduceValidationStatus(checks: Record<string, CheckStatus>): ValidationStatus {
  const values = Object.values(checks)
  if (values.includes("block")) return "block"
  if (values.includes("warn")) return "warn"
  if (values.includes("unverified")) return "unverified"
  return "pass"
}

export function emptySpec(input: {
  specId: string
  requirement: RequirementBlock
  binding: BindingBlock
  generator?: string
}): ReqSpec {
  return {
    schemaVersion: SPEC_SCHEMA_VERSION,
    specId: input.specId,
    specVersion: 1,
    status: "draft",
    requirement: input.requirement,
    binding: input.binding,
    metrics: [],
    cleaningRules: [],
    qualityRules: [],
    freshness: [],
    dimensions: [],
    delivery: [],
    acceptance: [],
    openQuestions: [],
    trace: {
      docPath: null,
      deliveryMapPath: null,
      generatedAt: null,
      generator: input.generator ?? "req-doc@4.0.0",
      reviewRounds: 0,
      reviewVerdict: null,
      specHash: null,
      docHash: null,
    },
  }
}

// ── 稳定 ID ────────────────────────────────────────────────────────────

export const ID_PREFIX = {
  metrics: "M",
  cleaningRules: "C",
  qualityRules: "Q",
  freshness: "F",
  delivery: "D",
  acceptance: "A",
  openQuestions: "S",
} as const

export type IdSection = keyof typeof ID_PREFIX

const ID_RE = /^([A-Z])-(\d+)$/

export function parseId(value: unknown): { prefix: string; n: number } | null {
  if (typeof value !== "string") return null
  const match = ID_RE.exec(value.trim())
  if (!match) return null
  return { prefix: match[1], n: Number(match[2]) }
}

export function isIdFor(prefix: string, value: unknown): boolean {
  const parsed = parseId(value)
  return parsed?.prefix === prefix && parsed.n > 0
}

export function maxIdNumber(items: Array<{ id?: string }>, prefix: string): number {
  let max = 0
  for (const item of items) {
    const parsed = parseId(item.id)
    if (parsed?.prefix === prefix && parsed.n > max) max = parsed.n
  }
  return max
}

export function nextId(items: Array<{ id?: string }>, prefix: string): string {
  return `${prefix}-${maxIdNumber(items, prefix) + 1}`
}

/** 提议身份规范化：各身份段统一小写（EntityIdentity.normalizeSegment 的最小实现）。 */
export function normalizeProposedId(value: string): string {
  const text = String(value ?? "").trim()
  if (!text) return text
  const index = text.indexOf(":")
  const prefix = index >= 0 ? text.slice(0, index + 1) : ""
  const body = index >= 0 ? text.slice(index + 1) : text
  return (
    prefix +
    body
      .split("/")
      .map((segment) => segment.trim().toLowerCase().replace(/\s+/g, "_"))
      .join("/")
  )
}

// ── 规范化 JSON 与哈希 ─────────────────────────────────────────────────

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) result[key] = sortValue(record[key])
    return result
  }
  return value
}

export function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`
}

/**
 * 去掉哈希、时间戳与工作流状态字段后的规范 JSON：specHash 不包含自身、docHash、
 * generatedAt 与 status（draft/reviewed/final 是流程状态，不是事实内容）。
 * 这样渲染时写进文档头的 specHash 在 finalize 后仍然成立。
 */
export function specHashPayload(spec: ReqSpec): string {
  const clone = JSON.parse(JSON.stringify(spec)) as ReqSpec
  delete (clone.trace as Partial<TraceBlock>).specHash
  delete (clone.trace as Partial<TraceBlock>).docHash
  delete (clone.trace as Partial<TraceBlock>).generatedAt
  delete (clone as Partial<ReqSpec>).status
  return canonicalJson(clone)
}

export function computeSpecHash(spec: ReqSpec): string {
  return sha256Text(specHashPayload(spec))
}

export function computeDocHash(markdown: string): string {
  return sha256Text(markdown)
}

// ── 区块合并 ───────────────────────────────────────────────────────────

export type SpecIssue = {
  code: string
  severity: "error" | "warning"
  message: string
  ref?: string
  section?: SpecSection
  check?: string
}

export type MergeResult = {
  spec: ReqSpec
  issues: SpecIssue[]
  changed: boolean
  counts: Record<string, number>
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function countsOf(spec: ReqSpec): Record<string, number> {
  return {
    metrics: spec.metrics.length,
    cleaningRules: spec.cleaningRules.length,
    qualityRules: spec.qualityRules.length,
    freshness: spec.freshness.length,
    dimensions: spec.dimensions.length,
    delivery: spec.delivery.length,
    acceptance: spec.acceptance.length,
    openQuestions: spec.openQuestions.length,
  }
}

/**
 * 按 ID 合并数组区块；未带 ID 的条目自动分配下一个稳定 ID。
 * mode=replace 时整段替换（仍保留已给出的合法 ID）。
 */
function mergeArraySection<T extends { id?: string }>(
  spec: ReqSpec,
  section: IdSection,
  existing: T[],
  incoming: T[],
  mode: "merge" | "replace",
): { items: T[]; issues: SpecIssue[]; changed: boolean } {
  const issues: SpecIssue[] = []
  const prefix = ID_PREFIX[section]
  const result: T[] = mode === "replace" ? [] : existing.map((item) => clone(item))
  const byId = new Map<string, number>()
  result.forEach((item, index) => {
    if (item.id) byId.set(item.id, index)
  })
  const incomingIds = new Set<string>()
  for (const raw of incoming) {
    const item = clone(raw)
    if (item.id !== undefined && item.id !== null && item.id !== "") {
      if (incomingIds.has(item.id)) {
        issues.push({
          code: "E_SPEC_ID_COLLISION",
          severity: "error",
          message: `编号 ${item.id} 在同一 payload 中重复`,
          section,
          ref: item.id,
        })
      }
      incomingIds.add(item.id)
      if (!isIdFor(prefix, item.id)) {
        issues.push({
          code: "E_SPEC_ID_COLLISION",
          severity: "error",
          message: `编号 ${String(item.id)} 与区块 ${section} 的前缀 ${prefix}-n 不符`,
          section,
          ref: String(item.id),
        })
      }
      const index = byId.get(item.id)
      if (index !== undefined) {
        result[index] = item
      } else {
        if (mode === "merge" && result.some((entry) => entry.id === item.id)) {
          issues.push({
            code: "E_SPEC_ID_COLLISION",
            severity: "error",
            message: `编号 ${item.id} 在同一区块重复`,
            section,
            ref: item.id,
          })
        }
        byId.set(item.id, result.length)
        result.push(item)
      }
    } else {
      const assigned = nextId(result, prefix)
      item.id = assigned
      byId.set(assigned, result.length)
      result.push(item)
    }
  }
  const seen = new Set<string>()
  for (const item of result) {
    if (!item.id) continue
    if (seen.has(item.id)) {
      issues.push({
        code: "E_SPEC_ID_COLLISION",
        severity: "error",
        message: `编号 ${item.id} 在同一区块重复`,
        section,
        ref: item.id,
      })
    }
    seen.add(item.id)
  }
  const changed = canonicalJson(result) !== canonicalJson(existing)
  return { items: result, issues, changed }
}

export function mergeSpecSection(
  spec: ReqSpec,
  section: SpecSection,
  payload: unknown,
  mode: "merge" | "replace" = "merge",
): MergeResult {
  const next = clone(spec)
  const issues: SpecIssue[] = []
  let changed = false

  if (section === "requirement") {
    const patch = asRecord(payload)
    const before = canonicalJson(next.requirement)
    next.requirement = {
      ...next.requirement,
      ...(typeof patch.title === "string" ? { title: patch.title } : {}),
      ...(typeof patch.businessName === "string" ? { businessName: patch.businessName } : {}),
      ...(Array.isArray(patch.domainCodes)
        ? { domainCodes: patch.domainCodes.filter((item): item is string => typeof item === "string") }
        : {}),
      ...(typeof patch.userRequirement === "string" ? { userRequirement: patch.userRequirement } : {}),
      ...(typeof patch.requestedBy === "string" ? { requestedBy: patch.requestedBy } : {}),
    }
    changed = canonicalJson(next.requirement) !== before
    return { spec: next, issues, changed, counts: countsOf(next) }
  }

  const incoming = Array.isArray(payload) ? (payload as Array<Record<string, unknown>>) : []
  if (!Array.isArray(payload)) {
    issues.push({
      code: "E_SPEC_SCHEMA",
      severity: "error",
      message: `区块 ${section} 的 payload 必须是数组`,
      section,
    })
    return { spec: next, issues, changed: false, counts: countsOf(next) }
  }

  const normalized = incoming.map((item) => normalizeSectionItem(section, item))

  if (section === "dimensions") {
    const existing = next.dimensions
    const before = canonicalJson(existing)
    const map = new Map(existing.map((item) => [item.code, item]))
    for (const item of normalized as DimensionSpec[]) {
      map.set(item.code, { ...map.get(item.code), ...item })
    }
    next.dimensions = [...map.values()]
    changed = canonicalJson(next.dimensions) !== before
    return { spec: next, issues, changed, counts: countsOf(next) }
  }

  const key = section as Exclude<SpecSection, "requirement" | "dimensions">
  const typed = normalized as Array<{ id?: string }>
  const merged = mergeArraySection(next, key as IdSection, next[key] as Array<{ id?: string }>, typed, mode)
  ;(next as unknown as Record<string, unknown>)[key] = merged.items
  issues.push(...merged.issues)
  changed = merged.changed
  return { spec: next, issues, changed, counts: countsOf(next) }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

/** 把调用方给的最小候选补齐为固定字段（供 req-align / req-spec-write 共用）。 */
export function normalizeSpecItem<T = Record<string, unknown>>(section: SpecSection, item: Record<string, unknown>): T {
  return normalizeSectionItem(section, item) as T
}

/** 把调用方给的最小候选补齐为固定字段（缺字段保持空值，交给校验报错，不静默造假）。 */
function normalizeSectionItem(section: SpecSection, item: Record<string, unknown>): Record<string, unknown> {
  const base = clone(item)
  switch (section) {
    case "metrics": {
      base.assetId = str(base.assetId) ?? null
      base.proposedId = str(base.proposedId) ? normalizeProposedId(String(base.proposedId)) : null
      base.status = str(base.status) ?? (base.assetId ? "existing" : "proposed")
      base.provenance = normalizeProvenance(base.provenance)
      base.validation = normalizeValidation(base.validation)
      const computation = asRecord(base.computation)
      base.computation = {
        kind: str(computation.kind) ?? "agg",
        fn: str(computation.fn) ?? null,
        formula: str(computation.formula) ?? null,
        operands: Array.isArray(computation.operands) ? strArray(computation.operands) : null,
        nullHandling: str(computation.nullHandling) ?? null,
      }
      const source = asRecord(base.source)
      base.source = {
        table: str(source.table) ?? "",
        fields: strArray(source.fields),
        assetIds: strArray(source.assetIds),
      }
      base.timeBinding = normalizeTimeBinding(base.timeBinding)
      base.dimensions = Array.isArray(base.dimensions) ? base.dimensions : []
      return base
    }
    case "cleaningRules": {
      base.assetId = str(base.assetId) ?? null
      base.proposedId = str(base.proposedId) ? normalizeProposedId(String(base.proposedId)) : null
      base.status = str(base.status) ?? (base.assetId ? "existing" : "proposed")
      const target = asRecord(base.target)
      base.target = {
        table: str(target.table) ?? "",
        fields: strArray(target.fields),
        assetIds: strArray(target.assetIds),
      }
      base.params = asRecord(base.params)
      base.dependsOn = strArray(base.dependsOn)
      base.provenance = normalizeProvenance(base.provenance)
      base.validation = normalizeValidation(base.validation)
      return base
    }
    case "qualityRules": {
      base.assetId = str(base.assetId) ?? null
      base.proposedId = str(base.proposedId) ? normalizeProposedId(String(base.proposedId)) : null
      base.status = str(base.status) ?? (base.assetId ? "existing" : "proposed")
      base.targets = Array.isArray(base.targets) ? base.targets : []
      base.provenance = normalizeProvenance(base.provenance)
      base.validation = normalizeValidation(base.validation)
      return base
    }
    case "freshness": {
      const latency = asRecord(base.latency)
      base.latency = {
        target: str(latency.target) ?? "",
        deadlineLocalTime: str(latency.deadlineLocalTime) ?? "",
        maxDelayMinutes: typeof latency.maxDelayMinutes === "number" ? latency.maxDelayMinutes : 0,
      }
      base.appliesTo = Array.isArray(base.appliesTo) ? base.appliesTo : []
      base.dependsOnTasks = strArray(base.dependsOnTasks)
      base.conflicts = strArray(base.conflicts)
      base.validation = normalizeValidation(base.validation)
      return base
    }
    case "delivery": {
      base.assetId = str(base.assetId) ?? null
      base.proposedId = str(base.proposedId) ? normalizeProposedId(String(base.proposedId)) : null
      base.status = str(base.status) ?? (base.assetId ? "existing" : "proposed")
      base.deliveredTables = strArray(base.deliveredTables)
      base.metrics = strArray(base.metrics)
      base.validation = normalizeValidation(base.validation)
      return base
    }
    case "acceptance": {
      base.metrics = strArray(base.metrics)
      base.delivery = strArray(base.delivery)
      base.validation = normalizeValidation(base.validation)
      return base
    }
    case "openQuestions": {
      base.affects = strArray(base.affects)
      base.blocking = base.blocking === true
      base.status = str(base.status) ?? "open"
      base.proposedId = str(base.proposedId) ? normalizeProposedId(String(base.proposedId)) : null
      return base
    }
    default:
      return base
  }
}

function normalizeTimeBinding(value: unknown): MetricTimeBinding {
  const record = asRecord(value)
  const window = asRecord(record.window)
  return {
    eventTimeField: str(record.eventTimeField) ?? null,
    grain: str(record.grain) ?? null,
    timezone: str(record.timezone) ?? null,
    window: Object.keys(window).length > 0 ? { type: str(window.type), days: typeof window.days === "number" ? window.days : undefined } : null,
    partitionField: str(record.partitionField) ?? null,
  }
}

export function normalizeProvenance(value: unknown): Provenance {
  const record = asRecord(value)
  const source = str(record.source)
  const confidence = str(record.confidence)
  return {
    source:
      source === "ontology" || source === "user" || source === "inference" || source === "derived"
        ? source
        : "user",
    basis: strArray(record.basis),
    confidence: confidence === "high" || confidence === "medium" || confidence === "low" ? confidence : "medium",
  }
}

export function normalizeValidation(value: unknown): ValidationState {
  const record = asRecord(value)
  const status = str(record.status)
  const checks: Record<string, CheckStatus> = {}
  for (const [key, raw] of Object.entries(asRecord(record.checks))) {
    if (raw === "pass" || raw === "warn" || raw === "block" || raw === "unverified") checks[key] = raw
  }
  return {
    status:
      status === "pass" || status === "warn" || status === "block" || status === "unverified" ? status : "unverified",
    checks,
    notes: strArray(record.notes),
    ...(Array.isArray(record.evidence) ? { evidence: strArray(record.evidence) } : {}),
  }
}

export function factFingerprint(spec: ReqSpec): string {
  const payload: Record<string, unknown> = {}
  for (const section of FACT_SECTIONS) payload[section] = (spec as unknown as Record<string, unknown>)[section]
  payload.requirement = spec.requirement
  return canonicalJson(payload)
}

export function specCounts(spec: ReqSpec): Record<string, number> {
  return countsOf(spec)
}
