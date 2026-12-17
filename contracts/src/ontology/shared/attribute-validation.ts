import type {
  Aggregation,
  Additivity,
  Attribute,
  AttributeRole,
  AttributeSemanticType,
  Evidence,
  OntologyIssue,
  OpenQuestion,
  ValueDomain
} from '../types'
import type { ContextIndex, EvidenceScope } from './context'
import { validateEvidenceList } from './context'
import { normalizeColumnName, normalizeQuote } from './util'

export const ATTRIBUTE_ROLES: readonly AttributeRole[] = ['key', 'dimension', 'measure']
export const ATTRIBUTE_SEMANTIC_TYPES: readonly AttributeSemanticType[] = [
  'identifier', 'code', 'name', 'status', 'category', 'time', 'geo',
  'amount', 'quantity', 'rate', 'score', 'flag', 'text', 'reference', 'other'
]
export const AGGREGATIONS: readonly Aggregation[] = ['sum', 'avg', 'count', 'min', 'max', 'none', 'unknown']
export const ADDITIVITIES: readonly Additivity[] = ['additive', 'semi_additive', 'non_additive', 'ratio', 'unknown']
const TERMINAL_KEYWORDS = /(取消|不可用|不可售|作废|失败|终态|已关闭|已终止|cancel|unavailable|invalid|failed|closed|terminal)/i

function issue(code: string, path: string, message: string): OntologyIssue {
  return { code, severity: 'error', path, message }
}

function decimalString(value: unknown): value is string {
  return typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())
}

function quoteIncludes(quotes: string[], token: string): boolean {
  const needle = normalizeQuote(token).toLowerCase()
  if (!needle) return false
  return quotes.some(quote => quote.toLowerCase().includes(needle))
}

export interface AttributeValidationInput {
  attribute: Attribute
  path: string
  index: ContextIndex
  allowedTables: Set<string>
  allowedColumns?: Map<string, Set<string>>
  allowManual?: boolean
  allowDataProfile?: boolean
  openQuestions?: OpenQuestion[]
  openQuestionTargetKey?: string
  /** 是否允许派生属性（无绑定）：由外层按 derived 规则决定。 */
  requireBound?: boolean
  bindingCount?: number
  modelEntityKindByCode?: Map<string, string>
  /** 单元阶段可为 false：度量缺单位/unknown 的语义 openQuestion 由编译器在最终模型统一补登。 */
  enforceMeasureQuestions?: boolean
}

