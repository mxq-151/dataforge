/**
 * DDL → ModelSpec 的确定性补全。
 *
 * LLM 负责业务抽象、中文名、语义域与关系判断；机械且容易漏写的内容不交给
 * 模型逐列复制：表覆盖、字段资产绑定、主键自然键、外键证据与业务域声明。
 * 本模块只补齐缺失值，不覆盖模型已经给出的业务判断。
 */
import { parseTableName } from "./table-convention"
import { convergeModelDomains, convergeModelSpec, isNonPhysicalConcept, type DdlContext, type DdlContextTable, type ModelSpec, type ModelSpecEnumIndividual, type ModelSpecRelation } from "./model-spec"
import {
  DEFAULT_SEMANTIC_SIGNAL_RULES,
  enumIndividualsFromComment,
  type SemanticSignalRules,
} from "./semantic-signals"
import {
  columnMap,
  evidenceOfForeignKey,
  foreignKeyCardinality,
  foreignKeyOptional,
  foreignKeysOf,
  primaryKeyColumns,
  refTableName,
} from "./ddl-evidence"

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** 单复数归一：orders → order、order_items → order_item、categories → category。 */
function singularize(word: string): string {
  if (/(ss|us|is)$/.test(word)) return word
  if (/ies$/.test(word)) return `${word.slice(0, -3)}y`
  if (/ses$/.test(word)) return word.slice(0, -2)
  if (/s$/.test(word)) return word.slice(0, -1)
  return word
}

/** 库名去掉分层后缀后的数据集前缀：olist_ods → olist。 */
function databasePrefix(context: DdlContext): string {
  const database = (context.databaseName ?? "").split(".").pop()?.toLowerCase() ?? ""
  return database.replace(/_(ods|dwd|dws|ads|dim|dqc|tmp)$/, "")
}

/**
 * 表名 → 实体编码。
 * 先剥离分层/数据集前缀与翻译表后缀，再做单复数归一；不内置行业词根。
 */
const entityCodeOf = (table: DdlContextTable, context: DdlContext): string => {
  let raw = (table.tableName || table.tableAssetId.split("/").pop() || "entity").toLowerCase()
  raw = raw
    .replace(/^(ods|dwd|dws|ads|dim|dqc|tmp|stg|ext)_/, "")
    .replace(/_df$|_di$|_dt$|_hi$|_hf$|_full$|_inc$/, "")
    .replace(/_(translation|lookup|dict|dictionary|mapping)$/, "")
  const prefix = databasePrefix(context)
  if (prefix.length >= 2 && raw.startsWith(`${prefix}_`) && raw.slice(prefix.length + 1).length >= 2) {
    raw = raw.slice(prefix.length + 1)
  }
  const segments = raw.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").split("_").filter(Boolean)
  if (segments.length > 0) {
    segments[segments.length - 1] = singularize(segments[segments.length - 1])
  }
  return segments.join("_") || "entity"
}

/** 表注释 → 中文展示名；没有中文时回退到编码的可读形式。 */
function displayNameOf(table: DdlContextTable, code: string): string {
  const comment = (table.tableComment ?? "").trim()
  if (comment) {
    const rest = comment.replace(new RegExp(`^\\s*${escapeRegExp(table.tableName)}\\s*[:：\\-]?\\s*`, "i"), "")
    const match = /[\u4e00-\u9fa5][\u4e00-\u9fa5A-Za-z0-9_]*/.exec(rest)
      ?? /[\u4e00-\u9fa5][\u4e00-\u9fa5A-Za-z0-9_]*/.exec(comment)
    if (match) {
      const name = match[0]
        .replace(/[（(].*?[)）]/g, "")
        .replace(/(维度表|维表|事实表|明细表|主表|翻译表|字典表|码表|宽表|表)$/, "")
      if (name.length >= 2) return name
    }
  }
  return code.replace(/_/g, " ")
}

/**
 * 表名/表类型 → 实体类别。
 * 默认只使用数仓 tableKind 与通用结构后缀，不内置行业对象词；行业分类可由
 * 调用方通过 table.existingEntities / 模型语义判断覆盖。
 */
