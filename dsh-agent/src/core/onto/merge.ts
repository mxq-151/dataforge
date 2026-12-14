/**
 * 阶段结果合并：把某个阶段产出的 ModelSpec 片段并入已有模型。
 *
 * 三个阶段对同一份 ModelSpec 做增量，而不是三个独立模型：
 * - entities  ：确定实体类/抽象/承载表/业务域；属性与关系保留已有结果；
 * - attributes：把实体的属性、自然键、枚举个体回填到已有实体，不重复造实体；
 * - relations ：沿外键链路追加关系，实体与属性保持不变。
 *
 * 不传 stage 时保持历史行为（实体按编码去重、更早结果优先、占位实体被真实实体替换），
 * 供人工编辑或其他调用方复用。
 */
import {
  convergeModelSpec,
  isProvisionalEntity,
  isNonPhysicalConcept,
  normalizeModelSpec,
  type ModelSpec,
  type ModelSpecDomain,
  type ModelSpecEntity,
  type ModelSpecRelation,
  type ModelSpecConcept,
  type ModelOpenQuestion,
} from "./model-spec"

export type MergeStage = "entities" | "attributes" | "relations"

export interface MergeOptions {
  stage?: MergeStage
}

const entityKey = (entity: ModelSpecEntity): string => entity.entityCode

const relationSemanticKey = (relation: ModelSpecRelation): string => {
  if (relation.evidence.length === 0) {
    return relation.inverseOf
      ? `${relation.fromEntity}->${relation.toEntity}#inverse:${relation.inverseOf}`
      : `${relation.fromEntity}->${relation.toEntity}#${relation.derivation ?? "business_inference"}:${relation.relationCode}`
  }
  const evidence = relation.evidence
    .map(
      (item) =>
        `${item.tableAssetId}:${item.fromColumns.join(",")}->${item.toColumns.join(",")}`,
    )
    .sort()
    .join("|")
  return `${relation.fromEntity}->${relation.toEntity}#fk:${evidence}`
}

const questionKey = (question: ModelOpenQuestion): string =>
  `${question.question}\u0000${question.targetRef ?? ""}`

const mergeDomains = (base: ModelSpecDomain[], fragment: ModelSpecDomain[]): ModelSpecDomain[] => {
  const byCode = new Map<string, ModelSpecDomain>(
    base.map((domain) => [domain.domainCode, { ...domain }] as const),
  )
  for (const domain of fragment) {
    const existing = byCode.get(domain.domainCode)
    if (!existing) {
      byCode.set(domain.domainCode, { ...domain })
      continue
    }
    if (!existing.description && domain.description) existing.description = domain.description
    if (!existing.owner && domain.owner) existing.owner = domain.owner
    if (!existing.name && domain.name) existing.name = domain.name
  }
  return [...byCode.values()]
}

const conceptKey = (concept: ModelSpecConcept): string => `${concept.namespace}.${concept.code}`

const mergeConcepts = (base: ModelSpecConcept[], fragment: ModelSpecConcept[]): ModelSpecConcept[] => {
  const byKey = new Map<string, ModelSpecConcept>(
    base.map((concept) => [conceptKey(concept), { ...concept }] as const),
  )
  for (const concept of fragment) {
    const key = conceptKey(concept)
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { ...concept })
      continue
    }
    if (!existing.locale && concept.locale) existing.locale = concept.locale
    if (!existing.owner && concept.owner) existing.owner = concept.owner
    if (!existing.definition && concept.definition) existing.definition = concept.definition
  }
  return [...byKey.values()]
}

/**
 * 实体阶段：片段是实体类的权威来源，但不清空已经回填的属性/自然键/枚举个体。
 */
const mergeEntityDefinition = (existing: ModelSpecEntity, incoming: ModelSpecEntity): ModelSpecEntity => ({
  ...existing,
  ...incoming,
  attributes: incoming.attributes.length > 0 ? incoming.attributes : existing.attributes,
  naturalKey: incoming.naturalKey.length > 0 ? incoming.naturalKey : existing.naturalKey,
  // 物理实体的承载表是机械事实，重跑时不允许被省略 representedBy 的片段清空。
  representedBy: incoming.representedBy.length > 0 || isNonPhysicalConcept(incoming)
    ? incoming.representedBy
    : existing.representedBy,
  ...(incoming.enumIndividuals && incoming.enumIndividuals.length > 0
    ? { enumIndividuals: incoming.enumIndividuals }
    : existing.enumIndividuals
      ? { enumIndividuals: existing.enumIndividuals }
      : {}),
  ...(incoming.entityNature ?? existing.entityNature
    ? { entityNature: (incoming.entityNature ?? existing.entityNature)! }
    : {}),
  ...(incoming.derivationKind ?? existing.derivationKind
    ? { derivationKind: (incoming.derivationKind ?? existing.derivationKind)! }
    : {}),
  ...(incoming.derivationNote ?? existing.derivationNote
    ? { derivationNote: (incoming.derivationNote ?? existing.derivationNote)! }
    : {}),
  ...(incoming.derivationSources && incoming.derivationSources.length > 0
    ? { derivationSources: incoming.derivationSources }
    : existing.derivationSources
      ? { derivationSources: existing.derivationSources }
      : {}),
  ...(incoming.abstract === true || existing.abstract === true ? { abstract: true } : {}),
  ...(incoming.subClassOf && incoming.subClassOf.length > 0
    ? { subClassOf: incoming.subClassOf }
    : existing.subClassOf
      ? { subClassOf: existing.subClassOf }
      : {}),
})

