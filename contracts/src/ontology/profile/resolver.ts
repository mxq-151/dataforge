/**
 * 数据画像结果处置：把统计结果写入模型证据，优先自动解决事实型开放问题，
 * 对业务口径型问题保留人工确认并附加数据证据与建议 recommendation。
 */
import type {
  Attribute,
  BusinessModel,
  DataProfileEvidenceDetail,
  DataProfileQuery,
  DataProfileQueryResult,
  DataProfileSummary,
  DdlContext,
  Entity,
  Evidence,
  FactBase,
  OpenQuestion,
  Relation
} from '../types'
import { canonicalJson, normalizeColumnName } from '../shared/util'
import { computeModelStats } from '../compile/validator'
import { classifyQuestionIntent } from './planner'

export interface ApplyDataProfileOptions {
  model: BusinessModel
  context: DdlContext
  queries: DataProfileQuery[]
  results: DataProfileQueryResult[]
  facts?: FactBase
  meta?: {
    datasourceId?: number
    datasourceName?: string
    databaseName?: string
    executedAt?: string
  }
}

export interface ApplyDataProfileResult {
  model: BusinessModel
  summary: DataProfileSummary
  changed: boolean
}

type OkEntry = {
  query: DataProfileQuery
  result: DataProfileQueryResult
  metrics: Record<string, unknown>
  evidence: Evidence
}

type NumericSummary = {
  row?: number
  nonNull?: number
  distinct?: number
  min?: number
  max?: number
  avg?: number
  negative?: number
  zero?: number
  minText?: string
  maxText?: string
}

function cloneModel(model: BusinessModel): BusinessModel {
  return JSON.parse(JSON.stringify(model)) as BusinessModel
}

function metricEntry(metrics: Record<string, unknown>, key: string): unknown {
  if (key in metrics) return metrics[key]
  const target = key.toLowerCase()
  const found = Object.keys(metrics).find(item => item.toLowerCase() === target)
  return found ? metrics[found] : undefined
}

function metricNumber(metrics: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
  if (!metrics) return undefined
  for (const key of keys) {
    const value = metricEntry(metrics, key)
    if (value === undefined || value === null || value === '') continue
    const num = typeof value === 'number' ? value : Number(value)
    if (Number.isFinite(num)) return num
  }
  return undefined
}

function metricText(metrics: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!metrics) return undefined
  for (const key of keys) {
    const value = metricEntry(metrics, key)
    if (value === undefined || value === null || value === '') continue
    return String(value)
  }
  return undefined
}

function fmtNumber(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '-'
  const rounded = Math.round(value * 100) / 100
  return String(rounded)
}

function pct(part: number | undefined, total: number | undefined): string {
  if (part === undefined || !total || total <= 0) return '0'
  return fmtNumber((part / total) * 100)
}

function numericSummary(metrics: Record<string, unknown>): NumericSummary {
  return {
    row: metricNumber(metrics, 'row_count'),
    nonNull: metricNumber(metrics, 'non_null_count'),
    distinct: metricNumber(metrics, 'distinct_count'),
    min: metricNumber(metrics, 'min_value'),
    max: metricNumber(metrics, 'max_value'),
    avg: metricNumber(metrics, 'avg_value'),
    negative: metricNumber(metrics, 'negative_count'),
    zero: metricNumber(metrics, 'zero_count'),
    minText: metricText(metrics, 'min_value'),
    maxText: metricText(metrics, 'max_value')
  }
}

function summaryText(metrics: Record<string, unknown>): string {
  const keys = [
    'row_count', 'non_null_count', 'distinct_key_count', 'distinct_count',
    'duplicate_group_count', 'duplicate_row_count', 'max_duplicate_count',
    'min_value', 'max_value', 'avg_value', 'negative_count',
    'incomplete_pair_count', 'negative_days_count', 'min_days', 'max_days', 'avg_days',
    'negative_hours_count', 'min_hours', 'max_hours', 'avg_hours',
    'child_distinct_key_count', 'unmatched_key_count',
    'lat_min', 'lat_max', 'lng_min', 'lng_max'
  ]
  const parts: string[] = []
  for (const key of keys) {
    const value = metricEntry(metrics, key)
    if (value === undefined || value === null || value === '') continue
    parts.push(`${key}=${String(value)}`)
  }
  return parts.join(', ') || '无可用统计指标'
}