function entityKindOf(table: DdlContextTable, code: string): "master" | "event" | "reference" | "relationship" {
  if (/(^|_)(rel|relation|link|map|junction|assign)(s)?$/.test(code)) return "relationship"
  if (/(translation|lookup|dict|dictionary|enum|code)$/.test(code)) return "reference"
  if (table.tableKind === "fact") return "event"
  if (table.tableKind === "dim") return "master"
  // 无 tableKind 时，明细/行项目通常是过程的组成部分；仅使用通用结构词。
  if (/(^|_)(item|detail|line|entry)(s)?$/.test(code)) return "relationship"
  return "master"
}

/**
 * 业务域只使用 DDL/表清单已经声明的编码；名称优先沿用服务端已有域，
 * 其次是表自带的业务域名称。没有可靠来源时留空，由模型根据表注释命名。
 */
function domainsForTable(table: DdlContextTable): string[] {
  const declared = (table.businessDomains ?? []).filter(Boolean)
  if (declared.length > 0) return [...new Set(declared)]
  const parsed = parseTableName(table.tableName)
  // 只有命中已知数仓分层时，第二段才是可靠的业务域；普通三段表名不能据此猜域。
  return parsed.layerCode && parsed.domainCode ? [parsed.domainCode] : []
}

function primaryKeys(table: DdlContextTable): string[] {
  return primaryKeyColumns(table)
}

const isRawColumnName = (name: string | undefined, columnName: string): boolean => {
  const normalized = (name ?? "").trim().toLowerCase().replace(/\s+/g, "_")
  return !normalized || normalized === columnName.toLowerCase()
}

const isRawEntityName = (name: string | undefined, entityCode: string): boolean => {
  const normalized = (name ?? "").trim().toLowerCase().replace(/\s+/g, "_")
  return !normalized || normalized === entityCode.toLowerCase()
}

/**
 * 字段中文名只取注释首句中的业务短语。
 * 注释常以“字段名。详细说明”开头；若首句只是重复英文列名，则继续找中文短句。
 */
