/**
 * 需求规格的确定性校验（schema + 引用 + 业务语义）。
 *
 * 规则全部来自 docs/req-doc-agent-design.md 3.4–3.8 与 7.2：这里只做「能从 spec 与
 * 本体事实机械判定」的部分；推理类检查由 req-align 的 reasoning/graph 证据补充，不在此处
 * 假装等价。校验结果是 SpecIssue[]，工具层转成 findings 写入 review 与 handoff。
 */
import {
  deduceValidationStatus,
  type CheckStatus,
  type CleaningRuleSpec,
  type DeliverySpec,
  type FreshnessSpec,
  type MetricSpec,
  type OpenQuestionSpec,
  type QualityRuleSpec,
  type ReqSpec,
  type SpecIssue,
  type ValidationState,
} from "./spec"

export type Vocab = {
  metricUnits: string[]
  refreshFrequencies: string[]
  cleaningPhases: string[]
  cleaningActions: string[]
  qualityRuleTypes: string[]
  remediationActions: string[]
  additivity: string[]
  indicatorKinds: string[]
  directions: string[]
  questionCategories: string[]
  grains: string[]
}

export const DEFAULT_VOCAB: Vocab = {
  metricUnits: ["元", "万元", "个", "人", "次", "%", "‰", "小时", "天", "件", "单", "笔", "台", "GB", "MB"],
  refreshFrequencies: ["realtime", "hourly", "daily", "weekly", "monthly", "quarterly", "yearly", "T+1", "T+0"],
  cleaningPhases: [
    "fill-missing-key",
    "fill-missing-nonkey",
    "deduplicate",
    "normalize-format",
    "filter-invalid",
    "map-code",
    "unit-convert",
    "mask-sensitive",
    "custom",
  ],
  cleaningActions: [
    "fill-missing",
    "drop-duplicate",
    "trim",
    "normalize",
    "filter",
    "map",
    "convert",
    "mask",
    "custom",
  ],
  qualityRuleTypes: [
    "NOT_NULL",
    "UNIQUE",
    "RANGE",
    "ENUM",
    "REGEX",
    "REFERENTIAL_INTEGRITY",
    "ROW_COUNT",
    "CONSISTENCY",
    "TIMELINESS",
    "COMPLETENESS",
    "CUSTOM",
  ],
  remediationActions: ["回填默认值并告警", "拦截并告警", "标记隔离", "重跑上游", "人工复核", "告警", "忽略并记录"],
  additivity: ["additive", "semi_additive", "non_additive"],
  indicatorKinds: ["atomic", "derived", "composite"],
  directions: ["higher_better", "lower_better", "neutral", "target_range"],
  questionCategories: [
    "caliber",
    "data-availability",
    "data-quality",
    "source-attribution",
    "scope",
    "sla",
    "permission-compliance",
    "technical",
    "quality-gap",
    "other",
  ],
  grains: ["minute", "hour", "day", "week", "month", "quarter", "year"],
}

export type SpecTableFact = {
  assetId?: string
  name: string
  display?: string
  fields: Array<{ id?: string; column: string; type?: string }>
}

export type SpecMetricFact = {
  assetId: string
  code: string
  name?: string
  caliber?: string
  unit?: string
  refresh?: string
  indicatorKind?: string
  sourceTable?: string
  sourceFields?: string[]
  computation?: { kind?: string; fn?: string; formula?: string; nullHandling?: string }
}

export type SpecJoinFact = { fromTable?: string; toTable?: string; status: string }

/** 校验上下文：全部来自 run 固定的发布版；缺省字段代表「该项不可判定」，不得当成通过。 */
export type SpecContext = {
  tables: SpecTableFact[]
  metricAssets: SpecMetricFact[]
  cleaningAssetIds?: string[]
  qualityAssetIds?: string[]
  taskAssetIds?: string[]
  joins?: SpecJoinFact[]
  enumIndex?: Record<string, string[]>
  vocabulary?: Partial<Vocab>
  /** 以下检查在上下文中登记时才执行；未登记标记 unverified。 */
  dataAvailabilityVerified?: boolean
}

export type ItemValidationResult = {
  validation: ValidationState
  issues: SpecIssue[]
}

function check(checks: Record<string, CheckStatus>, key: string, status: CheckStatus): void {
  const previous = checks[key]
  const order: CheckStatus[] = ["pass", "unverified", "warn", "block"]
  if (!previous || order.indexOf(status) > order.indexOf(previous)) checks[key] = status
}