function buildEvidence(query: DataProfileQuery, result: DataProfileQueryResult, meta: ApplyDataProfileOptions['meta']): Evidence {
  const metrics = result.metrics ?? {}
  const rowCount = metricNumber(metrics, 'row_count')
  const detail: DataProfileEvidenceDetail = {
    profileId: query.profileId,
    template: query.template,
    sql: query.sql,
    ...(meta?.datasourceId !== undefined ? { datasourceId: meta.datasourceId } : {}),
    ...(meta?.datasourceName ? { datasourceName: meta.datasourceName } : {}),
    ...(meta?.databaseName ? { databaseName: meta.databaseName } : {}),
    ...(query.tableAssetId ? { tableAssetId: query.tableAssetId } : {}),
    ...(query.column ? { column: query.column } : {}),
    ...(result.executionId ? { executionId: result.executionId } : {}),
    ...(meta?.executedAt ? { executedAt: meta.executedAt } : {}),
    ...(rowCount !== undefined ? { rowCount, sampleSize: rowCount } : {}),
    metrics
  }
  return {
    type: 'data_profile',
    note: `数据画像 ${query.template}：${summaryText(metrics)}`,
    ...(query.tableAssetId ? { tableAssetId: query.tableAssetId } : {}),
    ...(query.column ? { column: query.column } : {}),
    dataProfile: detail
  }
}

function appendEvidence(target: { evidence?: Evidence[] }, evidence: Evidence): boolean {
  if (!Array.isArray(target.evidence)) target.evidence = []
  const key = canonicalJson(evidence)
  if (target.evidence.some(item => canonicalJson(item) === key)) return false
  target.evidence.push(evidence)
  return true
}

function appendCaveat(target: { caveats?: string[] }, caveat: string): void {
  if (!Array.isArray(target.caveats)) target.caveats = []
  if (!target.caveats.includes(caveat)) target.caveats.push(caveat)
}

function targetKeyOf(question: OpenQuestion): string | undefined {
  const target = question.target
  if (!target) return undefined
  if (target.kind === 'attribute') return `attribute:${target.entityCode}.${target.attributeCode}`
  if (target.kind === 'entity') return `entity:${target.entityCode}`
  if (target.kind === 'relation') return `relation:${target.relationCode}`
  if (target.kind === 'column') return `column:${target.tableAssetId}.${normalizeColumnName(target.column)}`
  if (target.kind === 'table') return `table:${target.tableAssetId}`
  if (target.kind === 'relation_candidate') return `relation_candidate:${target.candidateId}`
  return 'model'
}

function normalizeQuestionText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function bigramSimilarity(left: string, right: string): number {
  const a = normalizeQuestionText(left)
  const b = normalizeQuestionText(right)
  if (!a || !b) return 0
  if (a === b) return 1
  const grams = (value: string): Set<string> => {
    const set = new Set<string>()
    if (value.length === 1) set.add(value)
    for (let i = 0; i < value.length - 1; i += 1) set.add(value.slice(i, i + 2))
    return set
  }
  const ga = grams(a)
  const gb = grams(b)
  let intersection = 0
  for (const item of ga) if (gb.has(item)) intersection += 1
  const union = ga.size + gb.size - intersection
  return union > 0 ? intersection / union : 0
}

function targetScope(model: BusinessModel, context: DdlContext, question: OpenQuestion): Set<string> | undefined {
  const target = question.target
  if (!target) return undefined
  const mappedTablesOfEntity = (entityCode: string): string[] =>
    (model.tableMappings ?? [])
      .filter(mapping => mapping.role !== 'ignored' && mapping.entityCodes?.includes(entityCode))
      .map(mapping => mapping.tableAssetId)
  if (target.kind === 'attribute') {
    const tables = new Set<string>()
    for (const mapping of model.tableMappings ?? []) {
      if (mapping.role === 'ignored') continue
      for (const binding of mapping.columnBindings ?? []) {
        if (binding.entityCode === target.entityCode && binding.attributeCode === target.attributeCode) {
          tables.add(mapping.tableAssetId)
        }
      }
    }
    if (tables.size === 0) {
      for (const tableId of mappedTablesOfEntity(target.entityCode)) tables.add(tableId)
    }
    return tables
  }
  if (target.kind === 'entity') return new Set(mappedTablesOfEntity(target.entityCode))
  if (target.kind === 'relation') {
    const relation = model.relations?.find(item => item.code === target.relationCode)
    const tables = new Set<string>()
    if (!relation) return tables
    for (const code of [relation.fromEntity, relation.toEntity]) {
      for (const tableId of mappedTablesOfEntity(code)) tables.add(tableId)
    }
    for (const binding of relation.bindings ?? []) {
      tables.add(binding.fromTableAssetId)
      tables.add(binding.toTableAssetId)
    }
    return tables
  }
  if (target.kind === 'column' || target.kind === 'table') return new Set([target.tableAssetId])
  void context
  return undefined
}