export function attributeDisplayName(column: { name: string; comment?: string | null }): string {
  const comment = (column.comment ?? "").replace(/\s+/g, " ").trim()
  if (comment) {
    const clauses = comment.split(/[。；;\n]/).map(item => item.trim()).filter(Boolean)
    for (const clause of clauses.slice(0, 2)) {
      const withoutPrefix = clause
        .replace(new RegExp(`^\\s*${escapeRegExp(column.name)}\\s*[:：\\-—]?\\s*`, "i"), "")
        .replace(/^(?:该|本|此字段|此列|字段|列)\s*/, "")
        .trim()
      const chinese = /[\u4e00-\u9fa5]/.test(withoutPrefix)
      if (!chinese) continue
      const candidate = withoutPrefix
        .split(/[，,：:（(]/)[0]
        ?.replace(/(?:的)?(?:唯一标识|标识|字段|列)$/, match => match === "标识" ? "标识" : "")
        .trim() ?? ""
      if (candidate.length >= 2 && candidate.length <= 24 && !/^取值/.test(candidate)) return candidate
      const short = /^([\u4e00-\u9fa5A-Za-z0-9_]{2,20})(?:[，,。；;：:]|$)/.exec(withoutPrefix)?.[1]
      if (short && !/^(?:取值|可选值|枚举值)/.test(short)) return short
    }
  }
  return column.name.replace(/_/g, " ")
}

function attributeRoleOf(
  column: NonNullable<DdlContextTable["columns"]>[number],
  tableKeys: string[],
  rules: SemanticSignalRules,
): "natural_key" | "measure" | "descriptor" {
  if (tableKeys.some(key => key.toLowerCase() === column.name.toLowerCase())) return "natural_key"
  const type = column.type ?? ""
  if (rules.measureColumn.test(column.name) || /(decimal|numeric|double|float|int|bigint|smallint|tinyint)/i.test(type)) {
    // 数值型状态/编码/外键仍是描述或引用，不能仅因类型是数字就当成度量。
    if (rules.enumColumn.test(column.name) || /(^|_)(id|code|key|no)(_|$)/i.test(column.name)) return "descriptor"
    return "measure"
  }
  return "descriptor"
}

function enumValueDomainOf(column: { comment?: string | null }) {
  const individuals = enumIndividualsFromComment(column.comment)
  if (individuals.length < 2) return undefined
  return {
    allowedValues: individuals.map(item => ({ code: item.code, label: item.label })),
    source: "ddl_declared",
  }
}

/** 只更新 DDL 来源的 allowedValues，保留范围/单位；其他来源的值域不覆盖。 */
function applyDdlValueDomain(
  existing: import("./model-spec").ModelSpecAttribute["valueDomain"],
  inferred: ReturnType<typeof enumValueDomainOf>,
) {
  if (existing && existing.source !== "ddl_declared") return existing
  if (inferred) return { ...(existing ?? {}), ...inferred }
  if (!existing) return undefined
  const next = { ...existing }
  delete next.allowedValues
  if (!next.allowedRange && !next.observedRange && !next.unit) return undefined
  return next
}

/** 为缺少承载表的 DDL 表补一个物理实体，保证输入表不会因模型漏报而丢失。 */
export function ensureTableEntities(model: ModelSpec, context: DdlContext): ModelSpec {
  const represented = new Set(model.entities.flatMap(entity => entity.representedBy))
  const entities = [...model.entities]
  const knownCodes = new Set(entities.map(entity => entity.entityCode))
  const domains = [...model.domains]
  const knownDomains = new Set(domains.map(domain => domain.domainCode))
  const existingDomainNames = new Map((context.existingDomains ?? []).map(domain => [domain.domainCode, domain.name]))

  for (const table of context.tables ?? []) {
    const tableDomains = domainsForTable(table)
    const tableKeys = primaryKeys(table)
    const ownerIndex = entities.findIndex(entity => entity.representedBy.includes(table.tableAssetId))
    if (ownerIndex >= 0 && tableKeys.length > 0) {
      const owner = entities[ownerIndex]
      if (owner.naturalKey.length !== tableKeys.length
        || owner.naturalKey.some((key, index) => key.toLowerCase() !== tableKeys[index]?.toLowerCase())) {
        entities[ownerIndex] = { ...owner, naturalKey: tableKeys }
      }
    }
    for (const code of tableDomains) {
      if (!knownDomains.has(code)) {
        knownDomains.add(code)
        domains.push({ domainCode: code, name: existingDomainNames.get(code) || code })
      }
    }
    if (represented.has(table.tableAssetId)) {
      // 已承载实体保留模型命名，只补缺失的域声明与已有实体复用信息。
      const index = entities.findIndex(entity => entity.representedBy.includes(table.tableAssetId))
      if (index >= 0) {
        const entity = entities[index]
        const merged = [...new Set([...entity.domainCodes, ...(table.existingEntities?.flatMap(ref => ref.domainCodes ?? []) ?? []), ...tableDomains])]
        const existingName = table.existingEntities?.find(ref => ref.entityCode === entity.entityCode)?.name
        if (merged.length !== entity.domainCodes.length || (isRawEntityName(entity.name, entity.entityCode) && existingName)) {
          entities[index] = {
            ...entity,
            domainCodes: merged,
            ...(isRawEntityName(entity.name, entity.entityCode) && existingName ? { name: existingName } : {}),
          }
        }
      }
      continue
    }
    const existing = table.existingEntities?.[0]
    if (existing?.entityCode && knownCodes.has(existing.entityCode)) {
      // 已发布实体已在模型中但漏了承载表：挂回原实体，不另建副本。
      const index = entities.findIndex(entity => entity.entityCode === existing.entityCode)
      if (index >= 0) {
        const entity = entities[index]
        entities[index] = {
          ...entity,
          representedBy: [...new Set([...entity.representedBy, table.tableAssetId])],
          domainCodes: [...new Set([...entity.domainCodes, ...tableDomains])],
        }
        represented.add(table.tableAssetId)
        continue
      }
    }
    const baseCode = existing?.entityCode?.trim() || entityCodeOf(table, context)
    let code = baseCode
    let suffix = 2
    while (knownCodes.has(code)) {
      code = `${baseCode}_${suffix}`
      suffix += 1
    }
    knownCodes.add(code)
    const keys = primaryKeys(table)
    const name = existing?.name?.trim() || displayNameOf(table, code)
    entities.push({
      entityCode: code,
      name,
      entityKind: (existing?.entityKind as ModelSpec["entities"][number]["entityKind"])
        || entityKindOf(table, code),
      ...(table.tableComment ? { description: table.tableComment } : {}),
      ...(keys.length > 0 ? { grain: `每一行由 ${keys.join("、")} 唯一标识` } : {}),
      domainCodes: [...new Set([...(existing?.domainCodes ?? []), ...tableDomains])],
      representedBy: [table.tableAssetId],
      naturalKey: keys,
      attributes: [],
    })
    represented.add(table.tableAssetId)
  }
  return convergeModelDomains({ ...model, entities, domains })
}

/**
 * 按实体的承载表补齐全部列。
 *
 * 已存在属性按 attributeCode/sourceFieldId 保留模型命名与角色；缺失列用列名
 * 作为属性 code/name，并绑定 fieldAssetId。不会删除模型额外生成的派生属性。
 */
export function ensureAttributeCoverage(
  model: ModelSpec,
  context: DdlContext,
  rules: SemanticSignalRules = DEFAULT_SEMANTIC_SIGNAL_RULES,
): ModelSpec {
  const tables = new Map((context.tables ?? []).map(table => [table.tableAssetId, table]))
  const entities = model.entities.map(entity => {
    // 承载表是物理事实；即使实体被误标成 role/abstract，也要保证已绑定表的列不丢失。
    if (entity.representedBy.length === 0) return entity
    let next = [...entity.attributes]
    const allKeys: string[] = []
    for (const tableId of entity.representedBy) {
      const table = tables.get(tableId)
      if (!table) continue
      const tableKeys = primaryKeys(table)
      allKeys.push(...tableKeys)
      const columns = columnMap(table)
      // 先修正已绑定到本表的属性；模型给出的非空/角色业务判断只在没有 DDL 证据时保留。
      next = next.map((attribute) => {
        const columnByName = columns.get(attribute.attributeCode.toLowerCase())
        const sourceInThisTable = attribute.sourceFieldId
          ? (table.columns ?? []).find(item => item.fieldAssetId === attribute.sourceFieldId)
          : undefined
        const sourceBelongsToOtherTable = attribute.sourceFieldId
          && !sourceInThisTable
          && entity.representedBy.some(otherId => otherId !== tableId
            && attribute.sourceFieldId!.startsWith(`${otherId}/`))
        if (sourceBelongsToOtherTable) return attribute
        const column = sourceInThisTable ?? columnByName
        if (!column) return attribute
        const keyed = tableKeys.some(key => key.toLowerCase() === column.name.toLowerCase())
        const valueDomain = enumValueDomainOf(column)
        const shouldReplaceName = isRawColumnName(attribute.name, column.name)
        return {
          ...attribute,
          attributeCode: attribute.attributeCode || column.name,
          ...(shouldReplaceName ? { name: attributeDisplayName(column) } : {}),
          sourceFieldId: column.fieldAssetId,
          required: keyed ? true : column.nullable === false ? true : attribute.required === true && column.nullable !== true,
          role: keyed
            ? "natural_key"
            : attribute.role === "natural_key"
              ? attributeRoleOf(column, [], rules)
              : attribute.role ?? attributeRoleOf(column, [], rules),
          valueDomain: applyDdlValueDomain(attribute.valueDomain, valueDomain),
        }
      })
      for (const column of table.columns ?? []) {
        if (next.some(attribute => attribute.sourceFieldId === column.fieldAssetId)) continue
        if (next.some(attribute => attribute.attributeCode.toLowerCase() === column.name.toLowerCase()
          && (!attribute.sourceFieldId || attribute.sourceFieldId === column.fieldAssetId))) continue
        const role = attributeRoleOf(column, tableKeys, rules)
        const valueDomain = enumValueDomainOf(column)
        next.push({
          attributeCode: column.name,
          name: attributeDisplayName(column),
          sourceFieldId: column.fieldAssetId,
          required: role === "natural_key" || column.nullable === false,
          role,
          ...(valueDomain ? { valueDomain } : {}),
        })
      }
      // 移除同一物理字段的重复副本，保留信息更完整的第一条。
      const seenFields = new Set<string>()
      next = next.filter(attribute => {
        const fieldId = attribute.sourceFieldId
        if (!fieldId || !fieldId.startsWith(`${tableId}/`)) return true
        if (seenFields.has(fieldId)) return false
        seenFields.add(fieldId)
        return true
      })
    }
    const keys = [...new Set(allKeys)]
    return {
      ...entity,
      attributes: next,
      // 有明确主键约束时以约束为准；无约束时保留模型判断，不凭空清空。
      ...(keys.length > 0 ? { naturalKey: keys } : {}),
    }
  })
  return { ...model, entities }
}

/** 用 DDL 外键约束补全关系证据；关系端点必须已存在，避免制造断头关系。 */
export function ensureRelationEvidence(model: ModelSpec, context: DdlContext): ModelSpec {
  const tableToEntity = new Map<string, string>()
  for (const entity of model.entities) {
    for (const tableId of entity.representedBy) tableToEntity.set(tableId, entity.entityCode)
  }
  const tableByName = new Map<string, DdlContextTable>()
  for (const table of context.tables ?? []) tableByName.set(refTableName(table.tableName), table)

  const inferred: ModelSpecRelation[] = []
  for (const table of context.tables ?? []) {
    const fromEntity = tableToEntity.get(table.tableAssetId)
    if (!fromEntity) continue
    for (const foreignKey of foreignKeysOf(table)) {
      const target = tableByName.get(foreignKey.refTable)
      const toEntity = target ? tableToEntity.get(target.tableAssetId) : undefined
      // 自关联也是合法关系；只有端点无法解析时才跳过，不能因 from===to 丢弃。
      if (!toEntity) continue
      const evidence = evidenceOfForeignKey(table, foreignKey)
      const code = `fk_${fromEntity}_${toEntity}_${foreignKey.columns.join("_")}`
      inferred.push({
        relationCode: code.slice(0, 120),
        name: `${fromEntity} → ${toEntity}`,
        fromEntity,
        toEntity,
        cardinality: foreignKeyCardinality(table, foreignKey),
        optional: foreignKeyOptional(table, foreignKey),
        domainCodes: [],
        derivation: "declared_fk",
        evidence: [evidence],
      })
    }
  }

  const relationSignature = (relation: Pick<ModelSpecRelation, "fromEntity" | "toEntity" | "evidence">) =>
    relation.evidence.length > 0
      ? relation.evidence.map(item => `${item.tableAssetId}:${item.fromColumns.join(",")}->${item.toColumns.join(",")}`).sort().join("|")
      : ""
  const claimedCodes = new Set<string>()
  const relations = model.relations.map(relation => {
    if (relation.evidence.length > 0 && (!relation.derivation || relation.derivation === "declared_fk")) {
      const signature = relationSignature(relation)
      const direct = inferred.find(item => item.fromEntity === relation.fromEntity
        && item.toEntity === relation.toEntity
        && relationSignature(item) === signature)
      if (direct) {
        claimedCodes.add(direct.relationCode)
        return {
          ...relation,
          derivation: "declared_fk" as const,
          cardinality: relation.cardinality === "many_to_many" ? relation.cardinality : direct.cardinality,
          optional: direct.optional,
        }
      }
      const reverse = inferred.find(item => item.fromEntity === relation.toEntity
        && item.toEntity === relation.fromEntity
        && relationSignature(item) === signature)
      if (reverse && relation.inverseOf) {
        claimedCodes.add(reverse.relationCode)
        return {
          ...relation,
          derivation: "declared_fk" as const,
          cardinality: reverse.cardinality === "one_to_one"
            ? "one_to_one"
            : reverse.cardinality === "many_to_one" ? "one_to_many" : "many_to_one",
          optional: true,
        }
      }
      return relation
    }
    // 只按完全相同的端点+列对补证据，避免同端点第二条外键被错误复用。
    const match = inferred.find(item => item.fromEntity === relation.fromEntity
      && item.toEntity === relation.toEntity
      && item.evidence[0].fromColumns.length > 0
      && relation.evidence.length === 0
      && relation.derivation !== "business_inference"
      && relation.derivation !== "identity_merge"
      && relation.derivation !== "value_enum"
      && relation.derivation !== "geo_rollup"
      && relation.derivation !== "aggregation"
      && relation.derivation !== "time_split")
    if (!match) return relation
    claimedCodes.add(match.relationCode)
    return {
      ...relation,
      evidence: match.evidence,
      derivation: "declared_fk" as const,
      cardinality: match.cardinality,
      optional: match.optional,
    }
  })
  const existingSignatures = new Set(relations.map(relationSignature).filter(Boolean))
  for (const relation of inferred) {
    const signature = relationSignature(relation)
    if (claimedCodes.has(relation.relationCode) || existingSignatures.has(signature)) continue
    existingSignatures.add(signature)
    relations.push(relation)
  }
  return { ...model, relations }
}

/**
 * 为声明外键关系补一条成对反向关系。
 *
 * 正反两条关系都复用同一真实约束证据：后端 V4 会对 declared_fk 严格匹配证据，
 * 不能把“反向边”当成无证据的 declared_fk。业务推导关系不自动复制反向边；
 * 只有模型显式声明 inverseOf 时才修复其配对。
 */
export function ensureInverseRelations(model: ModelSpec): ModelSpec {
  const relations = model.relations.map(relation => ({
    ...relation,
    evidence: relation.evidence.map(item => ({ ...item, fromColumns: [...item.fromColumns], toColumns: [...item.toColumns] })),
  }))
  const byCode = new Map(relations.map(relation => [relation.relationCode, relation]))

  const reverseCardinality = (cardinality: ModelSpecRelation["cardinality"]) =>
    cardinality === "many_to_one"
      ? "one_to_many"
      : cardinality === "one_to_many"
        ? "many_to_one"
        : cardinality

  // 修复重跑 relations 后只保留单侧 inverseOf，以及旧反向边缺少证据的问题。
  for (const relation of relations) {
    if (!relation.inverseOf) continue
    const target = byCode.get(relation.inverseOf)
    if (!target) continue
    if (!target.inverseOf) target.inverseOf = relation.relationCode
    if (relation.derivation === "declared_fk" && relation.evidence.length > 0
      && target.derivation === "declared_fk" && target.evidence.length === 0) {
      target.evidence = relation.evidence.map(item => ({
        ...item,
        fromColumns: [...item.fromColumns],
        toColumns: [...item.toColumns],
      }))
    }
    if (target.derivation === "declared_fk" && target.evidence.length > 0
      && relation.derivation === "declared_fk" && relation.evidence.length === 0) {
      relation.evidence = target.evidence.map(item => ({
        ...item,
        fromColumns: [...item.fromColumns],
        toColumns: [...item.toColumns],
      }))
    }
  }

  const isDeclaredFk = (relation: ModelSpecRelation) =>
    relation.derivation === "declared_fk" && relation.evidence.length > 0
  const findReverse = (relation: ModelSpecRelation): ModelSpecRelation | undefined =>
    relations.find(candidate =>
      candidate.relationCode !== relation.relationCode
      && candidate.fromEntity === relation.toEntity
      && candidate.toEntity === relation.fromEntity
      && (!candidate.inverseOf || candidate.inverseOf === relation.relationCode),
    )

  const additions: ModelSpecRelation[] = []
  for (const relation of [...relations]) {
    if (relation.inverseOf || !isDeclaredFk(relation)) continue
    const existingReverse = findReverse(relation)
    if (existingReverse) {
      relation.inverseOf = existingReverse.relationCode
      existingReverse.inverseOf = relation.relationCode
      if (existingReverse.evidence.length === 0) {
        existingReverse.evidence = relation.evidence.map(item => ({
          ...item,
          fromColumns: [...item.fromColumns],
          toColumns: [...item.toColumns],
        }))
        existingReverse.derivation = "declared_fk"
      }
      continue
    }
    const baseCode = `inverse_${relation.relationCode}`.slice(0, 120)
    let relationCode = baseCode
    let suffix = 2
    while (byCode.has(relationCode)) {
      relationCode = `${baseCode}_${suffix}`
      suffix += 1
    }
    const inverse: ModelSpecRelation = {
      relationCode,
      name: `${relation.toEntity} → ${relation.fromEntity}`,
      fromEntity: relation.toEntity,
      toEntity: relation.fromEntity,
      cardinality: reverseCardinality(relation.cardinality),
      optional: true,
      ...(relation.domainCodes?.length ? { domainCodes: relation.domainCodes } : {}),
      derivation: "declared_fk",
      inverseOf: relation.relationCode,
      evidence: relation.evidence.map(item => ({
        ...item,
        fromColumns: [...item.fromColumns],
        toColumns: [...item.toColumns],
      })),
    }
    relation.inverseOf = relationCode
    byCode.set(relationCode, inverse)
    additions.push(inverse)
  }
  return additions.length > 0 ? { ...model, relations: [...relations, ...additions] } : { ...model, relations }
}

/**
 * 模型已创建枚举概念但漏填个体时，按 derivationSources 指向的列注释补齐。
 * 没有明确取值注释时保留为空，交给模型/用户判断，不生成占位个体。
 */
export function ensureEnumIndividuals(model: ModelSpec, context: DdlContext): ModelSpec {
  const tables = new Map((context.tables ?? []).map(table => [table.tableAssetId, table]))
  let changed = false
  const entities = model.entities.map(entity => {
    const enumerated = entity.entityNature === "enumerated"
      || entity.derivationKind === "value_enum"
      || (entity.enumIndividuals?.length ?? 0) > 0
    if (!enumerated || (entity.enumIndividuals?.length ?? 0) > 0) return entity
    const individuals: ModelSpecEnumIndividual[] = []
    const seen = new Set<string>()
    for (const source of entity.derivationSources ?? []) {
      const table = source.tableAssetId ? tables.get(source.tableAssetId) : undefined
      if (!table) continue
      const columns = table.columns ?? []
      const wanted = new Set((source.columns ?? []).map(name => name.toLowerCase()))
      for (const column of columns) {
        if (wanted.size > 0 && !wanted.has(column.name.toLowerCase())) continue
        for (const individual of enumIndividualsFromComment(column.comment)) {
          if (seen.has(individual.code)) continue
          seen.add(individual.code)
          individuals.push(individual)
        }
      }
    }
    if (individuals.length === 0) return entity
    changed = true
    return { ...entity, enumIndividuals: individuals }
  })
  return changed ? { ...model, entities } : model
}

/**
 * 把已声明 derivationSources 的语义概念连回来源物理实体。
 *
 * 只补“来源实体 → 派生概念”的业务关系，不伪造外键证据；同一对端点已有
 * 同向/反向关系时跳过。这样枚举、地理、时间和身份概念不会成为孤岛。
 */
export function ensureSemanticRelations(model: ModelSpec): ModelSpec {
  const tableToEntity = new Map<string, string>()
  for (const entity of model.entities) {
    if (isNonPhysicalConcept(entity)) continue
    for (const tableId of entity.representedBy) tableToEntity.set(tableId, entity.entityCode)
  }
  const endpoints = new Set(model.entities.map(entity => entity.entityCode))
  const relationKeys = new Set(model.relations.map(relation =>
    `${relation.fromEntity}->${relation.toEntity}`,
  ))
  const additions: ModelSpecRelation[] = []
  const usedCodes = new Set(model.relations.map(relation => relation.relationCode))

  for (const target of model.entities) {
    if (!isNonPhysicalConcept(target) || (target.derivationSources?.length ?? 0) === 0) continue
    const sources = new Set<string>()
    for (const source of target.derivationSources ?? []) {
      if (source.tableAssetId) {
        const sourceEntity = tableToEntity.get(source.tableAssetId)
        if (sourceEntity) sources.add(sourceEntity)
      }
    }
    for (const sourceEntity of sources) {
      if (sourceEntity === target.entityCode || !endpoints.has(sourceEntity)) continue
      if (relationKeys.has(`${sourceEntity}->${target.entityCode}`)) continue
      relationKeys.add(`${sourceEntity}->${target.entityCode}`)
      const base = `derive_${sourceEntity}_${target.entityCode}`.slice(0, 110)
      let relationCode = base
      let suffix = 2
      while (usedCodes.has(relationCode)) {
        relationCode = `${base}_${suffix}`
        suffix += 1
      }
      usedCodes.add(relationCode)
      const derivation = target.derivationKind ?? "business_inference"
      additions.push({
        relationCode,
        name: `${sourceEntity} 推导 ${target.name || target.entityCode}`,
        fromEntity: sourceEntity,
        toEntity: target.entityCode,
        cardinality: "many_to_one",
        optional: true,
        ...(target.domainCodes.length > 0 ? { domainCodes: target.domainCodes } : {}),
        derivation,
        derivationNote: target.derivationNote || `由 ${target.derivationSources?.length ?? 0} 个来源字段推导`,
        evidence: [],
      })
    }
  }
  return additions.length > 0 ? { ...model, relations: [...model.relations, ...additions] } : model
}

/**
 * 修正“物理实体被误标为角色/抽象”的矛盾。
 *
 * 承载表是物理事实：若模型给它加 subClassOf/role，前端会把它误判为派生概念。
 * 这里恢复 physical 并移除派生标记；角色层级应由不复制承载表的独立概念表达。
 */
export function reconcilePhysicalNature(model: ModelSpec): ModelSpec {
  let changed = false
  const entities = model.entities.map(entity => {
    if (entity.representedBy.length === 0) return entity
    if (entity.entityNature === undefined && entity.derivationKind === undefined
      && entity.abstract !== true && (entity.subClassOf?.length ?? 0) === 0) return entity
    changed = true
    return {
      ...entity,
      entityNature: "physical" as const,
      // 物理实体上的 derivationKind 只表示“该表可推导出某概念”，
      // 不把实体本身变成派生概念；保留它会触发来源字段的过度校验。
      derivationKind: undefined,
      derivationSources: undefined,
      subClassOf: undefined,
      abstract: undefined,
    }
  })
  return changed ? { ...model, entities } : model
}

/** 在自检/最终输出前执行全部机械补全。 */
export function completeModelFromDdl(
  model: ModelSpec,
  context: DdlContext,
  rules: SemanticSignalRules = DEFAULT_SEMANTIC_SIGNAL_RULES,
): ModelSpec {
  const withEntities = ensureTableEntities(model, context)
  const withNature = reconcilePhysicalNature(withEntities)
  const withAttributes = ensureAttributeCoverage(withNature, context, rules)
  const withEnums = ensureEnumIndividuals(withAttributes, context)
  const withSemanticRelations = ensureSemanticRelations(withEnums)
  const withRelations = ensureRelationEvidence(withSemanticRelations, context)
  return convergeModelSpec(ensureInverseRelations(withRelations))
}

/**
 * 按阶段执行机械补全：实体阶段不提前补字段，属性阶段不提前补关系。
 *
 * 三阶段工作台每轮只提交一个阶段的模型；如果 check 阶段一次性补全全部内容，
 * 实体阶段的产物就会包含后续阶段结果，阶段进度与用户认知都会失真。
 */
export function completeModelForStage(
  model: ModelSpec,
  context: DdlContext,
  stage: "entities" | "attributes" | "relations",
  rules: SemanticSignalRules = DEFAULT_SEMANTIC_SIGNAL_RULES,
): ModelSpec {
  const withEntities = ensureTableEntities(model, context)
  const withNature = reconcilePhysicalNature(withEntities)
  if (stage === "entities") {
    return convergeModelSpec(withNature)
  }
  const withAttributes = ensureAttributeCoverage(withNature, context, rules)
  const withEnums = ensureEnumIndividuals(withAttributes, context)
  if (stage === "attributes") {
    return convergeModelSpec(withEnums)
  }
  return completeModelFromDdl(model, context, rules)
}
