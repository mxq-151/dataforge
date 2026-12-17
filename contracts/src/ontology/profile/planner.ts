/**
 * 数据画像查询规划（纯 TypeScript、只读聚合 SQL）。
 *
 * 依据模型开放问题的 target 与意图，生成针对表/列/键/派生时长/关系关联的
 * 统计型查询（只返回统计指标，不返回原始明细行），用于优先用真实数据回答事实型问题。
 */
import type {
  Attribute,
  BusinessModel,
  DataProfileQuery,
  DdlContext,
  DdlContextTable,
  Entity,
  FactBase,
  OpenQuestion,
  Relation
} from '../types'
import type { ContextIndex } from '../shared/context'
import {
  buildContextIndex,
  effectivePrimaryKeyColumns,
  uniqueKeySets
} from '../shared/context'
import { normalizeColumnName } from '../shared/util'

export interface DataProfileDialect {
  engineType?: string
  quoteChar?: '`' | '"'
  supportsDateDiff?: boolean
}

export interface PlanDataProfileOptions {
  model: BusinessModel
  context: DdlContext
  facts?: FactBase
  maxQueries?: number
  dialect?: DataProfileDialect
}

export interface DataProfilePlan {
  queries: DataProfileQuery[]
  skipped: Array<{ questionId: string; reason: string }>
}

type ColumnRef = {
  tableId: string
  table: DdlContextTable
  column: string
  type: string
}

type TargetSpec =
  | { kind: 'attribute'; entityCode: string; attributeCode: string }
  | { kind: 'entity'; entityCode: string }
  | { kind: 'relation'; relationCode: string }
  | { kind: 'relation_candidate'; candidateId: string }
  | { kind: 'column'; tableAssetId: string; column: string }
  | { kind: 'table'; tableAssetId: string }

type QuestionIntent = 'unit' | 'aggregation' | 'duplicate' | 'duration' | 'value_domain' | 'relation' | 'other'

const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/
const AUDIT_COLUMN = /^(dt|pt|ds|etl_|dw_|create_|update_|modified_|load_)/i

function safeIdentifier(name: string | undefined | null): string | null {
  const value = String(name ?? '').trim()
  if (!value || !SAFE_IDENTIFIER.test(value)) return null
  return value
}

function resolveDialect(dialect?: DataProfileDialect): { quote: '`' | '"'; supportsDateDiff: boolean } {
  const engine = String(dialect?.engineType ?? '').trim().toLowerCase()
  const doubleQuoteEngines = ['postgresql', 'postgres', 'oracle', 'db2', 'presto', 'trino', 'opengauss', 'kingbase', 'gaussdb', 'dm']
  const quote = dialect?.quoteChar ?? (doubleQuoteEngines.some(item => engine.includes(item)) ? '"' : '`')
  const supportsDateDiff = dialect?.supportsDateDiff ?? (
    !engine || ['hive', 'kyuubi', 'spark', 'mysql', 'doris', 'starrocks', 'tidb', 'oceanbase'].some(item => engine.includes(item))
  )
  return { quote, supportsDateDiff }
}

function quoteIdent(name: string, quote: '`' | '"'): string {
  return `${quote}${name}${quote}`
}

function tableRef(table: DdlContextTable, context: DdlContext, quote: '`' | '"'): string | null {
  const tableName = safeIdentifier(table.tableName)
  if (!tableName) return null
  const dbName = String(table.databaseName || context.databaseName || '').trim()
  if (dbName) {
    const safeDb = safeIdentifier(dbName)
    if (!safeDb) return null
    return `${quoteIdent(safeDb, quote)}.${quoteIdent(tableName, quote)}`
  }
  return quoteIdent(tableName, quote)
}

function isNumericType(type: string | undefined | null): boolean {
  return /int|integer|bigint|smallint|tinyint|decimal|numeric|double|float|real|number/i.test(String(type ?? ''))
}

function isTimeType(type: string | undefined | null): boolean {
  return /date|timestamp|time/i.test(String(type ?? ''))
}

export function classifyQuestionIntent(question: OpenQuestion): QuestionIntent {
  const text = `${question.question} ${question.category}`
  if (question.category === 'value_domain') return 'value_domain'
  if (/取整|节假日|自然日|时长|空值|负值|round/i.test(text)) return 'duration'
  if (question.category === 'grain' || question.category === 'identity') return 'duplicate'
  if (/聚合|汇总|相加|可加|求和|均分|好评率|口径|是否按|去重|\bavg\b|\bsum\b|\bcount\b/i.test(text)) return 'aggregation'
  if (/单位|量纲|\bunit\b/i.test(text)) return 'unit'
  if (/重复|唯一|粒度|主键|duplicate|grain/i.test(text)) return 'duplicate'
  if (question.category === 'relation' || /关联|关系|匹配|覆盖|\bjoin\b/i.test(text)) return 'relation'
  return 'other'
}

function questionText(question: OpenQuestion): string {
  return String(question.question ?? '').toLowerCase()
}

