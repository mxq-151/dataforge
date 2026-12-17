/** DdlContext 索引与约束推导纯函数。 */
import type {
  DdlContext,
  DdlContextConstraint,
  DdlContextTable,
  Evidence,
  OntologyIssue,
  RelationBinding
} from '../types'
import {
  normalizeColumnName,
  normalizeName,
  normalizeQuote,
  normalizeRefTableName
} from './util'

export interface ContextIndex {
  context: DdlContext
  selectedTableIds: string[]
  tablesById: Map<string, DdlContextTable>
  tablesByName: Map<string, DdlContextTable>
  columnsByTableId: Map<string, {
    byName: Map<string, DdlContextTable['columns'][number]>
    byFieldId: Map<string, DdlContextTable['columns'][number]>
    ordered: DdlContextTable['columns']
  }>
  fieldToTable: Map<string, DdlContextTable>
  fieldToColumn: Map<string, DdlContextTable['columns'][number]>
}

export function buildContextIndex(context: DdlContext): ContextIndex {
  const tables = context.tables ?? []
  const tablesById = new Map<string, DdlContextTable>()
  const tablesByName = new Map<string, DdlContextTable>()
  const columnsByTableId: ContextIndex['columnsByTableId'] = new Map()
  const fieldToTable = new Map<string, DdlContextTable>()
  const fieldToColumn = new Map<string, DdlContextTable['columns'][number]>()
  for (const table of tables) {
    tablesById.set(table.tableAssetId, table)
    tablesByName.set(normalizeName(table.tableName), table)
    const byName = new Map<string, DdlContextTable['columns'][number]>()
    const byFieldId = new Map<string, DdlContextTable['columns'][number]>()
    for (const column of table.columns ?? []) {
      byName.set(normalizeColumnName(column.name), column)
      byFieldId.set(column.fieldAssetId, column)
      fieldToTable.set(column.fieldAssetId, table)
      fieldToColumn.set(column.fieldAssetId, column)
    }
    columnsByTableId.set(table.tableAssetId, { byName, byFieldId, ordered: table.columns ?? [] })
  }
  return {
    context,
    selectedTableIds: tables.map(table => table.tableAssetId).sort((a, b) => a.localeCompare(b)),
    tablesById,
    tablesByName,
    columnsByTableId,
    fieldToTable,
    fieldToColumn
  }
}

export function isForeignKeyConstraint(constraint: DdlContextConstraint): boolean {
  const refTable = String(constraint.refTable ?? '').trim()
  if (refTable) return true
  const label = normalizeName(`${constraint.type ?? ''} ${constraint.name ?? ''}`)
  return label.includes('foreign_key') || label.includes('foreign key')
}

export function isPrimaryKeyConstraint(constraint: DdlContextConstraint): boolean {
  const label = normalizeName(`${constraint.type ?? ''} ${constraint.name ?? ''}`)
  return /primary[_\s-]*key/.test(label)
}

export function rawConstraintColumns(constraint: DdlContextConstraint): string[] {
  return (constraint.columns ?? []).map(item => String(item).trim()).filter(Boolean)
}

export function effectivePrimaryKeyColumns(table: DdlContextTable): string[] {
  const byConstraint: string[] = []
  for (const constraint of table.constraints ?? []) {
    if (!isPrimaryKeyConstraint(constraint)) continue
    for (const column of rawConstraintColumns(constraint)) {
      if (!byConstraint.some(item => normalizeColumnName(item) === normalizeColumnName(column))) {
        byConstraint.push(column)
      }
    }
  }
  if (byConstraint.length > 0) return byConstraint
  return (table.columns ?? [])
    .filter(column => column.primaryKey === true)
    .map(column => column.name)
    .filter(Boolean)
}