function issue(
  issues: SpecIssue[],
  code: string,
  message: string,
  ref: string | undefined,
  section: SpecIssue["section"],
  checkCode?: string,
): void {
  issues.push({ code, severity: "error", message, ref, section, check: checkCode })
}

function normalizeRefresh(value: string | undefined): string {
  const text = String(value ?? "").trim().toLowerCase()
  if (text === "t+1" || text === "t+0" || text === "d" || text === "day") return "daily"
  if (text === "h" || text === "hour") return "hourly"
  if (text === "m" || text === "minute" || text === "realtime" || text === "real-time") return "realtime"
  if (text === "w" || text === "week") return "weekly"
  if (text === "mon" || text === "month") return "monthly"
  return text
}

const REFRESH_RANK: Record<string, number> = {
  realtime: 1,
  hourly: 2,
  daily: 3,
  weekly: 4,
  monthly: 5,
  quarterly: 6,
  yearly: 7,
}

const GRAIN_RANK: Record<string, number> = {
  minute: 1,
  hour: 2,
  day: 3,
  week: 4,
  month: 5,
  quarter: 6,
  year: 7,
}

function findTable(ctx: SpecContext, value: string): SpecTableFact | undefined {
  const text = String(value ?? "").trim()
  if (!text) return undefined
  return ctx.tables.find(
    (table) =>
      table.name === text ||
      table.display === text ||
      table.assetId === text ||
      (table.display ? table.display.endsWith(`.${text}`) : false),
  )
}