export function validateAttribute(
  input: AttributeValidationInput
): { issues: OntologyIssue[]; ddlCommentQuotes: string[] } {
  const { attribute, path, index, allowedTables, allowedColumns, allowManual = false } = input
  const issues: OntologyIssue[] = []
  const add = (code: string, message: string, subPath = ''): void => {
    issues.push(issue(code, subPath ? `${path}${subPath}` : path, message))
  }
  if (!attribute) {
    add('V2_ATTRIBUTE_BINDING', '属性为空')
    return { issues, ddlCommentQuotes: [] }
  }
  if (!attribute.code || !/^[a-z][a-z0-9_]*$/.test(attribute.code)) add('V2_ATTRIBUTE_BINDING', `属性编码非法：${attribute.code ?? ''}`)
  if (!attribute.name?.trim()) add('V2_ATTRIBUTE_BINDING', `属性 ${attribute.code} 缺少名称`)
  if (!ATTRIBUTE_ROLES.includes(attribute.role)) add('V2_ATTRIBUTE_BINDING', `属性 ${attribute.code} role 非法：${String(attribute.role)}`)
  if (!ATTRIBUTE_SEMANTIC_TYPES.includes(attribute.semanticType)) add('V2_ATTRIBUTE_BINDING', `属性 ${attribute.code} semanticType 非法：${String(attribute.semanticType)}`)
  if (attribute.role === 'measure') {
    if (!attribute.aggregation || !AGGREGATIONS.includes(attribute.aggregation)) {
      add('V2_ATTRIBUTE_BINDING', `度量属性 ${attribute.code} 缺少合法 aggregation`)
    }
    if (!attribute.additivity || !ADDITIVITIES.includes(attribute.additivity)) {
      add('V2_ATTRIBUTE_BINDING', `度量属性 ${attribute.code} 缺少合法 additivity`)
    }
    if (!['amount', 'quantity', 'rate', 'score', 'other'].includes(attribute.semanticType)) {
      add('V2_ATTRIBUTE_BINDING', `度量属性 ${attribute.code} 的 semanticType 必须为 amount/quantity/rate/score/other`)
    }
  }
  if (attribute.derived === true) {
    if (!attribute.definition?.trim()) add('V2_ATTRIBUTE_BINDING', `派生属性 ${attribute.code} 缺少 definition`)
  } else if (input.requireBound && (input.bindingCount ?? 0) === 0) {
    add('V2_ATTRIBUTE_BINDING', `非派生属性 ${attribute.code} 缺少字段绑定`)
  }

  const evidenceIssues = validateEvidenceList(
    attribute.evidence,
    index,
    { allowedTables, allowedColumns, allowManual, allowDataProfile: input.allowDataProfile === true },
    `${path}/evidence`
  )
  issues.push(...evidenceIssues)
  const ddlCommentQuotes = (attribute.evidence ?? [])
    .filter(item => item.type === 'ddl_comment' && item.quote)
    .map(item => normalizeQuote(item.quote))
  const inferenceNotes = (attribute.evidence ?? [])
    .filter(item => item.type === 'business_inference' && item.note)
    .map(item => item.note!)
  const manualEvidence = (attribute.evidence ?? []).filter(item => item.type === 'manual_confirmed')

  // valueDomain
  if (attribute.valueDomain !== undefined && attribute.valueDomain !== null) {
    validateValueDomain({
      valueDomain: attribute.valueDomain,
      attribute,
      path: `${path}/valueDomain`,
      index,
      ddlCommentQuotes,
      manualEvidence,
      allowManual,
      add,
      modelEntityKindByCode: input.modelEntityKindByCode
    })
  }

  // unit must be backed by dd_comment or manual_confirmed
  if (attribute.unit !== undefined && attribute.unit !== null && String(attribute.unit).trim()) {
    const unit = String(attribute.unit).trim()
    const supportedByComment = quoteIncludes(ddlCommentQuotes, unit)
    const supportedByManual = manualEvidence.length > 0
    // 派生业务属性（derived=true）的单位可来自派生推断说明（如“单位：天/小时”），不属于无依据编造
    const supportedByDerivationInference = attribute.derived === true &&
      inferenceNotes.some(note => note.includes(unit))
    if (allowManual) {
      if (!supportedByComment && !supportedByManual && !supportedByDerivationInference) {
        add('V2_ATTRIBUTE_BINDING', `属性 ${attribute.code} 的 unit 缺少注释、派生推断或人工确认证据：${unit}`)
      }
    } else if (!supportedByComment && !supportedByDerivationInference) {
      add('V2_ATTRIBUTE_BINDING', `属性 ${attribute.code} 的 unit 未出现在 ddl_comment 证据中且无派生推断说明：${unit}`)
    }
  }

  // measure unknown aggregation/additivity / unit openQuestions
  if (attribute.role === 'measure' && input.enforceMeasureQuestions !== false) {
    const openQuestions = input.openQuestions ?? []
    const targetOk = (question: OpenQuestion): boolean => {
      if (question.category !== 'semantics') return false
      // 已解决（resolved，含 resolution 说明）的问题仍视为已登记的语义说明，不再要求必须未关闭
      if (input.openQuestionTargetKey) {
        const target = question.target
        return target?.kind === 'attribute' && `${target.entityCode}.${target.attributeCode}` === input.openQuestionTargetKey
      }
      return question.target?.kind === 'attribute' && question.target.attributeCode === attribute.code
    }
    const hasOpen = (): boolean => openQuestions.some(targetOk)
    if (attribute.aggregation === 'unknown' || attribute.additivity === 'unknown') {
      if (!hasOpen()) add('V2_ATTRIBUTE_BINDING', `度量属性 ${attribute.code} 的 aggregation/additivity=unknown 时必须有语义 openQuestion`)
    }
    if (['amount', 'quantity', 'rate'].includes(attribute.semanticType) && !(attribute.unit ?? '').trim() && !hasOpen()) {
      add('V2_ATTRIBUTE_BINDING', `度量属性 ${attribute.code} 缺少单位且未登记语义 openQuestion`)
    }
  }

  return { issues, ddlCommentQuotes }
}