export function uniqueKeySets(table: DdlContextTable): string[][] {
  const result: string[][] = []
  const add = (columns: string[]): void => {
    if (columns.length === 0) return
    const signature = columns.map(normalizeColumnName).sort().join(',')
    if (!result.some(key => key.map(normalizeColumnName).sort().join(',') === signature)) result.push(columns)
  }
  add(effectivePrimaryKeyColumns(table))
  for (const constraint of table.constraints ?? []) {
    if (isForeignKeyConstraint(constraint)) continue
    const type = String(constraint.type ?? '').trim()
    const name = String(constraint.name ?? '').trim()
    const uniqueByType = /unique/i.test(type)
    const uniqueByPrefix = !type && /^(?:uk|unique)(?:_|$)/i.test(name)
    if (!uniqueByType && !uniqueByPrefix) continue
    add(rawConstraintColumns(constraint))
  }
  return result
}

export function sameColumnSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const a = left.map(normalizeColumnName).sort()
  const b = right.map(normalizeColumnName).sort()
  return a.every((item, index) => item === b[index])
}

export function sameOrderedColumns(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  return left.every((item, index) => normalizeColumnName(item) === normalizeColumnName(right[index]))
}

export function duplicateNameKey(table: DdlContextTable): string {
  return normalizeName(table.tableName)
}

export function foreignKeyConstraintColumns(constraint: DdlContextConstraint): string[] {
  const columns = rawConstraintColumns(constraint)
  const refColumns = (constraint.refColumns ?? []).map(item => String(item).trim()).filter(Boolean)
  return refColumns.length > 0 ? refColumns : columns
}

export function mechanicalCardinalityForFk(
  child: DdlContextTable,
  fromColumns: string[]
): 'one_to_one' | 'many_to_one' {
  return uniqueKeySets(child).some(key => sameColumnSet(key, fromColumns)) ? 'one_to_one' : 'many_to_one'
}

export function mechanicalOptionalForFk(
  child: DdlContextTable,
  fromColumns: string[]
): boolean {
  const pk = new Set(effectivePrimaryKeyColumns(child).map(normalizeColumnName))
  const columns = new Map((child.columns ?? []).map(column => [normalizeColumnName(column.name), column]))
  return fromColumns.some(name => {
    const key = normalizeColumnName(name)
    if (pk.has(key)) return false
    return columns.get(key)?.nullable === true
  })
}

export interface DeclaredFkMatch {
  constraint: DdlContextConstraint
  constraintName: string
  constraintType: string
  columns: string[]
  refTable: string
  refTableName: string
  refColumns: string[]
}

export interface DeclaredFkAnalysis {
  direction: 'forward' | 'reverse'
  match: DeclaredFkMatch
  cardinality: 'one_to_one' | 'one_to_many' | 'many_to_one'
  /** 反向（外键在 to 表上）时由父到子，DDL 不保证必然存在子行，故不做 optional 机械强制。 */
  optional?: boolean
}

/**
 * 分析一条 declared_fk binding：
 * - forward：外键约束在 fromTable 上，引用 toTable（关系方向与外键方向一致）；
 * - reverse：外键约束在 toTable 上，引用 fromTable（关系方向为父→子，绑定列按关系方向书写）；
 * 两种方向都视为真实外键证据。
 */
export function analyzeDeclaredFkBinding(
  fromTable: DdlContextTable,
  toTable: DdlContextTable,
  binding: Pick<RelationBinding, 'fromColumns' | 'toColumns' | 'constraintName'>
): DeclaredFkAnalysis | null {
  const forward = findMatchingForeignKey(fromTable, toTable, binding)
  if (forward) {
    return {
      direction: 'forward',
      match: forward,
      cardinality: mechanicalCardinalityForFk(fromTable, binding.fromColumns),
      optional: mechanicalOptionalForFk(fromTable, binding.fromColumns)
    }
  }
  const reverse = findMatchingForeignKey(toTable, fromTable, {
    fromColumns: binding.toColumns,
    toColumns: binding.fromColumns,
    constraintName: binding.constraintName
  })
  if (reverse) {
    const fkCardinality = mechanicalCardinalityForFk(toTable, binding.toColumns)
    return {
      direction: 'reverse',
      match: reverse,
      cardinality: fkCardinality === 'one_to_one' ? 'one_to_one' : 'one_to_many'
    }
  }
  return null
}