export function validateMetric(metric: MetricSpec, ctx: SpecContext): ItemValidationResult {
  const issues: SpecIssue[] = []
  const checks: Record<string, CheckStatus> = {}
  const vocab: Vocab = { ...DEFAULT_VOCAB, ...(ctx.vocabulary ?? {}) }
  const ref = metric.id

  for (const [field, value] of Object.entries({
    id: metric.id,
    code: metric.code,
    name: metric.name,
    caliber: metric.caliber,
    unit: metric.unit,
    additivity: metric.additivity,
    refresh: metric.refresh,
    status: metric.status,
    indicatorKind: metric.indicatorKind,
  })) {
    if (typeof value !== "string" || value.trim() === "") {
      issue(issues, "E_SPEC_SCHEMA", `指标 ${ref} 缺少必填字段 ${field}`, ref, "metrics", "schema")
      check(checks, "schema", "block")
    }
  }
  if (metric.status === "existing" && !metric.assetId) {
    issue(issues, "E_SPEC_SCHEMA", `指标 ${ref} 标记 existing 但缺少 assetId`, ref, "metrics", "assetExists")
    check(checks, "assetExists", "block")
  }
  if (metric.status === "proposed" && !metric.proposedId) {
    issue(issues, "E_SPEC_SCHEMA", `指标 ${ref} 标记 proposed 但缺少 proposedId`, ref, "metrics", "assetExists")
    check(checks, "assetExists", "block")
  }

  const asset = ctx.metricAssets.find(
    (item) => item.assetId === metric.assetId || (metric.status === "existing" && item.code === metric.code),
  )
  if (metric.status === "existing") {
    if (!asset) {
      issue(issues, "E_METRIC_SOURCE_UNKNOWN", `指标 ${ref} 的 assetId=${metric.assetId} 不在本次发布版中`, ref, "metrics", "assetExists")
      check(checks, "assetExists", ctx.metricAssets.length > 0 ? "block" : "unverified")
    } else {
      check(checks, "assetExists", "pass")
      if (asset.caliber !== undefined && metric.caliber !== asset.caliber) {
        issue(
          issues,
          "E_METRIC_CALIBER_DRIFT",
          `指标 ${ref}（${metric.code}）口径与发布版不一致：spec="${metric.caliber}"，发布版="${asset.caliber}"`,
          ref,
          "metrics",
          "caliber",
        )
        check(checks, "caliber", "block")
      } else {
        check(checks, "caliber", "pass")
      }
      if (asset.unit && metric.unit !== asset.unit) {
        issue(issues, "E_UNIT_NOT_IN_VOCAB", `指标 ${ref} 单位 ${metric.unit} 与发布版 ${asset.unit} 不一致`, ref, "metrics", "unit")
        check(checks, "unit", "block")
      }
    }
  }
  if (!vocab.metricUnits.includes(metric.unit)) {
    issue(issues, "E_UNIT_NOT_IN_VOCAB", `指标 ${ref} 单位「${metric.unit}」不在 metricUnits 词表`, ref, "metrics", "unit")
    check(checks, "unit", "block")
  } else {
    check(checks, "unit", "pass")
  }
  if (!vocab.additivity.includes(metric.additivity)) {
    issue(issues, "E_ADDITIVITY_INVALID", `指标 ${ref} additivity=${metric.additivity} 非法`, ref, "metrics", "additivity")
    check(checks, "additivity", "block")
  }
  if (!vocab.refreshFrequencies.map(normalizeRefresh).includes(normalizeRefresh(metric.refresh))) {
    issue(issues, "E_TIME_GRAIN_CONFLICT", `指标 ${ref} refresh=${metric.refresh} 不在 refreshFrequencies 词表`, ref, "metrics", "timeBinding")
    check(checks, "timeBinding", "block")
  }

  // computation
  const computation = metric.computation
  if (computation.kind === "agg" && !computation.fn) {
    issue(issues, "E_COMPUTATION_INCOMPLETE", `指标 ${ref} 的 agg 计算缺少 fn`, ref, "metrics", "computation")
    check(checks, "computation", "block")
  }
  if ((computation.kind === "derived" || computation.kind === "expr") && !computation.formula) {
    issue(issues, "E_COMPUTATION_INCOMPLETE", `指标 ${ref} 的 ${computation.kind} 计算缺少 formula`, ref, "metrics", "computation")
    check(checks, "computation", "block")
  }
  if ((computation.formula ?? "").includes("/") && !computation.nullHandling) {
    issue(issues, "E_DIVISION_NULL_HANDLING", `指标 ${ref} 公式含除法但未声明空值处理`, ref, "metrics", "computation")
    check(checks, "computation", "block")
  }
  const compatible =
    (metric.indicatorKind === "atomic" && computation.kind === "agg") ||
    (metric.indicatorKind === "derived" && computation.kind === "derived") ||
    (metric.indicatorKind === "composite" && (computation.kind === "derived" || computation.kind === "expr"))
  if (!compatible) {
    issue(
      issues,
      "E_INDICATOR_KIND_INVALID",
      `指标 ${ref} indicatorKind=${metric.indicatorKind} 与 computation.kind=${computation.kind} 不兼容`,
      ref,
      "metrics",
      "indicatorKind",
    )
    check(checks, "indicatorKind", "block")
  } else {
    check(checks, "indicatorKind", "pass")
  }

  // source table / fields
  const table = findTable(ctx, metric.source.table)
  if (!table) {
    issue(issues, "E_METRIC_SOURCE_UNKNOWN", `指标 ${ref} 来源表 ${metric.source.table} 不在本次装载清单`, ref, "metrics", "fieldAlignment")
    check(checks, "fieldAlignment", ctx.tables.length > 0 ? "block" : "unverified")
  } else {
    let aligned = true
    for (const field of metric.source.fields) {
      if (!table.fields.some((item) => item.column === field)) {
        aligned = false
        issue(issues, "E_FIELD_NOT_IN_TABLE", `指标 ${ref} 来源列 ${field} 不存在于表 ${table.display ?? table.name}`, ref, "metrics", "fieldAlignment")
      }
    }
    check(checks, "fieldAlignment", aligned ? "pass" : "block")
  }
  if (metric.source.fields.length === 0) {
    issue(issues, "E_METRIC_SOURCE_UNKNOWN", `指标 ${ref} 没有来源列`, ref, "metrics", "fieldAlignment")
    check(checks, "fieldAlignment", "block")
  }

  // time binding: grain 细于刷新频率时数据无法按时产出
  const grainRank = GRAIN_RANK[String(metric.timeBinding.grain ?? "").toLowerCase()]
  const refreshRank = REFRESH_RANK[normalizeRefresh(metric.refresh)]
  if (grainRank !== undefined && refreshRank !== undefined && grainRank < refreshRank) {
    issue(
      issues,
      "E_TIME_GRAIN_CONFLICT",
      `指标 ${ref} 粒度 ${metric.timeBinding.grain} 细于刷新频率 ${metric.refresh}`,
      ref,
      "metrics",
      "timeBinding",
    )
    check(checks, "timeBinding", "block")
  } else {
    check(checks, "timeBinding", "pass")
  }

  // dimensions enum
  let enumStatus: CheckStatus = "pass"
  for (const dimension of metric.dimensions ?? []) {
    const registered = ctx.enumIndex?.[dimension.assetId ?? dimension.code]
    if (!registered || registered.length === 0) {
      if (dimension.resolution === "ENUM_OK") enumStatus = "warn"
      else {
        enumStatus = enumStatus === "block" ? "block" : "warn"
        issue(
          issues,
          "E_ENUM_NOT_MEMBER",
          `指标 ${ref} 的维度 ${dimension.code} 未命中登记枚举（不自动 LIKE 猜测）`,
          ref,
          "metrics",
          "enum",
        )
      }
      continue
    }
    for (const value of dimension.enumValues ?? []) {
      if (!registered.includes(value)) {
        enumStatus = "block"
        issue(issues, "E_ENUM_NOT_MEMBER", `指标 ${ref} 的维度 ${dimension.code} 值「${value}」不是登记枚举`, ref, "metrics", "enum")
      }
    }
  }
  check(checks, "enum", enumStatus)

  if (metric.provenance.basis.length === 0) {
    issue(issues, "E_SPEC_SCHEMA", `指标 ${ref} 缺少 provenance.basis（语义断言必须有依据）`, ref, "metrics", "provenance")
    check(checks, "provenance", "block")
  } else {
    check(checks, "provenance", "pass")
  }

  const status = deduceValidationStatus(checks)
  return { validation: { status, checks, notes: [], evidence: [] }, issues }
}

