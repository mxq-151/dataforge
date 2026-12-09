/**
 * DDL → ModelSpec 的确定性补全。
 *
 * LLM 负责业务抽象、中文名、语义域与关系判断；机械且容易漏写的内容不交给
 * 模型逐列复制：表覆盖、字段资产绑定、主键自然键、外键证据与业务域声明。
 * 本模块只补齐缺失值，不覆盖模型已经给出的业务判断。
 */
import { parseTableName } from "../../../../theia-ext/src/browser/dataforge/utils/tableConvention"
import { convergeModelDomains, convergeModelSpec, isNonPhysicalConcept, type DdlContext, type DdlContextTable, type ModelSpec, type ModelSpecEnumIndividual, type ModelSpecRelation } from "./model-spec"
import {
  DEFAULT_SEMANTIC_SIGNAL_RULES,
  enumIndividualsFromComment,
  type SemanticSignalRules,
} from "./semantic-signals"
import { ensureSemanticSeeds } from "./semantic-seeds"

const entityCodeOf = (table: DdlContextTable): string => {
  const raw = (table.tableName || table.tableAssetId.split("/").pop() || "entity")
    .toLowerCase()
    // 仅去除数仓分层/刷新周期等通用表名前后缀，不包含任何业务域或数据集名。
    .replace(/^(ods|dwd|dws|ads|dim|dqc|tmp|stg|ext)_/, "")
    .replace(/_df$|_di$|_dt$|_hi$|_hf$|_full$|_inc$/, "")
  return raw.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "entity"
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
  const columns = table.columns ?? []
  const flagged = columns.filter(column => column.primaryKey === true).map(column => column.name)
  if (flagged.length > 0) return flagged
  const fromConstraints = (table.constraints ?? [])
    .filter(constraint => /PRIMARY_KEY/i.test(constraint.type ?? constraint.name ?? ""))
    .flatMap(constraint => constraint.columns ?? [])
  return [...new Set(fromConstraints)]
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
    for (const code of tableDomains) {
      if (!knownDomains.has(code)) {
        knownDomains.add(code)
        domains.push({ domainCode: code, name: existingDomainNames.get(code) || code })
      }
    }
    if (represented.has(table.tableAssetId)) {
      // 已承载实体也补上缺失的域声明（模型给出的域优先，不覆盖）。
      const index = entities.findIndex(entity => entity.representedBy.includes(table.tableAssetId))
      if (index >= 0 && tableDomains.length > 0) {
        const entity = entities[index]
        const merged = [...new Set([...entity.domainCodes, ...tableDomains])]
        if (merged.length !== entity.domainCodes.length) entities[index] = { ...entity, domainCodes: merged }
      }
      continue
    }
    let code = entityCodeOf(table)
    let suffix = 2
    while (knownCodes.has(code)) {
      code = `${entityCodeOf(table)}_${suffix}`
      suffix += 1
    }
    knownCodes.add(code)
    const keys = primaryKeys(table)
    entities.push({
      entityCode: code,
      name: table.tableName,
      entityKind: table.tableKind === "fact" ? "event" : "master",
      ...(table.tableComment ? { description: table.tableComment } : {}),
      domainCodes: tableDomains,
      representedBy: [table.tableAssetId],
      naturalKey: keys,
      attributes: [],
    })
  }
  return convergeModelDomains({ ...model, entities, domains })
}

/**
 * 按实体的承载表补齐全部列。
 *
 * 已存在属性按 attributeCode/sourceFieldId 保留模型命名与角色；缺失列用列名
 * 作为属性 code/name，并绑定 fieldAssetId。不会删除模型额外生成的派生属性。
 */
