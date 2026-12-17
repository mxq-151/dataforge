/** Phase 2 单元输出局部校验。 */
import type {
  Blueprint,
  DdlContext,
  OntologyIssue,
  UnitInput,
  UnitOutput,
  ValidationResult
} from '../types'
import { CODE_PATTERN } from '../types'
import {
  buildContextIndex,
  effectivePrimaryKeyColumns,
  validateEvidenceList
} from '../shared/context'
import { validateAttribute } from '../shared/attribute-validation'
import { validateOpenQuestions } from '../shared/open-questions'
import { relationSignature, validateRelationRecord } from '../shared/relation-validation'
import { normalizeColumnName } from '../shared/util'

const IGNORED_COLUMN_REASONS = new Set(['technical', 'audit', 'partition', 'pii', 'redundant', 'raw_payload', 'other'])
const BLUEPRINT_AMENDMENT_OPS = new Set([
  'set_metadata', 'add_entity', 'merge_entity', 'split_entity',
  'reassign_table', 'ignore_table', 'add_relation', 'remove_relation'
])

export interface UnitValidationArgs {
  context: DdlContext
  blueprint?: Blueprint
  unitInput: UnitInput
  output: UnitOutput
}

export function containsManualMarker(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(item => containsManualMarker(item))
  const record = value as Record<string, unknown>
  if (record.type === 'manual_confirmed' || record.source === 'manual_confirmed') return true
  return Object.values(record).some(item => containsManualMarker(item))
}