export function validateCleaningRule(rule: CleaningRuleSpec, ctx: SpecContext): ItemValidationResult {
  const issues: SpecIssue[] = []
  const checks: Record<string, CheckStatus> = {}
  const vocab: Vocab = { ...DEFAULT_VOCAB, ...(ctx.vocabulary ?? {}) }
  const ref = rule.id

  for (const [field, value] of Object.entries({
    id: rule.id,
    ruleCode: rule.ruleCode,
    phase: rule.phase,
    action: rule.action,
    scope: rule.scope,
    idempotency: rule.idempotency,
    materialization: rule.materialization,
  })) {
    if (typeof value !== "string" || value.trim() === "") {
      issue(issues, "E_SPEC_SCHEMA", `清洗规则 ${ref} 缺少必填字段 ${field}`, ref, "cleaningRules", "schema")
      check(checks, "schema", "block")
    }
  }
  if (!vocab.cleaningPhases.includes(rule.phase)) {
    issue(issues, "E_CLEANING_PHASE_INVALID", `清洗规则 ${ref} phase=${rule.phase} 不在 cleaningPhases 词表（允许：${vocab.cleaningPhases.join(" / ")}）`, ref, "cleaningRules", "phase")
    check(checks, "phase", "block")
  } else check(checks, "phase", "pass")
  if (!vocab.cleaningActions.includes(rule.action)) {
    issue(issues, "E_CLEANING_ACTION_INVALID", `清洗规则 ${ref} action=${rule.action} 不在 cleaningActions 词表（允许：${vocab.cleaningActions.join(" / ")}）`, ref, "cleaningRules", "action")
    check(checks, "action", "block")
  } else check(checks, "action", "pass")

  const target = rule.target ?? { table: "", fields: [], assetIds: [] }
  if (!target.table) {
    issue(issues, "E_CLEANING_TARGET_MISSING", `清洗规则 ${ref} 缺少 target.table（模板：target:{table:"<装载表名>",fields:["<列名>"],assetIds:["<字段 assetId>"]}）`, ref, "cleaningRules", "targetField")
    check(checks, "targetField", ctx.tables.length > 0 ? "block" : "unverified")
  } else {
    const table = findTable(ctx, target.table)
    if (!table) {
      issue(issues, "E_CLEANING_TARGET_MISSING", `清洗规则 ${ref} 目标表 ${target.table} 不在装载清单`, ref, "cleaningRules", "targetField")
      check(checks, "targetField", ctx.tables.length > 0 ? "block" : "unverified")
    } else {
      let ok = true
      for (const field of target.fields ?? []) {
        if (!table.fields.some((item) => item.column === field)) {
          ok = false
          issue(issues, "E_CLEANING_TARGET_MISSING", `清洗规则 ${ref} 目标列 ${field} 不存在于表 ${table.display ?? table.name}`, ref, "cleaningRules", "targetField")
        }
      }
      check(checks, "targetField", ok ? "pass" : "block")
    }
  }
  if (!["row", "field", "both"].includes(rule.scope)) {
    issue(issues, "E_SPEC_SCHEMA", `清洗规则 ${ref} scope=${rule.scope} 非法（允许：row / field / both）`, ref, "cleaningRules", "scope")
    check(checks, "scope", "block")
  }
  if (!["idempotent", "pin-required", "non-idempotent"].includes(rule.idempotency)) {
    issue(issues, "E_SPEC_SCHEMA", `清洗规则 ${ref} idempotency=${rule.idempotency} 非法（允许：idempotent / pin-required / non-idempotent）`, ref, "cleaningRules", "idempotency")
    check(checks, "idempotency", "block")
  } else check(checks, "idempotency", "pass")
  if (!["logical", "materialized"].includes(rule.materialization)) {
    issue(issues, "E_SPEC_SCHEMA", `清洗规则 ${ref} materialization=${rule.materialization} 非法（允许：logical / materialized）`, ref, "cleaningRules", "materialization")
    check(checks, "materialization", "block")
  } else if (rule.materialization === "materialized" && !rule.outputTable) {
    issue(issues, "E_SPEC_SCHEMA", `清洗规则 ${ref} 物化但未给 outputTable`, ref, "cleaningRules", "materialization")
    check(checks, "materialization", "block")
  } else check(checks, "materialization", "pass")
  if (rule.status === "existing" && !rule.assetId) {
    issue(issues, "E_SPEC_SCHEMA", `清洗规则 ${ref} 标记 existing 但缺少 assetId`, ref, "cleaningRules", "assetExists")
    check(checks, "assetExists", "block")
  }
  if ((rule.provenance?.basis?.length ?? 0) === 0) {
    issue(issues, "E_SPEC_SCHEMA", `清洗规则 ${ref} 缺少 provenance.basis（至少 1 条，引用来源表/字段注释或用户需求原文）`, ref, "cleaningRules", "provenance")
    check(checks, "provenance", "block")
  } else check(checks, "provenance", "pass")

  const status = deduceValidationStatus(checks)
  return { validation: { status, checks, notes: [], evidence: [] }, issues }
}