/**
 * 属性阶段：只回填属性相关字段；实体类的名称/种类/抽象等保持实体阶段结果。
 */
const mergeEntityAttributes = (existing: ModelSpecEntity, incoming: ModelSpecEntity): ModelSpecEntity => ({
  ...existing,
  attributes: incoming.attributes,
  naturalKey: incoming.naturalKey,
  ...(incoming.enumIndividuals ? { enumIndividuals: incoming.enumIndividuals } : {}),
  ...(existing.description ? {} : incoming.description ? { description: incoming.description } : {}),
  ...(existing.grain ? {} : incoming.grain ? { grain: incoming.grain } : {}),
})

/**
 * 合并本阶段片段。`base` 是截至上一阶段的累积模型，`fragment` 是本阶段 Agent 输出。
 */
export function mergeModelSpec(base: ModelSpec, fragment: ModelSpec, options: MergeOptions = {}): ModelSpec {
  const current = normalizeModelSpec(base)
  const incoming = normalizeModelSpec(fragment)
  const stage = options.stage

  const entities = current.entities.map((entity) => ({ ...entity }))
  const entityIndex = new Map(entities.map((entity, index) => [entityKey(entity), index] as const))
  /** 占位实体编码 → 真实实体编码。 */
  const renames = new Map<string, string>()

  for (const entity of incoming.entities) {
    const sameCodeIndex = entityIndex.get(entity.entityCode)
    if (sameCodeIndex !== undefined) {
      const existing = entities[sameCodeIndex]
      if (stage === "attributes") {
        entities[sameCodeIndex] = mergeEntityAttributes(existing, entity)
      } else if (stage === "entities") {
        entities[sameCodeIndex] = mergeEntityDefinition(existing, entity)
      } else if (isProvisionalEntity(existing) && !isProvisionalEntity(entity)) {
        // 历史行为：占位实体被真实实体覆盖。
        entities[sameCodeIndex] = { ...entity }
      }
      continue
    }

    // 属性阶段可能新增枚举/派生概念；关系阶段也可能补齐实体，按新实体追加。
    const placeholderIndex = entities.findIndex(
      (candidate) =>
        isProvisionalEntity(candidate) &&
        !isProvisionalEntity(entity) &&
        candidate.representedBy.some((tableId) => entity.representedBy.includes(tableId)),
    )
    if (placeholderIndex !== -1) {
      const placeholderCode = entities[placeholderIndex].entityCode
      entities[placeholderIndex] = { ...entity }
      renames.set(placeholderCode, entity.entityCode)
      entityIndex.delete(placeholderCode)
      entityIndex.set(entity.entityCode, placeholderIndex)
      continue
    }

    entityIndex.set(entity.entityCode, entities.length)
    entities.push({ ...entity })
  }

  const remap = (code: string): string => renames.get(code) ?? code

  const relations = current.relations.map((relation) => ({
    ...relation,
    fromEntity: remap(relation.fromEntity),
    toEntity: remap(relation.toEntity),
  }))

  if (stage === "entities" || stage === "attributes") {
    return convergeModelSpec({
      specVersion: current.specVersion || incoming.specVersion,
      domains: mergeDomains(current.domains, incoming.domains),
      entities,
      concepts: mergeConcepts(current.concepts, incoming.concepts),
      relations,
      openQuestions: mergeQuestions(current.openQuestions, incoming.openQuestions),
      ...mergeProvenance(current, incoming),
    })
  }

  // 关系阶段：同编码关系用本阶段结果覆盖，便于重跑；其余按语义去重追加。
  const relationIndex = new Map(relations.map((relation, index) => [relation.relationCode, index] as const))
  for (const relation of incoming.relations) {
    const candidate: ModelSpecRelation = {
      ...relation,
      fromEntity: remap(relation.fromEntity),
      toEntity: remap(relation.toEntity),
    }
    const sameCodeIndex = relationIndex.get(candidate.relationCode)
    if (sameCodeIndex !== undefined) {
      relations[sameCodeIndex] = candidate
      continue
    }
    const semantics = new Set(relations.map(relationSemanticKey))
    if (semantics.has(relationSemanticKey(candidate))) continue
    relationIndex.set(candidate.relationCode, relations.length)
    relations.push(candidate)
  }

  return convergeModelSpec({
    specVersion: current.specVersion || incoming.specVersion,
    domains: mergeDomains(current.domains, incoming.domains),
    entities,
    concepts: mergeConcepts(current.concepts, incoming.concepts),
    relations,
    openQuestions: mergeQuestions(current.openQuestions, incoming.openQuestions),
    ...mergeProvenance(current, incoming),
  })
}

const mergeQuestions = (base: ModelOpenQuestion[], fragment: ModelOpenQuestion[]): ModelOpenQuestion[] => {
  const openQuestions: ModelOpenQuestion[] = base.map((question) => ({ ...question }))
  const questions = new Set(openQuestions.map(questionKey))
  for (const question of fragment) {
    const key = questionKey(question)
    if (questions.has(key)) continue
    questions.add(key)
    openQuestions.push({ ...question })
  }
  return openQuestions
}

const mergeProvenance = (current: ModelSpec, incoming: ModelSpec): { provenance?: Record<string, unknown> } => {
  const provenance: Record<string, unknown> = { ...(incoming.provenance ?? {}) }
  for (const [key, value] of Object.entries(current.provenance ?? {})) {
    provenance[key] = value
  }
  return Object.keys(provenance).length > 0 ? { provenance } : {}
}