function matchesToken(text: string, token: string): boolean {
  const needle = token.trim().toLowerCase()
  if (needle.length < 3) return false
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`).test(text)
}

function inferTargetsFromText(
  question: OpenQuestion,
  model: BusinessModel,
  context: DdlContext,
  index: ContextIndex
): TargetSpec[] {
  const text = questionText(question)
  if (!text) return []
  let bestAttr: { target: TargetSpec; length: number } | null = null
  for (const entity of model.entities ?? []) {
    for (const attribute of entity.attributes ?? []) {
      const tokens = [attribute.code, attribute.name].filter(Boolean) as string[]
      for (const token of tokens) {
        // 英文 code 要求词边界；中文名称长度≥3 才做子串匹配，避免“客户/订单/评分”等泛词误命中
        const hit = matchesToken(text, token) || (token.length >= 3 && text.includes(token.toLowerCase()))
        if (!hit) continue
        const length = token.length
        if (!bestAttr || length > bestAttr.length) {
          bestAttr = { target: { kind: 'attribute', entityCode: entity.code, attributeCode: attribute.code }, length }
        }
      }
    }
  }
  if (bestAttr) return [bestAttr.target]
  let bestEntity: { target: TargetSpec; length: number } | null = null
  for (const entity of model.entities ?? []) {
    const tokens = [entity.code, entity.name].filter(Boolean) as string[]
    for (const token of tokens) {
      const hit = matchesToken(text, token) || (token.length >= 3 && text.includes(token.toLowerCase()))
      if (!hit) continue
      const length = token.length
      if (!bestEntity || length > bestEntity.length) {
        bestEntity = { target: { kind: 'entity', entityCode: entity.code }, length }
      }
    }
  }
  if (bestEntity) return [bestEntity.target]
  const columnHits: TargetSpec[] = []
  for (const table of context.tables ?? []) {
    for (const column of table.columns ?? []) {
      if (!matchesToken(text, column.name)) continue
      columnHits.push({ kind: 'column', tableAssetId: table.tableAssetId, column: column.name })
    }
  }
  if (columnHits.length === 1) return columnHits
  // 表名兜底（如问题直接提到 olist_geolocation）：取去掉首段业务前缀后的表名主体做匹配
  let bestTable: { tableId: string; length: number } | null = null
  for (const table of context.tables ?? []) {
    const tableName = String(table.tableName ?? '').trim().toLowerCase()
    if (!tableName) continue
    const suffix = tableName.includes('_') ? tableName.slice(tableName.indexOf('_') + 1) : tableName
    const candidates = [tableName, suffix].filter(item => item.length >= 4)
    for (const candidate of candidates) {
      if (!text.includes(candidate)) continue
      if (!bestTable || candidate.length > bestTable.length) {
        bestTable = { tableId: table.tableAssetId, length: candidate.length }
      }
    }
  }
  if (bestTable) return [{ kind: 'table', tableAssetId: bestTable.tableId }]
  // 业务中文描述兜底：如问题提到“邮编/地理参考/坐标”，命中带邮编列的地理参考表
  if (/邮编|zip|postal/i.test(text)) {
    let bestGeo: { tableId: string; score: number } | null = null
    for (const table of context.tables ?? []) {
      const columns = (table.columns ?? []).map(column => normalizeColumnName(column.name))
      if (!columns.some(name => /zip|postal/.test(name))) continue
      const label = `${table.tableName ?? ''} ${table.tableComment ?? ''}`.toLowerCase()
      let score = 2
      if (/geo|location|地理|坐标|参考/.test(label)) score += 4
      if (/坐标|经纬|地理|参考/.test(text)) score += 2
      if (!bestGeo || score > bestGeo.score) bestGeo = { tableId: table.tableAssetId, score }
    }
    if (bestGeo && bestGeo.score >= 4) return [{ kind: 'table', tableAssetId: bestGeo.tableId }]
  }
  void index
  return []
}

function resolveTargets(
  question: OpenQuestion,
  model: BusinessModel,
  context: DdlContext,
  index: ContextIndex
): TargetSpec[] {
  const target = question.target
  if (target) {
    if (target.kind === 'attribute' && target.entityCode && target.attributeCode) {
      return [{ kind: 'attribute', entityCode: target.entityCode, attributeCode: target.attributeCode }]
    }
    if (target.kind === 'entity' && target.entityCode) return [{ kind: 'entity', entityCode: target.entityCode }]
    if (target.kind === 'relation' && target.relationCode) return [{ kind: 'relation', relationCode: target.relationCode }]
    if (target.kind === 'relation_candidate' && target.candidateId) {
      return [{ kind: 'relation_candidate', candidateId: target.candidateId }]
    }
    if (target.kind === 'column' && target.tableAssetId && target.column) {
      return [{ kind: 'column', tableAssetId: target.tableAssetId, column: target.column }]
    }
    if (target.kind === 'table' && target.tableAssetId) return [{ kind: 'table', tableAssetId: target.tableAssetId }]
  }
  return inferTargetsFromText(question, model, context, index)
}

function mappedTablesOfEntity(model: BusinessModel, entityCode: string): string[] {
  const ids: string[] = []
  for (const mapping of model.tableMappings ?? []) {
    if (mapping.role === 'ignored') continue
    if (!mapping.entityCodes?.includes(entityCode)) continue
    if (!ids.includes(mapping.tableAssetId)) ids.push(mapping.tableAssetId)
  }
  return ids
}

function attributeBindings(
  model: BusinessModel,
  entityCode: string,
  attributeCode: string,
  index: ContextIndex
): ColumnRef[] {
  const refs: ColumnRef[] = []
  const seen = new Set<string>()
  for (const mapping of model.tableMappings ?? []) {
    if (mapping.role === 'ignored') continue
    for (const binding of mapping.columnBindings ?? []) {
      if (binding.entityCode !== entityCode || binding.attributeCode !== attributeCode) continue
      const table = index.tablesById.get(mapping.tableAssetId)
      if (!table) continue
      const column = index.columnsByTableId.get(mapping.tableAssetId)?.byName.get(normalizeColumnName(binding.column))
      const key = `${mapping.tableAssetId}:${normalizeColumnName(binding.column)}`
      if (seen.has(key)) continue
      seen.add(key)
      refs.push({
        tableId: mapping.tableAssetId,
        table,
        column: column?.name ?? binding.column,
        type: String(column?.type ?? '')
      })
    }
  }
  return refs
}

function columnRef(index: ContextIndex, tableId: string, columnName: string): ColumnRef | null {
  const table = index.tablesById.get(tableId)
  if (!table) return null
  const column = index.columnsByTableId.get(tableId)?.byName.get(normalizeColumnName(columnName))
  if (!column) return null
  return { tableId, table, column: column.name, type: String(column.type ?? '') }
}

function pushKeySet(list: ColumnRef[][], refs: ColumnRef[]): void {
  if (refs.length === 0) return
  const signature = refs.map(item => `${item.tableId}:${normalizeColumnName(item.column)}`).sort().join('|')
  const exists = list.some(set => set.map(item => `${item.tableId}:${normalizeColumnName(item.column)}`).sort().join('|') === signature)
  if (!exists) list.push(refs)
}

function heuristicKeyColumn(table: DdlContextTable): string | null {
  const candidates = (table.columns ?? []).filter(column => !AUDIT_COLUMN.test(column.name))
  const ranked = candidates
    .map(column => {
      const name = normalizeColumnName(column.name)
      let score = 0
      if (/zip|postal/.test(name)) score = 4
      else if (/(^|_)(id|key)$/.test(name)) score = 3
      else if (/(^|_)code$/.test(name)) score = 2
      else if (/(^|_)no$/.test(name)) score = 1
      return { column, score }
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
  return ranked[0]?.column.name ?? null
}

function findEntityKeySets(model: BusinessModel, entity: Entity, index: ContextIndex): ColumnRef[][] {
  const sets: ColumnRef[][] = []
  for (const attrCode of entity.identityAttributes ?? []) {
    pushKeySet(sets, attributeBindings(model, entity.code, attrCode, index))
  }
  for (const attribute of entity.attributes ?? []) {
    if (attribute.role !== 'key') continue
    pushKeySet(sets, attributeBindings(model, entity.code, attribute.code, index))
  }
  const tableIds = mappedTablesOfEntity(model, entity.code)
  for (const tableId of tableIds) {
    const table = index.tablesById.get(tableId)
    if (!table) continue
    const pk = effectivePrimaryKeyColumns(table)
    if (pk.length > 0) {
      const refs = pk.map(name => columnRef(index, tableId, name)).filter(Boolean) as ColumnRef[]
      pushKeySet(sets, refs)
    }
  }
  if (sets.length === 0) {
    for (const tableId of tableIds) {
      const table = index.tablesById.get(tableId)
      if (!table) continue
      const heuristic = heuristicKeyColumn(table)
      if (heuristic) {
        const ref = columnRef(index, tableId, heuristic)
        if (ref) pushKeySet(sets, [ref])
      }
      if (sets.length >= 2) break
    }
  }
  return sets.slice(0, 2)
}

function findTableKeySets(table: DdlContextTable, index: ContextIndex): ColumnRef[][] {
  const sets: ColumnRef[][] = []
  for (const key of uniqueKeySets(table)) {
    const refs = key.map(name => columnRef(index, table.tableAssetId, name)).filter(Boolean) as ColumnRef[]
    pushKeySet(sets, refs)
  }
  if (sets.length === 0) {
    const heuristic = heuristicKeyColumn(table)
    if (heuristic) {
      const ref = columnRef(index, table.tableAssetId, heuristic)
      if (ref) pushKeySet(sets, [ref])
    }
  }
  return sets.slice(0, 2)
}

function findDedupColumns(model: BusinessModel, entityCode: string, index: ContextIndex): ColumnRef[] {
  for (const tableId of mappedTablesOfEntity(model, entityCode)) {
    const table = index.tablesById.get(tableId)
    if (!table) continue
    for (const column of table.columns ?? []) {
      const name = normalizeColumnName(column.name)
      if (/(^|_)(order_id|order_no|order_number)$/.test(name)) {
        const ref = columnRef(index, tableId, column.name)
        if (ref) return [ref]
      }
    }
  }
  return []
}

function derivedSourceColumns(
  attribute: Attribute,
  entity: Entity,
  model: BusinessModel,
  index: ContextIndex
): ColumnRef[] {
  const text = [attribute.definition, attribute.name, ...(attribute.caveats ?? [])].filter(Boolean).join(' ').toLowerCase()
  if (!text) return []
  const tableIds = mappedTablesOfEntity(model, entity.code)
  let best: { tableId: string; refs: Array<ColumnRef & { position: number }> } | null = null
  for (const tableId of tableIds) {
    const table = index.tablesById.get(tableId)
    if (!table) continue
    const refs: Array<ColumnRef & { position: number }> = []
    for (const column of table.columns ?? []) {
      const name = column.name.toLowerCase()
      if (name.length < 3) continue
      const position = text.indexOf(name)
      if (position < 0) continue
      refs.push({
        tableId,
        table,
        column: column.name,
        type: String(column.type ?? ''),
        position
      })
    }
    refs.sort((a, b) => a.position - b.position)
    if (refs.length >= 2 && (!best || refs.length > best.refs.length)) best = { tableId, refs }
  }
  if (!best) return []
  return best.refs.map(({ position: _position, ...ref }) => ref)
}

interface SqlBuilders {
  quote: '`' | '"'
  context: DdlContext
}