interface ValueDomainContext {
  valueDomain: ValueDomain
  attribute: Attribute
  path: string
  index: ContextIndex
  ddlCommentQuotes: string[]
  manualEvidence: Evidence[]
  allowManual: boolean
  add: (code: string, message: string, subPath?: string) => void
  modelEntityKindByCode?: Map<string, string>
}

function validateValueDomain(ctx: ValueDomainContext): void {
  const { valueDomain, path, index, ddlCommentQuotes, manualEvidence, allowManual, add } = ctx
  const source = valueDomain.source
  if (!['ddl_comment', 'dictionary_table', 'manual_confirmed'].includes(String(source))) {
    add('V2_VALUE_DOMAIN_INVALID', `valueDomain.source 非法：${String(source)}`, '')
    return
  }
  const hasValues = Array.isArray(valueDomain.values) && valueDomain.values.length > 0
  const hasRange = Boolean(valueDomain.range)
  if (hasValues && hasRange) add('V2_VALUE_DOMAIN_INVALID', 'values 与 range 互斥', '')
  if (source === 'dictionary_table') {
    if (hasValues || hasRange) add('V2_VALUE_DOMAIN_INVALID', 'dictionary_table 来源不得内联 values/range', '')
    if (!valueDomain.sourceRef?.tableAssetId || !valueDomain.sourceRef?.valueColumn) {
      add('V2_VALUE_DOMAIN_INVALID', 'dictionary_table 必须提供 sourceRef.tableAssetId/valueColumn', '/sourceRef')
    } else {
      const table = index.tablesById.get(valueDomain.sourceRef.tableAssetId)
      if (!table) add('V2_VALUE_DOMAIN_INVALID', `dictionary_table 表不存在：${valueDomain.sourceRef.tableAssetId}`, '/sourceRef')
      else {
        const columns = index.columnsByTableId.get(table.tableAssetId)?.byName
        if (!columns?.has(normalizeColumnName(valueDomain.sourceRef.valueColumn))) {
          add('V2_VALUE_DOMAIN_INVALID', `dictionary_table valueColumn 不存在：${valueDomain.sourceRef.valueColumn}`, '/sourceRef')
        }
        if (valueDomain.sourceRef.labelColumn && !columns?.has(normalizeColumnName(valueDomain.sourceRef.labelColumn))) {
          add('V2_VALUE_DOMAIN_INVALID', `dictionary_table labelColumn 不存在：${valueDomain.sourceRef.labelColumn}`, '/sourceRef')
        }
      }
    }
    return
  }
  if (!hasValues && !hasRange) {
    add('V2_VALUE_DOMAIN_INVALID', `${source} 来源必须提供 values 或 range`, '')
    return
  }
  if (source === 'manual_confirmed') {
    if (!allowManual) add('E_MANUAL_EVIDENCE_FORBIDDEN', 'LLM 输出禁止使用 source=manual_confirmed', '')
    if (valueDomain.confirmed !== true) add('V2_VALUE_DOMAIN_INVALID', 'manual_confirmed 必须 confirmed=true', '/confirmed')
    if (manualEvidence.length === 0) add('V2_VALUE_DOMAIN_INVALID', 'manual_confirmed 必须存在 manual_confirmed evidence', '')
  }
  if (source === 'ddl_comment') {
    if (ddlCommentQuotes.length === 0) {
      add('V2_VALUE_DOMAIN_INVALID', 'ddl_comment 值域必须有 ddl_comment 证据', '')
    }
  }
  if (hasValues) {
    const seen = new Set<string>()
    for (const [indexNumber, value] of (valueDomain.values ?? []).entries()) {
      const sub = `/values/${indexNumber}`
      if (!value?.code || !value.code.trim()) {
        add('V2_VALUE_DOMAIN_INVALID', '枚举值 code 不能为空', `${sub}/code`)
        continue
      }
      const key = value.code.trim()
      if (seen.has(key)) add('V2_VALUE_DOMAIN_INVALID', `枚举值 code 重复：${key}`, `${sub}/code`)
      seen.add(key)
      if (source === 'ddl_comment') {
        const codeOk = quoteIncludes(ddlCommentQuotes, key)
        const labelOk = !value.label || quoteIncludes(ddlCommentQuotes, value.label)
        if (!codeOk || !labelOk) {
          add('V2_VALUE_DOMAIN_INVALID', `枚举值 ${key}${value.label ? `（${value.label}）` : ''} 未出现在 ddl_comment 证据中`, sub)
        }
        if (value.terminal === true && !ddlCommentQuotes.some(quote => TERMINAL_KEYWORDS.test(quote) && (quoteIncludes([quote], key) || !value.label || quoteIncludes([quote], value.label)))) {
          add('V2_VALUE_DOMAIN_INVALID', `枚举值 ${key} 标记 terminal=true 但注释证据无终态语义`, sub)
        }
      }
    }
  }
  if (hasRange && valueDomain.range) {
    const range = valueDomain.range
    if (range.kind !== 'declared' && range.kind !== 'comment_mentioned') {
      add('V2_VALUE_DOMAIN_INVALID', `range.kind 非法：${String(range.kind)}`, '/range/kind')
    }
    if (range.min === undefined && range.max === undefined) add('V2_VALUE_DOMAIN_INVALID', 'range 至少需要 min 或 max', '/range')
    if (range.min !== undefined && !decimalString(range.min)) add('V2_VALUE_DOMAIN_INVALID', `range.min 非法：${String(range.min)}`, '/range/min')
    if (range.max !== undefined && !decimalString(range.max)) add('V2_VALUE_DOMAIN_INVALID', `range.max 非法：${String(range.max)}`, '/range/max')
    if (decimalString(range.min) && decimalString(range.max) && Number(range.min) > Number(range.max)) {
      add('V2_VALUE_DOMAIN_INVALID', 'range.min 不能大于 range.max', '/range')
    }
    if (range.includeMin !== undefined && typeof range.includeMin !== 'boolean') add('V2_VALUE_DOMAIN_INVALID', 'includeMin 必须为 boolean', '/range/includeMin')
    if (range.includeMax !== undefined && typeof range.includeMax !== 'boolean') add('V2_VALUE_DOMAIN_INVALID', 'includeMax 必须为 boolean', '/range/includeMax')
    if (source === 'ddl_comment') {
      if (range.min !== undefined && !quoteIncludes(ddlCommentQuotes, range.min)) add('V2_VALUE_DOMAIN_INVALID', `range.min 未出现在 ddl_comment 证据中：${range.min}`, '/range/min')
      if (range.max !== undefined && !quoteIncludes(ddlCommentQuotes, range.max)) add('V2_VALUE_DOMAIN_INVALID', `range.max 未出现在 ddl_comment 证据中：${range.max}`, '/range/max')
    }
  }
  void ctx.modelEntityKindByCode
}

export { validateEvidenceList, issue as makeIssue }
export type { EvidenceScope }
