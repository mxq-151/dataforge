/**
 * ModelSpec / DdlContext 契约与归一化（业务本体建模 kit 的唯一实现）。
 *
 * 前端只负责调用 opencode 会话，本文件承载全部建模侧契约处理：
 * 形状收敛、编码去重、枚举兜底、资产 id 校验。
 * 只依赖标准 JS，不访问网络与文件系统，便于直接单测。
 */

export type EntityKind = "master" | "event" | "reference" | "relationship"
export type Cardinality = "one_to_one" | "one_to_many" | "many_to_one" | "many_to_many"
export type AttributeRole = "natural_key" | "descriptor" | "measure"

/**
 * 概念推导方式：说明一个业务概念/关系是如何从物理表结构推导出来的。
 * - declared_fk：DDL 声明外键；
 * - identity_merge：按业务标识把多行/多表归并为同一主体；
 * - aggregation：由明细/购买项聚合出上层主体；
 * - time_split：把订单时间列拆分独立履约过程；
 * - value_enum：把枚举列提升为概念个体；
 * - geo_rollup：邮编/城市/州等地理归属推演；
 * - business_inference：纯业务语义推演。
 */
export type DerivationKind =
  | "declared_fk"
  | "identity_merge"
  | "aggregation"
  | "time_split"
  | "value_enum"
  | "geo_rollup"
  | "business_inference"

/** 概念本质：物理实体 / 派生概念 / 枚举概念 / 角色 / 抽象父类。 */
export type EntityNature = "physical" | "derived" | "enumerated" | "role" | "abstract"

export const MODEL_SPEC_VERSION = "model-spec/v1"

export const ENTITY_KINDS: readonly EntityKind[] = ["master", "event", "reference", "relationship"]
export const CARDINALITIES: readonly Cardinality[] = [
  "one_to_one",
  "one_to_many",
  "many_to_one",
  "many_to_many",
]
export const ATTRIBUTE_ROLES: readonly AttributeRole[] = ["natural_key", "descriptor", "measure"]
export const DERIVATION_KINDS: readonly DerivationKind[] = [
  "declared_fk",
  "identity_merge",
  "aggregation",
  "time_split",
  "value_enum",
  "geo_rollup",
  "business_inference",
]
export const ENTITY_NATURES: readonly EntityNature[] = [
  "physical",
  "derived",
  "enumerated",
  "role",
  "abstract",
]

// ---------------------------------------------------------------------------
// DdlContext（与后端 DdlContextVO 对齐）
// ---------------------------------------------------------------------------

export interface DdlContextColumn {
  name: string
  type?: string | null
  comment?: string | null
  nullable?: boolean
  primaryKey?: boolean
  fieldAssetId: string
}

export interface DdlContextConstraint {
  type?: string | null
  name?: string | null
  columns?: string[]
  refTable?: string | null
  refColumns?: string[]
  confidence?: string | null
}

export interface DdlContextEntityRef {
  entityCode: string
  name: string
  entityKind?: string | null
  domainCodes?: string[]
}

export interface DdlContextTable {
  tableAssetId: string
  sourceAssetVersion?: number | null
  databaseName?: string
  tableName: string
  tableComment?: string | null
  /** dim / fact / other；只有 fact 进事实阶段，其余一律进维度阶段。 */
  tableKind?: string | null
  businessDomains?: string[]
  columns: DdlContextColumn[]
  constraints: DdlContextConstraint[]
  existingEntities?: DdlContextEntityRef[]
  normalizedDdl?: string | null
}

export interface DdlContextReferencedTable {
  tableAssetId: string
  tableName: string
  existingEntities?: DdlContextEntityRef[]
}

export interface DdlContextDomain {
  domainCode: string
  name: string
}

export interface DdlContext {
  digest?: string
  datasourceId?: number
  databaseName?: string
  tables: DdlContextTable[]
  referencedTables?: DdlContextReferencedTable[]
  existingDomains?: DdlContextDomain[]
}

// ---------------------------------------------------------------------------
// ModelSpec（与后端 ModelingRevision.modelSpecJson 对齐）
// ---------------------------------------------------------------------------

export interface ModelSpecDomain {
  domainCode: string
  name: string
  description?: string
  owner?: string
}