export function validateQualityRule(rule: QualityRuleSpec, ctx: SpecContext): ItemValidationResult {
  const issues: SpecIssue[] = []
  const checks: Record<string, CheckStatus> = {}
  const vocab: Vocab = { ...DEFAULT_VOCAB, ...(ctx.vocabulary ?? {}) }
  const ref = rule.id

  if (!rule.ruleType || !vocab.qualityRuleTypes.includes(rule.ruleType)) {
    issue(issues, "E_QUALITY_RULE_TYPE_INVALID", `质检规则 ${ref} ruleType=${rule.ruleType} 不在 qualityRuleTypes 词表（允许：${vocab.qualityRuleTypes.join(" / ")}）`, ref, "qualityRules", "ruleType")
    check(checks, "ruleType", "block")
  } else check(checks, "ruleType", "pass")
  if (!["P0", "P1", "P2"].includes(rule.severity)) {
    issue(issues, "E_SPEC_SCHEMA", `质检规则 ${ref} severity=${rule.severity} 非法（允许：P0 / P1 / P2）`, ref, "qualityRules", "severity")
    check(checks, "severity", "block")
  }
  const targets = rule.targets ?? []
  if (targets.length === 0) {
    issue(issues, "E_QUALITY_TARGET_INVALID", `质检规则 ${ref} 没有目标（模板：targets:[{kind:"SourceEntity"|"SourceField"|"Metric"|"LineageEdge",assetId:"<资产 ID>"}]）`, ref, "qualityRules", "target")
    check(checks, "target", "block")
  } else {
    let ok = true
    for (const target of targets) {
      if (!["SourceEntity", "SourceField", "Metric", "LineageEdge"].includes(target.kind)) {
        ok = false
        issue(issues, "E_QUALITY_TARGET_INVALID", `质检规则 ${ref} 目标类型 ${target.kind} 不受支持`, ref, "qualityRules", "target")
      }
      const identifier = target.assetId ?? target.ref ?? ""
      if (!identifier) {
        ok = false
        issue(issues, "E_QUALITY_TARGET_INVALID", `质检规则 ${ref} 目标缺少 assetId/ref`, ref, "qualityRules", "target")
      } else if (ctx.tables.length > 0 && /^table:/.test(identifier) && !ctx.tables.some((table) => table.assetId === identifier)) {
        ok = false
        issue(issues, "E_QUALITY_TARGET_INVALID", `质检规则 ${ref} 目标 ${identifier} 不在本次发布版`, ref, "qualityRules", "target")
      }
    }
    check(checks, "target", ok ? "pass" : "block")
  }
  if (!rule.remediation || !vocab.remediationActions.includes(rule.remediation)) {
    issue(issues, "E_REMEDIATION_INVALID", `质检规则 ${ref} remediation「${rule.remediation}」不在词表（允许：${vocab.remediationActions.join(" / ")}）`, ref, "qualityRules", "remediation")
    check(checks, "remediation", "block")
  } else check(checks, "remediation", "pass")
  if (!["on-load", "periodic"].includes(rule.trigger)) {
    issue(issues, "E_SPEC_SCHEMA", `质检规则 ${ref} trigger=${rule.trigger} 非法（允许：on-load / periodic）`, ref, "qualityRules", "trigger")
    check(checks, "trigger", "block")
  }
  if (rule.severity === "P0" && !rule.expression && rule.threshold === undefined) {
    issue(issues, "E_SPEC_SCHEMA", `质检规则 ${ref} 为 P0 但缺少 expression/threshold`, ref, "qualityRules", "expression")
    check(checks, "expression", "warn")
  }
  if ((rule.provenance?.basis?.length ?? 0) === 0) {
    issue(issues, "E_SPEC_SCHEMA", `质检规则 ${ref} 缺少 provenance.basis（至少 1 条，引用来源表/字段注释或用户需求原文）`, ref, "qualityRules", "provenance")
    check(checks, "provenance", "block")
  } else check(checks, "provenance", "pass")

  const status = deduceValidationStatus(checks)
  return { validation: { status, checks, notes: [], evidence: [] }, issues }
}