function entityAndAttribute(
  model: BusinessModel,
  question: OpenQuestion
): { entity?: Entity; attribute?: Attribute } {
  const target = question.target
  if (!target) return {}
  if (target.kind === 'entity') {
    return { entity: model.entities?.find(item => item.code === target.entityCode) }
  }
  if (target.kind !== 'attribute') return {}
  const entity = model.entities?.find(item => item.code === target.entityCode)
  const attribute = entity?.attributes?.find(item => item.code === target.attributeCode)
  return { entity, attribute }
}

function relationOf(model: BusinessModel, question: OpenQuestion): Relation | undefined {
  const target = question.target
  if (target?.kind !== 'relation') return undefined
  return model.relations?.find(item => item.code === target.relationCode)
}

function isScoreLike(question: OpenQuestion, attribute: Attribute | undefined, summary: NumericSummary): boolean {
  if (!summary || summary.row === undefined || !summary.nonNull) return false
  if (summary.distinct === undefined || summary.min === undefined || summary.max === undefined) return false
  if ((summary.negative ?? 0) > 0) return false
  if (summary.min < 0 || summary.max > 100) return false
  if (summary.distinct < 2 || summary.distinct > 20) return false
  const contextText = `${question.question} ${attribute?.name ?? ''} ${attribute?.code ?? ''} ${attribute?.definition ?? ''}`
  return /评分|得分|星级|分值|分数|score|rating/i.test(contextText)
}

function keyMetrics(metrics: Record<string, unknown>): {
  row?: number
  distinct?: number
  duplicateGroups?: number
  duplicateRows?: number
  maxDuplicate?: number
} {
  const row = metricNumber(metrics, 'row_count')
  const distinct = metricNumber(metrics, 'distinct_key_count')
  const computedDuplicateRows = row !== undefined && distinct !== undefined ? Math.max(0, row - distinct) : undefined
  return {
    row,
    distinct,
    duplicateGroups: metricNumber(metrics, 'duplicate_group_count'),
    duplicateRows: metricNumber(metrics, 'duplicate_row_count') ?? computedDuplicateRows,
    maxDuplicate: metricNumber(metrics, 'max_duplicate_count')
  }
}

function keyDescription(query: DataProfileQuery): string {
  const columns = query.columns?.length ? query.columns : query.column ? [query.column] : []
  return columns.length > 0 ? columns.join('+') : '去重键'
}

function describeKeyMetrics(km: ReturnType<typeof keyMetrics>): string {
  return `共 ${fmtNumber(km.row)} 行、去重键 ${fmtNumber(km.distinct)} 个不同值（重复组 ${fmtNumber(km.duplicateGroups ?? 0)}、冗余行 ${fmtNumber(km.duplicateRows ?? 0)}、单键最多 ${fmtNumber(km.maxDuplicate ?? 1)} 行）`
}

function describeGeoMetrics(metrics: Record<string, unknown>): string {
  const row = metricNumber(metrics, 'row_count')
  const distinct = metricNumber(metrics, 'distinct_key_count')
  const latMin = metricText(metrics, 'lat_min')
  const latMax = metricText(metrics, 'lat_max')
  const lngMin = metricText(metrics, 'lng_min')
  const lngMax = metricText(metrics, 'lng_max')
  const parts = [`共 ${fmtNumber(row)} 行`, `${fmtNumber(distinct)} 个不同邮编`]
  if (latMin !== undefined || latMax !== undefined) parts.push(`纬度 ${latMin ?? '-'}~${latMax ?? '-'}`)
  if (lngMin !== undefined || lngMax !== undefined) parts.push(`经度 ${lngMin ?? '-'}~${lngMax ?? '-'}`)
  return parts.join('、')
}