export interface ModelSpecAttribute {
  attributeCode: string
  name: string
  sourceFieldId?: string
  role?: AttributeRole
  required?: boolean
}

/** 派生概念的来源证据：可以指向表/字段，也可以只给出业务口径说明。 */
export interface ModelSpecDerivationSource {
  tableAssetId?: string
  fieldIds?: string[]
  columns?: string[]
  note?: string
}

/** 枚举概念的一个个体，例如订单状态 created / delivered。 */
export interface ModelSpecEnumIndividual {
  code: string
  label: string
  description?: string
  /** 生命周期终态（Unavailable / Canceled 等）。 */
  terminal?: boolean
}

export interface ModelSpecEntity {
  entityCode: string
  name: string
  entityKind?: EntityKind
  description?: string
  grain?: string
  domainCodes: string[]
  representedBy: string[]
  naturalKey: string[]
  attributes: ModelSpecAttribute[]
  /** 概念本质；缺省按 physical 处理。 */
  entityNature?: EntityNature
  /** 该概念由什么方式推导出来；物理实体可为空。 */
  derivationKind?: DerivationKind
  /** 推导口径说明，例如「按 customer_unique_id 归并」。 */
  derivationNote?: string
  /** 派生概念的来源表/字段。 */
  derivationSources?: ModelSpecDerivationSource[]
  /** 抽象父类（Role / Agent 等），不直接实例化。 */
  abstract?: boolean
  /** 父概念编码；用于角色层级与品类子类。 */
  subClassOf?: string[]
  /** 枚举个体；entityNature=enumerated 时使用。 */
  enumIndividuals?: ModelSpecEnumIndividual[]
}

export interface ModelSpecEvidence {
  tableAssetId: string
  constraintName?: string
  fromColumns: string[]
  toColumns: string[]
}

export interface ModelSpecRelation {
  relationCode: string
  name: string
  fromEntity: string
  toEntity: string
  cardinality: Cardinality
  fromRole?: string
  toRole?: string
  optional?: boolean
  domainCodes?: string[]
  evidence: ModelSpecEvidence[]
  /** 关系推导方式；缺省按 evidence 是否存在推断为 declared_fk / business_inference。 */
  derivation?: DerivationKind
  /** 推导口径说明。 */
  derivationNote?: string
  /** 反向关系编码；用于声明互为反向的一对关系。 */
  inverseOf?: string
}

export interface ModelSpecTerm {
  termCode: string
  canonicalName: string
  locale?: string
  owner?: string
}

export interface ModelOpenQuestion {
  question: string
  category: string
  blocking?: boolean
  targetRef?: string
  status?: "open" | "answered" | "deferred"
}

export interface ModelSpec {
  specVersion: string
  domains: ModelSpecDomain[]
  entities: ModelSpecEntity[]
  relations: ModelSpecRelation[]
  terms: ModelSpecTerm[]
  openQuestions: ModelOpenQuestion[]
  provenance?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// 归一化
// ---------------------------------------------------------------------------

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const text = (source: Record<string, unknown>, key: string): string =>
  typeof source[key] === "string" ? (source[key] as string).trim() : ""

const textList = (value: unknown): string[] =>
  asArray(value)
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)

const enumValue = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined

const uniqueTextList = (value: unknown): string[] => [...new Set(textList(value))]

const normalizeDerivationSource = (raw: unknown): ModelSpecDerivationSource | null => {
  const node = asObject(raw)
  const tableAssetId = text(node, "tableAssetId")
  const fieldIds = uniqueTextList(node.fieldIds)
  const columns = uniqueTextList(node.columns)
  const note = text(node, "note")
  if (!tableAssetId && fieldIds.length === 0 && columns.length === 0 && !note) return null
  return {
    ...(tableAssetId ? { tableAssetId } : {}),
    ...(fieldIds.length > 0 ? { fieldIds } : {}),
    ...(columns.length > 0 ? { columns } : {}),
    ...(note ? { note } : {}),
  }
}

const normalizeEnumIndividual = (raw: unknown): ModelSpecEnumIndividual | null => {
  const node = asObject(raw)
  const code = text(node, "code")
  if (!code) return null
  const description = text(node, "description")
  return {
    code,
    label: text(node, "label") || code,
    ...(description ? { description } : {}),
    ...(node.terminal === true ? { terminal: true } : {}),
  }
}

