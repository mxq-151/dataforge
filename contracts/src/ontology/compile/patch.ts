/** Phase 3 语义补丁应用（白名单操作，不改变实体/属性/关系编码与结构归属）。 */
import type {
  BlueprintAmendment,
  BusinessModel,
  DdlContext,
  Evidence,
  FactBase,
  OntologyIssue,
  OpenQuestion,
  ReconciliationPatch,
  Relation,
  ValidationResult
} from '../types'
import { buildContextIndex, validateEvidenceList } from '../shared/context'
import { computeModelStats, validateModel } from './validator'
import { canonicalJson, sortBy } from '../shared/util'
import { containsManualMarker } from '../unit/validator'

export interface ApplyPatchOptions {
  facts?: FactBase
  amendments?: BlueprintAmendment[]
}

export interface ApplyPatchResult {
  model: BusinessModel
  validation: ValidationResult
  applied: number
}

function cloneModel(model: BusinessModel): BusinessModel {
  return JSON.parse(JSON.stringify(model)) as BusinessModel
}

function evidenceIssue(path: string, message: string, code = 'V2_PATCH_INVALID'): OntologyIssue {
  return { code, severity: 'error', path, message }
}

export function applySemanticPatch(
  baseModel: BusinessModel,
  patch: ReconciliationPatch | null | undefined,
  context: DdlContext,
  options: ApplyPatchOptions = {}
): ApplyPatchResult {
  const model = cloneModel(baseModel)
  const index = buildContextIndex(context)
  const preIssues: OntologyIssue[] = []
  if (!patch) {
    return { model, validation: validateModel(model, context, { facts: options.facts }), applied: 0 }
  }
  if (containsManualMarker(patch)) {
    preIssues.push(evidenceIssue('/', '补丁禁止包含 manual_confirmed 证据或 source', 'E_MANUAL_EVIDENCE_FORBIDDEN'))
  }
  if (patch.runId && patch.runId !== model.meta.modelKey && !patch.runId.startsWith('run')) {
    // no-op: runId semantics validated by controller; keep permissive here
  }
  if (!Array.isArray(patch.operations)) {
    preIssues.push(evidenceIssue('/operations', 'operations 必须是数组'))
  }
  if (preIssues.length > 0) {
    return { model, validation: validateModel(model, context, { facts: options.facts }), applied: 0 }
  }

  let applied = 0
  const fail = (path: string, message: string, code = 'V2_PATCH_INVALID'): ApplyPatchResult => {
    preIssues.push(evidenceIssue(path, message, code))
    const validation = validateModel(model, context, { facts: options.facts })
    return {
      model,
      validation: {
        ok: false,
        issues: [...preIssues, ...validation.issues],
        summary: {
          errors: [...preIssues, ...validation.issues].filter(issue => issue.severity === 'error').length,
          warnings: [...preIssues, ...validation.issues].filter(issue => issue.severity === 'warning').length,
          conflicts: [...preIssues, ...validation.issues].filter(issue => issue.severity === 'conflict').length
        }
      },
      applied: 0
    }
  }

  const tablesOfEntity = (entityCode: string): string[] =>
    model.tableMappings.filter(mapping => mapping.role !== 'ignored' && mapping.entityCodes.includes(entityCode)).map(mapping => mapping.tableAssetId)
  const bindingScope = (entityCode: string, attributeCode: string): { tables: Set<string>; columns?: Map<string, Set<string>> } => {
    const tables = new Set<string>()
    const columns = new Map<string, Set<string>>()
    for (const mapping of model.tableMappings) {
      if (mapping.role === 'ignored') continue
      for (const binding of mapping.columnBindings) {
        if (binding.entityCode !== entityCode || binding.attributeCode !== attributeCode) continue
        tables.add(mapping.tableAssetId)
        const set = columns.get(mapping.tableAssetId) ?? new Set<string>()
        set.add(binding.column.trim().toLowerCase())
        columns.set(mapping.tableAssetId, set)
      }
    }
    if (tables.size === 0) for (const tableId of tablesOfEntity(entityCode)) tables.add(tableId)
    return { tables, columns: columns.size > 0 ? columns : undefined }
  }
  const relationScope = (relation: Relation): Set<string> => {
    const tables = new Set<string>()
    for (const code of [relation.fromEntity, relation.toEntity]) {
      for (const tableId of tablesOfEntity(code)) tables.add(tableId)
    }
    for (const binding of relation.bindings ?? []) {
      tables.add(binding.fromTableAssetId)
      tables.add(binding.toTableAssetId)
    }
    return tables
  }

  const resolveTarget = (target: OpenQuestion['target']): {
    kind: string
    object: Record<string, unknown>
    allowedTables: Set<string>
    allowedColumns?: Map<string, Set<string>>
    code: string
  } | null => {
    if (!target) return null
    if (target.kind === 'entity') {
      const entity = model.entities.find(item => item.code === target.entityCode)
      if (!entity) return null
      return { kind: 'entity', object: entity as unknown as Record<string, unknown>, allowedTables: new Set(tablesOfEntity(entity.code)), code: entity.code }
    }
    if (target.kind === 'attribute') {
      const entity = model.entities.find(item => item.code === target.entityCode)
      const attribute = entity?.attributes.find(item => item.code === target.attributeCode)
      if (!attribute) return null
      const scope = bindingScope(target.entityCode, target.attributeCode)
      return { kind: 'attribute', object: attribute as unknown as Record<string, unknown>, allowedTables: scope.tables, ...(scope.columns ? { allowedColumns: scope.columns } : {}), code: `${target.entityCode}.${target.attributeCode}` }
    }
    if (target.kind === 'relation') {
      const relation = model.relations.find(item => item.code === target.relationCode)
      if (!relation) return null
      return { kind: 'relation', object: relation as unknown as Record<string, unknown>, allowedTables: relationScope(relation), code: relation.code }
    }
    return null
  }

  const validatePatchEvidence = (
    evidence: Evidence[] | undefined,
    allowedTables: Set<string> | undefined,
    allowedColumns: Map<string, Set<string>> | undefined,
    path: string
  ): OntologyIssue[] => validateEvidenceList(evidence, index, {
    ...(allowedTables ? { allowedTables } : {}),
    ...(allowedColumns ? { allowedColumns } : {}),
    allowManual: false,
    allowDataProfile: false
  }, path)

  const appendEvidence = (object: Record<string, unknown>, evidence: Evidence[]): void => {
    const existing = Array.isArray(object.evidence) ? (object.evidence as Evidence[]) : []
    const seen = new Set(existing.map(item => canonicalJson(item)))
    const next = [...existing]
    for (const item of evidence) {
      const key = canonicalJson(item)
      if (!seen.has(key)) {
        seen.add(key)
        next.push({ ...item })
      }
    }
    object.evidence = next
  }

  const applySetField = (
    op: Extract<ReconciliationPatch['operations'][number], { op: 'set_name' | 'set_aliases' | 'set_definition' | 'set_caveats' | 'set_grain' }>,
    path: string
  ): string | null => {
    const resolved = resolveTarget(op.target)
    if (!resolved) return `${path}: 目标对象不存在`
    const field = op.op === 'set_name' ? 'name'
      : op.op === 'set_aliases' ? 'aliases'
        : op.op === 'set_definition' ? 'definition'
          : op.op === 'set_caveats' ? 'caveats'
            : 'grain'
    if (field === 'grain' && resolved.kind !== 'entity') return `${path}: set_grain 仅支持 entity`
    if (typeof (op as { evidence?: unknown }).evidence === 'undefined' || !Array.isArray(op.evidence) || op.evidence.length === 0) {
      return `${path}: ${op.op} 必须提供 evidence`
    }
    const evidenceIssues = validatePatchEvidence(op.evidence, resolved.allowedTables, resolved.allowedColumns, `${path}/evidence`)
    if (evidenceIssues.length > 0) return `${path}: evidence 校验失败：${evidenceIssues.map(item => item.message).join('; ')}`
    if (op.op === 'set_aliases') {
      if (!Array.isArray(op.value) || op.value.some(item => typeof item !== 'string')) return `${path}: aliases 必须是字符串数组`
      resolved.object.aliases = [...new Set((op.value as string[]).map(item => item.trim()).filter(Boolean))]
    } else if (op.op === 'set_caveats') {
      if (!Array.isArray(op.value) || op.value.some(item => typeof item !== 'string')) return `${path}: caveats 必须是字符串数组`
      resolved.object.caveats = [...new Set((op.value as string[]).map(item => item.trim()).filter(Boolean))]
    } else {
      if (typeof op.value !== 'string' || !op.value.trim()) return `${path}: ${op.op} 需要非空字符串`
      resolved.object[field] = op.value.trim()
    }
    appendEvidence(resolved.object, op.evidence)
    applied += 1
    return null
  }

  for (const [indexNumber, operation] of patch.operations.entries()) {
    const path = `/operations/${indexNumber}`
    if (!operation || typeof operation !== 'object') return fail(path, 'operation 必须是对象')
    if (containsManualMarker(operation)) {
      return fail(path, '补丁操作禁止包含 manual_confirmed', 'E_MANUAL_EVIDENCE_FORBIDDEN')
    }
    switch (operation.op) {
      case 'set_name':
      case 'set_aliases':
      case 'set_definition':
      case 'set_caveats':
      case 'set_grain': {
        const error = applySetField(operation, path)
        if (error) return fail(path, error)
        break
      }
      case 'update_relation_metadata': {
        const relation = model.relations.find(item => item.code === operation.relationCode)
        if (!relation) return fail(path, `关系不存在：${operation.relationCode}`)
        if (!Array.isArray(operation.evidence) || operation.evidence.length === 0) return fail(path, 'update_relation_metadata 必须提供 evidence')
        const evidenceIssues = validatePatchEvidence(operation.evidence, relationScope(relation), undefined, `${path}/evidence`)
        if (evidenceIssues.length > 0) return fail(path, `evidence 校验失败：${evidenceIssues.map(item => item.message).join('; ')}`)
        if (operation.name !== undefined) {
          if (!operation.name.trim()) return fail(path, 'name 不能为空')
          relation.name = operation.name.trim()
        }
        if (operation.fromRole !== undefined) relation.fromRole = operation.fromRole
        if (operation.toRole !== undefined) relation.toRole = operation.toRole
        if (operation.kind !== undefined) relation.kind = operation.kind
        if (operation.cardinality !== undefined) relation.cardinality = operation.cardinality
        if (operation.optional !== undefined) relation.optional = operation.optional
        if (operation.definition !== undefined) relation.definition = operation.definition
        appendEvidence(relation as unknown as Record<string, unknown>, operation.evidence)
        applied += 1
        break
      }
      case 'resolve_open_question': {
        const question = model.openQuestions.find(item => item.id === operation.openQuestionId)
        if (!question) return fail(path, `openQuestion 不存在：${operation.openQuestionId}`)
        if (!operation.resolution?.trim()) return fail(path, 'resolve_open_question 需要 resolution')
        if (question.blocking === true && !operation.evidence?.length) {
          // resolve blocking requires evidence
          return fail(path, '解决 blocking 问题必须提供 evidence')
        }
        if (operation.evidence?.length) {
          const evidenceIssues = validatePatchEvidence(operation.evidence, undefined, undefined, `${path}/evidence`)
          if (evidenceIssues.length > 0) return fail(path, `evidence 校验失败：${evidenceIssues.map(item => item.message).join('; ')}`)
          question.evidence = [...(question.evidence ?? []), ...operation.evidence.map(item => ({ ...item }))]
        }
        question.status = 'resolved'
        question.resolution = operation.resolution.trim()
        applied += 1
        break
      }
      case 'accept_open_question_risk': {
        const question = model.openQuestions.find(item => item.id === operation.openQuestionId)
        if (!question) return fail(path, `openQuestion 不存在：${operation.openQuestionId}`)
        if (!operation.reason?.trim()) return fail(path, 'accept_open_question_risk 需要 reason')
        question.blocking = false
        question.status = 'accepted_risk'
        question.resolution = operation.reason.trim()
        question.acceptedRisk = {
          reason: operation.reason.trim(),
          ...(operation.acceptedBy ? { acceptedBy: operation.acceptedBy } : {}),
          ...(operation.acceptedAt ? { acceptedAt: operation.acceptedAt } : {})
        }
        applied += 1
        break
      }
      case 'add_open_question': {
        if (!operation.question?.trim()) return fail(path, 'add_open_question 需要 question')
        if (operation.evidence?.length) {
          const evidenceIssues = validatePatchEvidence(operation.evidence, undefined, undefined, `${path}/evidence`)
          if (evidenceIssues.length > 0) return fail(path, `evidence 校验失败：${evidenceIssues.map(item => item.message).join('; ')}`)
        }
        const max = model.openQuestions.reduce((current, item) => {
          const match = /^oq_(\d+)$/.exec(item.id)
          return match ? Math.max(current, Number(match[1])) : current
        }, 0)
        const question: OpenQuestion = {
          id: `oq_${max + 1}`,
          question: operation.question.trim(),
          category: operation.category,
          blocking: operation.blocking === true,
          status: 'open',
          ...(operation.target ? { target: operation.target } : {}),
          ...(operation.evidence?.length ? { evidence: operation.evidence.map(item => ({ ...item })) } : {})
        }
        model.openQuestions.push(question)
        applied += 1
        break
      }
      case 'apply_metadata_amendment': {
        const amendment = (options.amendments ?? []).find(item => item.id === operation.amendmentId)
        if (!amendment) return fail(path, `amendment 不存在：${operation.amendmentId}`)
        if (amendment.op !== 'set_metadata' || !amendment.target || !amendment.payload || typeof amendment.payload.field !== 'string') {
          return fail(path, `仅支持 set_metadata 类蓝图修订；结构性修订需返回蓝图确认节点`, 'E_BLUEPRINT_AMENDMENT_REQUIRED')
        }
        const fieldMap: Record<string, 'set_name' | 'set_aliases' | 'set_definition' | 'set_caveats' | 'set_grain'> = {
          name: 'set_name',
          aliases: 'set_aliases',
          definition: 'set_definition',
          caveats: 'set_caveats',
          grain: 'set_grain'
        }
        const opName = fieldMap[amendment.payload.field]
        if (!opName) return fail(path, `不支持的 metadata 字段：${amendment.payload.field}`)
        const evidence = [...(amendment.evidence ?? []), ...(operation.evidence ?? [])]
        if (evidence.length === 0) return fail(path, 'apply_metadata_amendment 需要 evidence')
        const synthetic = {
          op: opName,
          target: amendment.target,
          value: amendment.payload.value,
          evidence,
          ...(amendment.reason ? { reason: amendment.reason } : {})
        } as Extract<ReconciliationPatch['operations'][number], { op: 'set_name' | 'set_aliases' | 'set_definition' | 'set_caveats' | 'set_grain' }>
        const error = applySetField(synthetic, path)
        if (error) return fail(path, error)
        break
      }
      default:
        return fail(path, `不支持的补丁操作：${String((operation as { op?: unknown }).op)}`)
    }
  }

  model.meta.stats = computeModelStats(context, model)
  const validation = validateModel(model, context, { facts: options.facts })
  if (preIssues.length > 0) {
    const issues = [...preIssues, ...validation.issues]
    return {
      model: baseModel,
      validation: {
        ok: false,
        issues,
        summary: {
          errors: issues.filter(issue => issue.severity === 'error').length,
          warnings: issues.filter(issue => issue.severity === 'warning').length,
          conflicts: issues.filter(issue => issue.severity === 'conflict').length
        }
      },
      applied: 0
    }
  }
  return { model, validation, applied }
}

export { sortBy }
