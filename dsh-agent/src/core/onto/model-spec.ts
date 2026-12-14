/**
 * ModelSpec / DdlContext 契约与归一化（业务本体建模 kit 的唯一实现）。
 *
 * 前端只负责调用 opencode 会话，本文件承载全部建模侧契约处理：
 * 形状收敛、编码去重、枚举兜底、资产 id 校验。
 * 只依赖标准 JS，不访问网络与文件系统，便于直接单测。
 */

/**
 * 受控词表的本地兜底值。
 *
 * 服务端 schema release 可能追加新枚举，因此归一化时必须保留未知字符串，
 * 由 check-model 按本次加载到的服务端词表判定，不能静默改写成默认值。
 */
export type VocabularyValue<T extends string> = T | (string & {})

export type EntityKind = VocabularyValue<"master" | "event" | "reference" | "relationship">
export type Cardinality = VocabularyValue<"one_to_one" | "one_to_many" | "many_to_one" | "many_to_many">
export type AttributeRole = VocabularyValue<"natural_key" | "descriptor" | "measure">

/**
 * 概念推导方式：说明一个业务概念/关系是如何从物理表结构推导出来的。
 * - declared_fk：DDL 声明外键；
 * - identity_merge：按业务标识把多行/多表归并为同一主体；
 * - aggregation：由明细/低层记录聚合出上层概念；
 * - time_split：把同一过程的多个业务时间节点拆成独立阶段/过程；
 * - value_enum：把枚举列提升为概念个体；
 * - geo_rollup：地址/区域编码或层级字段的地理归属推演；
 * - business_inference：纯业务语义推演。
 */
export type DerivationKind = VocabularyValue<
  | "declared_fk"
  | "identity_merge"
  | "aggregation"
  | "time_split"
  | "value_enum"
  | "geo_rollup"
  | "business_inference"
>

/** 概念本质：物理实体 / 派生概念 / 枚举概念 / 角色 / 抽象父类。 */
export type EntityNature = VocabularyValue<"physical" | "derived" | "enumerated" | "role" | "abstract">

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

export interface ModelSpecValueAllowedValue {
  code: string
  label?: string
  description?: string
}

export interface ModelSpecValueRange {
  min?: string
  max?: string
  includeMin?: boolean
  includeMax?: boolean
}

export interface ModelSpecObservedRange extends ModelSpecValueRange {
  sampleSize?: number
}

export interface ModelSpecValueDomain {
  allowedValues?: ModelSpecValueAllowedValue[]
  allowedRange?: ModelSpecValueRange
  observedRange?: ModelSpecObservedRange
  unit?: string
  source?: string
  confirmed?: boolean
}

export interface ModelSpecAttribute {
  attributeCode: string
  name: string
  sourceFieldId?: string
  role?: AttributeRole
  required?: boolean
  valueDomain?: ModelSpecValueDomain
}

/** 派生概念的来源证据：可以指向表/字段，也可以只给出业务口径说明。 */
export interface ModelSpecDerivationSource {
  tableAssetId?: string
  fieldIds?: string[]
  columns?: string[]
  note?: string
}

/** 枚举概念的一个个体，例如状态/分类列中的一个取值。 */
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
  /** 推导口径说明，例如「按稳定业务标识归并」。 */
  derivationNote?: string
  /** 派生概念的来源表/字段。 */
  derivationSources?: ModelSpecDerivationSource[]
  /** 抽象父类（Role / Agent 等），不直接实例化。 */
  abstract?: boolean
  /** 父概念编码；用于角色层级或分类子类。 */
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

export interface ModelSpecConcept {
  namespace: string
  code: string
  canonicalName: string
  conceptKind: string
  definition?: string
  locale?: string
  owner?: string
  domainCodes?: string[]
  aliases?: unknown[]
  broader?: string[]
  equivalent?: string[]
  related?: string[]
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
  concepts: ModelSpecConcept[]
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

/** 受控词表字段：保留非空字符串，未知值交给服务端词表校验，避免静默改写新枚举。 */
const vocabularyValue = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const raw = value.trim()
  return raw || undefined
}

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
  concepts: [],
  openQuestions: [],
})

