/** 最终 BusinessModel v2 校验器：实现 I1–I13。 */
import type {
  BusinessModel,
  DdlContext,
  FactBase,
  ModelStats,
  OntologyIssue,
  OpenQuestion,
  ValidationResult
} from '../types'
import { CODE_PATTERN, MODEL_SCHEMA_VERSION } from '../types'
import {
  buildContextIndex,
  effectivePrimaryKeyColumns,
  validateEvidenceList
} from '../shared/context'
import { validateAttribute } from '../shared/attribute-validation'
import { validateOpenQuestions } from '../shared/open-questions'
import { relationSignature, validateRelationRecord } from '../shared/relation-validation'
import { normalizeColumnName, normalizeName, normalizeRefTableName } from '../shared/util'
import { extractFactBase, isAggregateCandidateTable } from '../facts/extractor'

const ENTITY_KINDS = new Set(['subject', 'event', 'reference', 'detail', 'aggregate'])
const TABLE_ROLES = new Set(['carrier', 'aggregate', 'ignored'])
const IGNORED_TABLE_REASONS = new Set(['temp', 'backup', 'log', 'staging', 'duplicate', 'out_of_scope', 'other'])
const IGNORED_COLUMN_REASONS = new Set(['technical', 'audit', 'partition', 'pii', 'redundant', 'raw_payload', 'other'])

export function computeModelStats(context: DdlContext, model: BusinessModel): ModelStats {
  const tables = context.tables ?? []
  const mappings = Array.isArray(model.tableMappings) ? model.tableMappings : []
  return {
    tables: tables.length,
    columns: tables.reduce((sum, table) => sum + (table.columns?.length ?? 0), 0),
    ignoredTables: mappings.filter(item => item?.role === 'ignored').length,
    ignoredColumns: mappings.filter(item => item?.role !== 'ignored').reduce((sum, item) => sum + (item?.ignoredColumns?.length ?? 0), 0),
    entities: Array.isArray(model.entities) ? model.entities.length : 0,
    attributes: (model.entities ?? []).reduce((sum, entity) => sum + (entity?.attributes?.length ?? 0), 0),
    relations: Array.isArray(model.relations) ? model.relations.length : 0,
    openQuestions: Array.isArray(model.openQuestions) ? model.openQuestions.length : 0
  }
}

function sameStats(left: Partial<ModelStats> | undefined, right: ModelStats): boolean {
  if (!left) return false
  return (['tables', 'columns', 'ignoredTables', 'ignoredColumns', 'entities', 'attributes', 'relations', 'openQuestions'] as const)
    .every(key => left[key] === right[key])
}

export interface ModelValidationOptions {
  facts?: FactBase
  allowManualEvidence?: boolean
  /** 最终模型允许 data_profile 证据（由数据画像阶段写入）；默认 true。 */
  allowDataProfileEvidence?: boolean
}