function buildNumericProfileSql(ref: ColumnRef, builder: SqlBuilders): string | null {
  const table = tableRef(ref.table, builder.context, builder.quote)
  const col = safeIdentifier(ref.column)
  if (!table || !col) return null
  const c = quoteIdent(col, builder.quote)
  return [
    `SELECT COUNT(*) AS row_count,`,
    `COUNT(${c}) AS non_null_count,`,
    `COUNT(DISTINCT ${c}) AS distinct_count,`,
    `MIN(${c}) AS min_value,`,
    `MAX(${c}) AS max_value,`,
    `AVG(${c} * 1.0) AS avg_value,`,
    `COALESCE(SUM(CASE WHEN ${c} < 0 THEN 1 ELSE 0 END), 0) AS negative_count,`,
    `COALESCE(SUM(CASE WHEN ${c} = 0 THEN 1 ELSE 0 END), 0) AS zero_count`,
    `FROM ${table}`
  ].join(' ')
}

function buildValueProfileSql(ref: ColumnRef, builder: SqlBuilders): string | null {
  const table = tableRef(ref.table, builder.context, builder.quote)
  const col = safeIdentifier(ref.column)
  if (!table || !col) return null
  const c = quoteIdent(col, builder.quote)
  return [
    `SELECT COUNT(*) AS row_count,`,
    `COUNT(${c}) AS non_null_count,`,
    `COUNT(DISTINCT ${c}) AS distinct_count,`,
    `MIN(${c}) AS min_value,`,
    `MAX(${c}) AS max_value`,
    `FROM ${table}`
  ].join(' ')
}

