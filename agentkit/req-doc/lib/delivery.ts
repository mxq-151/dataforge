/** 交付映射（前端查看器契约）与 handoff.json v2（下游统一指针）构建。 */
import type { JsonObject, OntologyDataset } from "../../shared/lib/dataset"
import { datasetSummary } from "../../shared/lib/dataset"
import { REQUIREMENT_DOCS_DIR } from "./constants"
import type { DomainView } from "./model"

export function buildDeliveryMap(view: DomainView, dataset: OntologyDataset): JsonObject {
  return {
    version: 1,
    domain: { code: view.code, name: view.name, dirName: view.dirName, weak: view.weak },
    dataset: datasetSummary(dataset),
    tables: view.tables.map((table) => ({
      entityId: table.id,
      db: table.db ?? null,
      table: table.name,
      display: table.display,
      kind: table.kind ?? null,
      comment: table.comment ?? null,
      fields: table.fields.map((field) => ({
        entityId: field.id,
        column: field.column,
        type: field.type ?? null,
        nullable: field.nullable ?? null,
        comment: field.comment ?? null,
        ordinal: field.ordinal ?? null,
      })),
    })),
    // 前端交付映射弹层固定读这些键：shortName / name / domainCode / formula / unit / timeField。
    metrics: view.metrics.map((metric) => ({
      entityId: metric.id,
      code: metric.code,
      shortName: metric.shortName,
      name: metric.name,
      domainCode: metric.domainCode ?? view.code,
      caliber: metric.caliber ?? null,
      formula: metric.caliber ?? metric.computation.formula ?? null,
      unit: metric.unit ?? null,
      timeField: metric.timeField ?? null,
      refresh: metric.refresh ?? null,
      grain: metric.grain ?? null,
      sla: metric.sla ?? null,
      sourceTable: metric.sourceTable ?? null,
      sourceFields: metric.sourceFields.map((field) => ({
        entityId: field.id,
        table: field.tableName,
        column: field.column,
        display: field.display,
      })),
      dimensions: metric.dimensions.map((dimension) => ({
        entityId: dimension.id,
        code: dimension.code,
        name: dimension.name,
        dimType: dimension.dimType ?? null,
      })),
      computation: {
        kind: metric.computation.kind,
        agg: metric.computation.agg ?? null,
        formula: metric.computation.formula ?? null,
        joinPath: metric.computation.joinPath ?? null,
        numerator: metric.computation.numerator ?? null,
        denominator: metric.computation.denominator ?? null,
        nullHandling: metric.computation.nullHandling ?? null,
        derivedFrom: metric.computation.derivedFrom ?? [],
      },
    })),
    deliveryObjects: view.deliveryObjects.map((item) => ({
      entityId: item.id,
      code: item.code,
      name: item.name,
      layer: item.layer ?? null,
      description: item.description ?? null,
      metricIds: item.metricIds,
    })),
    qualityRules: view.qualityRules.map((rule) => ({
      entityId: rule.id,
      ruleType: rule.ruleType ?? null,
      severity: rule.severity ?? null,
      description: rule.description ?? null,
      targetIds: rule.targetIds,
      remediation: rule.remediation,
    })),
    acceptance: view.acceptance.map((item) => ({
      entityId: item.id,
      code: item.code,
      name: item.name,
      criterion: item.criterion ?? null,
      threshold: item.threshold ?? null,
      priority: item.priority ?? null,
      metricIds: item.metricIds,
    })),
    openQuestions: [...view.questions, ...view.gaps].map((item) => ({
      code: "code" in item ? item.code ?? null : null,
      question: item.question,
      category: item.category,
      blocking: item.blocking,
      affects: item.affects,
    })),
    gaps: view.gaps,
  }
}

export type HandoffDomainInput = {
  name: string
  code: string
  dir: string
  docPath: string
  deliveryPath: string
  tableCount: number
  metricCount: number
  weak: boolean
}

export function buildHandoff(input: {
  runId: string
  projectKey: string
  businessName: string
  domains: HandoffDomainInput[]
  dataset: OntologyDataset
  finalizedAt: string
}): JsonObject {
  return {
    version: 2,
    kit: "req-doc",
    runId: input.runId,
    projectKey: input.projectKey,
    businessName: input.businessName,
    docDir: REQUIREMENT_DOCS_DIR,
    dataset: datasetSummary(input.dataset),
    domains: input.domains,
    finalizedAt: input.finalizedAt,
  }
}

/** handoff 域名去重（同名域以域码区分，避免下游按 dir 读取时撞车）。 */
export function uniqueHandoffDomains(domains: HandoffDomainInput[]): HandoffDomainInput[] {
  const seen = new Map<string, number>()
  return domains.map((domain) => {
    const count = seen.get(domain.dir) ?? 0
    seen.set(domain.dir, count + 1)
    return count === 0 ? domain : { ...domain, dir: `${domain.dir}-${domain.code}` }
  })
}
