/**
 * 本体发布版 → 数仓交付契约。
 *
 * 交付契约只投影本领域实体（表/指标/交付对象/质量/验收/时效），不做命名猜测；
 * 任何缺失都进 issues，由 dw-check 做 G3 裁决。
 */
import {
  asArray,
  asObject,
  bool,
  domainCodeOf,
  entityById,
  payloadOf,
  relationTargets,
  str,
  tableEntitiesOfDomain,
  type DomainInfo,
  type OntologyDataset,
  type OntologyEntityVO,
} from "../../shared/lib/dataset"

export type DwField = {
  entityId: string
  column: string
  type?: string
  nullable?: boolean
  comment?: string
  ordinal?: number
}

export type DwTable = {
  entityId: string
  db?: string
  table: string
  display: string
  kind?: string
  comment?: string
  fields: DwField[]
}

export type DwComputation = {
  /** v0.4 起 computationKinds = [agg, derived, expr]；ratio 已移除（旧形态读作 unknown）。 */
  kind: "agg" | "derived" | "expr" | "unknown"
  agg?: string
  formula?: string
  joinPath?: string
  numerator?: string
  denominator?: string
  nullHandling?: string
  derivedFrom: string[]
}

export type DwMetric = {
  entityId: string
  code: string
  name: string
  unit?: string
  refresh?: string
  grain?: string
  timeField?: string
  caliber?: string
  filterExpr?: string
  computation: DwComputation
  sourceFields: Array<{ entityId: string; tableId: string; table: string; db?: string; column: string; display: string }>
  dimensions: Array<{ entityId: string; code: string; name: string }>
  deliveryObjectCodes: string[]
}

export type DwDeliveryObject = {
  entityId: string
  code: string
  name: string
  layer?: string
  /** 本体登记的物理表名；缺省时 DDL 按 dm_{域码}_{对象码} 推导并给出 warning。 */
  table?: string
  engine?: string
  description?: string
  metricIds: string[]
}

export type DwQualityRule = {
  entityId: string
  ruleType?: string
  severity?: string
  description?: string
  targetIds: string[]
  remediation: Record<string, string | undefined>
}

export type DwAcceptance = {
  entityId: string
  code: string
  name: string
  threshold?: string
  criterion?: string
  priority?: string
  metricIds: string[]
}

export type DwQuestion = {
  code?: string
  question: string
  category: string
  blocking: boolean
  affects: string[]
}

export type DeliveryContract = {
  version: 1
  projectKey: string
  publishVersion: number
  contentHash: string | null
  releaseVersion?: string
  datasetStatus: string
  integrity: string
  gating: string
  resolvedBy: string
  domain: { code: string; name: string; dirName: string; db?: string; weak: boolean; weakReasons: string[]; description?: string }
  tables: DwTable[]
  metrics: DwMetric[]
  deliveryObjects: DwDeliveryObject[]
  qualityRules: DwQualityRule[]
  acceptance: DwAcceptance[]
  timeRequirement: { code?: string; deadline?: string; refresh?: string; latency?: string; description?: string } | null
  questions: DwQuestion[]
  gaps: Array<{ code: string; category: string; blocking: boolean; question: string; affects: string[] }>
  generatedAt: string
}

function tableName(entity: OntologyEntityVO): string {
  const payload = payloadOf(entity)
  return str(payload.table) ?? str(payload.physicalTable) ?? entity.shortName ?? entity.name ?? entity.entityId
}