export function validateFreshness(
  item: FreshnessSpec,
  ctx: SpecContext,
  spec: Pick<ReqSpec, "metrics" | "delivery">,
): ItemValidationResult {
  const issues: SpecIssue[] = []
  const checks: Record<string, CheckStatus> = {}
  const ref = item.id
  const vocab: Vocab = { ...DEFAULT_VOCAB, ...(ctx.vocabulary ?? {}) }

  if (!vocab.refreshFrequencies.map(normalizeRefresh).includes(normalizeRefresh(item.refresh))) {
    issue(issues, "E_FRESHNESS_CONFLICT", `时效 ${ref} refresh=${item.refresh} 不在 refreshFrequencies 词表`, ref, "freshness", "refresh")
    check(checks, "refresh", "block")
  }
  if (item.appliesTo.length === 0) {
    issue(issues, "E_SPEC_SCHEMA", `时效 ${ref} 缺少 appliesTo`, ref, "freshness", "appliesTo")
    check(checks, "appliesTo", "block")
  }
  for (const target of item.appliesTo) {
    if (target.kind === "Metric") {
      const metric = spec.metrics.find((entry) => entry.id === target.ref)
      if (!metric) {
        issue(issues, "E_SPEC_SCHEMA", `时效 ${ref} 引用的指标 ${target.ref} 不存在`, ref, "freshness", "appliesTo")
        check(checks, "appliesTo", "block")
        continue
      }
      if (normalizeRefresh(metric.refresh) !== normalizeRefresh(item.refresh)) {
        issue(
          issues,
          "E_FRESHNESS_CONFLICT",
          `时效 ${ref} refresh=${item.refresh} 与指标 ${metric.id} refresh=${metric.refresh} 冲突（以指标 payload 为准）`,
          ref,
          "freshness",
          "refresh",
        )
        check(checks, "refresh", "block")
      }
      if (item.partitionField && metric.timeBinding.partitionField && item.partitionField !== metric.timeBinding.partitionField) {
        issue(
          issues,
          "E_FRESHNESS_CONFLICT",
          `时效 ${ref} 分区字段 ${item.partitionField} 与指标 ${metric.id} 的 ${metric.timeBinding.partitionField} 不一致`,
          ref,
          "freshness",
          "partition",
        )
        check(checks, "partition", "block")
      }
    }
    if (target.kind === "DeliveryObject" && !spec.delivery.some((entry) => entry.id === target.ref)) {
      issue(issues, "E_SPEC_SCHEMA", `时效 ${ref} 引用的交付对象 ${target.ref} 不存在`, ref, "freshness", "appliesTo")
      check(checks, "appliesTo", "block")
    }
  }
  if (checks.refresh === undefined) check(checks, "refresh", "pass")
  if (checks.partition === undefined) check(checks, "partition", "pass")

  const { target, deadlineLocalTime, maxDelayMinutes } = item.latency
  const deadlineValid = /^([01]\d|2[0-3]):[0-5]\d$/.test(deadlineLocalTime)
  if (!target || !deadlineValid || !Number.isFinite(maxDelayMinutes) || maxDelayMinutes <= 0) {
    issue(
      issues,
      "E_FRESHNESS_LATENCY_INVALID",
      `时效 ${ref} latency 非法（target=${target || "空"}，deadline=${deadlineLocalTime || "空"}，maxDelayMinutes=${maxDelayMinutes}）`,
      ref,
      "freshness",
      "latency",
    )
    check(checks, "latency", "block")
  } else check(checks, "latency", "pass")

  if (item.dependsOnTasks && item.dependsOnTasks.length > 0 && ctx.taskAssetIds && ctx.taskAssetIds.length > 0) {
    const unknown = item.dependsOnTasks.filter((task) => !ctx.taskAssetIds!.includes(task))
    if (unknown.length > 0) {
      issue(issues, "E_FRESHNESS_CONFLICT", `时效 ${ref} 依赖任务未登记：${unknown.join("、")}`, ref, "freshness", "dependsOnTasks")
      check(checks, "dependsOnTasks", "warn")
    } else check(checks, "dependsOnTasks", "pass")
  }

  const status = deduceValidationStatus(checks)
  return { validation: { status, checks, notes: [], evidence: [] }, issues }
}

