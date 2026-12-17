/**
 * Phase 0 确定性事实抽取：把 DdlContext 转换为可查询的 FactBase。
 * 不调用 LLM，不编造证据，只保留结构化候选与原始注释。
 */
import type {
  CatalogEntry,
  ColumnFact,
  CommentFacts,
  DdlContext,
  DdlContextTable,
  FactBase,
  FamilyCluster,
  ForeignKeyFact,
  QualitySignal,
  RelationCandidate,
  RelationshipHint,
  TableFact
} from '../types'
import { FACT_SCHEMA_VERSION } from '../types'
import {
  buildContextIndex,
  effectivePrimaryKeyColumns,
  foreignKeyConstraintColumns,
  isForeignKeyConstraint,
  mechanicalCardinalityForFk,
  mechanicalOptionalForFk,
  rawConstraintColumns,
  sameColumnSet,
  uniqueKeySets
} from '../shared/context'
import {
  encodeComponent,
  normalizeColumnName,
  normalizeName,
  normalizeRefTableName,
  sortBy
} from '../shared/util'
import { parseCommentFacts, parseTableCommentFacts } from './comment-parser'

export function parseTableName(rawName: string | null | undefined): {
  layerCode: string | null
  domainCode: string | null
  entityDesc: string | null
  refreshCycle: string | null
} {
  const raw = String(rawName ?? '').trim()
  if (!raw) return { layerCode: null, domainCode: null, entityDesc: null, refreshCycle: null }
  const slash = raw.lastIndexOf('/')
  let name = slash >= 0 ? raw.slice(slash + 1) : raw
  const dot = name.lastIndexOf('.')
  if (dot >= 0) name = name.slice(dot + 1)
  const segments = name.trim().toLowerCase().split('_').filter(Boolean)
  const cycles = new Set(['d', 'h', 'w', 'm', 'y', 'r', 'f'])
  const layers = new Set(['ods', 'dwd', 'dws', 'ads', 'dim', 'dqc', 'tmp'])
  let count = segments.length
  let refreshCycle: string | null = null
  if (count >= 2 && cycles.has(segments[count - 1])) {
    refreshCycle = segments[count - 1]
    count -= 1
  }
  const layerCode = layers.has(segments[0]) ? segments[0] : null
  let domainCode: string | null = null
  let entityDesc: string | null = null
  if (count >= 3) {
    if (/^[a-z][a-z0-9]{1,31}$/.test(segments[1])) {
      domainCode = segments[1]
      entityDesc = segments.slice(2, count).join('_')
    } else {
      entityDesc = segments.slice(1, count).join('_')
    }
  } else if (count === 2) {
    entityDesc = segments[1]
  }
  return { layerCode, domainCode, entityDesc, refreshCycle }
}

function singularize(word: string): string {
  if (/(ss|us|is)$/.test(word)) return word
  if (/ies$/.test(word)) return `${word.slice(0, -3)}y`
  if (/ses$/.test(word)) return word.slice(0, -2)
  if (/s$/.test(word)) return word.slice(0, -1)
  return word
}

export function isTransientTable(tableName: string, tableComment?: string | null): boolean {
  const name = tableName.trim().toLowerCase()
  if (/^(tmp|stg)_/.test(name)) return true
  if (/_(bak|backup|copy|test)(_|$)/.test(name)) return true
  return /临时|备份|测试/.test(String(tableComment ?? ''))
}

export function isAggregateCandidateTable(tableName: string, tableComment?: string | null): boolean {
  if (isTransientTable(tableName, tableComment)) return false
  const name = tableName.trim().toLowerCase()
  if (/^(dws|ads)_/.test(name)) return true
  if (/_(agg|sum|stat)(_|$)/.test(name)) return true
  return /汇总|统计|日报|月报|聚合表/.test(String(tableComment ?? ''))
}