function buildKeyProfileSql(refs: ColumnRef[], builder: SqlBuilders): string | null {
  if (refs.length === 0) return null
  const tableId = refs[0].tableId
  if (refs.some(ref => ref.tableId !== tableId)) return null
  const table = tableRef(refs[0].table, builder.context, builder.quote)
  if (!table) return null
  const cols: string[] = []
  for (const ref of refs) {
    const col = safeIdentifier(ref.column)
    if (!col) return null
    cols.push(quoteIdent(col, builder.quote))
  }
  const groupCols = cols.join(', ')
  return [
    `SELECT COALESCE(SUM(cnt), 0) AS row_count,`,
    `COUNT(*) AS distinct_key_count,`,
    `COALESCE(SUM(CASE WHEN cnt > 1 THEN 1 ELSE 0 END), 0) AS duplicate_group_count,`,
    `COALESCE(SUM(CASE WHEN cnt > 1 THEN cnt - 1 ELSE 0 END), 0) AS duplicate_row_count,`,
    `COALESCE(MAX(cnt), 0) AS max_duplicate_count`,
    `FROM (SELECT ${groupCols}, COUNT(*) AS cnt FROM ${table} GROUP BY ${groupCols}) g`
  ].join(' ')
}

function buildGeoProfileSql(refs: ColumnRef[], builder: SqlBuilders): string | null {
  if (refs.length === 0) return null
  const tableId = refs[0].tableId
  if (refs.some(ref => ref.tableId !== tableId)) return null
  const table = tableRef(refs[0].table, builder.context, builder.quote)
  if (!table) return null
  const zipRef = refs.find(ref => /zip|postal/i.test(ref.column))
  const latRef = refs.find(ref => /lat/i.test(ref.column))
  const lngRef = refs.find(ref => /(lng|lon)/i.test(ref.column))
  if (!zipRef) return null
  const zipCol = safeIdentifier(zipRef.column)
  if (!zipCol) return null
  const metrics: string[] = [
    `COUNT(*) AS row_count`,
    `COUNT(DISTINCT ${quoteIdent(zipCol, builder.quote)}) AS distinct_key_count`
  ]
  for (const [kind, ref] of [['lat', latRef], ['lng', lngRef]] as const) {
    if (!ref) continue
    const col = safeIdentifier(ref.column)
    if (!col) continue
    const quoted = quoteIdent(col, builder.quote)
    metrics.push(`MIN(${quoted}) AS ${kind}_min`)
    metrics.push(`MAX(${quoted}) AS ${kind}_max`)
    metrics.push(`AVG(${quoted} * 1.0) AS ${kind}_avg`)
  }
  return `SELECT ${metrics.join(', ')} FROM ${table}`
}

