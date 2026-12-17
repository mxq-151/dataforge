import type { Evidence, OpenQuestion, OntologyIssue } from '../types'

export interface OpenQuestionValidationOptions {
  allowLocalId?: boolean
  entityCodes?: Set<string>
  attributeKeys?: Set<string>
  relationCodes?: Set<string>
  tableIds?: Set<string>
  candidateIds?: Set<string>
  pathPrefix?: string
  /** 校验 openQuestion.evidence（由调用方提供上下文与允许的证据类型）。 */
  validateEvidence?: (evidence: Evidence[] | undefined, path: string) => OntologyIssue[]
}

const CATEGORIES = new Set(['identity', 'grain', 'relation', 'value_domain', 'semantics', 'coverage', 'other'])
const STATUSES = new Set(['open', 'resolved', 'deferred', 'accepted_risk'])

export function validateOpenQuestions(
  questions: OpenQuestion[] | undefined,
  options: OpenQuestionValidationOptions = {}
): OntologyIssue[] {
  const issues: OntologyIssue[] = []
  const prefix = options.pathPrefix ?? '/openQuestions'
  const ids = new Set<string>()
  const list = Array.isArray(questions) ? questions : []
  const idPattern = options.allowLocalId ? /^oq_[a-z0-9_]+$/ : /^oq_[0-9]+$/
  list.forEach((question, index) => {
    const path = `${prefix}/${index}`
    const add = (message: string, code = 'V2_OPEN_QUESTION_BLOCKING'): void => {
      issues.push({ code, severity: 'error', path, message })
    }
    if (!question || typeof question !== 'object') {
      add('openQuestion 必须是对象')
      return
    }
    if (!question.id || !idPattern.test(question.id)) add(`openQuestion id 格式非法：${question.id ?? ''}`)
    else if (ids.has(question.id)) add(`openQuestion id 重复：${question.id}`)
    else ids.add(question.id)
    if (!question.question || !question.question.trim()) add('openQuestion.question 不能为空')
    if (!CATEGORIES.has(question.category)) add(`openQuestion category 非法：${String(question.category)}`)
    if (!STATUSES.has(question.status)) add(`openQuestion status 非法：${String(question.status)}`)
    if (typeof question.blocking !== 'boolean') add('openQuestion.blocking 必须是 boolean')
    if (question.status === 'resolved' && !(question.resolution ?? '').trim()) add('resolved 状态必须填写 resolution')
    if (question.status === 'open' && (question.resolution ?? '').trim()) add('open 状态不得填写 resolution')
    if (question.status === 'deferred' && question.blocking === true) add('deferred 仅允许 blocking=false')
    if (question.status === 'accepted_risk') {
      if (question.blocking === true) add('accepted_risk 要求 blocking=false')
      if (!question.acceptedRisk || !question.acceptedRisk.reason?.trim()) add('accepted_risk 必须填写 acceptedRisk.reason')
    }
    if (question.acceptedRisk && question.status !== 'accepted_risk') add('acceptedRisk 仅允许 status=accepted_risk')
    if (question.recommendation !== undefined && question.recommendation !== null) {
      if (typeof question.recommendation !== 'string' || !question.recommendation.trim()) {
        add('openQuestion.recommendation 必须是非空字符串')
      }
    }
    if (question.blocking === true && question.status === 'resolved') {
      // resolved 是允许的
    }
    if (question.target) {
      const target = question.target
      const validKinds = ['entity', 'attribute', 'relation', 'table', 'column', 'relation_candidate', 'model']
      if (!validKinds.includes(target.kind)) {
        add(`openQuestion target.kind 非法：${String(target.kind)}`)
      } else if (target.kind === 'entity') {
        if (!target.entityCode) add('entity target 缺少 entityCode')
        else if (options.entityCodes && !options.entityCodes.has(target.entityCode)) add(`target 实体不存在：${target.entityCode}`)
      } else if (target.kind === 'attribute') {
        if (!target.entityCode || !target.attributeCode) add('attribute target 缺少 entityCode/attributeCode')
        else if (options.attributeKeys && !options.attributeKeys.has(`${target.entityCode}.${target.attributeCode}`)) {
          add(`target 属性不存在：${target.entityCode}.${target.attributeCode}`)
        }
      } else if (target.kind === 'relation') {
        if (!target.relationCode) add('relation target 缺少 relationCode')
        else if (options.relationCodes && !options.relationCodes.has(target.relationCode)) add(`target 关系不存在：${target.relationCode}`)
      } else if (target.kind === 'table') {
        if (!target.tableAssetId) add('table target 缺少 tableAssetId')
        else if (options.tableIds && !options.tableIds.has(target.tableAssetId)) add(`target 表不存在：${target.tableAssetId}`)
      } else if (target.kind === 'column') {
        if (!target.tableAssetId || !target.column) add('column target 缺少 tableAssetId/column')
        else if (options.tableIds && !options.tableIds.has(target.tableAssetId)) add(`target 表不存在：${target.tableAssetId}`)
      } else if (target.kind === 'relation_candidate') {
        if (!target.candidateId) add('relation_candidate target 缺少 candidateId')
        else if (options.candidateIds && !options.candidateIds.has(target.candidateId)) add(`target 候选不存在：${target.candidateId}`)
      }
    }
    if (options.validateEvidence && question.evidence !== undefined) {
      issues.push(...options.validateEvidence(question.evidence, `${path}/evidence`))
    }
  })
  return issues
}