export function validateModel(
  model: BusinessModel,
  context: DdlContext,
  options: ModelValidationOptions = {}
): ValidationResult {
  const issues: OntologyIssue[] = []
  const add = (issue: OntologyIssue): void => { issues.push(issue) }
  const index = buildContextIndex(context)
  const allowManual = options.allowManualEvidence === true
  const allowDataProfile = options.allowDataProfileEvidence !== false
  const selectedTableIds = new Set(index.selectedTableIds)

  if (!model || typeof model !== 'object') {
    return { ok: false, issues: [{ code: 'V2_SCHEMA_VERSION', severity: 'error', message: '模型必须是对象' }], summary: { errors: 1, warnings: 0, conflicts: 0 } }
  }
  if (model.schemaVersion !== MODEL_SCHEMA_VERSION) {
    add({ code: 'V2_SCHEMA_VERSION', severity: 'error', path: '/schemaVersion', message: `schemaVersion 必须等于 ${MODEL_SCHEMA_VERSION}` })
  }
  if (!model.meta || typeof model.meta !== 'object') {
    add({ code: 'V2_SCHEMA_VERSION', severity: 'error', path: '/meta', message: '模型缺少 meta' })
  } else {
    if (!model.meta.modelKey?.trim()) add({ code: 'V2_SCHEMA_VERSION', severity: 'error', path: '/meta/modelKey', message: 'meta.modelKey 不能为空' })
    if (context.digest && model.meta.sourceDigest !== context.digest) {
      add({ code: 'V2_SCHEMA_VERSION', severity: 'error', path: '/meta/sourceDigest', message: `meta.sourceDigest 与 DdlContext.digest 不一致` })
    }
    if (!Number.isInteger(model.meta.blueprintRevision) || model.meta.blueprintRevision < 1) {
      add({ code: 'V2_SCHEMA_VERSION', severity: 'error', path: '/meta/blueprintRevision', message: 'meta.blueprintRevision 必须为正整数' })
    }
    const computedStats = computeModelStats(context, model)
    if (!sameStats(model.meta.stats, computedStats)) {
      add({ code: 'V2_META_STATS', severity: 'error', path: '/meta/stats', message: `meta.stats 与模型重算不一致：期望 ${JSON.stringify(computedStats)}` })
    }
  }

  // ---------------- I1 表台账 ----------------
  const mappings = Array.isArray(model.tableMappings) ? model.tableMappings : []
  const mappingByTable = new Map<string, typeof mappings[number]>()
  const tableToEntities = new Map<string, string[]>()
  for (const [i, mapping] of mappings.entries()) {
    const path = `/tableMappings/${i}`
    if (!mapping?.tableAssetId || !selectedTableIds.has(mapping.tableAssetId)) {
      add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/tableAssetId`, message: `tableMapping 引用了不在选定集合的表：${mapping?.tableAssetId ?? ''}` })
      continue
    }
    if (mappingByTable.has(mapping.tableAssetId)) {
      add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/tableAssetId`, message: `tableMapping 重复：${mapping.tableAssetId}` })
      continue
    }
    mappingByTable.set(mapping.tableAssetId, mapping)
    const table = index.tablesById.get(mapping.tableAssetId)!
    if (normalizeName(mapping.tableName) !== normalizeName(table.tableName)) {
      add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/tableName`, message: `tableName 与上下文不一致：${mapping.tableName} vs ${table.tableName}` })
    }
    if (!TABLE_ROLES.has(String(mapping.role))) {
      add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/role`, message: `tableMapping.role 非法：${String(mapping.role)}` })
    }
    const entityCodes = Array.isArray(mapping.entityCodes) ? mapping.entityCodes : []
    if (mapping.role === 'ignored') {
      if (entityCodes.length > 0) add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/entityCodes`, message: 'ignored 表 entityCodes 必须为空' })
      if (!mapping.ignoredReason || !IGNORED_TABLE_REASONS.has(mapping.ignoredReason)) {
        add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/ignoredReason`, message: `ignoredReason 非法：${String(mapping.ignoredReason)}` })
      }
      if (mapping.ignoredReason === 'other' && !mapping.ignoredNote?.trim()) {
        add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/ignoredNote`, message: 'ignoredReason=other 时必须填写 ignoredNote' })
      }
      if ((mapping.columnBindings?.length ?? 0) > 0 || (mapping.ignoredColumns?.length ?? 0) > 0) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: 'ignored 表不得包含 columnBindings/ignoredColumns' })
      }
    } else {
      if (entityCodes.length === 0) add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: `${path}/entityCodes`, message: `${mapping.role} 表必须声明 entityCodes` })
      if (mapping.role === 'aggregate' && entityCodes.length !== 1) {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/entityCodes`, message: 'aggregate 表必须恰好映射到一个 aggregate 实体' })
      }
      tableToEntities.set(mapping.tableAssetId, [...entityCodes])
    }
    issues.push(...validateEvidenceList(mapping.evidence, index, {
      allowedTables: new Set([mapping.tableAssetId]),
      allowManual,
      allowDataProfile
    }, `${path}/evidence`))
  }
  for (const tableId of selectedTableIds) {
    if (!mappingByTable.has(tableId)) {
      const table = index.tablesById.get(tableId)
      add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: '/tableMappings', message: `选定表缺少 tableMapping：${table?.tableName ?? tableId}` })
    }
  }

  // ---------------- entities & attributes ----------------
  const entities = Array.isArray(model.entities) ? model.entities : []
  const domains = Array.isArray(model.domains) ? model.domains : []
  const domainCodes = new Set<string>()
  domains.forEach((domain, i) => {
    if (!domain?.code || !CODE_PATTERN.test(domain.code)) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `/domains/${i}/code`, message: `业务域编码非法：${domain?.code ?? ''}` })
    else if (domainCodes.has(domain.code)) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `/domains/${i}/code`, message: `业务域编码重复：${domain.code}` })
    else domainCodes.add(domain.code)
    if (!domain?.name?.trim()) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `/domains/${i}/name`, message: '业务域名称不能为空' })
  })
  const entityByCode = new Map<string, typeof entities[number]>()
  const entityTables = new Map<string, string[]>()
  for (const [tableId, codes] of tableToEntities) {
    for (const code of codes) {
      const list = entityTables.get(code) ?? []
      list.push(tableId)
      entityTables.set(code, list)
    }
  }
  const entityOfTable = (tableId: string): string[] => tableToEntities.get(tableId) ?? []
  const entityNames = new Map<string, Set<string>>()
  const entitiesByKind = new Map<string, string>()
  for (const [i, entity] of entities.entries()) {
    const path = `/entities/${i}`
    if (!entity?.code || !CODE_PATTERN.test(entity.code)) {
      add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/code`, message: `实体编码非法：${entity?.code ?? ''}` })
    } else if (entityByCode.has(entity.code)) {
      add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/code`, message: `实体编码重复：${entity.code}` })
    } else {
      entityByCode.set(entity.code, entity)
    }
    if (!ENTITY_KINDS.has(String(entity?.kind))) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/kind`, message: `实体 kind 非法：${String(entity?.kind)}` })
    entitiesByKind.set(entity.code, entity.kind)
    if (!entity.domainCode || !domainCodes.has(entity.domainCode)) {
      add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/domainCode`, message: `业务域未声明：${entity?.domainCode ?? ''}` })
    } else if (entity.name?.trim()) {
      const names = entityNames.get(entity.domainCode) ?? new Set<string>()
      const key = entity.name.trim().toLowerCase()
      if (names.has(key)) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/name`, message: `同域内实体名称重复：${entity.name}` })
      names.add(key)
      entityNames.set(entity.domainCode, names)
    }
    if (!entity.name?.trim()) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/name`, message: '实体名称不能为空' })
    if (!entity.grain?.trim()) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/grain`, message: `实体 ${entity.code} 缺少 grain` })
    const mappedTables = entityTables.get(entity.code) ?? []
    if (mappedTables.length === 0) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path, message: `实体 ${entity.code} 未被任何 tableMapping 映射` })
    issues.push(...validateEvidenceList(entity.evidence, index, {
      allowedTables: new Set(mappedTables),
      allowManual,
      allowDataProfile
    }, `${path}/evidence`))
    if (!Array.isArray(entity.attributes) || entity.attributes.length === 0) {
      add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/attributes`, message: `实体 ${entity.code} 没有任何属性` })
    }
  }

  // 构建字段绑定索引
  const bindingsByAttribute = new Map<string, Array<{ tableAssetId: string; column: string }>>()
  const bindingLookup = new Map<string, { entityCode: string; attributeCode: string; fieldAssetId: string }>()
  let aggregateBindingCount: Record<string, number> = {}
  for (const [i, mapping] of mappings.entries()) {
    if (!mapping || mapping.role === 'ignored') continue
    const path = `/tableMappings/${i}`
    const table = index.tablesById.get(mapping.tableAssetId)
    if (!table) continue
    const columnsIndex = index.columnsByTableId.get(table.tableAssetId)
    const scopeKeys = new Set<string>()
    for (const column of table.columns ?? []) scopeKeys.add(normalizeColumnName(column.name))
    const seen = new Set<string>()
    for (const [j, binding] of (mapping.columnBindings ?? []).entries()) {
      const bPath = `${path}/columnBindings/${j}`
      const columnKey = normalizeColumnName(binding?.column ?? '')
      if (!columnKey || !scopeKeys.has(columnKey)) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: bPath, message: `绑定列不在表中：${binding?.column ?? ''}` })
        continue
      }
      if (seen.has(columnKey)) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: bPath, message: `列被重复处理：${binding.column}` })
        continue
      }
      seen.add(columnKey)
      const column = columnsIndex?.byName.get(columnKey)
      if (!column || column.fieldAssetId !== binding.fieldAssetId) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: `${bPath}/fieldAssetId`, message: `fieldAssetId 与列不匹配：${binding?.column ?? ''}` })
        continue
      }
      const entityCodes = mapping.entityCodes ?? []
      if (!entityCodes.includes(binding.entityCode)) {
        add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path: `${bPath}/entityCode`, message: `entityCode 不在该表 entityCodes 中：${binding.entityCode}` })
        continue
      }
      const entity = entityByCode.get(binding.entityCode)
      if (!entity) {
        add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path: `${bPath}/entityCode`, message: `实体不存在：${binding.entityCode}` })
        continue
      }
      const attribute = entity.attributes?.find(item => item.code === binding.attributeCode)
      if (!attribute) {
        add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path: `${bPath}/attributeCode`, message: `属性不存在：${binding.entityCode}.${binding.attributeCode}` })
        continue
      }
      const attrKey = `${binding.entityCode}.${binding.attributeCode}`
      const list = bindingsByAttribute.get(attrKey) ?? []
      list.push({ tableAssetId: table.tableAssetId, column: column.name })
      bindingsByAttribute.set(attrKey, list)
      bindingLookup.set(`${table.tableAssetId}:${columnKey}`, {
        entityCode: binding.entityCode,
        attributeCode: binding.attributeCode,
        fieldAssetId: column.fieldAssetId
      })
      if (entity.kind === 'aggregate') aggregateBindingCount[attrKey] = (aggregateBindingCount[attrKey] ?? 0) + 1
    }
    for (const [j, ignored] of (mapping.ignoredColumns ?? []).entries()) {
      const iPath = `${path}/ignoredColumns/${j}`
      const columnKey = normalizeColumnName(ignored?.column ?? '')
      if (!columnKey || !scopeKeys.has(columnKey)) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: iPath, message: `忽略列不在表中：${ignored?.column ?? ''}` })
        continue
      }
      if (seen.has(columnKey)) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: iPath, message: `列被重复处理：${ignored.column}` })
        continue
      }
      seen.add(columnKey)
      if (!IGNORED_COLUMN_REASONS.has(String(ignored.reason))) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: `${iPath}/reason`, message: `ignoredColumns.reason 非法：${String(ignored.reason)}` })
      }
      const isPk = effectivePrimaryKeyColumns(table).some(item => normalizeColumnName(item) === columnKey)
      if ((ignored.reason === 'other' || isPk) && !ignored.note?.trim()) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: `${iPath}/note`, message: `忽略列 ${ignored.column} 需要 note` })
      }
    }
    for (const column of table.columns ?? []) {
      const columnKey = normalizeColumnName(column.name)
      if (!seen.has(columnKey)) {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: `列未被绑定或忽略：${table.tableName}.${column.name}` })
      }
    }
  }

  // entity attributes detailed validation + identityAttributes
  const attributeKeys = new Set<string>()
  let aggregateEntityErrorCount = 0
  for (const [i, entity] of entities.entries()) {
    const path = `/entities/${i}`
    const mappedTables = entityTables.get(entity.code) ?? []
    const attrCodes = new Set<string>()
    let hasBoundAttribute = false
    let hasMeasure = false
    for (const [j, attribute] of (entity.attributes ?? []).entries()) {
      const aPath = `${path}/attributes/${j}`
      if (!attribute?.code || !CODE_PATTERN.test(attribute.code)) add({ code: 'V2_ATTRIBUTE_BINDING', severity: 'error', path: `${aPath}/code`, message: `属性编码非法：${attribute?.code ?? ''}` })
      else if (attrCodes.has(attribute.code)) add({ code: 'V2_ATTRIBUTE_BINDING', severity: 'error', path: `${aPath}/code`, message: `属性编码重复：${attribute.code}` })
      attrCodes.add(attribute?.code ?? '')
      const attrKey = `${entity.code}.${attribute.code}`
      attributeKeys.add(attrKey)
      const boundColumns = bindingsByAttribute.get(attrKey) ?? []
      if (boundColumns.length > 0) hasBoundAttribute = true
      if (attribute.role === 'measure') hasMeasure = true
      if (attribute.valueDomain?.source === 'dictionary_table' && attribute.valueDomain.sourceRef?.tableAssetId) {
        const refTable = attribute.valueDomain.sourceRef.tableAssetId
        const refEntities = entityOfTable(refTable)
        const isReference = refEntities.some(code => entitiesByKind.get(code) === 'reference')
        if (!isReference) add({ code: 'V2_VALUE_DOMAIN_INVALID', severity: 'error', path: `${aPath}/valueDomain/sourceRef`, message: 'dictionary_table 来源表必须映射到 kind=reference 实体' })
        if (!selectedTableIds.has(refTable)) add({ code: 'V2_VALUE_DOMAIN_INVALID', severity: 'error', path: `${aPath}/valueDomain/sourceRef`, message: `dictionary_table 表不在选定集合：${refTable}` })
      }
      const allowedTables = new Set<string>()
      const allowedColumns = new Map<string, Set<string>>()
      if (boundColumns.length > 0) {
        for (const bound of boundColumns) {
          allowedTables.add(bound.tableAssetId)
          const set = allowedColumns.get(bound.tableAssetId) ?? new Set<string>()
          set.add(normalizeColumnName(bound.column))
          allowedColumns.set(bound.tableAssetId, set)
        }
      } else {
        for (const tableId of mappedTables) allowedTables.add(tableId)
      }
      const result = validateAttribute({
        attribute,
        path: aPath,
        index,
        allowedTables,
        allowedColumns: boundColumns.length > 0 ? allowedColumns : undefined,
        allowManual,
        allowDataProfile,
        openQuestions: model.openQuestions ?? [],
        openQuestionTargetKey: attrKey,
        requireBound: true,
        bindingCount: boundColumns.length,
        modelEntityKindByCode: entitiesByKind
      })
      issues.push(...result.issues)
    }
    if (entity.kind !== 'aggregate' && !hasBoundAttribute) {
      add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path, message: `非 aggregate 实体 ${entity.code} 至少需要一个有字段绑定的属性` })
    }
    if (entity.kind === 'aggregate') {
      if (!hasMeasure) {
        aggregateEntityErrorCount += 1
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path, message: `aggregate 实体 ${entity.code} 至少需要一个 role=measure 属性` })
      }
      const aggregateTables = mappedTables.filter(tableId => mappingByTable.get(tableId)?.role === 'aggregate')
      if (aggregateTables.length === 0) add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path, message: `aggregate 实体 ${entity.code} 需要 role=aggregate 表映射` })
      if (mappedTables.some(tableId => mappingByTable.get(tableId)?.role !== 'aggregate')) {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path, message: `aggregate 实体 ${entity.code} 只能由 role=aggregate 表承载` })
      }
      for (const attribute of entity.attributes ?? []) {
        if (attribute.role !== 'measure') continue
        const attrKey = `${entity.code}.${attribute.code}`
        if ((bindingsByAttribute.get(attrKey) ?? []).length === 0 && attribute.derived !== true) {
          add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path, message: `aggregate 度量属性 ${attrKey} 缺少绑定且非 derived` })
        }
      }
    }
    if (Array.isArray(entity.identityAttributes)) {
      for (const code of entity.identityAttributes) {
        const attribute = entity.attributes?.find(item => item.code === code)
        if (!attribute) add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/identityAttributes`, message: `identityAttributes 引用不存在属性：${code}` })
        else if (attribute.role !== 'key') add({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `${path}/identityAttributes`, message: `identityAttributes 必须引用 role=key 属性：${code}` })
      }
    }
  }
  void aggregateBindingCount
  void aggregateEntityErrorCount

  // ---------------- I5 主键规则 ----------------
  for (const [tableId, mapping] of mappingByTable) {
    if (mapping.role === 'ignored') continue
    const table = index.tablesById.get(tableId)
    if (!table) continue
    const ignoredSet = new Set((mapping.ignoredColumns ?? []).map(item => normalizeColumnName(item.column)))
    const pk = effectivePrimaryKeyColumns(table)
    for (const pkColumn of pk) {
      const key = normalizeColumnName(pkColumn)
      const binding = bindingLookup.get(`${tableId}:${key}`)
      if (binding) {
        const entity = entityByCode.get(binding.entityCode)
        const attribute = entity?.attributes?.find(item => item.code === binding.attributeCode)
        if (!attribute || attribute.role !== 'key') {
          add({ code: 'V2_ATTRIBUTE_BINDING', severity: 'error', path: `/tableMappings/${mappings.indexOf(mapping)}/columnBindings`, message: `${table.tableName}.${pkColumn} 作为主键必须绑定到 role=key 属性` })
        }
      } else if (ignoredSet.has(key)) {
        const ignored = (mapping.ignoredColumns ?? []).find(item => normalizeColumnName(item.column) === key)
        if (!ignored?.note?.trim()) {
          add({ code: 'V2_ATTRIBUTE_BINDING', severity: 'error', path: `/tableMappings/${mappings.indexOf(mapping)}/ignoredColumns`, message: `主键列 ${table.tableName}.${pkColumn} 被忽略时必须填写 note` })
        }
      } else {
        add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: `/tableMappings/${mappings.indexOf(mapping)}`, message: `主键列未被处理：${table.tableName}.${pkColumn}` })
      }
    }
  }

  // ---------------- I9 汇总候选 ----------------
  const tableLedger = model.meta?.tableLedger
  const carrierOverrides = Array.isArray(tableLedger?.carrierOverrides) ? tableLedger!.carrierOverrides : []
  const overrideById = new Map<string, typeof carrierOverrides[number]>()
  for (const [i, override] of carrierOverrides.entries()) {
    const path = `/meta/tableLedger/carrierOverrides/${i}`
    if (!override?.tableAssetId || !selectedTableIds.has(override.tableAssetId)) {
      add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/tableAssetId`, message: `carrierOverrides 表不在选定集合：${override?.tableAssetId ?? ''}` })
      continue
    }
    if (overrideById.has(override.tableAssetId)) add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/tableAssetId`, message: `carrierOverrides 表重复：${override.tableAssetId}` })
    overrideById.set(override.tableAssetId, override)
    if (!override.reason?.trim()) add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/reason`, message: 'carrierOverrides 缺少 reason' })
    issues.push(...validateEvidenceList(override.evidence, index, {
      allowedTables: new Set([override.tableAssetId]),
      allowManual,
      allowDataProfile
    }, `${path}/evidence`))
  }
  for (const tableId of selectedTableIds) {
    const table = index.tablesById.get(tableId)
    if (!table) continue
    const mapping = mappingByTable.get(tableId)
    const candidate = isAggregateCandidateTable(table.tableName, table.tableComment)
    if (!candidate) continue
    if (!mapping) continue
    if (mapping.role === 'ignored') {
      add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `/tableMappings/${mappings.indexOf(mapping)}`, message: `汇总候选表不得 ignored：${table.tableName}` })
    } else if (mapping.role === 'carrier') {
      if (!overrideById.has(tableId)) {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `/tableMappings/${mappings.indexOf(mapping)}`, message: `汇总候选表标为 carrier 必须在 meta.tableLedger.carrierOverrides 提供反证：${table.tableName}` })
      }
    }
    if (mapping.role === 'aggregate') {
      const codes = mapping.entityCodes ?? []
      if (codes.length !== 1 || entitiesByKind.get(codes[0]) !== 'aggregate') {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `/tableMappings/${mappings.indexOf(mapping)}/entityCodes`, message: `aggregate 表必须映射到 1 个 kind=aggregate 实体` })
      }
    }
  }

  // ---------------- I8/I10 relations ----------------
  const relations = Array.isArray(model.relations) ? model.relations : []
  const relationCodes = new Set<string>()
  const relationSignatures = new Set<string>()
  for (const [i, relation] of relations.entries()) {
    const path = `/relations/${i}`
    if (!relation?.code || relationCodes.has(relation.code)) {
      add({ code: 'V2_RELATION_INVALID', severity: 'error', path: `${path}/code`, message: `关系编码为空或重复：${relation?.code ?? ''}` })
    } else {
      relationCodes.add(relation.code)
    }
    const allowedEvidenceTables = new Set<string>()
    for (const code of [relation.fromEntity, relation.toEntity]) {
      for (const tableId of entityTables.get(code) ?? []) allowedEvidenceTables.add(tableId)
    }
    const result = validateRelationRecord(relation, {
      path,
      index,
      entityCodes: new Set(entityByCode.keys()),
      entityOfTable,
      allowManual,
      allowDataProfile,
      allowedEvidenceTables
    })
    issues.push(...result.issues)
    if (relation?.code) {
      const signature = relationSignature(relation)
      if (relationSignatures.has(signature)) {
        add({ code: 'V2_RELATION_DUPLICATE', severity: 'error', path, message: `关系语义重复：${relation.code}` })
      }
      relationSignatures.add(signature)
    }
  }

  // ---------------- I11 openQuestions & I13 candidate ledger ----------------
  const facts = options.facts ?? extractFactBase(context)
  const candidateMap = new Map(facts.relationCandidates.map(candidate => [candidate.candidateId, candidate]))
  issues.push(...validateOpenQuestions(model.openQuestions, {
    entityCodes: new Set(entityByCode.keys()),
    attributeKeys,
    relationCodes,
    tableIds: selectedTableIds,
    candidateIds: new Set(candidateMap.keys()),
    pathPrefix: '/openQuestions',
    validateEvidence: (evidence, path) => validateEvidenceList(evidence, index, { allowDataProfile }, path)
  }))
  for (const [i, question] of (model.openQuestions ?? []).entries()) {
    if (question.blocking === true && question.status !== 'resolved') {
      add({ code: 'V2_OPEN_QUESTION_BLOCKING', severity: 'error', path: `/openQuestions/${i}`, message: `blocking 问题未解决：${question.question}` })
    }
  }

  const ledger = model.meta?.relationLedger
  const ignoredCandidates = Array.isArray(ledger?.ignoredCandidates) ? ledger!.ignoredCandidates : []
  const openQuestionCandidates = Array.isArray(ledger?.openQuestionCandidates) ? ledger!.openQuestionCandidates : []
  const ignoredIds = new Set<string>()
  for (const [i, entry] of ignoredCandidates.entries()) {
    const path = `/meta/relationLedger/ignoredCandidates/${i}`
    const candidate = entry?.candidateId ? candidateMap.get(entry.candidateId) : undefined
    if (!candidate) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `ignoredCandidates 引用未知候选：${entry?.candidateId ?? ''}` })
      continue
    }
    if (candidate.toTableAssetId === null) add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `外部目标候选不得写入 ignoredCandidates：${entry.candidateId}` })
    if (ignoredIds.has(entry.candidateId)) add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `ignoredCandidates 重复：${entry.candidateId}` })
    if (!entry.reason?.trim()) add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/reason`, message: 'ignoredCandidates 缺少 reason' })
    ignoredIds.add(entry.candidateId)
  }
  const openQuestionById = new Map((model.openQuestions ?? []).map(question => [question.id, question]))
  const openCandidateIds = new Set<string>()
  for (const [i, entry] of openQuestionCandidates.entries()) {
    const path = `/meta/relationLedger/openQuestionCandidates/${i}`
    const candidate = entry?.candidateId ? candidateMap.get(entry.candidateId) : undefined
    if (!candidate) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `openQuestionCandidates 引用未知候选：${entry?.candidateId ?? ''}` })
      continue
    }
    if (candidate.toTableAssetId !== null) add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `内部候选不得写入 openQuestionCandidates：${entry.candidateId}` })
    if (openCandidateIds.has(entry.candidateId) || ignoredIds.has(entry.candidateId)) add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `候选台账归属冲突或重复：${entry.candidateId}` })
    const question = entry.openQuestionId ? openQuestionById.get(entry.openQuestionId) : undefined
    if (!question) add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/openQuestionId`, message: `openQuestionCandidates 引用不存在问题：${entry.openQuestionId ?? ''}` })
    else if (question.target?.kind !== 'relation_candidate' || question.target.candidateId !== entry.candidateId || question.category !== 'relation') {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/openQuestionId`, message: `openQuestionCandidates 与 openQuestion target/category 不一致：${entry.openQuestionId}` })
    }
    openCandidateIds.add(entry.candidateId)
  }
  const externalOpenCandidates = new Set<string>()
  for (const question of model.openQuestions ?? []) {
    if (question.category === 'relation' && question.target?.kind === 'relation_candidate') {
      externalOpenCandidates.add(question.target.candidateId)
    }
  }
  const claimedByBindings = new Set<string>()
  const normColsKey = (items: string[]): string => items.map(normalizeColumnName).join(',')
  const bindingMatchesCandidate = (
    binding: { fromTableAssetId: string; toTableAssetId: string; fromColumns: string[]; toColumns: string[]; constraintName?: string; type: string },
    candidate: FactBase['relationCandidates'][number]
  ): boolean => {
    if (binding.type !== 'declared_fk' || candidate.toTableAssetId === null) return false
    const toTable = index.tablesById.get(binding.toTableAssetId)
    if (!toTable) return false
    const constraintOk = !binding.constraintName || !candidate.constraintName
      ? true
      : normalizeName(binding.constraintName) === normalizeName(candidate.constraintName)
    if (!constraintOk) return false
    const forward = binding.fromTableAssetId === candidate.fromTableAssetId &&
      normalizeName(toTable.tableName) === normalizeName(candidate.toRefTableName) &&
      normColsKey(binding.fromColumns) === normColsKey(candidate.fromColumns) &&
      normColsKey(binding.toColumns) === normColsKey(candidate.toColumns)
    if (forward) return true
    const reverse = binding.fromTableAssetId === candidate.toTableAssetId &&
      binding.toTableAssetId === candidate.fromTableAssetId &&
      normColsKey(binding.fromColumns) === normColsKey(candidate.toColumns) &&
      normColsKey(binding.toColumns) === normColsKey(candidate.fromColumns)
    return reverse
  }
  for (const relation of relations) {
    for (const binding of relation.bindings ?? []) {
      if (binding.type !== 'declared_fk') continue
      for (const candidate of facts.relationCandidates) {
        if (bindingMatchesCandidate(binding, candidate)) claimedByBindings.add(candidate.candidateId)
      }
    }
  }
  for (const candidate of facts.relationCandidates) {
    if (candidate.toTableAssetId === null) {
      if (!openCandidateIds.has(candidate.candidateId) || !externalOpenCandidates.has(candidate.candidateId)) {
        add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: '/meta/relationLedger/openQuestionCandidates', message: `外部声明外键候选缺少 openQuestion 台账：${candidate.candidateId}` })
      }
      continue
    }
    if (!claimedByBindings.has(candidate.candidateId) && !ignoredIds.has(candidate.candidateId)) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: '/relations', message: `声明外键候选未被 relation binding 覆盖或登记忽略：${candidate.candidateId}` })
    }
  }
  for (const id of ignoredIds) {
    if (!candidateMap.has(id)) continue
  }
  // ledger orphan checks: entries referencing candidates already covered by binding are invalid
  for (const entry of ignoredCandidates) {
    if (entry?.candidateId && claimedByBindings.has(entry.candidateId)) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: '/meta/relationLedger/ignoredCandidates', message: `候选已被关系覆盖却又登记 ignored：${entry.candidateId}` })
    }
  }

  void normalizeRefTableName
  const errors = issues.filter(issue => issue.severity === 'error').length
  const warnings = issues.filter(issue => issue.severity === 'warning').length
  const conflicts = issues.filter(issue => issue.severity === 'conflict').length
  return { ok: errors === 0, issues, summary: { errors, warnings, conflicts } }
}

export function summarizeIssues(issues: OntologyIssue[]): { errors: number; warnings: number; conflicts: number } {
  return {
    errors: issues.filter(issue => issue.severity === 'error').length,
    warnings: issues.filter(issue => issue.severity === 'warning').length,
    conflicts: issues.filter(issue => issue.severity === 'conflict').length
  }
}

export type { OpenQuestion }