export function validateUnitOutput(args: UnitValidationArgs): ValidationResult {
  const { context, blueprint, unitInput, output } = args
  const issues: OntologyIssue[] = []
  const add = (issue: OntologyIssue): void => { issues.push(issue) }
  const index = buildContextIndex(context)
  const selectedTableIds = new Set(index.selectedTableIds)

  if (!output || typeof output !== 'object') {
    return {
      ok: false,
      issues: [{ code: 'V2_UNIT_INVALID', severity: 'error', message: '单元输出必须是对象' }],
      summary: { errors: 1, warnings: 0, conflicts: 0 }
    }
  }
  if (output.runId !== unitInput.runId) add({ code: 'V2_UNIT_INVALID', severity: 'error', path: '/runId', message: 'runId 与任务输入不一致' })
  if (output.blueprintRevision !== unitInput.blueprintRevision) add({ code: 'V2_UNIT_INVALID', severity: 'error', path: '/blueprintRevision', message: 'blueprintRevision 与任务输入不一致' })
  if (output.unitId !== unitInput.unitId) add({ code: 'V2_UNIT_INVALID', severity: 'error', path: '/unitId', message: 'unitId 与任务输入不一致' })
  if (containsManualMarker(output)) {
    add({ code: 'E_MANUAL_EVIDENCE_FORBIDDEN', severity: 'error', path: '/', message: 'LLM 输出禁止包含 manual_confirmed 证据或 source' })
  }

  const inputEntityCodes = new Set(unitInput.entities.map(entity => entity.code))
  const inputTables = new Map(unitInput.tables.map(table => [table.tableAssetId, table]))
  const scopeByTable = new Map(unitInput.columnScope.map(item => [item.tableAssetId, item.columns]))
  const scopeColumnKeys = new Set<string>()
  for (const item of unitInput.columnScope) {
    for (const column of item.columns) scopeColumnKeys.add(`${item.tableAssetId}:${normalizeColumnName(column)}`)
  }
  const dispositionByTable = new Map((blueprint?.tableDispositions ?? []).map(item => [item.tableAssetId, item]))
  const entityByCode = new Map((blueprint?.entities ?? []).map(entity => [entity.code, entity]))
  const blueprintEntityCodes = entityByCode.size > 0 ? new Set(entityByCode.keys()) : inputEntityCodes
  const entityTables = new Map<string, string[]>()
  if (unitInput.entityTables) {
    for (const [code, tableIds] of Object.entries(unitInput.entityTables)) entityTables.set(code, [...tableIds])
  }
  for (const disposition of blueprint?.tableDispositions ?? []) {
    for (const code of disposition.entityCodes ?? []) {
      const list = entityTables.get(code) ?? []
      if (!list.includes(disposition.tableAssetId)) list.push(disposition.tableAssetId)
      entityTables.set(code, list)
    }
  }
  const entityOfTable = (tableId: string): string[] =>
    (blueprint?.tableDispositions.find(item => item.tableAssetId === tableId)?.entityCodes) ?? []

  // 1) columnBindings / ignoredColumns 收集与形状校验
  const bindingsByKey = new Map<string, UnitOutput['columnBindings'][number]>()
  const bindingsByAttribute = new Map<string, Array<{ tableAssetId: string; column: string }>>()
  const attributesByEntity = new Map<string, Map<string, UnitOutput['attributes'][number]>>()
  for (const attribute of output.attributes ?? []) {
    const key = `${attribute.entityCode}.${attribute.code}`
    const entityMap = attributesByEntity.get(attribute.entityCode) ?? new Map()
    if (entityMap.has(attribute.code)) {
      add({ code: 'V2_UNIT_INVALID', severity: 'error', path: '/attributes', message: `属性编码重复：${key}` })
    } else {
      entityMap.set(attribute.code, attribute)
    }
    attributesByEntity.set(attribute.entityCode, entityMap)
  }
  const ignoredByKey = new Map<string, UnitOutput['ignoredColumns'][number]>()
  const checkColumnRef = (
    entry: { tableAssetId?: string; column?: string; fieldAssetId?: string },
    path: string
  ): { tableId: string; columnKey: string; columnName: string } | null => {
    const tableId = entry.tableAssetId ?? ''
    const columnName = entry.column ?? ''
    if (!tableId || !columnName) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: '缺少 tableAssetId/column' })
      return null
    }
    const columnKey = normalizeColumnName(columnName)
    const fullKey = `${tableId}:${columnKey}`
    if (!scopeByTable.has(tableId)) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: `列不在本单元 columnScope 表内：${tableId}` })
      return null
    }
    if (!scopeColumnKeys.has(fullKey)) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: `列不在本单元 columnScope 内：${tableId}/${columnName}` })
      return null
    }
    const inputTable = inputTables.get(tableId)
    const inputCol = inputTable?.columns.find(col => normalizeColumnName(col.name) === columnKey)
    if (!inputCol) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: `列不存在于输入表：${tableId}/${columnName}` })
      return null
    }
    if (entry.fieldAssetId && entry.fieldAssetId !== inputCol.fieldAssetId) {
      add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path, message: `fieldAssetId 与列不匹配：${columnName}` })
      return null
    }
    return { tableId, columnKey, columnName: inputCol.name }
  }

  for (const [i, binding] of (output.columnBindings ?? []).entries()) {
    const path = `/columnBindings/${i}`
    const ref = checkColumnRef(binding, path)
    if (!ref) continue
    const fullKey = `${ref.tableId}:${ref.columnKey}`
    if (bindingsByKey.has(fullKey)) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: `列重复绑定：${ref.tableId}/${ref.columnName}` })
      continue
    }
    bindingsByKey.set(fullKey, binding)
    if (!inputEntityCodes.has(binding.entityCode)) {
      add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path, message: `binding.entityCode 不在本单元实体中：${binding.entityCode}` })
    }
    const allowedEntities = blueprint ? dispositionByTable.get(ref.tableId)?.entityCodes ?? [] : null
    if (allowedEntities && !allowedEntities.includes(binding.entityCode)) {
      add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path, message: `字段所属表未映射到实体 ${binding.entityCode}` })
    }
    if (!attributesByEntity.get(binding.entityCode)?.has(binding.attributeCode)) {
      add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path, message: `binding.attributeCode 未在本单元属性中定义：${binding.entityCode}.${binding.attributeCode}` })
    }
    if (!CODE_PATTERN.test(binding.attributeCode ?? '')) {
      add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path, message: `attributeCode 非法：${binding.attributeCode ?? ''}` })
    }
    const attrKey = `${binding.entityCode}.${binding.attributeCode}`
    const list = bindingsByAttribute.get(attrKey) ?? []
    list.push({ tableAssetId: ref.tableId, column: ref.columnName })
    bindingsByAttribute.set(attrKey, list)
  }
  for (const [i, ignored] of (output.ignoredColumns ?? []).entries()) {
    const path = `/ignoredColumns/${i}`
    const ref = checkColumnRef(ignored, path)
    if (!ref) continue
    const fullKey = `${ref.tableId}:${ref.columnKey}`
    if (ignoredByKey.has(fullKey)) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: `忽略列重复：${ref.tableId}/${ref.columnName}` })
      continue
    }
    if (bindingsByKey.has(fullKey)) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path, message: `列同时绑定与忽略：${ref.tableId}/${ref.columnName}` })
    }
    ignoredByKey.set(fullKey, ignored)
    if (!IGNORED_COLUMN_REASONS.has(String(ignored.reason))) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: `${path}/reason`, message: `ignoredColumns.reason 非法：${String(ignored.reason)}` })
    }
    const contextTable = index.tablesById.get(ref.tableId)
    const isPk = contextTable
      ? effectivePrimaryKeyColumns(contextTable).some(item => normalizeColumnName(item) === ref.columnKey)
      : false
    if ((ignored.reason === 'other' || isPk) && !ignored.note?.trim()) {
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: `${path}/note`, message: `忽略列 ${ref.columnName} 需要 note` })
    }
  }
  for (const fullKey of scopeColumnKeys) {
    if (!bindingsByKey.has(fullKey) && !ignoredByKey.has(fullKey)) {
      const [tableId, column] = fullKey.split(':')
      add({ code: 'V2_COLUMN_LEDGER', severity: 'error', path: '/columnBindings', message: `columnScope 列未给出结论：${tableId}/${column}` })
    }
  }

  // 2) entities output
  for (const [i, entityOut] of (output.entities ?? []).entries()) {
    const path = `/entities/${i}`
    if (!entityOut?.code || !inputEntityCodes.has(entityOut.code)) {
      add({ code: 'V2_UNIT_INVALID', severity: 'error', path: `${path}/code`, message: `entities[].code 不在本单元实体中：${entityOut?.code ?? ''}` })
      continue
    }
    const inputEntity = unitInput.entities.find(entity => entity.code === entityOut.code)
    const isPrimary = inputEntity?.isPrimaryBatchFor?.includes(entityOut.code) ?? false
    if (!isPrimary && ((entityOut.caveats?.length ?? 0) > 0 || (entityOut.evidence?.length ?? 0) > 0)) {
      add({ code: 'V2_UNIT_INVALID', severity: 'error', path, message: `非主批次不得提交实体 caveats/evidence：${entityOut.code}` })
    }
    if (entityOut.evidence !== undefined && entityOut.evidence.length > 0) {
      const allowedTables = new Set(entityTables.get(entityOut.code) ?? [])
      const evidenceIssues = validateEvidenceList(entityOut.evidence, index, {
        allowedTables,
        allowManual: false
      }, `${path}/evidence`)
      issues.push(...evidenceIssues)
    }
    if (entityOut.identityAttributes !== undefined) {
      if (!Array.isArray(entityOut.identityAttributes) || entityOut.identityAttributes.some(item => typeof item !== 'string')) {
        add({ code: 'V2_UNIT_INVALID', severity: 'error', path: `${path}/identityAttributes`, message: 'identityAttributes 必须是字符串数组' })
      }
    }
  }

  // 3) attributes
  for (const [i, attribute] of (output.attributes ?? []).entries()) {
    const path = `/attributes/${i}`
    if (!attribute?.entityCode || !inputEntityCodes.has(attribute.entityCode)) {
      add({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path: `${path}/entityCode`, message: `属性实体不在本单元：${attribute?.entityCode ?? ''}` })
      continue
    }
    const attrKey = `${attribute.entityCode}.${attribute.code}`
    const boundColumns = bindingsByAttribute.get(attrKey) ?? []
    const allowedTables = new Set<string>()
    const allowedColumns = new Map<string, Set<string>>()
    if (boundColumns.length > 0) {
      for (const binding of boundColumns) {
        allowedTables.add(binding.tableAssetId)
        const set = allowedColumns.get(binding.tableAssetId) ?? new Set()
        set.add(normalizeColumnName(binding.column))
        allowedColumns.set(binding.tableAssetId, set)
      }
    } else if (attribute.derived === true) {
      for (const tableId of entityTables.get(attribute.entityCode) ?? []) allowedTables.add(tableId)
    } else {
      for (const tableId of entityTables.get(attribute.entityCode) ?? []) allowedTables.add(tableId)
    }
    const result = validateAttribute({
      attribute,
      path,
      index,
      allowedTables,
      allowedColumns: boundColumns.length > 0 ? allowedColumns : undefined,
      allowManual: false,
      openQuestions: output.openQuestions ?? [],
      openQuestionTargetKey: attrKey,
      requireBound: true,
      bindingCount: boundColumns.length,
      modelEntityKindByCode: blueprint ? new Map(blueprint.entities.map(entity => [entity.code, entity.kind])) : undefined,
      enforceMeasureQuestions: false
    })
    issues.push(...result.issues)
    if (attribute.valueDomain?.source === 'dictionary_table' && blueprint) {
      const refTable = attribute.valueDomain.sourceRef?.tableAssetId
      if (refTable) {
        const refEntities = blueprint.tableDispositions.find(item => item.tableAssetId === refTable)?.entityCodes ?? []
        if (!refEntities.some(code => blueprint.entities.find(entity => entity.code === code)?.kind === 'reference')) {
          add({ code: 'V2_VALUE_DOMAIN_INVALID', severity: 'error', path: `${path}/valueDomain/sourceRef`, message: 'dictionary_table 来源表必须映射到 kind=reference 实体' })
        }
      }
    }
  }

  // 4) tableEvidence
  for (const [i, entry] of (output.tableEvidence ?? []).entries()) {
    const path = `/tableEvidence/${i}`
    if (!entry?.tableAssetId || !inputTables.has(entry.tableAssetId)) {
      add({ code: 'V2_EVIDENCE_INVALID', severity: 'error', path: `${path}/tableAssetId`, message: `tableEvidence 表不在本单元输入中：${entry?.tableAssetId ?? ''}` })
      continue
    }
    issues.push(...validateEvidenceList(entry.evidence, index, {
      allowedTables: new Set([entry.tableAssetId]),
      allowManual: false
    }, `${path}/evidence`))
  }

  // 5) relations
  const ownerRelations = unitInput.blueprintSlice?.relations ?? []
  const ownerByCode = new Map(ownerRelations.map(relation => [relation.code, relation]))
  const outputRelationCodes = new Set<string>()
  const relationSignatures = new Set<string>()
  for (const [i, relation] of (output.relations ?? []).entries()) {
    const path = `/relations/${i}`
    if (!relation?.code || !ownerByCode.has(relation.code)) {
      add({ code: 'V2_RELATION_INVALID', severity: 'error', path: `${path}/code`, message: `关系不在本单元 owner 关系中：${relation?.code ?? ''}` })
      continue
    }
    if (outputRelationCodes.has(relation.code)) {
      add({ code: 'V2_RELATION_INVALID', severity: 'error', path: `${path}/code`, message: `关系编码重复：${relation.code}` })
      continue
    }
    outputRelationCodes.add(relation.code)
    const backbone = ownerByCode.get(relation.code)!
    if (relation.fromEntity !== backbone.fromEntity || relation.toEntity !== backbone.toEntity) {
      add({ code: 'V2_RELATION_INVALID', severity: 'error', path, message: `关系 ${relation.code} 端点与蓝图骨架不一致` })
    }
    const allowedEvidenceTables = new Set<string>()
    for (const code of [relation.fromEntity, relation.toEntity]) {
      for (const tableId of entityTables.get(code) ?? []) allowedEvidenceTables.add(tableId)
    }
    const result = validateRelationRecord(relation, {
      path,
      index,
      entityCodes: blueprintEntityCodes,
      entityOfTable,
      allowManual: false,
      allowedEvidenceTables
    })
    issues.push(...result.issues)
    const signature = relationSignature(relation)
    if (relationSignatures.has(signature)) {
      add({ code: 'V2_RELATION_DUPLICATE', severity: 'error', path, message: `关系语义重复：${relation.code}` })
    }
    relationSignatures.add(signature)
  }
  for (const relation of ownerRelations) {
    if (!outputRelationCodes.has(relation.code)) {
      add({ code: 'V2_RELATION_INVALID', severity: 'error', path: '/relations', message: `缺少 owner 关系输出：${relation.code}` })
    }
  }

  // 6) blueprintAmendments
  for (const [i, amendment] of (output.blueprintAmendments ?? []).entries()) {
    const path = `/blueprintAmendments/${i}`
    if (!amendment?.id?.trim()) add({ code: 'V2_UNIT_INVALID', severity: 'error', path: `${path}/id`, message: 'amendment 缺少 id' })
    if (!BLUEPRINT_AMENDMENT_OPS.has(String(amendment?.op))) add({ code: 'V2_UNIT_INVALID', severity: 'error', path: `${path}/op`, message: `amendment op 非法：${String(amendment?.op)}` })
    if (!amendment?.reason?.trim()) add({ code: 'V2_UNIT_INVALID', severity: 'error', path: `${path}/reason`, message: 'amendment 缺少 reason' })
    if (amendment?.evidence !== undefined) {
      issues.push(...validateEvidenceList(amendment.evidence, index, {
        allowedTables: new Set(unitInput.tables.map(table => table.tableAssetId)),
        allowManual: false
      }, `${path}/evidence`))
    }
  }

  // 7) openQuestions
  const attributeKeys = new Set<string>()
  for (const attribute of output.attributes ?? []) attributeKeys.add(`${attribute.entityCode}.${attribute.code}`)
  issues.push(...validateOpenQuestions(output.openQuestions, {
    allowLocalId: true,
    entityCodes: blueprintEntityCodes,
    attributeKeys,
    relationCodes: new Set([...ownerRelations.map(item => item.code), ...(output.relations ?? []).map(item => item.code)]),
    tableIds: selectedTableIds,
    candidateIds: new Set(unitInput.relationCandidates.map(item => item.candidateId)),
    pathPrefix: '/openQuestions',
    validateEvidence: (evidence, path) => validateEvidenceList(evidence, index, { allowManual: false, allowDataProfile: false }, path)
  }))

  const errors = issues.filter(issue => issue.severity === 'error').length
  const warnings = issues.filter(issue => issue.severity === 'warning').length
  const conflicts = issues.filter(issue => issue.severity === 'conflict').length
  return { ok: errors === 0, issues, summary: { errors, warnings, conflicts } }
}
