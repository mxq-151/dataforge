/**
 * G1：需求条目 → 本体源资产绑定（确定性规则，不调用网络）。
 *
 * 输入是 dw-context 已经读好的源表/字段/指标/清洗/质检/交付视图。
 * 找不到源字段就 UNRESOLVED，不虚构；C/Q 的 ruleId 一律取 spec 条目 id。
 */
import { DW_ERROR, blocker, warning, type DwIssue } from "./errors"
import { collectSpecItems } from "./spec"
import type {
  CleaningBinding,
  ContractGap,
  DeliveryObject,
  FreshnessBinding,
  JoinBinding,
  JsonObject,
  MetricBinding,
  QualityBinding,
  RequirementSpec,
  SourceBinding,
} from "./types"

export type AlignTable = {
  assetId: string
  db?: string
  name: string
  layerCode?: string
  fields?: Array<{ assetId?: string; column: string; type?: string }>
}

export type AlignMetric = {
  assetId: string
  code?: string
  name?: string
  unit?: string
  sourceTables?: string[]
  sourceFields?: Array<{ table?: string; column: string }>
  computation?: JsonObject
}

export type AlignContext = {
  tables?: AlignTable[]
  metrics?: AlignMetric[]
  cleaningRules?: Array<{ assetId: string; ruleCode?: string; phase?: string; action?: string; target?: JsonObject }>
  qualityRules?: Array<{ assetId: string; ruleCode?: string; ruleType?: string }>
  deliveryObjects?: Array<{ assetId: string; deliveredTable?: string }>
  joins?: JoinBinding[]
}

export type Alignment = {
  sourceBindings: SourceBinding[]
  metricBindings: MetricBinding[]
  cleaningBindings: CleaningBinding[]
  qualityBindings: QualityBinding[]
  freshnessBindings: FreshnessBinding[]
  deliveryObjects: DeliveryObject[]
  joins: JoinBinding[]
  gaps: ContractGap[]
  issues: DwIssue[]
}

const slug = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function arr(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter((item): item is JsonObject => Boolean(item) && typeof item === "object") : []
}

function strArr(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : []
}

function findTable(context: AlignContext, physical: string | null): AlignTable | null {
  if (!physical) return null
  const normalized = physical.trim().toLowerCase()
  for (const table of context.tables ?? []) {
    const display = `${table.db ? `${table.db}.` : ""}${table.name}`.toLowerCase()
    if (display === normalized || table.name.toLowerCase() === normalized || table.assetId.toLowerCase() === normalized) return table
  }
  return null
}

function tableIdFromFieldAsset(assetId: string): string {
  const index = assetId.lastIndexOf("/")
  return index > 0 ? assetId.slice(0, index) : assetId
}

function sourceTableOf(
  raw: JsonObject,
  context: AlignContext,
): { tableId: string; fields: string[]; fieldAssetIds: string[]; names: string[]; table: AlignTable | null } {
  const source = (raw.source && typeof raw.source === "object" ? raw.source : {}) as JsonObject
  const physical = str(source.table)
  const matched = findTable(context, physical)
  const assetIds = strArr(source.assetIds)
  const tableId = matched?.assetId ?? (assetIds[0] ? tableIdFromFieldAsset(assetIds[0]) : physical ? `table:${physical.replace(/\./g, "/")}` : "")
  const names = strArr(source.fields)
  const fieldAssetIds = assetIds.length ? assetIds : names.map((field) => `${tableId}/${field}`)
  return { tableId, fields: fieldAssetIds.length ? fieldAssetIds : names, fieldAssetIds, names, table: matched }
}

function metricFormula(raw: JsonObject): string {
  const computation = (raw.computation && typeof raw.computation === "object" ? raw.computation : {}) as JsonObject
  const formula = str(computation.formula)
  if (formula) return formula
  const source = (raw.source && typeof raw.source === "object" ? raw.source : {}) as JsonObject
  const field = strArr(source.fields)[0] ?? "*"
  const fn = str(computation.fn)
  if (fn) return `${fn.toUpperCase()}(${field})`
  if (str(computation.kind) === "expr") return field
  return `SUM(${field})`
}

