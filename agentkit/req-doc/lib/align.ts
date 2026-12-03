/**
 * req-align：候选条目与本体资产/业务 Schema/推理/图查询的对齐层。
 *
 * 纯函数只消费「已取回的事实」（semantic/context、business-schema、reasoning/infer、graph/query），
 * 因此可在单测里直接构造上下文；网络与降级由 tool/req-align.ts 负责。
 */
import type { ReasoningInferenceVO } from "../../shared/lib/ontology"
import {
  normalizeSpecItem,
  pendingValidation,
  type AcceptanceSpec,
  type CleaningRuleSpec,
  type DeliverySpec,
  type FreshnessSpec,
  type MetricSpec,
  type QualityRuleSpec,
  type ReqSpec,
  type SpecIssue,
  type ValidationState,
} from "./spec"
import {
  DEFAULT_VOCAB,
  validateCleaningRule,
  validateDelivery,
  validateFreshness,
  validateMetric,
  validateQualityRule,
  type SpecContext,
} from "./spec-validate"

export type AlignSection = "metric" | "cleaning" | "quality" | "freshness" | "delivery" | "acceptance"

const SECTION_TO_SPEC: Record<AlignSection, "metrics" | "cleaningRules" | "qualityRules" | "freshness" | "delivery" | "acceptance"> = {
  metric: "metrics",
  cleaning: "cleaningRules",
  quality: "qualityRules",
  freshness: "freshness",
  delivery: "delivery",
  acceptance: "acceptance",
}

export type ExternalFinding = {
  code: string
  message: string
  refs: string[]
}

export type AlignInput = {
  section: AlignSection
  items: Array<Record<string, unknown>>
  spec: ReqSpec
  ctx: SpecContext
  reasoning?: ReasoningInferenceVO[]
  graphFindings?: ExternalFinding[]
  strict?: boolean
  evidencePath?: string
}

export type AlignedItem<T> = T & { validation: ValidationState }

export type AlignExpectation = {
  required: string[]
  template: Record<string, unknown>
  vocabulary: Record<string, string[]>
}

export type AlignResult = {
  section: AlignSection
  items: AlignedItem<Record<string, unknown>>[]
  issues: SpecIssue[]
  summary: Record<"pass" | "warn" | "block" | "unverified", number>
  gaps: Array<{ code: string; ref: string; message: string; blocking: boolean }>
  /** block 时的可行动模板与词表（命中 COMMON_PRIORITY_KEYS.expected，截断也会保留）。 */
  expected?: AlignExpectation
}

/**
 * 清洗/质检候选的期望结构：模型常见错误是把字段写成 rule/targetTable/targetFields、
 * 或用了词表外的 phase/action/ruleType。这里把必填项、模板和允许枚举一并返回，
 * 让模型按 expected 一次修正，而不是反复试探或直接跳过（req-20261203-203615 教训）。
 */
function expectationFor(section: AlignSection, ctx: SpecContext): AlignExpectation | undefined {
  const vocab = { ...DEFAULT_VOCAB, ...(ctx.vocabulary ?? {}) }
  if (section === "cleaning") {
    return {
      required: [
        "id",
        "ruleCode",
        "phase",
        "action",
        "target{table,fields,assetIds}",
        "scope",
        "params",
        "idempotency",
        "materialization",
        "provenance{source,basis,confidence}",
        "status",
      ],
      template: {
        id: "C-1",
        assetId: null,
        proposedId: "clean-order-status-normalize",
        status: "proposed",
        ruleCode: "order_status_normalize",
        phase: "map-code",
        action: "map",
        target: { table: "<装载表名>", fields: ["<列名>"], assetIds: [] },
        scope: "field",
        params: { rulesetCode: "<表级规则集编码>", cleaningVersion: "v1" },
        idempotency: "idempotent",
        materialization: "logical",
        provenance: { source: "user", basis: ["<来源表/字段注释或用户需求原文>"], confidence: "medium" },
      },
      vocabulary: {
        phase: vocab.cleaningPhases,
        action: vocab.cleaningActions,
        scope: ["row", "field", "both"],
        idempotency: ["idempotent", "pin-required", "non-idempotent"],
        materialization: ["logical", "materialized"],
        status: ["existing", "proposed"],
      },
    }
  }
  if (section === "quality") {
    return {
      required: [
        "id",
        "ruleType",
        "targets[{kind,assetId|ref}]",
        "severity",
        "remediation",
        "trigger",
        "provenance{source,basis,confidence}",
        "status",
      ],
      template: {
        id: "Q-1",
        assetId: null,
        proposedId: "qual-order-pk",
        status: "proposed",
        ruleType: "UNIQUE",
        targets: [{ kind: "SourceField", assetId: "<字段 assetId>" }],
        severity: "P0",
        expression: "COUNT(order_id)=COUNT(DISTINCT order_id)",
        threshold: null,
        remediation: "拦截并告警",
        trigger: "on-load",
        provenance: { source: "user", basis: ["<来源表/字段注释或用户需求原文>"], confidence: "medium" },
      },
      vocabulary: {
        ruleType: vocab.qualityRuleTypes,
        remediation: vocab.remediationActions,
        severity: ["P0", "P1", "P2"],
        trigger: ["on-load", "periodic"],
        status: ["existing", "proposed"],
      },
    }
  }
  return undefined
}