export function findMatchingForeignKey(
  fromTable: DdlContextTable,
  toTable: DdlContextTable | null,
  binding: Pick<RelationBinding, 'fromColumns' | 'toColumns' | 'constraintName'>
): DeclaredFkMatch | null {
  const matches: DeclaredFkMatch[] = []
  for (const constraint of fromTable.constraints ?? []) {
    if (!isForeignKeyConstraint(constraint)) continue
    const columns = rawConstraintColumns(constraint)
    if (!sameOrderedColumns(columns, binding.fromColumns)) continue
    const refTable = String(constraint.refTable ?? '').trim()
    const refTableName = normalizeRefTableName(refTable)
    const refColumns = foreignKeyConstraintColumns(constraint)
    if (!sameOrderedColumns(refColumns, binding.toColumns)) continue
    if (toTable && normalizeName(toTable.tableName) !== refTableName) continue
    const constraintName = String(constraint.name ?? '').trim()
    if (binding.constraintName && normalizeName(binding.constraintName) !== normalizeName(constraintName)) continue
    matches.push({
      constraint,
      constraintName,
      constraintType: String(constraint.type ?? ''),
      columns,
      refTable,
      refTableName,
      refColumns
    })
  }
  if (matches.length === 0) return null
  if (binding.constraintName) {
    const exact = matches.find(item => normalizeName(item.constraintName) === normalizeName(binding.constraintName))
    return exact ?? null
  }
  return matches[0] ?? null
}

// ---------------------------------------------------------------------------
// Evidence 校验
// ---------------------------------------------------------------------------

export interface EvidenceScope {
  /** 该证据所属对象允许引用的表；省略表示不校验归属表（用于蓝图前校验内部场景）。 */
  allowedTables?: Set<string>
  /** 允许引用的列：tableAssetId → 规范化列名集合。若提供则带 column 的证据必须命中。 */
  allowedColumns?: Map<string, Set<string>>
  allowManual?: boolean
  /** 是否允许 data_profile 证据（仅数据画像阶段/最终模型校验允许；LLM 输出禁止）。 */
  allowDataProfile?: boolean
  /** 关系 declared_fk 证据要求约束为外键。 */
  requireForeignKeyConstraint?: boolean
}

function issue(
  code: string,
  message: string,
  path?: string,
  extra: Partial<OntologyIssue> = {}
): OntologyIssue {
  return { code, severity: 'error', message, ...(path ? { path } : {}), ...extra }
}

