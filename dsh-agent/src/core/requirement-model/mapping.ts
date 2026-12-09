/** 新协议实体 → 需求模型条目。只做确定性字段映射，不生成随机或伪造 ID。 */
import type { EntityCommit } from "../../shared/model"
import type { RequirementModelItem, RequirementOpenQuestion } from "../../../../theia-ext/src/common/requirement-model"

export type ModelCollection = "indicators" | "cleaningRules" | "qualityRules" | "acceptanceItems" | "deliveryObjects"

export interface EntityMappingResult {
  items: Partial<Record<ModelCollection, RequirementModelItem[]>>
  openQuestions: RequirementOpenQuestion[]
  issues: Array<{ code: string; entityId: string; message: string }>
}

function text(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

function fieldsOf(payload: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined || value === null || typeof value === "object") {
      if (key === "params" && value && typeof value === "object") fields.params = JSON.stringify(value)
      continue
    }
    fields[key] = text(value)
  }
  return fields
}

function stableCode(entity: EntityCommit, payload: Record<string, unknown>): string {
  const raw = text(payload.code ?? payload.ruleCode ?? payload.metricCode ?? entity.entityId)
  return raw.replace(/[^A-Za-z0-9_.:-]/g, "_").replace(/^_+|_+$/g, "")
}

const ID_PREFIX: Record<string, string> = {
  Metric: "metric",
  CleaningVersion: "cleaning",
  CleaningRule: "cleaning",
  QualityRule: "quality",
}

function itemOf(entity: EntityCommit): RequirementModelItem {
  const payload = entity.payload ?? {}
  const code = stableCode(entity, payload)
  const prefix = ID_PREFIX[entity.entityType]
  // 新提交通常尚无正式 assetId；显式 proposedId 供现有记录 mapper 识别。
  // 已带类型前缀的实体 ID 保持原样，不重复拼接。
  const typedId = prefix
    ? (/^(?:metric|cleaning|quality):/i.test(entity.entityId) ? entity.entityId : `${prefix}:${entity.entityId}`)
    : entity.entityId
  return {
    code,
    ...(entity.name ?? text(payload.name) ? { name: entity.name ?? text(payload.name) } : {}),
    ...(prefix ? { proposedId: typedId } : { assetId: typedId }),
    docRef: entity.entityId,
    fields: fieldsOf(payload),
    extra: { entityType: entity.entityType, ...(entity.relations ? { relations: entity.relations } : {}) },
  }
}

/** 同一 entityType 的确定映射；无法识别的类型进入 issues，不静默丢弃。 */
export function mapEntitiesToRequirementModel(entities: EntityCommit[]): EntityMappingResult {
  const result: EntityMappingResult = { items: {}, openQuestions: [], issues: [] }
  const add = (collection: ModelCollection, entity: EntityCommit) => {
    ;(result.items[collection] ??= []).push(itemOf(entity))
  }
  for (const entity of entities) {
    switch (entity.entityType) {
      case "Metric": add("indicators", entity); break
      case "CleaningVersion":
      case "CleaningRule": add("cleaningRules", entity); break
      case "QualityRule": add("qualityRules", entity); break
      case "AcceptanceItem": add("acceptanceItems", entity); break
      case "DataTask":
      case "DeliveryObject": add("deliveryObjects", entity); break
      case "OpenQuestion":
        result.openQuestions.push({
          code: stableCode(entity, entity.payload),
          question: text(entity.payload.question ?? entity.name),
          ...(text(entity.payload.category) ? { category: text(entity.payload.category) } : {}),
          ...(typeof entity.payload.blocking === "boolean" ? { blocking: entity.payload.blocking } : {}),
          ...(text(entity.payload.status) ? { status: text(entity.payload.status) } : {}),
          ...(Array.isArray(entity.payload.affects) ? { affects: entity.payload.affects.map(text) } : {}),
        })
        break
      // 表、字段、血缘等属于本体上下文，不伪装成五类需求记录。
      case "SourceEntity":
      case "SourceField":
      case "Dimension":
      case "LineageEdge":
        break
      default:
        result.issues.push({ code: "E_REQUIREMENT_ENTITY_UNMAPPED", entityId: entity.entityId, message: `实体类型 ${entity.entityType} 没有需求记录映射` })
    }
  }
  return result
}

export function mergeModelItems(current: RequirementModelItem[], incoming: RequirementModelItem[]): RequirementModelItem[] {
  const byCode = new Map(current.map(item => [item.code.toUpperCase(), item]))
  for (const item of incoming) {
    const previous = byCode.get(item.code.toUpperCase())
    byCode.set(item.code.toUpperCase(), {
      ...previous,
      ...item,
      fields: { ...previous?.fields, ...item.fields },
      ...(previous?.assetId && !item.assetId ? { assetId: previous.assetId } : {}),
      ...(previous?.proposedId && !item.proposedId ? { proposedId: previous.proposedId } : {}),
      ...(previous?.docRef && !item.docRef ? { docRef: previous.docRef } : {}),
    })
  }
  return [...byCode.values()]
}