export const emptyModelSpec = (): ModelSpec => ({
  specVersion: MODEL_SPEC_VERSION,
  domains: [],
  entities: [],
  relations: [],
  terms: [],
  openQuestions: [],
})

const normalizeAttribute = (raw: unknown): ModelSpecAttribute | null => {
  const node = asObject(raw)
  const attributeCode = text(node, "attributeCode")
  if (!attributeCode) return null
  const role = enumValue(node.role, ATTRIBUTE_ROLES)
  const sourceFieldId = text(node, "sourceFieldId")
  return {
    attributeCode,
    name: text(node, "name") || attributeCode,
    ...(sourceFieldId ? { sourceFieldId } : {}),
    ...(role ? { role } : {}),
    required: node.required === true,
  }
}

/** 把 Agent 输出的任意 JSON 收敛成可直接保存修订的 ModelSpec。 */
export function normalizeModelSpec(raw: unknown): ModelSpec {
  const root = asObject(raw)
  const domains: ModelSpecDomain[] = []
  const domainCodes = new Set<string>()
  for (const item of asArray(root.domains)) {
    const node = asObject(item)
    const domainCode = text(node, "domainCode")
    if (!domainCode || domainCodes.has(domainCode)) continue
    domainCodes.add(domainCode)
    const description = text(node, "description")
    const owner = text(node, "owner")
    domains.push({
      domainCode,
      name: text(node, "name") || domainCode,
      ...(description ? { description } : {}),
      ...(owner ? { owner } : {}),
    })
  }

  const entities: ModelSpecEntity[] = []
  const entityCodes = new Set<string>()
  for (const item of asArray(root.entities)) {
    const node = asObject(item)
    const entityCode = text(node, "entityCode")
    if (!entityCode || entityCodes.has(entityCode)) continue
    entityCodes.add(entityCode)
    const description = text(node, "description")
    const grain = text(node, "grain")
    const entityNature = enumValue(node.entityNature, ENTITY_NATURES)
    const derivationKind = enumValue(node.derivationKind, DERIVATION_KINDS)
    const derivationNote = text(node, "derivationNote")
    const subClassOf = uniqueTextList(node.subClassOf).filter((code) => code !== entityCode)
    const enumIndividuals: ModelSpecEnumIndividual[] = []
    const enumCodes = new Set<string>()
    for (const raw of asArray(node.enumIndividuals)) {
      const individual = normalizeEnumIndividual(raw)
      if (!individual || enumCodes.has(individual.code)) continue
      enumCodes.add(individual.code)
      enumIndividuals.push(individual)
    }
    const derivationSources = asArray(node.derivationSources)
      .map(normalizeDerivationSource)
      .filter((source): source is ModelSpecDerivationSource => source !== null)
    entities.push({
      entityCode,
      name: text(node, "name") || entityCode,
      entityKind: enumValue(node.entityKind, ENTITY_KINDS) ?? "event",
      ...(description ? { description } : {}),
      ...(grain ? { grain } : {}),
      domainCodes: textList(node.domainCodes),
      representedBy: textList(node.representedBy),
      naturalKey: textList(node.naturalKey),
      attributes: asArray(node.attributes)
        .map(normalizeAttribute)
        .filter((attribute): attribute is ModelSpecAttribute => attribute !== null),
      ...(entityNature ? { entityNature } : {}),
      ...(derivationKind ? { derivationKind } : {}),
      ...(derivationNote ? { derivationNote } : {}),
      ...(derivationSources.length > 0 ? { derivationSources } : {}),
      ...(node.abstract === true ? { abstract: true } : {}),
      ...(subClassOf.length > 0 ? { subClassOf } : {}),
      ...(enumIndividuals.length > 0 ? { enumIndividuals } : {}),
    })
  }

  const relations: ModelSpecRelation[] = []
  const relationCodes = new Set<string>()
  for (const item of asArray(root.relations)) {
    const node = asObject(item)
    const relationCode = text(node, "relationCode")
    const fromEntity = text(node, "fromEntity")
    const toEntity = text(node, "toEntity")
    if (!relationCode || !fromEntity || !toEntity || relationCodes.has(relationCode)) continue
    relationCodes.add(relationCode)
    const fromRole = text(node, "fromRole")
    const toRole = text(node, "toRole")
    const domainCodes = textList(node.domainCodes)
    const derivation = enumValue(node.derivation, DERIVATION_KINDS)
    const derivationNote = text(node, "derivationNote")
    const inverseOf = text(node, "inverseOf")
    relations.push({
      relationCode,
      name: text(node, "name") || relationCode,
      fromEntity,
      toEntity,
      cardinality: enumValue(node.cardinality, CARDINALITIES) ?? "many_to_one",
      ...(fromRole ? { fromRole } : {}),
      ...(toRole ? { toRole } : {}),
      optional: node.optional === true,
      ...(domainCodes.length > 0 ? { domainCodes } : {}),
      ...(derivation ? { derivation } : {}),
      ...(derivationNote ? { derivationNote } : {}),
      ...(inverseOf && inverseOf !== relationCode ? { inverseOf } : {}),
      evidence: asArray(node.evidence)
        .map((evidence) => {
          const entry = asObject(evidence)
          const tableAssetId = text(entry, "tableAssetId")
          const fromColumns = textList(entry.fromColumns)
          const toColumns = textList(entry.toColumns)
          if (!tableAssetId || fromColumns.length === 0) return null
          const constraintName = text(entry, "constraintName")
          return {
            tableAssetId,
            ...(constraintName ? { constraintName } : {}),
            fromColumns,
            toColumns,
          }
        })
        .filter((entry): entry is ModelSpecEvidence => entry !== null),
    })
  }

  const terms: ModelSpecTerm[] = []
  const termCodes = new Set<string>()
  for (const item of asArray(root.terms)) {
    const node = asObject(item)
    const termCode = text(node, "termCode")
    if (!termCode || termCodes.has(termCode)) continue
    termCodes.add(termCode)
    const locale = text(node, "locale")
    const owner = text(node, "owner")
    terms.push({
      termCode,
      canonicalName: text(node, "canonicalName") || termCode,
      ...(locale ? { locale } : {}),
      ...(owner ? { owner } : {}),
    })
  }

  const openQuestions: ModelOpenQuestion[] = []
  const seenQuestions = new Set<string>()
  for (const item of asArray(root.openQuestions)) {
    const node = asObject(item)
    const question = text(node, "question")
    if (!question) continue
    const targetRef = text(node, "targetRef")
    const key = `${question}\u0000${targetRef}`
    if (seenQuestions.has(key)) continue
    seenQuestions.add(key)
    const status = text(node, "status")
    openQuestions.push({
      question,
      category: text(node, "category") || "other",
      blocking: node.blocking === true,
      ...(targetRef ? { targetRef } : {}),
      ...(status === "open" || status === "answered" || status === "deferred" ? { status } : {}),
    })
  }

  return {
    specVersion: text(root, "specVersion") || MODEL_SPEC_VERSION,
    domains,
    entities,
    relations,
    terms,
    openQuestions,
    ...(root.provenance && typeof root.provenance === "object" && !Array.isArray(root.provenance)
      ? { provenance: root.provenance as Record<string, unknown> }
      : {}),
  }
}