/** 资产引用兼容：字符串数组、单个字符串，以及 {tableAssetId}/{assetId} 对象。 */
const assetRefList = (value: unknown): string[] => {
  const refs: string[] = []
  const visit = (item: unknown): void => {
    if (typeof item === "string") {
      for (const part of item.split(",").map(text => text.trim()).filter(Boolean)) refs.push(part)
      return
    }
    const node = asObject(item)
    const id = text(node, "tableAssetId") || text(node, "fieldAssetId") || text(node, "sourceFieldId") || text(node, "assetId")
    if (id) refs.push(id)
  }
  if (Array.isArray(value)) value.forEach(visit)
  else if (value !== undefined && value !== null) visit(value)
  return [...new Set(refs)]
}

const normalizeRange = (raw: unknown, observed = false): ModelSpecValueRange | undefined => {
  const node = asObject(raw)
  const min = text(node, "min")
  const max = text(node, "max")
  const sampleSize = typeof node.sampleSize === "number" && Number.isInteger(node.sampleSize) && node.sampleSize >= 0
    ? node.sampleSize
    : undefined
  if (!min && !max && (!observed || sampleSize === undefined)) return undefined
  return {
    ...(min ? { min } : {}),
    ...(max ? { max } : {}),
    ...(node.includeMin === false ? { includeMin: false } : node.includeMin === true ? { includeMin: true } : {}),
    ...(node.includeMax === false ? { includeMax: false } : node.includeMax === true ? { includeMax: true } : {}),
    ...(observed && sampleSize !== undefined ? { sampleSize } : {}),
  }
}

/** 保留字段值域；空对象不写回，避免后端把它当成无效的“空约束”。 */
export function normalizeValueDomain(raw: unknown): ModelSpecValueDomain | undefined {
  const node = asObject(raw)
  const allowedValues = asArray(node.allowedValues)
    .map((item) => {
      const value = asObject(item)
      const code = text(value, "code")
      if (!code) return null
      const label = text(value, "label")
      const description = text(value, "description")
      return {
        code,
        ...(label ? { label } : {}),
        ...(description ? { description } : {}),
      }
    })
    .filter((item): item is ModelSpecValueAllowedValue => item !== null)
  const allowedRange = normalizeRange(node.allowedRange)
  const observedRange = normalizeRange(node.observedRange, true) as ModelSpecObservedRange | undefined
  const unit = text(node, "unit")
  const source = text(node, "source")
  if (allowedValues.length === 0 && !allowedRange && !observedRange && !unit && !source) return undefined
  return {
    ...(allowedValues.length > 0 ? { allowedValues } : {}),
    ...(allowedRange ? { allowedRange } : {}),
    ...(observedRange ? { observedRange } : {}),
    ...(unit ? { unit } : {}),
    ...(source ? { source } : {}),
    // 只有人工确认来源允许 confirmed=true；DDL/Agent 推断不得自我确认。
    ...(node.confirmed === true && source === "manual_confirmed" ? { confirmed: true } : {}),
  }
}

