/** 定稿前需求记录预检；直接使用现有 mapper/normalizer，不放宽后端词表规则。 */
import { mapRequirementModelRecords } from "../../../../theia-ext/src/common/requirement-submission/requirement-model-records"
import type { RequirementModel, RequirementModelItem } from "../../../../theia-ext/src/common/requirement-model"

export interface RequirementPreflight {
  ok: boolean
  issues: PreflightIssue[]
  candidates?: ReturnType<typeof mapRequirementModelRecords>
}

export type PreflightIssue = {
  code: string
  itemType?: string
  itemRef?: string
  severity?: 'error' | 'warning'
  message: string
}

export interface PreflightReferenceContext {
  /** 已发布 SourceEntity 表名（不带层前缀）。 */
  publishedTables?: string[]
  /** 已发布 Dimension 名称。 */
  publishedDimensions?: string[]
}

function active(model: RequirementModel): RequirementModelItem[] {
  return model.indicators.filter(item => item.changeStatus !== 'removed')
}

function splitRefs(value: string | undefined): string[] {
  return String(value ?? '')
    .split(/[,，;；、]/)
    .map(part => part.trim())
    .filter(Boolean)
}

function shortName(ref: string): string {
  return ref.includes('.') ? ref.split('.').slice(1).join('.') : ref
}

const TIME_ABSTRACT_TOKENS = new Set(['日', '月', '周', '年', '天', '时', '分', '日/月', 'hour', 'day', 'week', 'month', 'year', 'timestamp', 'date'])

/**
 * 业务引用真实性校验：自由文本字段（下钻维度/时间维度/来源表）必须能解析到
 * 设计映射、已发布资产或同条目来源字段，防止 LLM 占位值（如 DIM_B/TD_A）混入文档。
 * 没有可用 ground truth 时跳过对应检查，不凭空报错。
 */
export function preflightRequirementModel(model: RequirementModel, context?: PreflightReferenceContext): RequirementPreflight {
  const candidates = mapRequirementModelRecords(model)
  const issues: PreflightIssue[] = candidates.issues.map(issue => ({
    code: String(issue.code),
    ...(issue.itemType ? { itemType: String(issue.itemType) } : {}),
    ...(issue.itemRef ? { itemRef: String(issue.itemRef) } : {}),
    message: issue.message,
  }))

  const mappings = model.design?.tableMappings ?? []
  const mappingTables = mappings.map(mapping => mapping.table)
  const knownTables = new Set<string>([...mappingTables, ...(context?.publishedTables ?? []).map(shortName)].filter(Boolean))
  const knownDimensions = new Set<string>([
    ...mappings.filter(mapping => mapping.layer === 'dim').map(mapping => mapping.table),
    ...(context?.publishedDimensions ?? []).map(shortName),
  ].filter(Boolean))

  for (const item of active(model)) {
    for (const drill of splitRefs(item.fields.drill ?? item.fields.drillDimensions)) {
      if (knownDimensions.size > 0 && !knownDimensions.has(shortName(drill))) {
        issues.push({
          code: 'unresolved-drill-reference', itemType: 'indicators', itemRef: item.code, severity: 'error',
          message: `可下钻维度 "${drill}" 未解析到任何维度表（设计映射 dim 层或已发布 Dimension）`,
        })
      }
    }
    const time = String(item.fields.time ?? item.fields.timeDimension ?? '').trim()
    const sourceFields = String(item.fields.sourceFields ?? item.fields.sourceField ?? '')
    if (time && sourceFields) {
      const sourceColumns = splitRefs(sourceFields).map(ref => ref.includes('.') ? ref.split('.').pop()! : ref)
      const normalizedTime = time.replace(/[（(].*$/, '').trim().toLowerCase()
      const resolved = sourceColumns.some(column => column.toLowerCase() === normalizedTime)
        || sourceFields.toLowerCase().includes(normalizedTime)
        || TIME_ABSTRACT_TOKENS.has(normalizedTime)
      if (!resolved) {
        issues.push({
          code: 'unresolved-time-reference', itemType: 'indicators', itemRef: item.code, severity: 'error',
          message: `时间维度 "${time}" 未出现在该指标的来源字段中，疑似占位值`,
        })
      }
    }
    const sourceTable = String(item.fields.sourceTable ?? item.fields.source ?? '').trim()
    if (sourceTable && knownTables.size > 0 && !knownTables.has(shortName(sourceTable)) && !sourceTable.startsWith('metric:')) {
      issues.push({
        code: 'unresolved-source-table', itemType: 'indicators', itemRef: item.code, severity: 'warning',
        message: `来源表 "${sourceTable}" 未解析到设计映射或已发布资产`,
      })
    }
  }

  const errors = issues.filter(issue => issue.severity !== 'warning')
  return { ok: errors.length === 0, issues, candidates }
}
