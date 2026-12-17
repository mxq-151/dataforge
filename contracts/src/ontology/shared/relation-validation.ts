import type {
  BindingType,
  Cardinality,
  DdlContextTable,
  OntologyIssue,
  Relation,
  RelationBinding,
  RelationKind
} from '../types'
import type { ContextIndex } from './context'
import {
  analyzeDeclaredFkBinding,
  effectivePrimaryKeyColumns,
  findMatchingForeignKey,
  mechanicalCardinalityForFk,
  mechanicalOptionalForFk,
  sameColumnSet,
  uniqueKeySets,
  validateEvidenceList
} from './context'
import { normalizeColumnName } from './util'

const RELATION_KINDS: readonly RelationKind[] = ['reference', 'composition', 'association', 'classification', 'derived']
const CARDINALITIES: readonly Cardinality[] = ['one_to_one', 'one_to_many', 'many_to_one', 'many_to_many']
const BINDING_TYPES: readonly BindingType[] = ['declared_fk', 'join_key', 'comment_inferred']

export interface RelationValidationOptions {
  path: string
  index: ContextIndex
  entityCodes: Set<string>
  entityOfTable: (tableAssetId: string) => string[]
  allowManual?: boolean
  allowDataProfile?: boolean
  allowedEvidenceTables?: Set<string>
}

export interface RelationValidationResult {
  issues: OntologyIssue[]
  mechanicalDeclaredBindings: Array<{
    binding: RelationBinding
    direction: 'forward' | 'reverse'
    cardinality: 'one_to_one' | 'one_to_many' | 'many_to_one'
    optional?: boolean
  }>
}

export function relationSignature(relation: Pick<Relation, 'fromEntity' | 'toEntity' | 'kind' | 'fromRole' | 'toRole' | 'code' | 'bindings'>): string {
  if (!Array.isArray(relation.bindings) || relation.bindings.length === 0) {
    return `${relation.fromEntity}|${relation.toEntity}|${relation.kind}|${relation.fromRole ?? ''}|${relation.toRole ?? ''}`
  }
  const keys = relation.bindings.map(binding =>
    `${binding.fromTableAssetId}:${binding.fromColumns.map(normalizeColumnName).join(',')}->${binding.toTableAssetId}:${binding.toColumns.map(normalizeColumnName).join(',')}:${binding.type}`
  ).sort()
  return `${relation.fromEntity}|${relation.toEntity}|${relation.kind}|${keys.join(';')}`
}