function fieldMap(dataset: OntologyDataset): Map<string, { field: OntologyEntityVO; table: OntologyEntityVO }> {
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

function buildTables(dataset: OntologyDataset, domain: DomainInfo): DwTable[] {
  const map = fieldMap(dataset)
  return tableEntitiesOfDomain(dataset, domain.code)
    .map((table) => {
      const payload = payloadOf(table)
      const db = str(payload.db) ?? str(payload.database)
      const name = tableName(table)
      const fields = relationTargets(table, "hasField")
        .map((id) => map.get(id)?.field)
        .filter((field): field is OntologyEntityVO => Boolean(field))
        .map((field) => {
          const fieldPayload = payloadOf(field)
          return {
            entityId: field.entityId,
            column: str(fieldPayload.column) ?? str(fieldPayload.name) ?? field.shortName ?? field.name ?? field.entityId,
            type: str(fieldPayload.type) ?? str(fieldPayload.dataType),
            nullable: bool(fieldPayload.nullable),
            comment: str(fieldPayload.comment) ?? str(fieldPayload.description),
            ordinal: typeof fieldPayload.ordinal === "number" ? (fieldPayload.ordinal as number) : undefined,
          } satisfies DwField
        })
        .sort((a, b) => (a.ordinal ?? 9999) - (b.ordinal ?? 9999) || a.column.localeCompare(b.column))
      return {
        entityId: table.entityId,
        db,
        table: name,
        display: db ? `${db}.${name}` : name,
        kind: str(payload.tableKind) ?? str(payload.kind),
        comment: str(payload.comment) ?? str(payload.description),
        fields,
      } satisfies DwTable
    })
    .sort((a, b) => a.display.localeCompare(b.display))
}

function computationOf(entity: OntologyEntityVO): DwComputation {
  const payload = payloadOf(entity)
  const raw = asObject(payload.computation ?? payload.calculation)
  const derivedFrom = relationTargets(entity, "derivedFrom")
  const kindRaw = str(raw.kind) ?? str(payload.agg)
  // v0.4：ratio 不再是合法 kind——旧形态读作 unknown（E_METRIC_NO_COMPUTATION 会拦住）。
  const kind: DwComputation["kind"] =
    kindRaw === "agg" || kindRaw === "derived" || kindRaw === "expr"
      ? kindRaw
      : payload.agg
        ? "agg"
        : derivedFrom.length > 0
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
    derivedFrom: derivedFrom.length > 0 ? derivedFrom : asArray<string>(raw.derivedFrom),
  }
}