/** 是否为非物理概念（派生 / 枚举 / 角色 / 抽象父类）。 */
export function isDerivedEntity(entity: ModelSpecEntity): boolean {
  return (
    (entity.entityNature !== undefined && entity.entityNature !== "physical") ||
    entity.derivationKind !== undefined ||
    entity.abstract === true ||
    (entity.subClassOf?.length ?? 0) > 0 ||
    (entity.enumIndividuals?.length ?? 0) > 0
  )
}

/**
 * 是否为非物理概念（用于契约收敛）。
 *
 * 显式声明 entityNature=physical 的实体即使带 derivationKind 也仍按物理实体处理；
 * 只有未声明 entityNature 时，才用 derivationKind / abstract / subClassOf / enumIndividuals 兜底判断。
 */
export function isNonPhysicalConcept(entity: ModelSpecEntity): boolean {
  if (entity.entityNature !== undefined) {
    return entity.entityNature !== "physical"
  }
  return (
    entity.derivationKind !== undefined ||
    entity.abstract === true ||
    (entity.subClassOf?.length ?? 0) > 0 ||
    (entity.enumIndividuals?.length ?? 0) > 0
  )
}

/** 推导标记（IDENTITY:/AGG:/TIME_SPLIT: 等）只用于说明口径，不能写进外键证据。 */
const DERIVATION_MARKER = /^(IDENTITY|AGG|TIME_SPLIT|VALUE_ENUM|ENUM|GEO|GEO_ROLLUP|ROLE|BUSINESS_INFERENCE)\s*:/i