function itemRefs(section: AlignSection, item: Record<string, unknown>): string[] {
  const refs = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value === "string" && value) refs.add(value)
  }
  add(item.id)
  add(item.assetId)
  add(item.proposedId)
  add(item.code)
  add(item.ruleCode)
  add(item.ruleType)
  if (section === "metric") {
    const source = item.source as { table?: string; assetIds?: string[] } | undefined
    add(source?.table)
    for (const id of source?.assetIds ?? []) add(id)
    for (const dimension of (item.dimensions as Array<{ assetId?: string; code?: string }> | undefined) ?? []) {
      add(dimension.assetId)
      add(dimension.code)
    }
    add((item.timeBinding as { eventTimeField?: string } | undefined)?.eventTimeField)
  }
  if (section === "cleaning") {
    const target = item.target as { table?: string; assetIds?: string[] } | undefined
    add(target?.table)
    for (const id of target?.assetIds ?? []) add(id)
  }
  if (section === "quality") {
    for (const target of (item.targets as Array<{ assetId?: string; ref?: string }> | undefined) ?? []) {
      add(target.assetId)
      add(target.ref)
    }
  }
  if (section === "delivery") {
    for (const table of (item.deliveredTables as string[] | undefined) ?? []) add(table)
    for (const metric of (item.metrics as string[] | undefined) ?? []) add(metric)
  }
  if (section === "acceptance") {
    for (const metric of (item.metrics as string[] | undefined) ?? []) add(metric)
  }
  return [...refs]
}

function matches(refs: string[], values: Array<string | undefined>): boolean {
  return values.some((value) => value !== undefined && value !== "" && refs.some((ref) => ref === value || ref.endsWith(`/${value}`) || value.endsWith(`/${ref}`)))
}

function applyReasoning(
  section: AlignSection,
  validation: ValidationState,
  item: Record<string, unknown>,
  reasoning: ReasoningInferenceVO[],
  strict: boolean,
): void {
  const refs = itemRefs(section, item)
  for (const inference of reasoning) {
    if (!matches(refs, [inference.subject, inference.object])) continue
    const confidence = typeof inference.confidence === "number" ? inference.confidence : 0
    if (confidence < 0.6) continue
    const text = `${inference.rule}（置信 ${inference.confidence}）：${inference.explanation}`
    if (confidence < 0.9) {
      validation.notes.push(`推理补充（待确认，中置信）：${text}`)
      continue
    }
    validation.notes.push(`推理补充（待确认）：${text}`)
    if (inference.rule === "RDFS_DOMAIN" || inference.rule === "RDFS_RANGE" || inference.rule === "DANGLING_REFERENCE") {
      validation.checks.domainRange = strict ? "block" : "warn"
    }
  }
}

function applyGraph(
  section: AlignSection,
  validation: ValidationState,
  item: Record<string, unknown>,
  findings: ExternalFinding[],
  strict: boolean,
): void {
  const refs = itemRefs(section, item)
  for (const finding of findings) {
    if (!matches(refs, finding.refs)) continue
    validation.notes.push(`图校验 ${finding.code}：${finding.message}`)
    validation.checks.domainRange = strict ? "block" : "warn"
  }
}

function finalizeStatus(validation: ValidationState): ValidationState {
  const values = Object.values(validation.checks)
  validation.status = values.includes("block")
    ? "block"
    : values.includes("warn")
      ? "warn"
      : values.includes("unverified")
        ? "unverified"
        : values.length > 0
          ? "pass"
          : "unverified"
  return validation
}