function buildDurationSql(
  start: ColumnRef,
  end: ColumnRef,
  hours: boolean,
  builder: SqlBuilders
): string | null {
  if (start.tableId !== end.tableId) return null
  const table = tableRef(start.table, builder.context, builder.quote)
  const startCol = safeIdentifier(start.column)
  const endCol = safeIdentifier(end.column)
  if (!table || !startCol || !endCol) return null
  const s = quoteIdent(startCol, builder.quote)
  const e = quoteIdent(endCol, builder.quote)
  const both = `${s} IS NOT NULL AND ${e} IS NOT NULL`
  const expression = hours
    ? `(UNIX_TIMESTAMP(${e}) - UNIX_TIMESTAMP(${s})) / 3600.0`
    : `DATEDIFF(${e}, ${s})`
  const suffix = hours ? 'hours' : 'days'
  return [
    `SELECT COUNT(*) AS row_count,`,
    `COALESCE(SUM(CASE WHEN ${s} IS NULL OR ${e} IS NULL THEN 1 ELSE 0 END), 0) AS incomplete_pair_count,`,
    `COALESCE(SUM(CASE WHEN ${both} AND ${expression} < 0 THEN 1 ELSE 0 END), 0) AS negative_${suffix}_count,`,
    `MIN(CASE WHEN ${both} THEN ${expression} END) AS min_${suffix},`,
    `MAX(CASE WHEN ${both} THEN ${expression} END) AS max_${suffix},`,
    `AVG(CASE WHEN ${both} THEN ${expression} * 1.0 END) AS avg_${suffix}`,
    `FROM ${table}`
  ].join(' ')
}

function buildRelationProfileSql(
  from: ColumnRef[],
  to: ColumnRef[],
  builder: SqlBuilders
): string | null {
  if (from.length === 0 || from.length !== to.length) return null
  const fromTable = tableRef(from[0].table, builder.context, builder.quote)
  const toTable = tableRef(to[0].table, builder.context, builder.quote)
  if (!fromTable || !toTable) return null
  const fromAliasCols: string[] = []
  const toAliasCols: string[] = []
  const fromNotNull: string[] = []
  const toNotNull: string[] = []
  const joinConditions: string[] = []
  const nullChecks: string[] = []
  for (let i = 0; i < from.length; i += 1) {
    const fromCol = safeIdentifier(from[i].column)
    const toCol = safeIdentifier(to[i].column)
    if (!fromCol || !toCol) return null
    const alias = `k${i + 1}`
    fromAliasCols.push(`f.${quoteIdent(fromCol, builder.quote)} AS ${alias}`)
    toAliasCols.push(`p.${quoteIdent(toCol, builder.quote)} AS ${alias}`)
    fromNotNull.push(`f.${quoteIdent(fromCol, builder.quote)} IS NOT NULL`)
    toNotNull.push(`p.${quoteIdent(toCol, builder.quote)} IS NOT NULL`)
    joinConditions.push(`fc.${alias} = pk.${alias}`)
    nullChecks.push(`pk.${alias} IS NULL`)
  }
  const unmatchedCase = nullChecks.length === 1
    ? nullChecks[0]
    : `(${nullChecks.join(' OR ')})`
  return [
    `SELECT COUNT(*) AS child_distinct_key_count,`,
    `COALESCE(SUM(CASE WHEN ${unmatchedCase} THEN 1 ELSE 0 END), 0) AS unmatched_key_count`,
    `FROM (SELECT DISTINCT ${fromAliasCols.join(', ')} FROM ${fromTable} f WHERE ${fromNotNull.join(' AND ')}) fc`,
    `LEFT JOIN (SELECT DISTINCT ${toAliasCols.join(', ')} FROM ${toTable} p WHERE ${toNotNull.join(' AND ')}) pk`,
    `ON ${joinConditions.join(' AND ')}`
  ].join(' ')
}

function parentKeyNotUnique(table: DdlContextTable, columns: string[]): boolean {
  const target = columns.map(normalizeColumnName).sort().join(',')
  return !uniqueKeySets(table).some(key => key.map(normalizeColumnName).sort().join(',') === target)
}