export function ensureAttributeCoverage(model: ModelSpec, context: DdlContext): ModelSpec {
  const tables = new Map((context.tables ?? []).map(table => [table.tableAssetId, table]))
  const entities = model.entities.map(entity => {
    // 承载表是物理事实；即使实体被误标成 role/abstract，也要保证已绑定表的列不丢失。
    if (entity.representedBy.length === 0) return entity
    const next = [...entity.attributes]
    const byCode = new Set(next.map(attribute => attribute.attributeCode.toLowerCase()))
    const byField = new Set(next.map(attribute => attribute.sourceFieldId).filter(Boolean))
    for (const tableId of entity.representedBy) {
      const table = tables.get(tableId)
      for (const column of table?.columns ?? []) {
        if (byCode.has(column.name.toLowerCase()) || byField.has(column.fieldAssetId)) continue
        byCode.add(column.name.toLowerCase())
        byField.add(column.fieldAssetId)
        next.push({
          attributeCode: column.name,
          name: column.name,
          sourceFieldId: column.fieldAssetId,
          required: column.nullable === false,
          ...(primaryKeys(table).includes(column.name) ? { role: "natural_key" as const } : {}),
        })
      }
    }
    const keys = entity.naturalKey.length > 0
      ? entity.naturalKey
      : entity.representedBy.flatMap(tableId => {
          const table = tables.get(tableId)
          return table ? primaryKeys(table) : []
        })
    return {
      ...entity,
      attributes: next,
      ...(keys.length > 0 ? { naturalKey: [...new Set(keys)] } : {}),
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
  for (const table of context.tables ?? []) tableByName.set(table.tableName.toLowerCase(), table)

  const inferred: ModelSpecRelation[] = []
  for (const table of context.tables ?? []) {
    const fromEntity = tableToEntity.get(table.tableAssetId)
    if (!fromEntity) continue
    for (const constraint of table.constraints ?? []) {
      if (!/FOREIGN_KEY/i.test(constraint.type ?? constraint.name ?? "")) continue
      const refName = (constraint.refTable ?? "").split(".").pop()?.toLowerCase() ?? ""
      const target = tableByName.get(refName)
      const toEntity = target ? tableToEntity.get(target.tableAssetId) : undefined
      if (!toEntity || toEntity === fromEntity) continue
      inferred.push({
        relationCode: `fk_${fromEntity}_${toEntity}_${(constraint.columns ?? []).join("_")}`.slice(0, 120),
        name: `${fromEntity} → ${toEntity}`,
        fromEntity,
        toEntity,
        cardinality: "many_to_one",
        optional: false,
        domainCodes: [],
        derivation: "declared_fk",
        evidence: [{
          tableAssetId: table.tableAssetId,
          ...(constraint.name ? { constraintName: constraint.name } : {}),
          fromColumns: constraint.columns ?? [],
          toColumns: constraint.refColumns ?? [],
        }],
      })
    }
  }

  const relations = model.relations.map(relation => {
    if (relation.evidence.length > 0) return relation
    const match = inferred.find(item => item.fromEntity === relation.fromEntity && item.toEntity === relation.toEntity)
    return match ? { ...relation, evidence: match.evidence, derivation: "declared_fk" as const } : relation
  })
  const existing = new Set(relations.map(relation => `${relation.fromEntity}->${relation.toEntity}`))
  for (const relation of inferred) {
    const key = `${relation.fromEntity}->${relation.toEntity}`
    if (existing.has(key)) continue
    existing.add(key)
    relations.push(relation)
  }
  return { ...model, relations }
}

/**
 * 为声明外键关系补一条成对反向关系。
 *
 * 反向关系只用于画布/报告中的双向阅读，不复制外键证据；两端关系通过
 * inverseOf 互指。模型已给出反向关系（同两端反向或显式 inverseOf）时保持不变。
 */
export function ensureInverseRelations(model: ModelSpec): ModelSpec {
  const relations = model.relations.map(relation => ({ ...relation }))
  const byCode = new Map(relations.map(relation => [relation.relationCode, relation]))

  // 修复重跑 relations 后只保留单侧 inverseOf 的情况。
  for (const relation of relations) {
    if (!relation.inverseOf) continue
    const target = byCode.get(relation.inverseOf)
    if (target && target.inverseOf !== relation.relationCode && !target.inverseOf) {
      target.inverseOf = relation.relationCode
    }
  }

  const findReverse = (relation: ModelSpecRelation): ModelSpecRelation | undefined =>
    relations.find(candidate =>
      candidate.relationCode !== relation.relationCode
      && candidate.fromEntity === relation.toEntity
      && candidate.toEntity === relation.fromEntity
      && candidate.evidence.length === 0
      && (!candidate.inverseOf || candidate.inverseOf === relation.relationCode),
    )

  const additions: ModelSpecRelation[] = []
  for (const relation of [...relations]) {
    if (relation.inverseOf) continue
    const existingReverse = findReverse(relation)
    if (existingReverse) {
      relation.inverseOf = existingReverse.relationCode
      existingReverse.inverseOf = relation.relationCode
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
      cardinality: relation.cardinality === "many_to_one"
        ? "one_to_many"
        : relation.cardinality === "one_to_many"
          ? "many_to_one"
          : relation.cardinality,
      optional: true,
      ...(relation.domainCodes?.length ? { domainCodes: relation.domainCodes } : {}),
      derivation: relation.derivation ?? (relation.evidence.length > 0 ? "declared_fk" : "business_inference"),
      derivationNote: relation.derivationNote?.trim() || `由 ${relation.relationCode} 自动补全的反向关系`,
      inverseOf: relation.relationCode,
      evidence: [],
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
  const withAttributes = ensureAttributeCoverage(withNature, context)
  const withEnums = ensureEnumIndividuals(withAttributes, context)
  // 种子只补注释证据明确的枚举与身份主体，保证每次运行都有一致的业务深度。
  const withSeeds = ensureSemanticSeeds(withEnums, context, rules)
  const withSemanticRelations = ensureSemanticRelations(withSeeds)
  const withRelations = ensureRelationEvidence(withSemanticRelations, context)
  return convergeModelSpec(ensureInverseRelations(withRelations))
}