export function isReferenceCandidateTable(tableName: string, tableComment?: string | null): boolean {
  const name = tableName.trim().toLowerCase()
  const comment = String(tableComment ?? '')
  if (/(dict|lookup|translation|dictionary|code_table)/.test(name)) return true
  if (/(字典表|码表|翻译表|参考表)/.test(comment)) return true
  return /^(dim_)?(country|region|state|city|currency|category|status_type)$/.test(name)
}

export function tableFamilyKey(table: DdlContextTable, databaseName?: string): string {
  let raw = (table.tableName || table.tableAssetId.split('/').pop() || 'table').toLowerCase()
  raw = raw
    .replace(/^(ods|dwd|dws|ads|dim|dqc|tmp|stg|ext)_/, '')
    .replace(/_(translation|lookup|dict|dictionary|mapping)$/, '')
  const db = (table.databaseName || databaseName || '').split('.').pop()?.toLowerCase() ?? ''
  const dbPrefix = db.replace(/_(ods|dwd|dws|ads|dim|dqc|tmp)$/, '')
  if (dbPrefix.length >= 2 && raw.startsWith(`${dbPrefix}_`) && raw.slice(dbPrefix.length + 1).length >= 2) {
    raw = raw.slice(dbPrefix.length + 1)
  }
  raw = raw
    .replace(/_(di|df|hi|hf|full|inc|d|h|w|m|y|r|f)$/, '')
    .replace(/_(agg|sum|stat|daily|weekly|monthly|total)$/, '')
  const segments = raw.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').split('_').filter(Boolean)
  if (segments.length > 0) segments[segments.length - 1] = singularize(segments[segments.length - 1])
  return segments.join('_') || 'table'
}

function numericType(type: string): boolean {
  return /\b(int|integer|bigint|smallint|tinyint|decimal|numeric|double|float|real|number)\b/i.test(type)
}

function isAuditOrPartitionColumn(name: string): boolean {
  return /^(dt|pt|ds|etl_|dw_|create_|update_|modified_|load_)/i.test(name) || /(_etl_time|_load_time)$/i.test(name)
}