const derivationSourceCovers = (source: ModelSpecDerivationSource, fieldId: string): boolean => {
  if ((source.fieldIds ?? []).includes(fieldId)) return true
  if (!source.tableAssetId || !fieldId.startsWith(`${source.tableAssetId}/`)) return false
  const column = fieldId.slice(fieldId.lastIndexOf("/") + 1)
  const columns = source.columns ?? []
  return columns.length === 0 || columns.includes(column)
}

/**
 * 契约收敛兜底：合并后清理派生概念与基础实体表达上的矛盾。
 *
 * - 派生概念不再复制基础实体已声明的承载表（来源改由 derivationSources 表达）；
 * - 派生概念的属性只保留能由 derivationSources 正向支撑的字段；
 * - 关系证据里混入的 IDENTITY:/AGG:/TIME_SPLIT: 等推导标记会被移除，只留真实列名。
 */
export function convergeModelSpec(model: ModelSpec): ModelSpec {
  const physicalTables = new Set<string>()
  for (const entity of model.entities) {
    if (isNonPhysicalConcept(entity)) continue
    for (const tableId of entity.representedBy) physicalTables.add(tableId)
  }

  const entities = model.entities.map((entity) => {
    if (!isNonPhysicalConcept(entity)) return entity
    const sources = entity.derivationSources ?? []
    const independentExpression =
      sources.length > 0 ||
      Boolean(entity.derivationNote) ||
      entity.abstract === true ||
      (entity.subClassOf?.length ?? 0) > 0 ||
      (entity.enumIndividuals?.length ?? 0) > 0
    let next = entity
    const representedBy = entity.representedBy.filter((tableId) => !physicalTables.has(tableId))
    if (independentExpression && representedBy.length !== entity.representedBy.length) {
      next = { ...next, representedBy }
    }
    if (next.attributes.length > 0) {
      const attributes =
        sources.length > 0
          ? next.attributes.filter(
              (attribute) =>
                !attribute.sourceFieldId || sources.some((source) => derivationSourceCovers(source, attribute.sourceFieldId!)),
            )
          : independentExpression
            ? []
            : next.attributes
      if (attributes.length !== next.attributes.length) {
        next = {
          ...next,
          attributes,
          naturalKey: next.naturalKey.filter((key) => attributes.some((attribute) => attribute.attributeCode === key)),
        }
      }
    }
    return next
  })

  const relations = model.relations.map((relation) => {
    if (relation.evidence.length === 0) return relation
    const evidence = relation.evidence
      .map((item) => {
        const constraintName =
          item.constraintName && !DERIVATION_MARKER.test(item.constraintName.trim()) ? item.constraintName : undefined
        return {
          ...item,
          ...(constraintName ? { constraintName } : { constraintName: undefined }),
          fromColumns: item.fromColumns.filter((column) => !DERIVATION_MARKER.test(column.trim())),
          toColumns: item.toColumns.filter((column) => !DERIVATION_MARKER.test(column.trim())),
        }
      })
      .filter((item) => item.fromColumns.length > 0 || item.toColumns.length > 0 || item.constraintName)
    return { ...relation, evidence }
  })

  return { ...model, entities, relations }
}

/** 关系推导方式：显式声明优先，其次按证据推断。 */
export function relationDerivation(relation: ModelSpecRelation): DerivationKind {
  if (relation.derivation) return relation.derivation
  return relation.evidence.length > 0 ? "declared_fk" : "business_inference"
}

/** 占位实体判定：无属性 + 恰好一张承载表 + 无自然键 + 非派生概念（与后端规则一致）。 */
export function isProvisionalEntity(entity: ModelSpecEntity): boolean {
  return (
    entity.attributes.length === 0 &&
    entity.naturalKey.length === 0 &&
    entity.representedBy.length === 1 &&
    !isDerivedEntity(entity)
  )
}
