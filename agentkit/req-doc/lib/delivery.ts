/** 交付映射（前端查看器契约）与 handoff.json v2（下游统一指针）构建。 */
import type { JsonObject } from "../../shared/lib/ontology"
import { REQUIREMENT_DOCS_DIR } from "./constants"
import type { DocView } from "./model"

export function buildDeliveryMap(view: DocView, modelSummary: JsonObject): JsonObject {
  return {
    version: 2,
    // 发布版号是 run 内部事实，交付映射/ handoff 均不得携带（会经文件流入下游 LLM）。
    doc: { dirName: view.dirName },
    model: modelSummary,
    tables: view.tables.map((table) => ({
      entityId: table.id,
      db: table.db ?? null,
      table: table.name,
      display: table.display,
      kind: table.kind ?? null,
      layerCode: table.layerCode ?? null,
      businessDomains: table.businessDomains,
      sensitivityLevel: table.sensitivityLevel ?? null,
      uniquenessEvidence: table.uniquenessEvidence ?? null,
      foreignKeys: table.foreignKeys,
      comment: table.comment ?? null,
      fields: table.fields.map((field) => ({
        entityId: field.id,
        column: field.column,
        type: field.type ?? null,
        nullable: field.nullable ?? null,
        isPrimaryKey: field.isPrimaryKey ?? false,
        isPartition: field.isPartition ?? false,
        referencedTable: field.referencedTable ?? null,
        referencedColumn: field.referencedColumn ?? null,
        comment: field.comment ?? null,
        ordinal: field.ordinal ?? null,
      })),
    })),
    // 前端交付映射弹层固定读这些键：shortName / name / domainCode / formula / unit / timeField。
    metrics: view.metrics.map((metric) => ({
      entityId: metric.id,
      code: metric.code,
      shortName: metric.code,
      name: metric.name,
      domainCode: null,
      caliber: metric.caliber ?? null,
      formula: metric.computation.formula ?? metric.caliber ?? null,
      unit: metric.unit ?? null,
      timeField: metric.timeField ?? null,
      refresh: metric.refresh ?? null,
      grain: metric.grain ?? null,
      additivity: metric.additivity ?? null,
      direction: metric.direction ?? null,
      dimensions: metric.dimensionIds,
      sourceTable: metric.sourceTable ?? null,
      sourceFields: metric.sourceFields.map((column) => ({
        entityId: null,
        table: metric.sourceTable ?? null,
        column,
        display: metric.sourceTable ? `${metric.sourceTable}.${column}` : column,
      })),
      computation: {
        kind: metric.computation.kind,
        agg: metric.computation.agg ?? null,
        formula: metric.computation.formula ?? null,
        nullHandling: metric.computation.nullHandling ?? null,
        operands: metric.computation.operands ?? null,
        derivedFrom: [],
      },
    })),
    domains: view.domains.map((domain) => ({
      code: domain.code,
      name: domain.name,
      description: domain.description ?? null,
    })),
    // v1.22：业务过程下线，业务建模改为业务实体/业务关系；表级血缘单列。
    businessEntities: view.businessEntities.map((entity) => ({
      entityId: entity.id,
      code: entity.code,
      name: entity.name,
      description: entity.description ?? null,
      entityKind: entity.entityKind ?? null,
      domainCodes: entity.domainCodes,
      representedTables: entity.representedTables,
      attributeCount: entity.attributeCount,
    })),
    businessRelations: view.businessRelations.map((relation) => ({
      entityId: relation.id,
      code: relation.code,
      name: relation.name,
      description: relation.description ?? null,
      cardinality: relation.cardinality ?? null,
      fromEntity: relation.fromEntity ?? null,
      toEntity: relation.toEntity ?? null,
      domainCodes: relation.domainCodes,
      confidence: relation.confidence ?? null,
    })),
    lineageEdges: view.lineageEdges.map((edge) => ({
      entityId: edge.id,
      code: edge.code,
      upstreamTable: edge.upstreamTable ?? null,
      downstreamTable: edge.downstreamTable ?? null,
      lineageType: edge.lineageType ?? null,
      lineageSource: edge.lineageSource ?? null,
      lineageConfidence: edge.lineageConfidence ?? null,
      producedBy: edge.producedBy ?? null,
    })),
    terms: view.terms.map((term) => ({
      code: term.code,
      name: term.name,
      domainCode: term.domainCode ?? null,
      ambiguous: term.ambiguous ?? false,
    })),
    cleaningRules: view.cleaningRules.map((rule) => ({
      entityId: rule.id,
      entityType: rule.entityType ?? null,
      ruleCode: rule.ruleCode ?? null,
      action: rule.action ?? null,
      phase: rule.phase ?? null,
      target: rule.target ?? null,
      sourceTable: rule.sourceTable ?? null,
      outputTable: rule.outputTable ?? null,
      targetsFieldIds: rule.targetsFieldIds,
      payload: rule.payload,
    })),
    tasks: view.tasks.map((task) => ({
      entityId: task.id,
      jobId: task.jobId ?? null,
      taskType: task.taskType ?? null,
      description: task.description ?? null,
      reads: task.reads,
      writes: task.writes,
      dependsOn: task.dependsOn,
    })),
    goals: view.goals,
    scenes: view.scenes,
    dimensions: view.dimensions,
    qualityRules: view.qualityRules,
    acceptanceItems: view.acceptanceItems,
    deliveryObjects: view.deliveryObjects,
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

/** handoff v2 契约（前端 delivery-map 服务读取）：domains 数组兼容保留，单文档即单条目。 */
export function buildHandoff(input: {
  runId: string
  businessName: string
  doc: HandoffDomainInput
  model: JsonObject
  finalizedAt: string
}): JsonObject {
  return {
    version: 2,
    kit: "req-doc",
    runId: input.runId,
    businessName: input.businessName,
    docDir: REQUIREMENT_DOCS_DIR,
    model: input.model,
    domains: [input.doc],
    finalizedAt: input.finalizedAt,
  }
}
