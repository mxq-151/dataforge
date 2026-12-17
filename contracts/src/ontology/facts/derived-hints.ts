/**
 * 业务派生属性候选：从 DDL 时间字段组合与注释公式中确定性抽取业务抽象线索，
 * 供蓝图/单元生成为 derived=true 业务属性（不编造，所有线索都带来源列与证据说明）。
 */
import type {
  Blueprint,
  DdlContext,
  DerivedAttributeHint,
  Evidence,
  FactBase,
  TableFact
} from '../types'
import { buildContextIndex } from '../shared/context'
import { normalizeColumnName } from '../shared/util'

const sanitizeCode = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').replace(/_+/g, '_') || 'derived_attr'

function timeColumn(fact: TableFact, patterns: RegExp[], excludePatterns: RegExp[] = []): string | null {
  for (const pattern of patterns) {
    const hit = fact.columns.find(column =>
      (/(time|date|timestamp)/i.test(column.type) || /(time|date|timestamp)/i.test(column.name)) &&
      pattern.test(`${column.name} ${column.comment ?? ''}`) &&
      !excludePatterns.some(exclude => exclude.test(`${column.name} ${column.comment ?? ''}`))
    )
    if (hit) return hit.name
  }
  return null
}

function clauseWith(comment: string | null | undefined, needle: string): string | null {
  if (!comment) return null
  const clause = comment
    .split(/[；;。\n]/)
    .map(item => item.trim())
    .find(item => item.toLowerCase().includes(needle.toLowerCase()))
  if (!clause) return null
  return comment.includes(clause) ? clause : null
}