export function validateDelivery(item: DeliverySpec, ctx: SpecContext, spec: Pick<ReqSpec, "metrics">): ItemValidationResult {
  const issues: SpecIssue[] = []
  const checks: Record<string, CheckStatus> = {}
  const ref = item.id
  if (!item.name) {
    issue(issues, "E_SPEC_SCHEMA", `交付对象 ${ref} 缺少 name`, ref, "delivery", "schema")
    check(checks, "schema", "block")
  }
  for (const metricRef of item.metrics) {
    if (!spec.metrics.some((metric) => metric.id === metricRef)) {
      issue(issues, "E_SPEC_SCHEMA", `交付对象 ${ref} 引用的指标 ${metricRef} 不存在`, ref, "delivery", "metrics")
      check(checks, "metrics", "block")
    }
  }
  for (const table of item.deliveredTables) {
    if (ctx.tables.length > 0 && !findTable(ctx, table)) {
      issue(issues, "E_SPEC_SCHEMA", `交付对象 ${ref} 承载表 ${table} 不在装载清单`, ref, "delivery", "tables")
      check(checks, "tables", "block")
    }
  }
  if (!checks.metrics) check(checks, "metrics", "pass")
  if (!checks.tables) check(checks, "tables", "pass")
  if (!checks.schema) check(checks, "schema", "pass")
  const status = deduceValidationStatus(checks)
  return { validation: { status, checks, notes: [], evidence: [] }, issues }
}

export function validateOpenQuestion(item: OpenQuestionSpec, ctx: SpecContext): ItemValidationResult {
  const issues: SpecIssue[] = []
  const checks: Record<string, CheckStatus> = {}
  const vocab: Vocab = { ...DEFAULT_VOCAB, ...(ctx.vocabulary ?? {}) }
  if (!item.question) {
    issue(issues, "E_SPEC_SCHEMA", `待确认问题 ${item.id} 缺少 question`, item.id, "openQuestions", "schema")
    check(checks, "schema", "block")
  }
  if (!vocab.questionCategories.includes(item.category)) {
    issue(issues, "E_SPEC_SCHEMA", `待确认问题 ${item.id} category=${item.category} 非法`, item.id, "openQuestions", "category")
    check(checks, "category", "block")
  } else check(checks, "category", "pass")
  if (item.blocking && (item.status ?? "open") === "open") {
    issue(issues, "E_OPEN_QUESTION_BLOCKING", `待确认问题 ${item.id} 为阻断且未关闭：${item.question}`, item.id, "openQuestions", "blocking")
    check(checks, "blocking", "block")
  }
  const status = deduceValidationStatus(checks)
  return { validation: { status, checks, notes: [], evidence: [] }, issues }
}