export function buildContract(
  dataset: OntologyDataset,
  domain: DomainInfo,
  dirName: string,
  generatedAt = new Date().toISOString(),
): DeliveryContract {
  const map = fieldMap(dataset)
  const inDomain = (entity: OntologyEntityVO) =>
    domainCodeOf(entity) === domain.code || relationTargets(entity, "inDomain").some((id) => {
      const target = entityById(dataset, id)
      return target?.entityType === "SubjectDomain" && domainCodeOf(target) === domain.code
    })

  const tables = buildTables(dataset, domain)
  const tableIds = new Set(tables.map((table) => table.entityId))

  const deliveryObjects = dataset.entities
    .filter((entity) => entity.entityType === "DeliveryObject" && inDomain(entity))
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        entityId: entity.entityId,
        code: str(payload.code) ?? entity.shortName ?? entity.entityId,
        name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
        layer: str(payload.layer),
        table: str(payload.table) ?? str(payload.targetTable) ?? str(payload.physicalTable),
        engine: str(payload.engine),
        description: str(payload.description),
        metricIds: relationTargets(entity, "materializes"),
      } satisfies DwDeliveryObject
    })

  const metrics = dataset.entities
    .filter((entity) => entity.entityType === "Metric" && inDomain(entity))
    .map((entity) => {
      const payload = payloadOf(entity)
      const sourceFields = relationTargets(entity, "fromField")
        .map((id) => map.get(id))
        .filter((item): item is { field: OntologyEntityVO; table: OntologyEntityVO } => Boolean(item))
        .map((item) => {
          const column = str(payloadOf(item.field).column) ?? item.field.shortName ?? item.field.name ?? item.field.entityId
          const table = tableName(item.table)
          const db = str(payloadOf(item.table).db)
          return {
            entityId: item.field.entityId,
            tableId: item.table.entityId,
            table,
            db,
            column,
            display: db ? `${db}.${table}.${column}` : `${table}.${column}`,
          }
        })
      const timeFieldId = relationTargets(entity, "timeField")[0]
      const timeField = timeFieldId
        ? (() => {
            const hit = map.get(timeFieldId)
            if (!hit) return undefined
            const column = str(payloadOf(hit.field).column) ?? hit.field.shortName ?? hit.field.name
            return column ?? undefined
          })()
        : undefined
      const dimensions = relationTargets(entity, "hasDimension")
        .map((id) => entityById(dataset, id))
        .filter((item): item is OntologyEntityVO => Boolean(item))
        .map((item) => ({
          entityId: item.entityId,
          code: str(payloadOf(item).code) ?? item.shortName ?? item.entityId,
          name: str(payloadOf(item).name) ?? item.name ?? str(payloadOf(item).code) ?? item.entityId,
        }))
      return {
        entityId: entity.entityId,
        code: str(payload.code) ?? entity.shortName ?? entity.entityId,
        name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
        unit: str(payload.unit),
        refresh: str(payload.refresh),
        grain: str(payload.grain) ?? str(payload.granularity),
        timeField: timeField ?? str(payload.timeField),
        caliber: str(payload.caliber) ?? str(payload.definition),
        filterExpr: str(payload.filterExpr) ?? str(payload.filter),
        computation: computationOf(entity),
        sourceFields,
        dimensions,
        deliveryObjectCodes: [] as string[],
      } satisfies DwMetric
    })
    .sort((a, b) => a.code.localeCompare(b.code))

  for (const metric of metrics) {
    metric.deliveryObjectCodes = deliveryObjects
      .filter((item) => item.metricIds.includes(metric.entityId))
      .map((item) => item.code)
  }

  const qualityRules = dataset.entities
    .filter((entity) => {
      if (entity.entityType !== "QualityRule") return false
      if (inDomain(entity)) return true
      return relationTargets(entity, "on").some((id) => tableIds.has(id) || metrics.some((metric) => metric.entityId === id))
    })
    .map((entity) => {
      const payload = payloadOf(entity)
      const remediation = asObject(payload.remediation)
      return {
        entityId: entity.entityId,
        ruleType: str(payload.ruleType) ?? str(payload.type),
        severity: str(payload.severity),
        description: str(payload.description) ?? str(payload.rule),
        targetIds: relationTargets(entity, "on"),
        remediation: {
          action: str(remediation.action),
          scope: str(remediation.scope),
          trigger: str(remediation.trigger),
          fallback: str(remediation.fallback),
          escalation: str(remediation.escalation),
        },
      } satisfies DwQualityRule
    })

  const acceptance = dataset.entities
    .filter((entity) => {
      if (entity.entityType !== "AcceptanceItem") return false
      if (inDomain(entity)) return true
      return relationTargets(entity, "covers").some((id) => metrics.some((metric) => metric.entityId === id))
    })
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        entityId: entity.entityId,
        code: str(payload.code) ?? entity.shortName ?? entity.entityId,
        name: str(payload.name) ?? entity.name ?? str(payload.code) ?? entity.entityId,
        threshold: str(payload.threshold) ?? str(payload.target),
        criterion: str(payload.criterion),
        priority: str(payload.priority),
        metricIds: relationTargets(entity, "covers"),
      } satisfies DwAcceptance
    })

  const questions = dataset.entities
    .filter((entity) => entity.entityType === "OpenQuestion" && (inDomain(entity) || relationTargets(entity, "affects").some((id) => tableIds.has(id) || metrics.some((metric) => metric.entityId === id))))
    .map((entity) => {
      const payload = payloadOf(entity)
      return {
        code: str(payload.code) ?? entity.shortName,
        question: str(payload.question) ?? str(payload.description) ?? "(未填写问题描述)",
        category: str(payload.category) ?? "other",
        blocking: bool(payload.blocking) === true,
        affects: [...relationTargets(entity, "affects"), ...relationTargets(entity, "affectsAttribute")],
      } satisfies DwQuestion
    })

  const domainEntity = dataset.entities.find(
    (entity) => entity.entityType === "SubjectDomain" && domainCodeOf(entity) === domain.code,
  )
  const timeEntity = domainEntity
    ? relationTargets(domainEntity, "hasTimeRequirement").map((id) => entityById(dataset, id)).find(Boolean)
    : dataset.entities.find((entity) => entity.entityType === "TimeRequirement" && domainCodeOf(entity) === domain.code)
  const timePayload = timeEntity ? payloadOf(timeEntity) : {}

  return {
    version: 1,
    projectKey: dataset.projectKey,
    publishVersion: dataset.publishVersion,
    contentHash: dataset.contentHash,
    releaseVersion: dataset.releaseVersion,
    datasetStatus: dataset.status,
    integrity: dataset.integrity,
    gating: dataset.gating,
    resolvedBy: dataset.resolvedBy,
    domain: {
      code: domain.code,
      name: domain.name,
      dirName,
      db: domain.db,
      weak: domain.weak,
      weakReasons: domain.weakReasons,
      description: domain.description,
    },
    tables,
    metrics,
    deliveryObjects,
    qualityRules,
    acceptance,
    timeRequirement: timeEntity
      ? {
          code: str(timePayload.code) ?? timeEntity.shortName,
          deadline: str(timePayload.deadline),
          refresh: str(timePayload.refresh),
          latency: str(timePayload.latency) ?? str(timePayload.maxLatency),
          description: str(timePayload.description),
        }
      : null,
    questions,
    gaps: (() => {
      const gaps: DeliveryContract["gaps"] = []
      const push = (gap: DeliveryContract["gaps"][number]) => {
        if (!gaps.some((item) => item.code === gap.code && item.question === gap.question)) gaps.push(gap)
      }
      if (tables.length === 0) push({ code: "E_NO_TABLE", category: "data-availability", blocking: true, question: "主题域没有来源表，无法建模。", affects: [domain.code] })
      if (metrics.length === 0) push({ code: "E_NO_METRIC", category: "caliber", blocking: true, question: "主题域没有指标，交付对象无物化内容。", affects: [domain.code] })
      if (deliveryObjects.length === 0) push({ code: "E_NO_DELIVERY_OBJECT", category: "scope", blocking: true, question: "主题域没有交付对象，无法确定产出表。", affects: [domain.code] })
      for (const metric of metrics) {
        if (metric.computation.kind === "unknown") {
          push({ code: "E_METRIC_NO_COMPUTATION", category: "caliber", blocking: true, question: `指标 ${metric.name} 缺少计算契约。`, affects: [metric.entityId] })
        }
        if (metric.sourceFields.length === 0) {
          push({ code: "E_METRIC_NO_SOURCE_FIELD", category: "data-availability", blocking: true, question: `指标 ${metric.name} 没有来源列。`, affects: [metric.entityId] })
        }
        if (metric.computation.kind === "unknown" && (metric.computation.numerator || metric.computation.denominator)) {
          push({
            code: "E_METRIC_LEGACY_RATIO",
            category: "caliber",
            blocking: true,
            question: `指标 ${metric.name} 是 metric-contract v0.4 已移除的 ratio 旧形态，请改写为 expr{formula, operands, joinPath, nullHandling} 后重新发布本体。`,
            affects: [metric.entityId],
          })
        }
        if (metric.deliveryObjectCodes.length === 0) {
          push({ code: "E_METRIC_NOT_MATERIALIZED", category: "scope", blocking: false, question: `指标 ${metric.name} 未被任何交付对象物化。`, affects: [metric.entityId] })
        }
      }
      for (const rule of qualityRules) {
        if (!rule.remediation.action) {
          push({ code: "E_RULE_NO_REMEDIATION", category: "data-quality", blocking: false, question: `质量规则 ${rule.ruleType ?? rule.entityId} 未声明失败处置。`, affects: [rule.entityId] })
        }
      }
      if (!timeEntity) push({ code: "E_NO_TIME_REQUIREMENT", category: "sla", blocking: false, question: "主题域没有时效要求。", affects: [domain.code] })
      if (domain.weak) push({ code: "E_WEAK_DOMAIN", category: "source-attribution", blocking: false, question: `主题域 ${domain.name} 为 weak：${domain.weakReasons.join("；") || "未给出原因"}。`, affects: [domain.code] })
      return gaps
    })(),
    generatedAt,
  }
}