export function validateEvidenceList(
  evidence: Evidence[] | undefined | null,
  index: ContextIndex,
  scope: EvidenceScope,
  pathPrefix: string
): OntologyIssue[] {
  const issues: OntologyIssue[] = []
  if (!Array.isArray(evidence) || evidence.length === 0) {
    issues.push(issue('V2_EVIDENCE_INVALID', '缺少 evidence 证据', pathPrefix))
    return issues
  }
  evidence.forEach((item, i) => {
    const path = `${pathPrefix}/${i}`
    if (!item || typeof item !== 'object') {
      issues.push(issue('V2_EVIDENCE_INVALID', 'evidence 必须是对象', path))
      return
    }
    if (item.type === 'manual_confirmed' && !scope.allowManual) {
      issues.push(issue('E_MANUAL_EVIDENCE_FORBIDDEN', 'LLM 输出禁止使用 manual_confirmed 证据', path))
      return
    }
    const profile = item.type === 'data_profile' ? item.dataProfile : undefined
    const tableId = item.tableAssetId?.trim() || profile?.tableAssetId?.trim()
    const table = tableId ? index.tablesById.get(tableId) : undefined
    const columnName = item.column?.trim() || profile?.column?.trim()
    const columnEntry = tableId && columnName
      ? index.columnsByTableId.get(tableId)?.byName.get(normalizeColumnName(columnName))
      : undefined

    const checkTableOwnership = (): boolean => {
      if (!tableId) return false
      if (!table) {
        issues.push(issue('V2_EVIDENCE_INVALID', `证据表不存在：${tableId}`, `${path}/tableAssetId`, { tableAssetId: tableId }))
        return false
      }
      if (scope.allowedTables && !scope.allowedTables.has(tableId)) {
        issues.push(issue('V2_EVIDENCE_INVALID', `证据表不属于载体对象：${tableId}`, `${path}/tableAssetId`, { tableAssetId: tableId }))
        return false
      }
      return true
    }

    const checkColumnOwnership = (requireColumn: boolean): boolean => {
      if (!columnName) {
        if (requireColumn) issues.push(issue('V2_EVIDENCE_INVALID', `证据缺少 column：${item.type}`, `${path}/column`))
        return !requireColumn
      }
      if (!tableId) {
        issues.push(issue('V2_EVIDENCE_INVALID', `证据带 column 缺少 tableAssetId：${columnName}`, `${path}/column`))
        return false
      }
      if (!table) return false
      if (!columnEntry) {
        issues.push(issue('V2_EVIDENCE_INVALID', `证据列不存在：${table.tableName}.${columnName}`, `${path}/column`, { tableAssetId: tableId, column: columnName }))
        return false
      }
      if (scope.allowedColumns) {
        const allowed = scope.allowedColumns.get(tableId)
        if (!allowed || !allowed.has(normalizeColumnName(columnName))) {
          issues.push(issue('V2_EVIDENCE_INVALID', `证据列不属于载体对象：${table.tableName}.${columnName}`, `${path}/column`, { tableAssetId: tableId, column: columnName }))
          return false
        }
      }
      return true
    }

    const hasNonEmpty = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0

    switch (item.type) {
      case 'ddl_constraint': {
        if (!tableId || !hasNonEmpty(item.constraintName)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'ddl_constraint 需要 tableAssetId 与 constraintName', path))
          break
        }
        if (!checkTableOwnership()) break
        const constraint = (table?.constraints ?? []).find(c => normalizeName(c.name) === normalizeName(item.constraintName))
        if (!constraint) {
          issues.push(issue('V2_EVIDENCE_INVALID', `约束不存在：${item.constraintName}`, `${path}/constraintName`, { tableAssetId: tableId }))
          break
        }
        if (scope.requireForeignKeyConstraint && !isForeignKeyConstraint(constraint)) {
          issues.push(issue('V2_EVIDENCE_INVALID', `约束不是外键约束：${item.constraintName}`, `${path}/constraintName`, { tableAssetId: tableId }))
        }
        break
      }
      case 'ddl_comment': {
        if (!tableId || !hasNonEmpty(item.quote)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'ddl_comment 需要 tableAssetId 与 quote', path))
          break
        }
        if (!checkTableOwnership()) break
        if (columnName) {
          if (!checkColumnOwnership(true)) break
        }
        const quote = normalizeQuote(item.quote)
        if (quote.length < 2) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'ddl_comment.quote 不能为空或过短', `${path}/quote`, { tableAssetId: tableId }))
          break
        }
        const normalizedNeedle = quote.toLowerCase()
        const candidates: string[] = []
        if (columnName && columnEntry) {
          if (columnEntry.comment) candidates.push(columnEntry.comment)
        } else {
          if (table?.tableComment) candidates.push(table.tableComment)
          // 兼容未指定 column 但引用表内列注释的情况吗？规范要求列注释必须带 column；这里只校验表注释。
        }
        const matched = candidates.some(candidate => normalizeQuote(candidate).toLowerCase().includes(normalizedNeedle))
        if (!matched) {
          issues.push(issue('V2_EVIDENCE_INVALID', `ddl_comment.quote 不是对应注释原文子串：${(item.quote ?? '').slice(0, 40)}`, `${path}/quote`, { tableAssetId: tableId, ...(columnName ? { column: columnName } : {}) }))
        }
        break
      }
      case 'ddl_type': {
        if (!tableId || !columnName) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'ddl_type 需要 tableAssetId 与 column', path))
          break
        }
        if (!checkTableOwnership()) break
        checkColumnOwnership(true)
        break
      }
      case 'ddl_structure': {
        if (!tableId || !hasNonEmpty(item.note)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'ddl_structure 需要 tableAssetId 与 note', path))
          break
        }
        if (!checkTableOwnership()) break
        if (columnName) checkColumnOwnership(true)
        break
      }
      case 'naming': {
        if (!hasNonEmpty(item.quote) && !hasNonEmpty(item.note)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'naming 需要 quote 或 note', path))
          break
        }
        if (tableId) {
          if (!checkTableOwnership()) break
          if (columnName) checkColumnOwnership(true)
        }
        break
      }
      case 'join_key': {
        if (!tableId || !columnName || !hasNonEmpty(item.note)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'join_key 需要 tableAssetId、column 与 note', path))
          break
        }
        if (!checkTableOwnership()) break
        checkColumnOwnership(true)
        break
      }
      case 'dictionary_table': {
        if (!tableId || !hasNonEmpty(item.note)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'dictionary_table 需要 tableAssetId 与 note', path))
          break
        }
        checkTableOwnership()
        break
      }
      case 'business_inference': {
        if (!hasNonEmpty(item.note)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'business_inference 需要 note', path))
          break
        }
        if (tableId) {
          if (!checkTableOwnership()) break
          if (columnName) checkColumnOwnership(true)
        }
        break
      }
      case 'manual_confirmed': {
        if (!hasNonEmpty(item.note) || !hasNonEmpty(item.confirmedBy) || !hasNonEmpty(item.confirmedAt)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'manual_confirmed 需要 note/confirmedBy/confirmedAt', path))
        }
        break
      }
      case 'data_profile': {
        if (!scope.allowDataProfile) {
          issues.push(issue('E_DATA_PROFILE_FORBIDDEN', 'LLM 输出禁止使用 data_profile 证据', path))
          break
        }
        if (!profile || typeof profile !== 'object') {
          issues.push(issue('V2_EVIDENCE_INVALID', 'data_profile 需要 dataProfile 明细对象', path))
          break
        }
        if (!hasNonEmpty(profile.profileId) || !hasNonEmpty(profile.template)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'dataProfile 需要 profileId 与 template', path))
          break
        }
        const hasMetrics = Boolean(profile.metrics && typeof profile.metrics === 'object' && !Array.isArray(profile.metrics))
        if (!hasMetrics && !hasNonEmpty(item.note)) {
          issues.push(issue('V2_EVIDENCE_INVALID', 'data_profile 需要 metrics 或 note', path))
          break
        }
        if (tableId) {
          if (!checkTableOwnership()) break
          if (columnName) checkColumnOwnership(true)
        }
        break
      }
      default:
        issues.push(issue('V2_EVIDENCE_INVALID', `未知证据类型：${String((item as { type?: unknown }).type)}`, path))
    }
  })
  return issues
}

export function collectAllowedColumns(
  bindings: Array<{ tableAssetId?: string; tableId?: string; column?: string; columns?: string[]; entityCode?: string; attributeCode?: string }>
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const binding of bindings) {
    const tableId = binding.tableAssetId ?? binding.tableId
    if (!tableId) continue
    const columns = binding.columns ?? (binding.column ? [binding.column] : [])
    if (columns.length === 0) continue
    const set = map.get(tableId) ?? new Set<string>()
    for (const column of columns) set.add(normalizeColumnName(column))
    map.set(tableId, set)
  }
  return map
}