export function alignSection(input: AlignInput): AlignResult {
  const specKey = SECTION_TO_SPEC[input.section]
  const issues: SpecIssue[] = []
  const aligned: AlignedItem<Record<string, unknown>>[] = []

  for (const raw of input.items) {
    const normalized = normalizeSpecItem<Record<string, unknown>>(specKey, raw)
    let validation: ValidationState = pendingValidation()
    if (input.section === "metric") {
      const metric = normalized as unknown as MetricSpec
      const result = validateMetric(metric, input.ctx)
      validation = result.validation
      issues.push(...result.issues)
    } else if (input.section === "cleaning") {
      const rule = normalized as unknown as CleaningRuleSpec
      const result = validateCleaningRule(rule, input.ctx)
      validation = result.validation
      issues.push(...result.issues)
    } else if (input.section === "quality") {
      const rule = normalized as unknown as QualityRuleSpec
      const result = validateQualityRule(rule, input.ctx)
      validation = result.validation
      issues.push(...result.issues)
    } else if (input.section === "freshness") {
      const item = normalized as unknown as FreshnessSpec
      const result = validateFreshness(item, input.ctx, input.spec)
      validation = result.validation
      issues.push(...result.issues)
    } else if (input.section === "delivery") {
      const item = normalized as unknown as DeliverySpec
      const result = validateDelivery(item, input.ctx, input.spec)
      validation = result.validation
      issues.push(...result.issues)
    } else {
      const item = normalized as unknown as AcceptanceSpec
      if (!item.criterion) {
        issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: `验收项 ${item.id ?? "(未编号)"} 缺少 criterion`, section: "acceptance" })
        validation.checks.schema = "block"
      }
      if (!["P0", "P1", "P2"].includes(item.priority)) {
        issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: `验收项 ${item.id ?? "(未编号)"} priority 非法`, section: "acceptance" })
        validation.checks.schema = "block"
      }
      for (const metricRef of item.metrics) {
        if (!input.spec.metrics.some((metric) => metric.id === metricRef)) {
          issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: `验收项 ${item.id} 引用不存在的指标 ${metricRef}`, section: "acceptance" })
          validation.checks.metrics = "block"
        }
      }
      if (item.priority === "P0" && item.metrics.length === 0) {
        issues.push({ code: "E_ACCEPTANCE_COVERAGE_GAP", severity: "warning", message: `P0 验收项 ${item.id} 未覆盖指标`, section: "acceptance" })
        validation.checks.coverage = "warn"
      }
    }
    if (input.reasoning && input.reasoning.length > 0) {
      applyReasoning(input.section, validation, normalized, input.reasoning, input.strict === true)
    }
    if (input.graphFindings && input.graphFindings.length > 0) {
      applyGraph(input.section, validation, normalized, input.graphFindings, input.strict === true)
    }
    if (input.evidencePath) {
      validation.evidence = [...(validation.evidence ?? []), input.evidencePath]
    }
    finalizeStatus(validation)
    if (input.strict === true && validation.status === "warn") {
      validation.checks.strict = "block"
      validation.status = "block"
      validation.notes.push("strict：warning 按 block 处理")
    }
    aligned.push({ ...normalized, validation })
  }

  const summary = { pass: 0, warn: 0, block: 0, unverified: 0 }
  for (const item of aligned) summary[item.validation.status] += 1

  const gaps = aligned
    .filter((item) => item.validation.status !== "pass")
    .map((item) => ({
      code: item.validation.status === "block" ? "E_ALIGN_BLOCK" : `W_ALIGN_${item.validation.status.toUpperCase()}`,
      ref: String(item.id ?? ""),
      message: `${String(item.id ?? item.name ?? item.code ?? "(未编号)")} 校验状态 ${item.validation.status}`,
      blocking: item.validation.status === "block",
    }))

  const expected = expectationFor(input.section, input.ctx)
  return { section: input.section, items: aligned, issues, summary, gaps, ...(expected ? { expected } : {}) }
}

/** 从本体模型构造校验上下文（req-align / req-spec-write 共用）。 */
export function specContextFromModel(model: {
  tables: Array<{
    assetId: string
    name: string
    display: string
    fields: Array<{ id?: string; column: string; type?: string }>
  }>
  metrics: Array<{
    assetId: string
    code: string
    name?: string
    caliber?: string
    unit?: string
    refresh?: string
    indicatorKind?: string
    sourceTable?: string
    sourceFields?: string[]
    computation?: { kind?: string; agg?: string; formula?: string; nullHandling?: string }
  }>
  tasks?: Array<{ assetId: string }>
  cleaningRules?: Array<{ assetId: string }>
  qualityRules?: { items?: Array<{ assetId: string }> }
}): SpecContext {
  return {
    tables: model.tables.map((table) => ({
      assetId: table.assetId,
      name: table.name,
      display: table.display,
      fields: table.fields.map((field) => ({ id: field.id, column: field.column, type: field.type })),
    })),
    metricAssets: model.metrics.map((metric) => ({
      assetId: metric.assetId,
      code: metric.code,
      name: metric.name,
      caliber: metric.caliber,
      unit: metric.unit,
      refresh: metric.refresh,
      indicatorKind: metric.indicatorKind,
      sourceTable: metric.sourceTable,
      sourceFields: metric.sourceFields,
      computation: metric.computation
        ? {
            kind: metric.computation.kind,
            fn: metric.computation.agg,
            formula: metric.computation.formula,
            nullHandling: metric.computation.nullHandling,
          }
        : undefined,
    })),
    taskAssetIds: model.tasks?.map((task) => task.assetId),
    cleaningAssetIds: model.cleaningRules?.map((rule) => rule.assetId),
    qualityAssetIds: model.qualityRules?.items?.map((item) => item.assetId),
  }
}