function describeNumericMetrics(ns: NumericSummary): string {
  const nullCount = ns.row !== undefined && ns.nonNull !== undefined ? Math.max(0, ns.row - ns.nonNull) : undefined
  const minText = ns.min !== undefined ? fmtNumber(ns.min) : (ns.minText ?? '-')
  const maxText = ns.max !== undefined ? fmtNumber(ns.max) : (ns.maxText ?? '-')
  const parts = [
    `共 ${fmtNumber(ns.row)} 行`,
    `非空 ${fmtNumber(ns.nonNull)} 行${nullCount !== undefined ? `（空值 ${nullCount} 行，占 ${pct(nullCount, ns.row)}%）` : ''}`,
    `${fmtNumber(ns.distinct)} 个不同值`,
    `取值 ${minText}~${maxText}`
  ]
  if (ns.avg !== undefined) parts.push(`均值 ${fmtNumber(ns.avg)}`)
  if ((ns.negative ?? 0) > 0) parts.push(`负值 ${fmtNumber(ns.negative)} 行`)
  if (ns.zero !== undefined && ns.zero > 0) parts.push(`零值 ${fmtNumber(ns.zero)} 行`)
  return parts.join('、')
}

export function applyDataProfileResults(options: ApplyDataProfileOptions): ApplyDataProfileResult {
  const { context, queries, results } = options
  const meta = options.meta
  const original = options.model
  const model = cloneModel(original)
  const resultById = new Map((results ?? []).map(item => [item.profileId, item]))
  const entriesByQuestion = new Map<string, OkEntry[]>()
  for (const query of queries ?? []) {
    const result = resultById.get(query.profileId)
    if (!result?.ok || !result.metrics || typeof result.metrics !== 'object') continue
    const evidence = buildEvidence(query, result, meta)
    const entry: OkEntry = { query, result, metrics: result.metrics, evidence }
    for (const questionId of query.questionIds ?? []) {
      const list = entriesByQuestion.get(questionId) ?? []
      list.push(entry)
      entriesByQuestion.set(questionId, list)
    }
  }

  const resolvedIds = new Set<string>()
  let processedAny = false
  const resolveQuestion = (question: OpenQuestion, resolution: string, entries: OkEntry[]): void => {
    question.status = 'resolved'
    question.resolution = resolution
    delete question.recommendation
    question.blocking = false
    for (const entry of entries) appendEvidence(question, entry.evidence)
    resolvedIds.add(question.id)
  }
  const recommendQuestion = (question: OpenQuestion, recommendation: string, entries: OkEntry[]): void => {
    question.recommendation = recommendation
    for (const entry of entries) appendEvidence(question, entry.evidence)
  }
  const attachEvidenceToTarget = (question: OpenQuestion, entries: OkEntry[]): void => {
    const scope = targetScope(model, context, question)
    if (!scope) return
    const target = question.target
    if (!target) return
    let object: { evidence?: Evidence[] } | undefined
    let allowedColumns: Map<string, Set<string>> | undefined
    if (target.kind === 'attribute') {
      const { attribute } = entityAndAttribute(model, question)
      object = attribute
      if (attribute && attribute.derived !== true) {
        const map = new Map<string, Set<string>>()
        for (const mapping of model.tableMappings ?? []) {
          if (mapping.role === 'ignored') continue
          for (const binding of mapping.columnBindings ?? []) {
            if (binding.entityCode !== target.entityCode || binding.attributeCode !== target.attributeCode) continue
            const set = map.get(mapping.tableAssetId) ?? new Set<string>()
            set.add(normalizeColumnName(binding.column))
            map.set(mapping.tableAssetId, set)
          }
        }
        if (map.size > 0) allowedColumns = map
      }
    } else if (target.kind === 'entity') {
      object = model.entities?.find(item => item.code === target.entityCode)
    } else if (target.kind === 'relation') {
      object = relationOf(model, question)
    }
    if (!object) return
    for (const entry of entries) {
      const tableId = entry.query.tableAssetId
      if (tableId && !scope.has(tableId)) continue
      if (tableId && allowedColumns && entry.query.column) {
        const allowed = allowedColumns.get(tableId)
        if (!allowed || !allowed.has(normalizeColumnName(entry.query.column))) continue
      }
      appendEvidence(object, entry.evidence)
    }
  }

  for (const question of model.openQuestions ?? []) {
    if (question.status !== 'open') continue
    const entries = entriesByQuestion.get(question.id) ?? []
    if (entries.length === 0) continue
    processedAny = true
    const intent = classifyQuestionIntent(question)
    const target = question.target
    const { entity, attribute } = entityAndAttribute(model, question)
    const relation = relationOf(model, question)
    const profileEntries = entries.filter(entry =>
      ['numeric_profile', 'value_profile', 'time_profile', 'geo_profile'].includes(entry.query.template)
    )
    const numericEntry = entries.find(entry => entry.query.template === 'numeric_profile')
      ?? entries.find(entry => entry.query.template === 'value_profile' || entry.query.template === 'time_profile')
    const keyEntry = entries.find(entry => entry.query.template === 'key_profile' || entry.query.template === 'geo_profile')
    const durationEntry = entries.find(entry => entry.query.template === 'duration_days' || entry.query.template === 'duration_hours')
    const relationEntry = entries.find(entry => entry.query.template === 'relation_profile')
    let handled = false

    // 1) 派生时长类问题：按数据观测结果给出默认口径并关闭
    if (!handled && durationEntry && (attribute || intent === 'duration' || /时长|取整|跨日|节假日|自然日|空值/.test(question.question))) {
      const metrics = durationEntry.metrics
      const hours = durationEntry.query.template === 'duration_hours'
      const unitName = hours ? '小时' : '天'
      const prefix = hours ? 'hours' : 'days'
      const row = metricNumber(metrics, 'row_count')
      const incomplete = metricNumber(metrics, 'incomplete_pair_count') ?? 0
      const negative = metricNumber(metrics, `negative_${prefix}_count`) ?? 0
      const min = metricNumber(metrics, `min_${prefix}`)
      const max = metricNumber(metrics, `max_${prefix}`)
      const avg = metricNumber(metrics, `avg_${prefix}`)
      const resolution = `数据画像（${durationEntry.query.template}）：共 ${fmtNumber(row)} 行，时间对不完整 ${fmtNumber(incomplete)} 行（不纳入时长计算），负时长 ${fmtNumber(negative)} 行；有效时长最小 ${fmtNumber(min)} ${unitName}、最大 ${fmtNumber(max)} ${unitName}、均值 ${fmtNumber(avg)} ${unitName}。采用默认自然日取整口径（${hours ? '按小时差/3600 折算' : '按 DATEDIFF 整天计'}，节假日不自动顺延），空值不参与聚合${negative > 0 ? '、负值需过滤' : ''}。`
      if (attribute) {
        if (attribute.aggregation === 'unknown') attribute.aggregation = 'avg'
        if (attribute.additivity === 'unknown') attribute.additivity = 'non_additive'
        appendCaveat(attribute, `数据画像：有效时长 ${fmtNumber(min)}~${fmtNumber(max)} ${unitName}（均值 ${fmtNumber(avg)}，不完整 ${fmtNumber(incomplete)} 行，负值 ${fmtNumber(negative)} 行），默认按自然日取整、空值不参与聚合`)
      }
      resolveQuestion(question, resolution, entries)
      attachEvidenceToTarget(question, entries)
      handled = true
    }

    // 2) 度量语义/单位问题：数据可判定为无量纲评分（复合了聚合口径的问题留给口径建议分支）
    if (!handled && numericEntry && attribute && intent === 'unit') {
      const summary = numericSummary(numericEntry.metrics)
      if (isScoreLike(question, attribute, summary)) {
        const attrLabel = entity ? `${entity.name}.${attribute.name}` : attribute.name
        const resolution = `数据画像验证：${attrLabel} ${describeNumericMetrics(summary)}，呈离散无量纲评分/等级特征；按 semanticType=score、无量纲（unit 置空）建模，聚合建议 avg（non_additive）。`
        attribute.semanticType = 'score'
        if (attribute.unit !== undefined) attribute.unit = null
        appendCaveat(attribute, `数据画像：取值 ${fmtNumber(summary.min)}~${fmtNumber(summary.max)}（${fmtNumber(summary.distinct)} 个离散值，均值 ${fmtNumber(summary.avg)}），无量纲评分（score）`)
        resolveQuestion(question, resolution, entries)
        attachEvidenceToTarget(question, entries)
        handled = true
      } else {
        const recommendation = `数据画像：${describeNumericMetrics(summary)}。仅凭数据分布无法确定业务单位/量纲或语义类型，请业务确认。`
        recommendQuestion(question, recommendation, entries)
        attachEvidenceToTarget(question, entries)
        handled = true
      }
    }

    // 3) 聚合/可加性/去重口径问题：保留人工确认，附加数据画像与建议；数值呈评分特征时同步修正语义类型
    if (!handled && intent === 'aggregation') {
      const parts: string[] = []
      if (numericEntry) parts.push(`数值画像：${describeNumericMetrics(numericSummary(numericEntry.metrics))}`)
      const keyEntries = entries.filter(entry => entry.query.template === 'key_profile' || entry.query.template === 'geo_profile')
      let hasKeyDuplicates = false
      for (const entry of keyEntries) {
        if (numericEntry && entry.query.profileId === numericEntry.query.profileId) continue
        if (entry.query.template === 'geo_profile') {
          parts.push(`地理画像：${describeGeoMetrics(entry.metrics)}`)
          continue
        }
        const km = keyMetrics(entry.metrics)
        if ((km.duplicateRows ?? 0) > 0) hasKeyDuplicates = true
        parts.push(`键画像（${keyDescription(entry.query)}）：${describeKeyMetrics(km)}`)
      }
      const scoreLike = Boolean(numericEntry && isScoreLike(question, attribute, numericSummary(numericEntry.metrics)))
      if (scoreLike && attribute) {
        if (attribute.semanticType !== 'score') attribute.semanticType = 'score'
        if (attribute.unit !== undefined) attribute.unit = null
        const summary = numericSummary(numericEntry!.metrics)
        appendCaveat(attribute, `数据画像：取值 ${fmtNumber(summary.min)}~${fmtNumber(summary.max)}（${fmtNumber(summary.distinct)} 个离散值，均值 ${fmtNumber(summary.avg)}），无量纲评分（score），建议 aggregation=avg、additivity=non_additive`)
      }
      const scoreHint = scoreLike
        ? '该指标呈评分类特征，建议 aggregation=avg、additivity=non_additive；若需好评率等派生指标可另建派生属性。'
        : /单位|量纲|标度|分制/.test(question.question)
          ? '数据只能确认数值分布，无法替代注释/人工确认单位或标度；若业务确认计数或评分刻度，请在人工编辑中补充单位/语义证据后再保存。'
          : hasKeyDuplicates && /坐标|地理|邮编|去重|关联|多行|重复/.test(question.question)
            ? '存在一键多行，建议关联/汇总前先按去重键去重（DISTINCT）；坐标类可对经纬度取均值（质心）或按业务规则取首条/代表城市。'
            : '若为明细可加金额/数量用 SUM（additive）；评分/比率用 AVG（non_additive）；跨表按订单/客户统计时建议先按业务主体去重再聚合。'
      const recommendation = `数据画像：${parts.join('；') || '已采集统计指标'}。数据本身不能决定业务聚合口径，建议结合分析粒度确认：${scoreHint}`
      recommendQuestion(question, recommendation, entries)
      attachEvidenceToTarget(question, entries)
      handled = true
    }

    // 4) 关系/关联覆盖问题
    if (!handled && relationEntry) {
      const metrics = relationEntry.metrics
      const child = metricNumber(metrics, 'child_distinct_key_count')
      const unmatched = metricNumber(metrics, 'unmatched_key_count') ?? 0
      const parentKm = keyEntry ? keyMetrics(keyEntry.metrics) : undefined
      const parentDuplicate = (parentKm?.duplicateRows ?? 0) > 0
      if (unmatched === 0) {
        const resolution = `数据画像验证：关联子表共 ${fmtNumber(child)} 个不同关联键，全部命中目标表（未匹配 0）；关联覆盖完整${parentDuplicate ? `；但目标键存在重复（${describeKeyMetrics(parentKm!)}），关联/汇总前默认按目标键去重（DISTINCT）避免多对多放大` : ''}。`
        if (relation) {
          const note = `数据画像：关联覆盖完整（子表 ${fmtNumber(child)} 个键，未匹配 0）${parentDuplicate ? '，目标键存在重复，默认按去重键关联' : ''}`
          if (!(relation.definition ?? '').includes('数据画像')) {
            relation.definition = relation.definition?.trim() ? `${relation.definition.trim()}；${note}` : note
          }
        }
        resolveQuestion(question, resolution, entries)
        attachEvidenceToTarget(question, entries)
        handled = true
      } else {
        const recommendation = `数据画像：子表 ${fmtNumber(child)} 个不同关联键中有 ${fmtNumber(unmatched)} 个未命中目标表（占 ${pct(unmatched, child)}%），存在悬空引用；建议确认是否允许无匹配（保持 optional=true）或清洗/补全关联键。`
        recommendQuestion(question, recommendation, entries)
        attachEvidenceToTarget(question, entries)
        handled = true
      }
    }

    // 5) 重复/粒度/唯一性问题（实体、键属性、表、列）
    if (!handled && keyEntry && (intent === 'duplicate' || /重复|唯一|粒度|主键|去重|grain|duplicate/i.test(question.question))) {
      const km = keyMetrics(keyEntry.metrics)
      const keyLabel = keyDescription(keyEntry.query)
      if ((km.duplicateRows ?? 0) > 0) {
        const resolution = `数据画像：${keyEntry.query.tableName ?? ''} 键 ${keyLabel} ${describeKeyMetrics(km)}；该键非唯一（同一键可对应多行），按该键做主体/客户级统计或关联前默认按 ${keyLabel} 去重（COUNT DISTINCT / DISTINCT）以避免重复放大；行级关联保持明细键。`
        if (entity) {
          appendCaveat(entity, `数据画像：键 ${keyLabel} 非唯一（${describeKeyMetrics(km)}），默认按 ${keyLabel} 去重后关联/汇总`)
        }
        if (attribute) {
          appendCaveat(attribute, `数据画像：键值非唯一（${describeKeyMetrics(km)}）`)
        }
        resolveQuestion(question, resolution, entries)
        attachEvidenceToTarget(question, entries)
        handled = true
      } else if (km.row !== undefined && km.row > 0) {
        const resolution = `数据画像验证：${keyEntry.query.tableName ?? ''} 键 ${keyLabel} ${describeKeyMetrics(km)}，无重复（行数=${fmtNumber(km.distinct)}），可作为唯一粒度/标识。`
        if (entity) {
          appendCaveat(entity, `数据画像：键 ${keyLabel} 唯一（${describeKeyMetrics(km)}）`)
          if (question.category === 'identity') {
            const tableId = keyEntry.query.tableAssetId
            const columns = keyEntry.query.columns?.length ? keyEntry.query.columns : keyEntry.query.column ? [keyEntry.query.column] : []
            if (tableId && columns.length === 1) {
              const columnKey = normalizeColumnName(columns[0])
              const binding = (model.tableMappings ?? [])
                .filter(mapping => mapping.role !== 'ignored' && mapping.tableAssetId === tableId)
                .flatMap(mapping => mapping.columnBindings ?? [])
                .find(item => item.entityCode === entity.code && normalizeColumnName(item.column) === columnKey)
              const boundAttr = binding ? entity.attributes?.find(item => item.code === binding.attributeCode) : undefined
              if (boundAttr?.role === 'key') {
                const identity = new Set(entity.identityAttributes ?? [])
                identity.add(boundAttr.code)
                entity.identityAttributes = [...identity].sort()
              }
            }
          }
        }
        if (attribute) appendCaveat(attribute, `数据画像：键值唯一（${describeKeyMetrics(km)}）`)
        resolveQuestion(question, resolution, entries)
        attachEvidenceToTarget(question, entries)
        handled = true
      }
    }

    // 6) 值域/观测范围问题
    if (!handled && numericEntry && (intent === 'value_domain' || /值域|枚举|取值范围|分档|档位|范围/.test(question.question))) {
      const summary = numericSummary(numericEntry.metrics)
      const resolution = `数据画像观测：${numericEntry.query.tableName ?? ''}.${numericEntry.query.column ?? ''} ${describeNumericMetrics(summary)}；数据仅反映当前样本观测分布，业务枚举定义/完整性仍可结合源头字典复核。`
      if (attribute) appendCaveat(attribute, `数据画像观测：${describeNumericMetrics(summary)}`)
      resolveQuestion(question, resolution, entries)
      attachEvidenceToTarget(question, entries)
      handled = true
    }

    // 7) 无显式 target / 其余事实型问题：能用统计指标给出确定观察时关闭，否则保留建议
    if (!handled) {
      if (keyEntry && !target && (intent === 'duplicate' || /唯一|重复|粒度/.test(question.question))) {
        const km = keyMetrics(keyEntry.metrics)
        const resolution = `数据画像：键 ${keyDescription(keyEntry.query)} ${describeKeyMetrics(km)}；${(km.duplicateRows ?? 0) > 0 ? '存在重复，聚合/关联前需去重' : '无重复，可作为唯一粒度'}。`
        resolveQuestion(question, resolution, entries)
        handled = true
      } else if (numericEntry && !target && intent === 'value_domain') {
        const summary = numericSummary(numericEntry.metrics)
        resolveQuestion(question, `数据画像观测：${describeNumericMetrics(summary)}。`, entries)
        handled = true
      }
    }

    if (!handled) {
      const details = entries.map(entry => `${entry.query.template}（${summaryText(entry.metrics)}）`).join('；')
      recommendQuestion(
        question,
        `数据画像结果：${details}。该问题涉及业务口径/解释，数据统计不足以单独决定，请结合以上观测确认。`,
        entries
      )
      attachEvidenceToTarget(question, entries)
    }
    void profileEntries
  }

  // 合并重复开放问题（同分类、同意图、同 target 或问题文本高度相似；不合并不同 relation_candidate）
  const mergedQuestions: OpenQuestion[] = []
  const removedToKept = new Map<string, string>()
  const questionSource = processedAny ? (model.openQuestions ?? []) : []
  for (const question of questionSource) {
    const intent = classifyQuestionIntent(question)
    const tKey = targetKeyOf(question)
    let keepIndex = -1
    for (let i = 0; i < mergedQuestions.length; i += 1) {
      const candidate = mergedQuestions[i]
      if (candidate.category !== question.category) continue
      if (classifyQuestionIntent(candidate) !== intent) continue
      const candidateKey = targetKeyOf(candidate)
      const bothCandidateTarget = question.target?.kind === 'relation_candidate' && candidate.target?.kind === 'relation_candidate'
      if (bothCandidateTarget && question.target?.kind === 'relation_candidate' && candidate.target?.kind === 'relation_candidate'
        && question.target.candidateId !== candidate.target.candidateId) {
        continue
      }
      const sameTarget = Boolean(tKey && candidateKey && tKey === candidateKey)
      if (sameTarget) {
        keepIndex = i
        break
      }
      if (intent !== 'value_domain' && bigramSimilarity(candidate.question, question.question) >= 0.65) {
        keepIndex = i
        break
      }
    }
    if (keepIndex < 0) {
      mergedQuestions.push(question)
      continue
    }
    const kept = mergedQuestions[keepIndex]
    removedToKept.set(question.id, kept.id)
    for (const evidence of question.evidence ?? []) appendEvidence(kept, evidence)
    if (kept.status !== 'resolved' && question.status === 'resolved') {
      kept.status = 'resolved'
      kept.resolution = question.resolution
      kept.blocking = false
      delete kept.recommendation
    } else if (kept.status === 'resolved' && question.status !== 'resolved') {
      if (!kept.resolution || (question.resolution && question.resolution.length > kept.resolution.length)) {
        kept.resolution = question.resolution || kept.resolution
      }
      const mergedRecommendation = [kept.recommendation, question.recommendation].filter(Boolean).join('；')
      if (mergedRecommendation) kept.recommendation = mergedRecommendation
    } else if (kept.status !== 'resolved') {
      const mergedRecommendation = [...new Set([kept.recommendation, question.recommendation].filter(Boolean) as string[])].join('；')
      if (mergedRecommendation) kept.recommendation = mergedRecommendation
    } else if (question.resolution && question.resolution !== kept.resolution) {
      kept.resolution = `${kept.resolution}；${question.resolution}`
    }
  }
  if (processedAny) model.openQuestions = mergedQuestions
  if (removedToKept.size > 0) {
    const ledger = model.meta?.relationLedger
    if (ledger) {
      const seen = new Set<string>()
      ledger.openQuestionCandidates = (ledger.openQuestionCandidates ?? [])
        .map(entry => ({
          ...entry,
          openQuestionId: removedToKept.get(entry.openQuestionId) ?? entry.openQuestionId
        }))
        .filter(entry => {
          const key = `${entry.candidateId}:${entry.openQuestionId}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
    }
  }
  model.meta.stats = computeModelStats(context, model)

  const succeeded = (results ?? []).filter(item => item.ok).length
  const failed = (results ?? []).length - succeeded
  const summary: DataProfileSummary = {
    queryCount: (queries ?? []).length,
    succeeded,
    failed,
    resolvedQuestionIds: (model.openQuestions ?? [])
      .filter(question => question.status === 'resolved' && resolvedIds.has(question.id))
      .map(question => question.id),
    remainingQuestionIds: (model.openQuestions ?? [])
      .filter(question => question.status === 'open')
      .map(question => question.id),
    queries: (queries ?? []).map(query => {
      const result = resultById.get(query.profileId)
      return {
        profileId: query.profileId,
        purpose: query.purpose,
        template: query.template,
        questionIds: [...(query.questionIds ?? [])],
        ok: result?.ok === true,
        ...(result?.error ? { error: result.error } : {}),
        ...(result?.metrics ? { metrics: result.metrics } : {})
      }
    })
  }
  const changed = canonicalJson(original) !== canonicalJson(model)
  return { model, summary, changed }
}