const normalizeAttribute = (raw: unknown): ModelSpecAttribute | null => {
  const node = asObject(raw)
  const attributeCode = text(node, "attributeCode")
  if (!attributeCode) return null
  const valueDomain = normalizeValueDomain(node.valueDomain)
  const rawRole = text(node, "role")
  const roleAlias: Record<string, AttributeRole> = {
    primarykey: "natural_key",
    key: "natural_key",
    dimension: "descriptor",
    descriptor: "descriptor",
    measure: "measure",
    natural_key: "natural_key",
  }
  const role = roleAlias[rawRole.toLowerCase()] ?? vocabularyValue(node.role)
  // 模型常按阶段上下文的 fieldAssetId 提交；它与 sourceFieldId 是同一个稳定字段资产。
  const sourceFieldId = text(node, "sourceFieldId") || text(node, "fieldAssetId")
  return {
    attributeCode,
    name: text(node, "name") || attributeCode,
    ...(sourceFieldId ? { sourceFieldId } : {}),
    ...(role ? { role } : {}),
    required: node.required === true,
    ...(valueDomain ? { valueDomain } : {}),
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
    const entityNature = vocabularyValue(node.entityNature)
    const derivationKind = vocabularyValue(node.derivationKind)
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
      entityKind: vocabularyValue(node.entityKind) ?? "event",
      ...(description ? { description } : {}),
      ...(grain ? { grain } : {}),
      domainCodes: textList(node.domainCodes ?? node.domains),
      representedBy: assetRefList(node.representedBy ?? node.representedByTableAssetIds ?? node.sourceTableAssetIds),
      naturalKey: textList(node.naturalKey ?? node.primaryKey ?? node.keyFields),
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
    const relationCode = text(node, "relationCode") || text(node, "code")
    const fromEntity = text(node, "fromEntity") || text(node, "fromEntityCode") || text(node, "sourceEntityCode")
    const toEntity = text(node, "toEntity") || text(node, "toEntityCode") || text(node, "targetEntityCode")
    if (!relationCode || !fromEntity || !toEntity || relationCodes.has(relationCode)) continue
    relationCodes.add(relationCode)
    const fromRole = text(node, "fromRole")
    const toRole = text(node, "toRole")
    const domainCodes = textList(node.domainCodes)
    const derivation = vocabularyValue(node.derivation)
    const derivationNote = text(node, "derivationNote")
    const inverseOf = text(node, "inverseOf")
    relations.push({
      relationCode,
      name: text(node, "name") || relationCode,
      fromEntity,
      toEntity,
      cardinality: (() => {
        const rawCardinality = text(node, "cardinality").toLowerCase().replace(/\s+/g, "")
        const aliases: Record<string, Cardinality> = {
          "n:1": "many_to_one",
          "n:m": "many_to_many",
          "1:n": "one_to_many",
          "1:1": "one_to_one",
        }
        return aliases[rawCardinality] ?? vocabularyValue(node.cardinality) ?? "many_to_one"
      })(),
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

  const concepts: ModelSpecConcept[] = []
  const codes = new Set<string>()
  for (const item of asArray(root.concepts)) {
    const node = asObject(item)
    const code = text(node, "code")
    if (!code || codes.has(code)) continue
    codes.add(code)
    const locale = text(node, "locale")
    const owner = text(node, "owner")
    const namespace = text(node, "namespace") || "shared"
    const conceptKind = text(node, "conceptKind") || "other"
    concepts.push({
      namespace,
      code,
      canonicalName: text(node, "canonicalName") || code,
      conceptKind,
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
    concepts,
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
 * 业务域收敛只做通用规范化：同编码（忽略大小写）、同展示名（去掉“域”后缀）
 * 以及 domain_/dom_/area_ 等纯展示前缀。不内置任何行业同义词组；
 * 跨业务语义的别名归并应由已发布域/术语或模型明确给出。
 */
const domainNameKey = (name: string): string =>
  name.trim().toLowerCase().replace(/[\s\-_/]+/g, "").replace(/域$/, "")

/** 域编码的弱化形式：仅去掉 domain_/dom_/area_ 前缀与复数，用于同组归并。 */
const domainCodeKey = (code: string): string =>
  code.trim().toLowerCase().replace(/^(domain|dom|area)_/, "").replace(/s$/, "")

/**
 * 业务域收敛：同编码（忽略大小写）、同展示名（允许省略“域”后缀）以及
 * 纯前缀/单复数形式只保留一个声明，并把实体/关系上的 domainCodes 重映射到保留编码。
 * 自定义域若编码和名称都不同则原样保留，避免误伤用户的领域划分。
 */
export function convergeModelDomains(model: ModelSpec): ModelSpec {
  const domains: ModelSpecDomain[] = []
  const codeToSurvivor = new Map<string, string>()
  const keyToSurvivor = new Map<string, string>()

  const registerKeys = (domain: ModelSpecDomain, survivorCode: string): void => {
    codeToSurvivor.set(domain.domainCode, survivorCode)
    codeToSurvivor.set(domain.domainCode.toLowerCase(), survivorCode)
    keyToSurvivor.set(`code:${domain.domainCode.toLowerCase()}`, survivorCode)
    keyToSurvivor.set(`weak:${domainCodeKey(domain.domainCode)}`, survivorCode)
    const nameKey = domainNameKey(domain.name)
    if (nameKey) keyToSurvivor.set(`name:${nameKey}`, survivorCode)
  }

  for (const domain of model.domains) {
    const nameKey = domainNameKey(domain.name)
    const survivorCode =
      keyToSurvivor.get(`code:${domain.domainCode.toLowerCase()}`)
      ?? keyToSurvivor.get(`weak:${domainCodeKey(domain.domainCode)}`)
      ?? (nameKey ? keyToSurvivor.get(`name:${nameKey}`) : undefined)
    if (!survivorCode) {
      domains.push({ ...domain })
      registerKeys(domain, domain.domainCode)
      continue
    }
    const survivor = domains.find(item => item.domainCode === survivorCode)
    if (survivor) {
      if ((!survivor.name || survivor.name === survivor.domainCode) && domain.name) survivor.name = domain.name
      if (!survivor.description && domain.description) survivor.description = domain.description
      if (!survivor.owner && domain.owner) survivor.owner = domain.owner
      registerKeys(domain, survivorCode)
    }
  }

  const remapCodes = (codes: string[] | undefined): string[] | undefined => {
    if (!codes) return codes
    const next = [...new Set(codes.map(code => codeToSurvivor.get(code) ?? codeToSurvivor.get(code.toLowerCase()) ?? code))]
    return next.length === codes.length && next.every((code, index) => code === codes[index]) ? codes : next
  }

  let changed = false
  const entities = model.entities.map(entity => {
    const domainCodes = remapCodes(entity.domainCodes)
    if (domainCodes === entity.domainCodes) return entity
    changed = true
    return { ...entity, domainCodes: domainCodes ?? [] }
  })
  const relations = model.relations.map(relation => {
    const domainCodes = remapCodes(relation.domainCodes)
    if (domainCodes === relation.domainCodes) return relation
    changed = true
    return { ...relation, ...(domainCodes && domainCodes.length > 0 ? { domainCodes } : { domainCodes: undefined }) }
  })

  return changed || domains.length !== model.domains.length
    ? { ...model, domains, entities, relations }
    : model
}

/**
 * 契约收敛兜底：合并后清理派生概念与基础实体表达上的矛盾。
 *
 * - 派生概念不再复制基础实体已声明的承载表（来源改由 derivationSources 表达）；
 * - 派生概念的属性只保留能由 derivationSources 正向支撑的字段；
 * - 关系证据里混入的 IDENTITY:/AGG:/TIME_SPLIT: 等推导标记会被移除，只留真实列名；
 * - 同义/同名业务域归并，避免重复域声明。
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

  const relationCodes = new Set<string>()
  const relationSemantics = new Set<string>()
  const relations: ModelSpecRelation[] = []
  for (const relation of model.relations) {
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
    // 自动补全的反向关系与语义关系不带外键证据；语义键必须包含推导方式，
    // 否则同一对实体的“来源→分类”和外键关系会被误判为重复。
    const semanticKey = evidence.length > 0
      ? `${relation.fromEntity}->${relation.toEntity}#fk:${evidence
          .map(item => `${item.tableAssetId}:${[...item.fromColumns].sort().join(",")}->${[...item.toColumns].sort().join(",")}`)
          .sort()
          .join("|")}`
      : `${relation.fromEntity}->${relation.toEntity}#${relation.derivation ?? "business_inference"}:${relation.inverseOf ? `inverse:${relation.inverseOf}` : relation.relationCode}`
    if (relationCodes.has(relation.relationCode) || relationSemantics.has(semanticKey)) continue
    relationCodes.add(relation.relationCode)
    relationSemantics.add(semanticKey)
    relations.push({ ...relation, evidence })
  }

  return convergeModelDomains({ ...model, entities, relations })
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