/** 全局校验：必填结构、条目校验、交付覆盖、验收覆盖。 */
export function validateSpec(spec: ReqSpec, ctx: SpecContext): { issues: SpecIssue[]; items: Record<string, ValidationState> } {
  const issues: SpecIssue[] = []
  const items: Record<string, ValidationState> = {}

  if (spec.schemaVersion !== "req-spec/1.0") {
    issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: `schemaVersion=${spec.schemaVersion} 不受支持，固定 req-spec/1.0` })
  }
  if (!spec.specId || !spec.requirement?.userRequirement) {
    issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: "spec 缺少 specId 或 requirement.userRequirement" })
  }
  if (spec.binding?.publishVersionRef !== "run") {
    issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: "binding.publishVersionRef 必须固定为 run" })
  }
  if (!spec.binding?.contentHash) {
    issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: "binding.contentHash 不能为空" })
  }
  for (const section of ["metrics", "cleaningRules", "qualityRules", "freshness", "delivery", "acceptance", "openQuestions"] as const) {
    const entries = spec[section] as Array<{ id: string }>
    const seen = new Set<string>()
    for (const entry of entries) {
      if (seen.has(entry.id)) {
        issues.push({ code: "E_SPEC_ID_COLLISION", severity: "error", message: `编号 ${entry.id} 在 ${section} 重复`, ref: entry.id, section })
      }
      seen.add(entry.id)
    }
  }

  for (const metric of spec.metrics) {
    const result = validateMetric(metric, ctx)
    metric.validation = result.validation
    items[metric.id] = result.validation
    issues.push(...result.issues)
  }
  for (const rule of spec.cleaningRules) {
    const result = validateCleaningRule(rule, ctx)
    rule.validation = result.validation
    items[rule.id] = result.validation
    issues.push(...result.issues)
  }
  // 产品目标：req-doc 必须产出清洗规则提案。装载侧没有 CleaningRule/CleaningVersion 时，
  // spec 至少要有 1 条 status=proposed 的 C-*；req-finalize 另有不可 force 的硬门禁。
  if (Array.isArray(ctx.cleaningAssetIds) && ctx.cleaningAssetIds.length === 0) {
    const proposedCleaning = spec.cleaningRules.filter((rule) => rule.status === "proposed")
    if (proposedCleaning.length === 0) {
      issues.push({
        code: "E_CLEANING_PROPOSAL_MISSING",
        severity: "error",
        ref: "cleaningRules",
        section: "cleaningRules",
        message:
          "本体清单没有清洗规则（CleaningRule/CleaningVersion），且 spec 未提出任何拟新增清洗规则；req-doc 的职责包含产出清洗规则提案。请按 req-align({section:\"cleaning\"}) 返回的 expected 修正候选，并用 req-spec-write 写入至少 1 条 status=proposed 的 C-*（target/provenance.basis 必填）后再定稿。",
      })
    }
  }
  for (const rule of spec.qualityRules) {
    const result = validateQualityRule(rule, ctx)
    rule.validation = result.validation
    items[rule.id] = result.validation
    issues.push(...result.issues)
  }
  for (const item of spec.freshness) {
    const result = validateFreshness(item, ctx, spec)
    item.validation = result.validation
    items[item.id] = result.validation
    issues.push(...result.issues)
  }
  for (const item of spec.delivery) {
    const result = validateDelivery(item, ctx, spec)
    item.validation = result.validation
    items[item.id] = result.validation
    issues.push(...result.issues)
  }
  for (const item of spec.acceptance) {
    const checks: Record<string, CheckStatus> = {}
    if (!item.criterion) {
      issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: `验收项 ${item.id} 缺少 criterion`, ref: item.id, section: "acceptance" })
      checks.schema = "block"
    } else checks.schema = "pass"
    if (!["P0", "P1", "P2"].includes(item.priority)) {
      issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: `验收项 ${item.id} priority=${item.priority} 非法`, ref: item.id, section: "acceptance" })
      checks.priority = "block"
    } else checks.priority = "pass"
    for (const metricRef of item.metrics) {
      if (!spec.metrics.some((metric) => metric.id === metricRef)) {
        issues.push({ code: "E_SPEC_SCHEMA", severity: "error", message: `验收项 ${item.id} 引用不存在的指标 ${metricRef}`, ref: item.id, section: "acceptance" })
        checks.metrics = "block"
      }
    }
    if (!checks.metrics) checks.metrics = "pass"
    if (item.priority === "P0" && item.metrics.length === 0) {
      issues.push({ code: "E_ACCEPTANCE_COVERAGE_GAP", severity: "warning", message: `P0 验收项 ${item.id} 未覆盖任何指标`, ref: item.id, section: "acceptance" })
      checks.coverage = "warn"
    }
    item.validation = { status: deduceValidationStatus(checks), checks, notes: item.validation?.notes ?? [], evidence: item.validation?.evidence }
    items[item.id] = item.validation
  }
  for (const item of spec.openQuestions) {
    const result = validateOpenQuestion(item, ctx)
    items[item.id] = result.validation
    issues.push(...result.issues)
  }

  // 交付覆盖：可落地指标必须被至少一个交付对象覆盖。
  const covered = new Set(spec.delivery.flatMap((item) => item.metrics))
  for (const metric of spec.metrics) {
    if (metric.status === "deprecated") continue
    if (!covered.has(metric.id)) {
      issues.push({
        code: "E_DELIVERY_METRIC_UNCOVERED",
        severity: "error",
        message: `指标 ${metric.id}（${metric.name}）没有交付对象承载`,
        ref: metric.id,
        section: "delivery",
      })
    }
  }

  return { issues, items }
}