export function planDataProfileQueries(options: PlanDataProfileOptions): DataProfilePlan {
  const { model, context } = options
  const index = buildContextIndex(context)
  const maxQueries = Math.max(0, options.maxQueries ?? 10)
  const dialect = resolveDialect(options.dialect)
  const builder: SqlBuilders = { quote: dialect.quote, context }
  const facts = options.facts
  const queries: DataProfileQuery[] = []
  const queryByKey = new Map<string, DataProfileQuery>()
  const skipped: Array<{ questionId: string; reason: string }> = []

  const addQuery = (input: {
    key: string
    purpose: string
    template: string
    sql: string
    questionIds: string[]
    entityCode?: string
    attributeCode?: string
    relationCode?: string
    tableAssetId?: string
    tableName?: string
    column?: string
    columns?: string[]
  }): boolean => {
    const existing = queryByKey.get(input.key)
    if (existing) {
      for (const id of input.questionIds) {
        if (!existing.questionIds.includes(id)) existing.questionIds.push(id)
      }
      return true
    }
    if (queries.length >= maxQueries) return false
    const profileId = `dp_${String(queries.length + 1).padStart(2, '0')}`
    const query: DataProfileQuery = {
      profileId,
      purpose: input.purpose,
      template: input.template,
      sql: input.sql,
      questionIds: [...new Set(input.questionIds)],
      ...(input.entityCode ? { entityCode: input.entityCode } : {}),
      ...(input.attributeCode ? { attributeCode: input.attributeCode } : {}),
      ...(input.relationCode ? { relationCode: input.relationCode } : {}),
      ...(input.tableAssetId ? { tableAssetId: input.tableAssetId } : {}),
      ...(input.tableName ? { tableName: input.tableName } : {}),
      ...(input.column ? { column: input.column } : {}),
      ...(input.columns && input.columns.length > 0 ? { columns: input.columns } : {})
    }
    queries.push(query)
    queryByKey.set(input.key, query)
    return true
  }

  const purposeFor = (question: OpenQuestion, label: string): string =>
    `${label}（回答 ${question.id}：${question.question.slice(0, 60)}）`

  const addColumnProfile = (
    question: OpenQuestion,
    ref: ColumnRef,
    extra?: { entityCode?: string; attributeCode?: string }
  ): boolean => {
    const numeric = isNumericType(ref.type)
    const time = !numeric && isTimeType(ref.type)
    const template = numeric ? 'numeric_profile' : time ? 'time_profile' : 'value_profile'
    const sql = numeric
      ? buildNumericProfileSql(ref, builder)
      : buildValueProfileSql(ref, builder)
    if (!sql) return false
    const key = `${template}|${ref.tableId}|${normalizeColumnName(ref.column)}`
    return addQuery({
      key,
      purpose: purposeFor(question, `${template} ${ref.table.tableName}.${ref.column}`),
      template,
      sql,
      questionIds: [question.id],
      ...(extra?.entityCode ? { entityCode: extra.entityCode } : {}),
      ...(extra?.attributeCode ? { attributeCode: extra.attributeCode } : {}),
      tableAssetId: ref.tableId,
      tableName: ref.table.tableName,
      column: ref.column
    })
  }

  const addKeyProfile = (
    question: OpenQuestion,
    refs: ColumnRef[],
    extra?: { entityCode?: string; attributeCode?: string; relationCode?: string }
  ): boolean => {
    const sql = buildKeyProfileSql(refs, builder)
    if (!sql) return false
    const tableId = refs[0].tableId
    const tableName = refs[0].table.tableName
    const columns = refs.map(ref => ref.column)
    const key = `key_profile|${tableId}|${columns.map(normalizeColumnName).join(',')}`
    return addQuery({
      key,
      purpose: purposeFor(question, `key_profile ${tableName}.${columns.join('+')}`),
      template: 'key_profile',
      sql,
      questionIds: [question.id],
      ...(extra?.entityCode ? { entityCode: extra.entityCode } : {}),
      ...(extra?.attributeCode ? { attributeCode: extra.attributeCode } : {}),
      ...(extra?.relationCode ? { relationCode: extra.relationCode } : {}),
      tableAssetId: tableId,
      tableName,
      ...(columns.length === 1 ? { column: columns[0] } : {}),
      columns
    })
  }

  const addRelationProfile = (
    question: OpenQuestion,
    relationCode: string | undefined,
    from: ColumnRef[],
    to: ColumnRef[]
  ): boolean => {
    const sql = buildRelationProfileSql(from, to, builder)
    if (!sql) return false
    const key = `relation_profile|${from[0].tableId}:${from.map(ref => normalizeColumnName(ref.column)).join(',')}->${to[0].tableId}:${to.map(ref => normalizeColumnName(ref.column)).join(',')}`
    return addQuery({
      key,
      purpose: purposeFor(question, `relation_profile ${from[0].table.tableName}.${from.map(ref => ref.column).join(',')} -> ${to[0].table.tableName}.${to.map(ref => ref.column).join(',')}`),
      template: 'relation_profile',
      sql,
      questionIds: [question.id],
      ...(relationCode ? { relationCode } : {}),
      tableAssetId: from[0].tableId,
      tableName: from[0].table.tableName,
      column: from[0].column,
      columns: from.map(ref => ref.column)
    })
  }

  const planForAttribute = (question: OpenQuestion, entityCode: string, attributeCode: string): { planned: boolean; reason?: string } => {
    const entity = model.entities?.find(item => item.code === entityCode)
    const attribute = entity?.attributes?.find(item => item.code === attributeCode)
    if (!entity || !attribute) return { planned: false, reason: 'attribute_not_found' }
    const intent = classifyQuestionIntent(question)
    const bindings = attributeBindings(model, entityCode, attributeCode, index)
    let planned = false
    if (bindings.length > 0) {
      if (intent === 'duplicate') {
        for (const ref of bindings.slice(0, 1)) {
          if (addKeyProfile(question, [ref], { entityCode, attributeCode })) planned = true
        }
      } else {
        for (const ref of bindings.slice(0, 2)) {
          if (addColumnProfile(question, ref, { entityCode, attributeCode })) planned = true
        }
      }
      if (intent === 'aggregation' || intent === 'duplicate') {
        for (const keySet of findEntityKeySets(model, entity, index).slice(0, 1)) {
          if (addKeyProfile(question, keySet, { entityCode })) planned = true
        }
        for (const dedupRef of findDedupColumns(model, entityCode, index)) {
          if (addKeyProfile(question, [dedupRef], { entityCode })) planned = true
        }
      }
      return { planned }
    }
    if (attribute.derived === true) {
      const sources = derivedSourceColumns(attribute, entity, model, index)
      const timeRefs = sources.filter(ref => isTimeType(ref.type) || /(_at|_date|_time|timestamp|date)$/i.test(ref.column))
      const wantsDuration = intent === 'duration' || /时长|天数|小时|duration|days|hours/i.test(`${attribute.code} ${attribute.name} ${attribute.definition ?? ''}`)
      if (timeRefs.length >= 2 && wantsDuration) {
        if (!dialect.supportsDateDiff) return { planned: false, reason: 'dialect_unsupported' }
        const hours = /小时|hour/i.test(`${attribute.unit ?? ''} ${attribute.code} ${attribute.name}`)
        const start = timeRefs[0]
        const end = timeRefs[1]
        const sql = buildDurationSql(start, end, hours, builder)
        if (sql) {
          const template = hours ? 'duration_hours' : 'duration_days'
          const key = `${template}|${start.tableId}|${normalizeColumnName(start.column)}|${normalizeColumnName(end.column)}`
          planned = addQuery({
            key,
            purpose: purposeFor(question, `${template} ${start.table.tableName}.${start.column} -> ${end.column}`),
            template,
            sql,
            questionIds: [question.id],
            entityCode,
            attributeCode,
            tableAssetId: start.tableId,
            tableName: start.table.tableName,
            column: start.column,
            columns: [start.column, end.column]
          })
        }
        return { planned, ...(planned ? {} : { reason: 'sql_build_failed' }) }
      }
      return { planned: false, reason: 'derived_no_profile_template' }
    }
    return { planned: false, reason: 'attribute_unbound' }
  }

  const planForEntity = (question: OpenQuestion, entityCode: string): { planned: boolean; reason?: string } => {
    const entity = model.entities?.find(item => item.code === entityCode)
    if (!entity) return { planned: false, reason: 'entity_not_found' }
    const intent = classifyQuestionIntent(question)
    let planned = false
    const keySets = findEntityKeySets(model, entity, index)
    for (const keySet of keySets.slice(0, 2)) {
      if (addKeyProfile(question, keySet, { entityCode })) planned = true
    }
    if (intent === 'aggregation' || intent === 'duplicate') {
      for (const dedupRef of findDedupColumns(model, entityCode, index)) {
        if (addKeyProfile(question, [dedupRef], { entityCode })) planned = true
      }
    }
    if (/坐标|离散|空间|geo|dispersion/i.test(question.question)) {
      for (const tableId of mappedTablesOfEntity(model, entityCode).slice(0, 1)) {
        const table = index.tablesById.get(tableId)
        if (!table) continue
        const refs = (table.columns ?? [])
          .filter(column => /zip|postal|lat|lng|lon/i.test(column.name))
          .map(column => columnRef(index, tableId, column.name))
          .filter(Boolean) as ColumnRef[]
        if (refs.some(ref => /zip|postal/i.test(ref.column)) && refs.some(ref => /lat/i.test(ref.column))) {
          const sql = buildGeoProfileSql(refs, builder)
          if (sql) {
            const key = `geo_profile|${tableId}`
            planned = addQuery({
              key,
              purpose: purposeFor(question, `geo_profile ${table.tableName}`),
              template: 'geo_profile',
              sql,
              questionIds: [question.id],
              entityCode,
              tableAssetId: tableId,
              tableName: table.tableName,
              columns: refs.map(ref => ref.column)
            }) || planned
          }
        }
      }
    }
    return { planned, ...(planned ? {} : { reason: 'entity_no_profile_template' }) }
  }

  const planForRelations = (
    question: OpenQuestion,
    relationCode: string | undefined,
    pairs: Array<{ from: ColumnRef[]; to: ColumnRef[] }>
  ): { planned: boolean; reason?: string } => {
    let planned = false
    for (const pair of pairs.slice(0, 2)) {
      if (addRelationProfile(question, relationCode, pair.from, pair.to)) planned = true
      const toTable = pair.to[0]?.table
      if (toTable && parentKeyNotUnique(toTable, pair.to.map(ref => ref.column))) {
        if (addKeyProfile(question, pair.to, relationCode ? { relationCode } : undefined)) planned = true
      }
    }
    return { planned, ...(planned ? {} : { reason: 'relation_unbound' }) }
  }

  const planForRelation = (question: OpenQuestion, relationCode: string): { planned: boolean; reason?: string } => {
    const relation: Relation | undefined = model.relations?.find(item => item.code === relationCode)
    if (!relation) return { planned: false, reason: 'relation_not_found' }
    const pairs: Array<{ from: ColumnRef[]; to: ColumnRef[] }> = []
    for (const binding of relation.bindings ?? []) {
      const from = binding.fromColumns.map(col => columnRef(index, binding.fromTableAssetId, col)).filter(Boolean) as ColumnRef[]
      const to = binding.toColumns.map(col => columnRef(index, binding.toTableAssetId, col)).filter(Boolean) as ColumnRef[]
      if (from.length > 0 && from.length === to.length) pairs.push({ from, to })
    }
    return planForRelations(question, relation.code, pairs)
  }

  const planForRelationCandidate = (question: OpenQuestion, candidateId: string): { planned: boolean; reason?: string } => {
    const candidate = facts?.relationCandidates?.find(item => item.candidateId === candidateId)
    if (!candidate || !candidate.toTableAssetId) return { planned: false, reason: 'candidate_not_resolvable' }
    const from = candidate.fromColumns.map(col => columnRef(index, candidate.fromTableAssetId, col)).filter(Boolean) as ColumnRef[]
    const to = candidate.toColumns.map(col => columnRef(index, candidate.toTableAssetId!, col)).filter(Boolean) as ColumnRef[]
    if (from.length === 0 || from.length !== to.length) return { planned: false, reason: 'candidate_columns_missing' }
    return planForRelations(question, undefined, [{ from, to }])
  }

  const planForColumn = (question: OpenQuestion, tableId: string, columnName: string): { planned: boolean; reason?: string } => {
    const ref = columnRef(index, tableId, columnName)
    if (!ref) return { planned: false, reason: 'column_not_found' }
    const intent = classifyQuestionIntent(question)
    let planned = false
    if (intent === 'duplicate') {
      if (addKeyProfile(question, [ref])) planned = true
    } else {
      if (addColumnProfile(question, ref)) planned = true
    }
    return { planned, ...(planned ? {} : { reason: 'sql_build_failed' }) }
  }

  const planForTable = (question: OpenQuestion, tableId: string): { planned: boolean; reason?: string } => {
    const table = index.tablesById.get(tableId)
    if (!table) return { planned: false, reason: 'table_not_found' }
    let planned = false
    for (const keySet of findTableKeySets(table, index).slice(0, 2)) {
      if (addKeyProfile(question, keySet)) planned = true
    }
    if (/坐标|经纬|离散|空间|geo/i.test(question.question)) {
      const refs = (table.columns ?? [])
        .filter(column => /zip|postal|lat|lng|lon/i.test(column.name))
        .map(column => columnRef(index, tableId, column.name))
        .filter(Boolean) as ColumnRef[]
      if (refs.some(ref => /zip|postal/i.test(ref.column)) && refs.some(ref => /lat/i.test(ref.column))) {
        const sql = buildGeoProfileSql(refs, builder)
        if (sql) {
          planned = addQuery({
            key: `geo_profile|${tableId}`,
            purpose: purposeFor(question, `geo_profile ${table.tableName}`),
            template: 'geo_profile',
            sql,
            questionIds: [question.id],
            tableAssetId: tableId,
            tableName: table.tableName,
            columns: refs.map(ref => ref.column)
          }) || planned
        }
      }
    }
    return { planned, ...(planned ? {} : { reason: 'table_no_key' }) }
  }

  const openQuestions = (model.openQuestions ?? [])
    .filter(question => question.status === 'open')
    .slice()
    .sort((a, b) => Number(Boolean(b.blocking)) - Number(Boolean(a.blocking)) || a.id.localeCompare(b.id))

  for (const question of openQuestions) {
    const targets = resolveTargets(question, model, context, index)
    if (targets.length === 0) {
      skipped.push({ questionId: question.id, reason: 'no_target' })
      continue
    }
    let plannedAny = false
    let lastReason: string | undefined
    for (const target of targets) {
      let outcome: { planned: boolean; reason?: string }
      if (target.kind === 'attribute') outcome = planForAttribute(question, target.entityCode, target.attributeCode)
      else if (target.kind === 'entity') outcome = planForEntity(question, target.entityCode)
      else if (target.kind === 'relation') outcome = planForRelation(question, target.relationCode)
      else if (target.kind === 'relation_candidate') outcome = planForRelationCandidate(question, target.candidateId)
      else if (target.kind === 'column') outcome = planForColumn(question, target.tableAssetId, target.column)
      else outcome = planForTable(question, target.tableAssetId)
      if (outcome.planned) plannedAny = true
      else lastReason = outcome.reason
      break
    }
    if (!plannedAny) skipped.push({ questionId: question.id, reason: lastReason ?? 'not_profiled' })
  }

  return { queries, skipped }
}