export function computeDerivedAttributeHints(
  blueprint: Blueprint,
  facts: FactBase,
  context: DdlContext
): DerivedAttributeHint[] {
  const index = buildContextIndex(context)
  const dispositionByTable = new Map(blueprint.tableDispositions.map(item => [item.tableAssetId, item]))
  const entityKindByCode = new Map(blueprint.entities.map(entity => [entity.code, entity.kind]))
  const hints: DerivedAttributeHint[] = []
  const seenCodes = new Set<string>()

  for (const table of [...facts.tables].sort((a, b) => a.tableAssetId.localeCompare(b.tableAssetId))) {
    const disposition = dispositionByTable.get(table.tableAssetId)
    if (!disposition || disposition.role === 'ignored') continue
    const entityCode = disposition.entityCodes?.[0]
    if (!entityCode) continue
    const entityKind = entityKindByCode.get(entityCode)
    if (entityKind === 'aggregate' || entityKind === 'reference') continue
    const contextTable = index.tablesById.get(table.tableAssetId)
    if (!contextTable) continue
    const columnByNorm = new Map(table.columns.map(column => [normalizeColumnName(column.name), column]))
    const existingAttrNames = new Set(table.columns.map(column => normalizeColumnName(column.name)))
    const factByNorm = new Map(table.columns.map(column => [normalizeColumnName(column.name), column]))
    const commentOf = (name: string): string | null =>
      index.columnsByTableId.get(table.tableAssetId)?.byName.get(normalizeColumnName(name))?.comment ?? null
    const fieldIdOf = (name: string): string =>
      factByNorm.get(normalizeColumnName(name))?.fieldAssetId ?? ''

    const makeCode = (base: string): string => {
      let code = sanitizeCode(base)
      if (existingAttrNames.has(code)) code = `${code}_derived`
      let suffix = 2
      while (seenCodes.has(`${entityCode}.${code}`)) {
        code = `${sanitizeCode(base)}_${suffix}`
        suffix += 1
      }
      seenCodes.add(`${entityCode}.${code}`)
      return code
    }

    const tableBase = sanitizeCode(table.familyKey || table.tableName)
    const addHint = (hint: Omit<DerivedAttributeHint, 'entityCode' | 'tableAssetId'>): void => {
      hints.push({ ...hint, entityCode, tableAssetId: table.tableAssetId })
    }

    // 1) 履约时长：下单 -> 客户签收
    const purchaseCol = timeColumn(table, [/purchase/i, /下单/, /created/i, /创建/], [/approved/i, /delivered/i])
    const deliveredCol = timeColumn(table, [/delivered.*customer|客户签收|delivered/i, /送达|签收/], [/estimated/i, /预计/, /carrier/i])
    const estimatedCol = timeColumn(table, [/estimated/i, /预计/])
    if (purchaseCol && deliveredCol && normalizeColumnName(purchaseCol) !== normalizeColumnName(deliveredCol)) {
      const code = makeCode(`${tableBase}_delivery_days`)
      addHint({
        code,
        name: '履约时长（天）',
        role: 'measure',
        semanticType: 'quantity',
        definition: `从下单到客户签收的自然日时长（${purchaseCol} 到 ${deliveredCol}）；未送达为空，取整与跨日口径需业务确认`,
        unit: '天',
        aggregation: 'avg',
        additivity: 'non_additive',
        sourceColumns: [purchaseCol, deliveredCol],
        formulaNote: `DATEDIFF(day, ${purchaseCol}, ${deliveredCol})`,
        evidence: [{
          type: 'business_inference',
          tableAssetId: table.tableAssetId,
          note: `基于 ${purchaseCol} 与 ${deliveredCol} 两个时间字段派生的履约时长，单位：天`
        }]
      })
    }
    if (deliveredCol && estimatedCol && normalizeColumnName(deliveredCol) !== normalizeColumnName(estimatedCol)) {
      const code = makeCode(`${tableBase}_is_delivered_on_time`)
      addHint({
        code,
        name: '是否按时送达',
        role: 'dimension',
        semanticType: 'flag',
        definition: `实际签收日期不晚于预计送达日期为按时（true/1），超时或未送达为空`,
        sourceColumns: [deliveredCol, estimatedCol],
        formulaNote: `${deliveredCol} <= ${estimatedCol}`,
        evidence: [{
          type: 'business_inference',
          tableAssetId: table.tableAssetId,
          note: `基于 ${deliveredCol} 与 ${estimatedCol} 两个时间字段派生的按时送达标志`
        }]
      })
    }

    // 2) 评价响应时长：邀评发送 -> 评价提交
    const reviewStart = timeColumn(table, [/creation/i, /发送/, /邀评/, /created/i])
    const reviewEnd = timeColumn(table, [/answer/i, /response/i, /提交/, /answered/i], [/(^|_)creation/i])
    if (reviewStart && reviewEnd && normalizeColumnName(reviewStart) !== normalizeColumnName(reviewEnd)) {
      const code = makeCode(`${tableBase}_response_hours`)
      addHint({
        code,
        name: '评价响应时长（小时）',
        role: 'measure',
        semanticType: 'quantity',
        definition: `从邀评发送到客户提交评价的时长（${reviewStart} 到 ${reviewEnd}），单位小时`,
        unit: '小时',
        aggregation: 'avg',
        additivity: 'non_additive',
        sourceColumns: [reviewStart, reviewEnd],
        formulaNote: `TIMESTAMPDIFF(hour, ${reviewStart}, ${reviewEnd})`,
        evidence: [{
          type: 'business_inference',
          tableAssetId: table.tableAssetId,
          note: `基于 ${reviewStart} 与 ${reviewEnd} 两个时间字段派生的评价响应时长，单位：小时`
        }]
      })
    }

    // 3) 注释公式组合：SUM(col1 + col2) 等
    const formulaColumns = new Map<string, { formula: string; column: string }>()
    for (const column of table.columns) {
      for (const formula of column.commentFacts?.formulaHints ?? []) {
        const match = /SUM\s*\(\s*([A-Za-z0-9_]+)\s*\+\s*([A-Za-z0-9_]+)\s*\)/i.exec(formula)
        if (!match) continue
        const left = columnByNorm.get(normalizeColumnName(match[1])) ? match[1] : null
        const right = columnByNorm.get(normalizeColumnName(match[2])) ? match[2] : null
        if (!left || !right) continue
        const rightFact = columnByNorm.get(normalizeColumnName(right))!
        const rawComment = rightFact?.comment ?? column.comment ?? ''
        const clause = clauseWith(rawComment, `SUM(${left} + ${right})`) ?? clauseWith(rawComment, 'SUM(')
        const key = [left, right].map(normalizeColumnName).sort().join('+')
        if (!formulaColumns.has(key)) {
          formulaColumns.set(key, {
            formula: clause ?? formula.slice(0, 80),
            column: rightFact ? right : column.name
          })
        }
      }
    }
    for (const [key, info] of formulaColumns.entries()) {
      const [leftNorm, rightNorm] = key.split('+')
      const leftCol = table.columns.find(item => normalizeColumnName(item.name) === leftNorm)
      const rightCol = table.columns.find(item => normalizeColumnName(item.name) === rightNorm)
      if (!leftCol || !rightCol) continue
      const leftRaw = leftCol.name
      const rightRaw = rightCol.name
      const unit = leftCol.commentFacts?.unit && leftCol.commentFacts.unit === rightCol.commentFacts?.unit
        ? leftCol.commentFacts.unit
        : (rightCol.commentFacts?.unit || leftCol.commentFacts?.unit || undefined)
      const numericNames = `${leftRaw}_${rightRaw}`.toLowerCase()
      const semanticType = /price|freight|amount|value|gmv|payment/.test(numericNames) ? 'amount' : 'quantity'
      const code = makeCode(`${leftNorm}_plus_${rightNorm}`)
      const evidence: Evidence[] = [{
        type: 'business_inference',
        tableAssetId: table.tableAssetId,
        note: `基于 ${leftRaw} + ${rightRaw} 的注释公式口径派生${unit ? `，单位：${unit}` : ''}`
      }]
      if (info.formula) {
        evidence.push({
          type: 'ddl_comment',
          tableAssetId: table.tableAssetId,
          column: info.column,
          quote: info.formula
        })
      } else {
        evidence.push({ type: 'ddl_structure', tableAssetId: table.tableAssetId, column: rightRaw, note: `SUM(${leftRaw} + ${rightRaw})` })
      }
      addHint({
        code,
        name: /price/.test(numericNames) && /freight/.test(numericNames) ? '含运费商品GMV' : `${leftRaw} + ${rightRaw} 合计`,
        role: 'measure',
        semanticType,
        definition: `每行 ${leftRaw} + ${rightRaw} 的合计口径（${info.formula || `SUM(${leftRaw} + ${rightRaw})`}）`,
        ...(unit ? { unit } : {}),
        aggregation: 'sum',
        additivity: 'additive',
        sourceColumns: [leftRaw, rightRaw],
        formulaNote: info.formula || `SUM(${leftRaw} + ${rightRaw})`,
        evidence
      })
    }

    // 单表最多 3 个派生线索，控制上下文体积
    const tableHints = hints.filter(item => item.tableAssetId === table.tableAssetId)
    if (tableHints.length > 3) {
      const removeSet = new Set(tableHints.slice(3).map(item => `${item.entityCode}.${item.code}`))
      for (let i = hints.length - 1; i >= 0; i -= 1) {
        if (removeSet.has(`${hints[i].entityCode}.${hints[i].code}`)) hints.splice(i, 1)
      }
    }
    void fieldIdOf
  }
  return hints
}