export function validateRelationRecord(
  relation: Relation,
  options: RelationValidationOptions
): RelationValidationResult {
  const { path, index, entityCodes, entityOfTable, allowManual = false } = options
  const issues: OntologyIssue[] = []
  const add = (code: string, message: string, subPath = ''): void => {
    issues.push({ code, severity: 'error', path: subPath ? `${path}${subPath}` : path, message })
  }
  if (!relation || typeof relation !== 'object') {
    add('V2_RELATION_INVALID', '关系必须是对象')
    return { issues, mechanicalDeclaredBindings: [] }
  }
  if (!relation.code || !/^[a-z][a-z0-9_]*$/.test(relation.code)) add('V2_RELATION_INVALID', `关系编码非法：${relation.code ?? ''}`)
  if (!relation.name?.trim()) add('V2_RELATION_INVALID', `关系 ${relation.code} 缺少名称`)
  if (!relation.fromEntity || !entityCodes.has(relation.fromEntity)) add('V2_RELATION_INVALID', `关系起点实体不存在：${relation.fromEntity ?? ''}`)
  if (!relation.toEntity || !entityCodes.has(relation.toEntity)) add('V2_RELATION_INVALID', `关系终点实体不存在：${relation.toEntity ?? ''}`)
  if (!RELATION_KINDS.includes(relation.kind)) add('V2_RELATION_INVALID', `关系 ${relation.code} kind 非法：${String(relation.kind)}`)
  if (!CARDINALITIES.includes(relation.cardinality)) add('V2_RELATION_INVALID', `关系 ${relation.code} cardinality 非法：${String(relation.cardinality)}`)
  if (typeof relation.optional !== 'boolean') add('V2_RELATION_INVALID', `关系 ${relation.code} optional 必须为 boolean`)
  if (relation.fromEntity && relation.fromEntity === relation.toEntity) {
    if (!relation.fromRole?.trim() || !relation.toRole?.trim() || relation.fromRole.trim() === relation.toRole.trim()) {
      add('V2_RELATION_INVALID', `自关联关系 ${relation.code} 必须填写不同的 fromRole/toRole`)
    }
  }
  const bindings = Array.isArray(relation.bindings) ? relation.bindings : []
  if (!Array.isArray(relation.bindings)) add('V2_RELATION_INVALID', `关系 ${relation.code} 缺少 bindings 数组`)

  const bindingIds = new Set<string>()
  const evidenceTables = new Set<string>(options.allowedEvidenceTables ?? [])
  const mechanicalDeclaredBindings: RelationValidationResult['mechanicalDeclaredBindings'] = []
  const hasDeclaredFk = bindings.some(binding => binding?.type === 'declared_fk')

  bindings.forEach((binding, i) => {
    const bPath = `${path}/bindings/${i}`
    const bAdd = (message: string, sub = ''): void => {
      issues.push({ code: 'V2_RELATION_INVALID', severity: 'error', path: `${bPath}${sub}`, message })
    }
    if (!binding || typeof binding !== 'object') {
      bAdd('binding 必须是对象')
      return
    }
    if (!binding.bindingId?.trim()) bAdd('binding 缺少 bindingId')
    else if (bindingIds.has(binding.bindingId)) bAdd(`bindingId 重复：${binding.bindingId}`)
    else bindingIds.add(binding.bindingId)
    if (!BINDING_TYPES.includes(binding.type)) {
      bAdd(`binding.type 非法：${String(binding.type)}`)
      return
    }
    const fromTable = index.tablesById.get(binding.fromTableAssetId)
    const toTable = index.tablesById.get(binding.toTableAssetId)
    if (!fromTable) {
      bAdd(`binding 源表不存在或不在选定集合：${binding.fromTableAssetId}`)
      return
    }
    if (!toTable) {
      bAdd(`binding 目标表不存在或不在选定集合：${binding.toTableAssetId}`)
      return
    }
    evidenceTables.add(fromTable.tableAssetId)
    evidenceTables.add(toTable.tableAssetId)
    const fromOwners = entityOfTable(fromTable.tableAssetId)
    const toOwners = entityOfTable(toTable.tableAssetId)
    if (!fromOwners.includes(relation.fromEntity)) bAdd(`binding 源表未映射到起点实体 ${relation.fromEntity}`)
    if (!toOwners.includes(relation.toEntity)) bAdd(`binding 目标表未映射到终点实体 ${relation.toEntity}`)

    const checkSide = (
      table: DdlContextTable,
      columns: string[],
      fieldIds: string[],
      label: string
    ): boolean => {
      if (!Array.isArray(columns) || columns.length === 0) {
        bAdd(`${label} columns 不能为空`)
        return false
      }
      if (!Array.isArray(fieldIds) || fieldIds.length !== columns.length) {
        bAdd(`${label} fieldAssetIds 必须与 columns 等长`)
        return false
      }
      const columnIndex = index.columnsByTableId.get(table.tableAssetId)
      let ok = true
      columns.forEach((column, indexNumber) => {
        const col = columnIndex?.byName.get(normalizeColumnName(column))
        if (!col) {
          bAdd(`${label} 列不存在：${table.tableName}.${column}`)
          ok = false
          return
        }
        if (col.fieldAssetId !== fieldIds[indexNumber]) {
          bAdd(`${label} fieldAssetId 与列不匹配：${table.tableName}.${column}`)
          ok = false
        }
      })
      return ok
    }
    const fromOk = checkSide(fromTable, binding.fromColumns, binding.fromFieldAssetIds, 'from')
    const toOk = checkSide(toTable, binding.toColumns, binding.toFieldAssetIds, 'to')
    if (!fromOk || !toOk) return

    if (binding.type === 'declared_fk') {
      const analysis = analyzeDeclaredFkBinding(fromTable, toTable, binding)
      if (!analysis) {
        bAdd('declared_fk binding 未匹配真实外键约束（支持外键在 from 表或 to 表的正反向关系）')
        return
      }
      mechanicalDeclaredBindings.push({
        binding,
        direction: analysis.direction,
        cardinality: analysis.cardinality,
        ...(analysis.optional !== undefined ? { optional: analysis.optional } : {})
      })
    } else if (binding.type === 'join_key') {
      const targetColumns = binding.toColumns
      const covered = uniqueKeySets(toTable).some(key => {
        if (key.length !== targetColumns.length) return false
        const keyNames = key.map(normalizeColumnName).sort()
        const targetNames = targetColumns.map(normalizeColumnName).sort()
        return keyNames.every((item, idx) => item === targetNames[idx])
      })
      if (!covered) bAdd('join_key binding 的目标列未被目标表主键或唯一键覆盖')
      if (!binding.note?.trim()) bAdd('join_key binding 缺少 note')
    } else if (binding.type === 'comment_inferred') {
      if (!binding.note?.trim()) bAdd('comment_inferred binding 缺少 note')
    }
    // declared_fk 只是物理外键证据；classification / derived 等关系同样可以引用真实外键作为绑定，
    // 不再按关系 kind 禁止 declared_fk（由端点实体归属与外键约束匹配保证正确性）。
  })

  // 关系级 mechanical 一致性
  if (mechanicalDeclaredBindings.length > 0) {
    const first = mechanicalDeclaredBindings[0]
    const allSameCardinality = mechanicalDeclaredBindings.every(item => item.cardinality === first.cardinality)
    if (allSameCardinality) {
      if (relation.cardinality !== first.cardinality) {
        add('V2_RELATION_INVALID', `关系 ${relation.code} 的 cardinality 与声明外键机械推导不一致（期望 ${first.cardinality}）`)
      }
      const forwardOptional = mechanicalDeclaredBindings.every(item => item.direction === 'forward' && item.optional !== undefined)
      if (forwardOptional) {
        const expectedOptional = mechanicalDeclaredBindings[0].optional
        const allSameOptional = mechanicalDeclaredBindings.every(item => item.optional === expectedOptional)
        if (allSameOptional && relation.optional !== expectedOptional) {
          add('V2_RELATION_INVALID', `关系 ${relation.code} 的 optional 与声明外键机械推导不一致（期望 ${String(expectedOptional)}）`)
        }
      }
    } else if (relation.cardinality !== 'many_to_one' || relation.optional !== true) {
      add('V2_RELATION_INVALID', `关系 ${relation.code} 多条声明外键推导不一致时必须使用保守值 many_to_one/optional=true`)
    }
  } else if (bindings.length > 0) {
    // 非声明 binding 关系需要说明业务依据
    const nonFkBindings = bindings.filter(binding => binding.type !== 'declared_fk')
    if (nonFkBindings.length > 0 && !relation.definition?.trim() && !relation.evidence?.some(item => item.type !== 'ddl_constraint')) {
      add('V2_RELATION_INVALID', `关系 ${relation.code} 使用非声明 binding 时必须说明业务依据（definition 或证据）`)
    }
  } else {
    // 无 binding 关系：必须有证据
    if (!relation.definition?.trim() && !(relation.evidence?.length ?? 0)) {
      add('V2_RELATION_INVALID', `关系 ${relation.code} 无 binding 时必须说明业务依据`)
    }
  }

  const evidenceIssues = validateEvidenceList(
    relation.evidence,
    index,
    { allowedTables: evidenceTables.size > 0 ? evidenceTables : undefined, allowManual, allowDataProfile: options.allowDataProfile === true, requireForeignKeyConstraint: hasDeclaredFk },
    `${path}/evidence`
  )
  issues.push(...evidenceIssues)
  if (hasDeclaredFk) {
    const constraintEvidence = (relation.evidence ?? []).some(item => item.type === 'ddl_constraint')
    if (!constraintEvidence) add('V2_RELATION_INVALID', `含 declared_fk binding 的关系 ${relation.code} 缺少 ddl_constraint 证据`)
    for (const [i, evidence] of (relation.evidence ?? []).entries()) {
      if (evidence.type !== 'ddl_constraint') continue
      const table = evidence.tableAssetId ? index.tablesById.get(evidence.tableAssetId) : undefined
      if (!table) continue
      const matched = bindings.some(binding => {
        if (binding.type !== 'declared_fk') return false
        const fromTable = index.tablesById.get(binding.fromTableAssetId)
        const toTable = index.tablesById.get(binding.toTableAssetId)
        if (!fromTable || !toTable) return false
        if (binding.fromTableAssetId !== evidence.tableAssetId && binding.toTableAssetId !== evidence.tableAssetId) return false
        const constraint = (table.constraints ?? []).find(c => normalizeColumnName(c.name ?? '') === normalizeColumnName(evidence.constraintName ?? ''))
        if (!constraint) return false
        return analyzeDeclaredFkBinding(fromTable, toTable, {
          fromColumns: binding.fromColumns,
          toColumns: binding.toColumns,
          constraintName: evidence.constraintName
        }) !== null
      })
      if (!matched) {
        issues.push({ code: 'V2_EVIDENCE_INVALID', severity: 'error', path: `${path}/evidence/${i}`, message: `ddl_constraint 证据未匹配任何 declared_fk binding：${evidence.constraintName ?? ''}` })
      }
    }
  }
  return { issues, mechanicalDeclaredBindings }
}

export { sameColumnSet, effectivePrimaryKeyColumns }