export function extractFactBase(context: DdlContext): FactBase {
  const index = buildContextIndex(context)
  const tables = sortBy(context.tables ?? [], table => table.tableAssetId)
  const tableFacts: TableFact[] = []
  const qualitySignals: QualitySignal[] = []
  const candidateMap = new Map<string, RelationCandidate>()
  const familyMap = new Map<string, DdlContextTable[]>()
  const columnFactsByTable = new Map<string, ColumnFact[]>()

  for (const table of tables) {
    const pk = effectivePrimaryKeyColumns(table)
    const uniqueKeys = uniqueKeySets(table)
    const transient = isTransientTable(table.tableName, table.tableComment)
    const aggregateCandidate = isAggregateCandidateTable(table.tableName, table.tableComment)
    const referenceCandidate = isReferenceCandidateTable(table.tableName, table.tableComment)
    const tableCommentParsed = parseTableCommentFacts(table.tableComment)
    const columns: ColumnFact[] = []
    for (const column of table.columns ?? []) {
      const commentFacts = parseCommentFacts(column.comment)
      columns.push({
        fieldAssetId: column.fieldAssetId,
        name: column.name,
        type: String(column.type ?? ''),
        comment: column.comment ?? null,
        nullable: column.nullable === true,
        primaryKey: column.primaryKey === true || pk.some(key => normalizeColumnName(key) === normalizeColumnName(column.name)),
        commentFacts
      })
    }
    columnFactsByTable.set(table.tableAssetId, columns)
    const commentCount = columns.filter(column => (column.comment ?? '').trim().length > 0).length
    const fkFacts: ForeignKeyFact[] = []
    for (const constraint of table.constraints ?? []) {
      if (!isForeignKeyConstraint(constraint)) continue
      const cols = rawConstraintColumns(constraint)
      const refTable = String(constraint.refTable ?? '').trim()
      const refTableName = normalizeRefTableName(refTable)
      const refCols = foreignKeyConstraintColumns(constraint)
      const target = index.tablesByName.get(refTableName)
      const targetCols = target ? index.columnsByTableId.get(target.tableAssetId) : undefined
      const toFieldAssetIds = refCols.map(col => targetCols?.byName.get(normalizeColumnName(col))?.fieldAssetId ?? '')
      fkFacts.push({
        constraintName: String(constraint.name ?? '').trim(),
        constraintType: String(constraint.type ?? ''),
        columns: cols,
        refTable,
        refTableName,
        refColumns: refCols,
        confidence: constraint.confidence ?? null,
        toTableAssetId: target?.tableAssetId ?? null,
        toFieldAssetIds
      })
      if (cols.length > 0 && refTableName) {
        const candidateId = `fk:${encodeComponent(table.tableAssetId)}:${encodeComponent(cols.map(normalizeColumnName).join(','))}->${encodeComponent(refTableName)}:${encodeComponent(refCols.map(normalizeColumnName).join(','))}:${encodeComponent(normalizeName(constraint.name ?? '') || '-')}`
        if (!candidateMap.has(candidateId)) {
          const fromFieldIds = cols.map(col => index.columnsByTableId.get(table.tableAssetId)?.byName.get(normalizeColumnName(col))?.fieldAssetId ?? '')
          const resolvable = Boolean(target) && toFieldAssetIds.every(Boolean) && fromFieldIds.every(Boolean)
          candidateMap.set(candidateId, {
            candidateId,
            kind: 'declared_fk',
            fromTableAssetId: table.tableAssetId,
            fromColumns: cols,
            fromFieldAssetIds: fromFieldIds,
            toTableAssetId: target?.tableAssetId ?? null,
            toRefTableName: refTableName,
            toColumns: refCols,
            toFieldAssetIds: toFieldAssetIds.filter(Boolean),
            constraintName: fkFacts[fkFacts.length - 1].constraintName || null,
            constraintConfidence: constraint.confidence ?? null,
            derivedCardinality: mechanicalCardinalityForFk(table, cols),
            derivedOptional: mechanicalOptionalForFk(table, cols),
            resolvableToTable: resolvable,
            evidenceSummary: `声明外键 ${table.tableName}.${cols.join(',')} -> ${refTableName}.${refCols.join(',')}`
          })
        }
      }
    }
    const familyKey = tableFamilyKey(table, context.databaseName)
    const family = familyMap.get(familyKey) ?? []
    family.push(table)
    familyMap.set(familyKey, family)
    tableFacts.push({
      tableAssetId: table.tableAssetId,
      tableName: table.tableName,
      tableComment: table.tableComment ?? null,
      tableKind: table.tableKind ?? null,
      businessDomains: [...(table.businessDomains ?? [])],
      columns,
      constraints: [...(table.constraints ?? [])],
      primaryKeyColumns: pk,
      uniqueKeys,
      foreignKeys: fkFacts,
      tableCommentFacts: tableCommentParsed.facts,
      familyKey,
      isTransient: transient,
      isAggregateCandidate: aggregateCandidate,
      isReferenceCandidate: referenceCandidate,
      rowGrainHint: tableCommentParsed.rowGrainHint,
      tableTypeHint: tableCommentParsed.tableTypeHint,
      columnCount: columns.length,
      commentCoverage: columns.length > 0 ? commentCount / columns.length : 0
    })
    if (!table.tableComment || !table.tableComment.trim()) {
      qualitySignals.push({ code: 'Q_NO_TABLE_COMMENT', tableAssetId: table.tableAssetId, message: `表 ${table.tableName} 缺少表注释` })
    }
    if (pk.length === 0) {
      qualitySignals.push({ code: 'Q_NO_PRIMARY_KEY', tableAssetId: table.tableAssetId, message: `表 ${table.tableName} 无有效主键` })
    }
    const uncommented = columns.filter(column => !(column.comment ?? '').trim()).length
    if (uncommented > 0) {
      qualitySignals.push({ code: 'Q_COLUMNS_NO_COMMENT', tableAssetId: table.tableAssetId, message: `表 ${table.tableName} 有 ${uncommented} 列缺少注释` })
    }
  }

  // 隐式关系提示（同名稳定标识列）：目标端有 PK/唯一键才成立
  const hints: RelationshipHint[] = []
  const columnOwners = new Map<string, Array<{ table: DdlContextTable; column: string }>>()
  for (const table of tables) {
    const seen = new Set<string>()
    for (const column of table.columns ?? []) {
      const key = normalizeColumnName(column.name)
      if (!key || seen.has(key)) continue
      if (!/(^|_)(id|code|key|no)$/.test(key)) continue
      if (['id', 'code', 'key', 'no', 'status', 'state', 'type', 'kind', 'number'].includes(key)) continue
      seen.add(key)
      const list = columnOwners.get(key) ?? []
      list.push({ table, column: column.name })
      columnOwners.set(key, list)
    }
  }
  const declaredPairs = new Set<string>()
  for (const candidate of candidateMap.values()) {
    if (candidate.toTableAssetId) {
      declaredPairs.add(`${candidate.fromTableAssetId}:${candidate.fromColumns.map(normalizeColumnName).join(',')}->${candidate.toTableAssetId}:${candidate.toColumns.map(normalizeColumnName).join(',')}`)
    }
  }
  for (const [columnKey, owners] of [...columnOwners.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (owners.length < 2 || owners.length > 12) continue
    for (let i = 0; i < owners.length; i += 1) {
      for (let j = i + 1; j < owners.length; j += 1) {
        const left = owners[i]
        const right = owners[j]
        if (left.table.tableAssetId === right.table.tableAssetId) continue
        const leftUnique = uniqueKeySets(left.table).some(key => key.length === 1 && normalizeColumnName(key[0]) === columnKey)
        const rightUnique = uniqueKeySets(right.table).some(key => key.length === 1 && normalizeColumnName(key[0]) === columnKey)
        if (!leftUnique && !rightUnique) continue
        let child = left.table
        let parent = right.table
        if (rightUnique && !leftUnique) {
          child = left.table
          parent = right.table
        } else if (leftUnique && !rightUnique) {
          child = right.table
          parent = left.table
        } else if (normalizeName(left.table.tableName) <= normalizeName(right.table.tableName)) {
          child = left.table
          parent = right.table
        } else {
          child = right.table
          parent = left.table
        }
        const childCol = child.columns.find(col => normalizeColumnName(col.name) === columnKey)?.name ?? left.column
        const parentCol = parent.columns.find(col => normalizeColumnName(col.name) === columnKey)?.name ?? left.column
        const pairKey = `${child.tableAssetId}:${columnKey}->${parent.tableAssetId}:${columnKey}`
        if (declaredPairs.has(pairKey)) continue
        const childFact = tableFacts.find(item => item.tableAssetId === child.tableAssetId)
        const parentFact = tableFacts.find(item => item.tableAssetId === parent.tableAssetId)
        if (!childFact || !parentFact) continue
        hints.push({
          hintId: `jk:${encodeComponent(child.tableAssetId)}:${encodeComponent(columnKey)}->${encodeComponent(parent.tableAssetId)}:${encodeComponent(columnKey)}`,
          kind: 'join_key',
          fromTableAssetId: child.tableAssetId,
          fromColumns: [childCol],
          toTableAssetId: parent.tableAssetId,
          toColumns: [parentCol],
          reason: `两表共有稳定列 ${columnKey}，且 ${parent.tableName} 该列为单列主键/唯一键；未发现声明外键，需确认业务引用`,
          derivedCardinality: leftUnique && rightUnique ? 'one_to_one' : 'many_to_one',
          derivedOptional: childFact.columns.find(col => normalizeColumnName(col.name) === columnKey)?.nullable === true && !childFact.primaryKeyColumns.some(key => normalizeColumnName(key) === columnKey)
        })
      }
    }
  }
  // 语义后缀业务关联提示（如 zip_code_prefix 关联地理参考表）：无声明外键但具业务可解释性
  const suffixPattern = /(?:^|_)(zip_code_prefix|postal_code_prefix|postal_code|region_code|country_code|city_code)$/i
  const suffixOwners = new Map<string, Array<{ table: DdlContextTable; column: string }>>()
  for (const table of tables) {
    const seen = new Set<string>()
    for (const column of table.columns ?? []) {
      const key = normalizeColumnName(column.name)
      const match = suffixPattern.exec(key)
      if (!match || seen.has(match[1])) continue
      seen.add(match[1])
      const list = suffixOwners.get(match[1]) ?? []
      list.push({ table, column: column.name })
      suffixOwners.set(match[1], list)
    }
  }
  const existingHintPairs = new Set(hints.map(item =>
    `${item.fromTableAssetId}:${item.fromColumns.map(normalizeColumnName).join(',')}->${item.toTableAssetId}:${item.toColumns.map(normalizeColumnName).join(',')}`
  ))
  const addSuffixHint = (
    child: { table: DdlContextTable; column: string },
    parent: { table: DdlContextTable; column: string },
    suffix: string
  ): void => {
    if (child.table.tableAssetId === parent.table.tableAssetId) return
    const childColNorm = normalizeColumnName(child.column)
    const parentColNorm = normalizeColumnName(parent.column)
    const pairKey = `${child.table.tableAssetId}:${childColNorm}->${parent.table.tableAssetId}:${parentColNorm}`
    if (existingHintPairs.has(pairKey)) return
    const declaredKey = `${child.table.tableAssetId}:${childColNorm}->${parent.table.tableAssetId}:${parentColNorm}`
    if (declaredPairs.has(declaredKey)) return
    const childUnique = uniqueKeySets(child.table).some(key => key.length === 1 && normalizeColumnName(key[0]) === childColNorm)
    const parentUnique = uniqueKeySets(parent.table).some(key => key.length === 1 && normalizeColumnName(key[0]) === parentColNorm)
    const kind: RelationshipHint['kind'] = parentUnique ? 'join_key' : 'comment_inferred'
    const cardinality: RelationshipHint['derivedCardinality'] = parentUnique
      ? (childUnique ? 'one_to_one' : 'many_to_one')
      : 'many_to_many'
    existingHintPairs.add(pairKey)
    hints.push({
      hintId: `suffix:${encodeComponent(child.table.tableAssetId)}:${encodeComponent(childColNorm)}->${encodeComponent(parent.table.tableAssetId)}:${encodeComponent(parentColNorm)}`,
      kind,
      fromTableAssetId: child.table.tableAssetId,
      fromColumns: [child.column],
      toTableAssetId: parent.table.tableAssetId,
      toColumns: [parent.column],
      reason: `两表共有语义后缀列 ${suffix}（${child.table.tableName}.${child.column} / ${parent.table.tableName}.${parent.column}），${parentUnique ? '目标端唯一键' : '目标端非唯一，需按业务去重/聚合'}；非声明外键的业务关联`,
      derivedCardinality: cardinality,
      derivedOptional: true
    })
  }
  const isReferenceLikeTable = (table: DdlContextTable): boolean => {
    const label = `${table.tableName} ${table.tableComment ?? ''}`.toLowerCase()
    return /geo|location|region|city|country|dict|lookup|reference|translation|地理|坐标|邮编|地区|城市|码表|字典|参考/.test(label)
  }
  for (const [suffix, owners] of [...suffixOwners.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (owners.length < 2) continue
    const parent = owners.find(owner => isReferenceLikeTable(owner.table))
    if (parent) {
      for (const owner of owners) {
        if (owner.table.tableAssetId !== parent.table.tableAssetId) addSuffixHint(owner, parent, suffix)
      }
      continue
    }
    for (let i = 0; i < owners.length; i += 1) {
      for (let j = i + 1; j < owners.length; j += 1) {
        const left = owners[i]
        const right = owners[j]
        const leftUnique = uniqueKeySets(left.table).some(key => key.length === 1 && normalizeColumnName(key[0]) === normalizeColumnName(left.column))
        const rightUnique = uniqueKeySets(right.table).some(key => key.length === 1 && normalizeColumnName(key[0]) === normalizeColumnName(right.column))
        if (rightUnique && !leftUnique) addSuffixHint(left, right, suffix)
        else if (leftUnique && !rightUnique) addSuffixHint(right, left, suffix)
        else if (normalizeName(left.table.tableName) <= normalizeName(right.table.tableName)) addSuffixHint(left, right, suffix)
        else addSuffixHint(right, left, suffix)
      }
    }
  }
  hints.sort((a, b) => a.hintId.localeCompare(b.hintId))

  const familyClusters: FamilyCluster[] = [...familyMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([familyKey, members]) => ({
      familyKey,
      tableAssetIds: sortBy(members, table => table.tableAssetId).map(table => table.tableAssetId),
      memberRoles: sortBy(members, table => table.tableAssetId).map(table => ({
        tableAssetId: table.tableAssetId,
        roleCandidate: isTransientTable(table.tableName, table.tableComment)
          ? 'ignored'
          : isAggregateCandidateTable(table.tableName, table.tableComment)
            ? 'aggregate'
            : 'carrier'
      }))
    }))

  const catalog: CatalogEntry[] = tableFacts.map(fact => {
    const table = index.tablesById.get(fact.tableAssetId)!
    const identityHints: CatalogEntry['identityHints'] = []
    const measureCandidates: CatalogEntry['measureCandidates'] = []
    const timeColumns: string[] = []
    for (const column of fact.columns) {
      if (column.commentFacts?.identityHints?.length) {
        identityHints.push({ column: column.name, note: column.commentFacts.identityHints.join('；') })
      }
      const isIdLike = /(^|_)(id|code|key|no)$/i.test(column.name) || /^(status|state|type|kind|flag)$/i.test(column.name)
      if (numericType(column.type) && !isIdLike && !isAuditOrPartitionColumn(column.name)) {
        measureCandidates.push({
          column: column.name,
          ...(column.commentFacts?.unit ? { unit: column.commentFacts.unit } : {}),
          ...(column.commentFacts?.definition ? { definition: column.commentFacts.definition.slice(0, 80) } : {})
        })
      }
      if (/(time|date|timestamp)/i.test(column.type) || /(_at|_date|_time)$/i.test(column.name)) {
        timeColumns.push(column.name)
      }
    }
    const roleCandidate = fact.isTransient
      ? 'ignored'
      : fact.isAggregateCandidate
        ? 'aggregate'
        : 'carrier'
    return {
      tableAssetId: fact.tableAssetId,
      tableName: fact.tableName,
      tableComment: fact.tableComment,
      tableTypeHint: fact.tableTypeHint,
      rowGrainHint: fact.rowGrainHint,
      businessDomains: fact.businessDomains,
      familyKey: fact.familyKey,
      roleCandidate,
      columnCount: fact.columnCount,
      primaryKeyColumns: fact.primaryKeyColumns,
      foreignKeySummary: fact.foreignKeys.map(fk => `${fk.columns.join(',')} -> ${fk.refTableName}.${fk.refColumns.join(',')}`),
      identityHints,
      measureCandidates: measureCandidates.slice(0, 10),
      timeColumns
    }
  })

  return {
    schemaVersion: FACT_SCHEMA_VERSION,
    ...(context.digest ? { digest: context.digest } : {}),
    ...(context.databaseName ? { databaseName: context.databaseName } : {}),
    selectedTableIds: index.selectedTableIds,
    tables: tableFacts,
    relationCandidates: sortBy([...candidateMap.values()], item => item.candidateId),
    relationshipHints: hints.slice(0, 200),
    familyClusters,
    existingDomains: [...(context.existingDomains ?? [])].sort((a, b) => a.domainCode.localeCompare(b.domainCode)),
    qualitySignals: sortBy(qualitySignals, item => `${item.code}:${item.tableAssetId ?? ''}:${item.column ?? ''}`),
    catalog
  }
}

export function factsTableMap(facts: FactBase): Map<string, TableFact> {
  return new Map(facts.tables.map(table => [table.tableAssetId, table]))
}

export { sameColumnSet }