export function alignSpec(
  spec: RequirementSpec,
  context: AlignContext,
  domain: string,
  options: { items?: string[] } = {},
): Alignment {
  const issues: DwIssue[] = []
  const gaps: ContractGap[] = []
  const sourceBindings: SourceBinding[] = []
  const metricBindings: MetricBinding[] = []
  const cleaningBindings: CleaningBinding[] = []
  const qualityBindings: QualityBinding[] = []
  const freshnessBindings: FreshnessBinding[] = []
  const deliveryObjects: DeliveryObject[] = []
  const wanted = options.items?.length ? new Set(options.items) : null

  for (const item of collectSpecItems(spec)) {
    if (wanted && !wanted.has(item.ref)) continue
    if (item.kind === "dimension") continue
    const raw = item.raw
    const assetId = str(raw.assetId) ?? str(raw.proposedId)
    const baseBinding: SourceBinding = {
      reqRef: item.ref,
      kind: item.kind,
      assetId: str(raw.assetId),
      proposedId: str(raw.proposedId),
      sourceTables: [],
      fields: [],
      status: "RESOLVED",
    }

    if (item.kind === "metric") {
      const source = sourceTableOf(raw, context)
      baseBinding.sourceTables = source.tableId ? [source.tableId] : []
      baseBinding.fields = source.fieldAssetIds
      const code = str(raw.code) ?? str(raw.name) ?? item.ref
      const matched =
        (context.metrics ?? []).find((metric) => metric.assetId === assetId) ??
        (context.metrics ?? []).find((metric) => slug(metric.code ?? "") === slug(code)) ??
        null
      if (!matched) {
        baseBinding.status = "DEGRADED"
        baseBinding.notes = "本体中未命中已发布指标；按 spec 的 source 绑定，口径不改写"
        issues.push(warning(DW_ERROR.METRIC_BINDING_AMBIGUOUS, `指标 ${item.ref}/${code} 未在上下文中命中，已按 spec 绑定`, item.ref))
      }
      const resolvedTable = source.tableId || matched?.sourceTables?.[0] || ""
      let metricFieldMissing = false
      if (!resolvedTable) {
        baseBinding.status = "UNRESOLVED"
        metricFieldMissing = true
        issues.push(blocker(DW_ERROR.SOURCE_FIELD_MISSING, `指标 ${item.ref} 缺少源表`, item.ref))
      } else if (source.table?.fields?.length) {
        const known = new Set(source.table.fields.map((field) => field.column))
        const missing = source.names.filter((field) => !known.has(field))
        if (missing.length) {
          baseBinding.status = "UNRESOLVED"
          metricFieldMissing = true
          issues.push(blocker(DW_ERROR.SOURCE_FIELD_MISSING, `指标 ${item.ref} 源字段不存在：${missing.join("、")}`, item.ref))
        }
      }
      metricBindings.push({
        reqRef: item.ref,
        assetId: matched?.assetId ?? assetId ?? `metric:${domain}/${slug(code)}`,
        target: { table: "", column: "" },
        formula: metricFormula(raw),
        grain: str((raw.timeBinding as JsonObject | undefined)?.grain) ?? "day",
        timeWindow: ((raw.timeBinding as JsonObject | undefined)?.window as MetricBinding["timeWindow"]) ?? null,
        nullHandling: str(((raw.computation ?? {}) as JsonObject).nullHandling) ?? undefined,
        unit: str(raw.unit) ?? matched?.unit ?? undefined,
        status: resolvedTable && !metricFieldMissing ? "BOUND" : "UNRESOLVED",
      })
      if (!resolvedTable || metricFieldMissing) {
        gaps.push({ ref: item.ref, code: DW_ERROR.SOURCE_FIELD_MISSING, message: "指标源表/字段缺失", blocking: true })
      }
    }

    if (item.kind === "cleaning") {
      const target = (raw.target && typeof raw.target === "object" ? raw.target : {}) as JsonObject
      const physical = str(target.table)
      const matchedTable = findTable(context, physical)
      const targetTable = matchedTable?.assetId ?? (physical ? `table:${physical.replace(/\./g, "/")}` : "")
      const fields = strArr(target.fields)
      baseBinding.sourceTables = targetTable ? [targetTable] : []
      baseBinding.fields = fields.map((field) => `${targetTable}/${field}`)
      let cleaningFieldMissing = false
      if (!targetTable) {
        baseBinding.status = "UNRESOLVED"
        cleaningFieldMissing = true
        issues.push(blocker(DW_ERROR.SOURCE_FIELD_MISSING, `清洗 ${item.ref} 缺少目标表`, item.ref))
      } else if (matchedTable?.fields?.length) {
        const known = new Set(matchedTable.fields.map((field) => field.column))
        const missing = fields.filter((field) => !known.has(field))
        if (missing.length) {
          baseBinding.status = "UNRESOLVED"
          cleaningFieldMissing = true
          issues.push(blocker(DW_ERROR.SOURCE_FIELD_MISSING, `清洗 ${item.ref} 目标字段不存在：${missing.join("、")}`, item.ref))
        }
      }
      const matchedRule =
        (context.cleaningRules ?? []).find((rule) => rule.assetId === assetId) ??
        (context.cleaningRules ?? []).find((rule) => slug(rule.ruleCode ?? "") === slug(str(raw.ruleCode) ?? "")) ??
        null
      cleaningBindings.push({
        reqRef: item.ref,
        ruleId: item.ref,
        assetId: str(raw.assetId),
        proposedId: str(raw.proposedId),
        target: { table: targetTable, fields },
        phase: str(raw.phase) ?? matchedRule?.phase ?? "fill-missing-nonkey",
        action: str(raw.action) ?? matchedRule?.action ?? "fill-missing",
        execution: {
          stage: "ods2dwd",
          task: null,
          materialized: str(raw.materialization) === "materialized",
          outputTable: null,
        },
        params: (raw.params && typeof raw.params === "object" ? raw.params : {}) as JsonObject,
        idempotency: str(raw.idempotency) ?? "idempotent",
        status: targetTable && !cleaningFieldMissing ? "BOUND" : "UNRESOLVED",
      })
    }

    if (item.kind === "quality") {
      const targets = arr(raw.targets).map((target) => str(target.assetId) ?? str(target.ref) ?? "").filter(Boolean)
      baseBinding.fields = []
      baseBinding.sourceTables = []
      qualityBindings.push({
        reqRef: item.ref,
        ruleId: item.ref,
        assetId: str(raw.assetId),
        proposedId: str(raw.proposedId),
        ruleType: str(raw.ruleType) ?? "VALUE_RANGE",
        targets,
        implementation: {
          task: null,
          sqlRef: null,
          failurePolicy: str(raw.severity) === "P0" ? "block" : "warn",
        },
        severity: str(raw.severity) ?? "P1",
        status: targets.length ? "BOUND" : "DEGRADED",
      })
    }

    if (item.kind === "freshness") {
      const appliesTo = arr(raw.appliesTo).map((target) => str(target.ref) ?? str(target.assetId) ?? "").filter(Boolean)
      const refresh = str(raw.refresh) ?? "daily"
      const sla = (raw.sla && typeof raw.sla === "object" ? raw.sla : {}) as JsonObject
      baseBinding.fields = []
      baseBinding.sourceTables = []
      freshnessBindings.push({
        reqRef: item.ref,
        appliesTo,
        refresh,
        schedule: {
          cron: refresh === "hourly" ? "0 * * * *" : "0 2 * * *",
          timezone: str(((raw.availabilityWindow ?? {}) as JsonObject).timezone) ?? "Asia/Shanghai",
          window: str(((raw.latency ?? {}) as JsonObject).target) ?? "T+1",
        },
        dependsOnTasks: strArr(raw.dependsOnTasks),
        sla,
        feasible: true,
        status: "BOUND",
      })
    }

    if (item.kind === "delivery") {
      const metrics = strArr(raw.metrics)
      baseBinding.fields = []
      baseBinding.sourceTables = []
      deliveryObjects.push({
        reqRef: item.ref,
        assetId: str(raw.assetId) ?? str(raw.proposedId) ?? `delivery:${slug(domain)}/${slug(str(raw.name) ?? item.ref)}`,
        name: str(raw.name) ?? item.ref,
        layerCode: str(raw.layerCode) ?? "ads",
        deliveredTable: str(raw.deliveredTable) ?? "",
        metrics,
        task: null,
        status: "BOUND",
      })
    }

    if (item.kind === "acceptance") {
      baseBinding.fields = []
      baseBinding.sourceTables = []
      baseBinding.notes = str(raw.name) ?? str(raw.description) ?? item.ref
    }

    sourceBindings.push(baseBinding)
  }

  const joins = (context.joins ?? []).map((join) => ({ ...join, reqRefs: [...join.reqRefs] }))
  for (const join of joins) {
    if (join.status !== "RESOLVED") {
      issues.push(blocker(DW_ERROR.JOIN_UNRESOLVED, `join ${join.id} 未解析，禁止生成跨表代码`, join.id))
    }
  }

  return { sourceBindings, metricBindings, cleaningBindings, qualityBindings, freshnessBindings, deliveryObjects, joins, gaps, issues }
}
