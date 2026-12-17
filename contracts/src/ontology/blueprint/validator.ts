/** 蓝图确定性校验（B1–B10）。 */
import type {
  Blueprint,
  DdlContext,
  FactBase,
  OntologyIssue,
  ValidationResult
} from '../types'
import { BLUEPRINT_SCHEMA_VERSION, CODE_PATTERN } from '../types'
import {
  buildContextIndex,
  isForeignKeyConstraint,
  validateEvidenceList
} from '../shared/context'
import { normalizeColumnName, normalizeName } from '../shared/util'
import { validateOpenQuestions } from '../shared/open-questions'

const ENTITY_KINDS = new Set(['subject', 'event', 'reference', 'detail', 'aggregate'])
const RELATION_KINDS = new Set(['reference', 'composition', 'association', 'classification', 'derived'])
const CARDINALITIES = new Set(['one_to_one', 'one_to_many', 'many_to_one', 'many_to_many'])
const TABLE_ROLES = new Set(['carrier', 'aggregate', 'ignored'])
const IGNORED_TABLE_REASONS = new Set(['temp', 'backup', 'log', 'staging', 'duplicate', 'out_of_scope', 'other'])

export interface BlueprintValidationOptions {
  allowManualEvidence?: boolean
  facts?: FactBase
}

export function validateBlueprint(
  blueprint: Blueprint,
  context: DdlContext,
  options: BlueprintValidationOptions = {}
): ValidationResult {
  const issues: OntologyIssue[] = []
  const add = (issue: OntologyIssue): void => { issues.push(issue) }
  const index = buildContextIndex(context)
  const facts = options.facts
  const declaredCandidates = new Map((facts?.relationCandidates ?? []).map(candidate => [candidate.candidateId, candidate]))
  const allowManual = options.allowManualEvidence === true
  const selectedTableIds = new Set(index.selectedTableIds)

  if (!blueprint || typeof blueprint !== 'object') {
    return { ok: false, issues: [{ code: 'V2_BLUEPRINT_INVALID', severity: 'error', message: '蓝图必须是对象' }], summary: { errors: 1, warnings: 0, conflicts: 0 } }
  }
  if (blueprint.schemaVersion !== BLUEPRINT_SCHEMA_VERSION) {
    add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: '/schemaVersion', message: `蓝图 schemaVersion 必须为 ${BLUEPRINT_SCHEMA_VERSION}` })
  }
  if (!Number.isInteger(blueprint.revision) || blueprint.revision < 1) {
    add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: '/revision', message: 'blueprint.revision 必须为正整数' })
  }
  if (blueprint.status !== 'draft' && blueprint.status !== 'confirmed') {
    add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: '/status', message: `blueprint.status 非法：${String(blueprint.status)}` })
  }

  // B1 domains / entities
  const domains = Array.isArray(blueprint.domains) ? blueprint.domains : []
  const domainCodes = new Set<string>()
  domains.forEach((domain, i) => {
    if (!domain?.code || !CODE_PATTERN.test(domain.code)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `/domains/${i}/code`, message: `业务域编码非法：${domain?.code ?? ''}` })
    } else if (domainCodes.has(domain.code)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `/domains/${i}/code`, message: `业务域编码重复：${domain.code}` })
    } else {
      domainCodes.add(domain.code)
    }
    if (!domain?.name?.trim()) add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `/domains/${i}/name`, message: '业务域名称不能为空' })
  })
  const entities = Array.isArray(blueprint.entities) ? blueprint.entities : []
  const entityByCode = new Map<string, Blueprint['entities'][number]>()
  const entityNamesByDomain = new Map<string, Set<string>>()
  entities.forEach((entity, i) => {
    const path = `/entities/${i}`
    if (!entity?.code || !CODE_PATTERN.test(entity.code)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/code`, message: `实体编码非法：${entity?.code ?? ''}` })
    } else if (entityByCode.has(entity.code)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/code`, message: `实体编码重复：${entity.code}` })
    } else {
      entityByCode.set(entity.code, entity)
    }
    if (!entity?.name?.trim()) add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/name`, message: '实体名称不能为空' })
    if (!ENTITY_KINDS.has(String(entity?.kind))) add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/kind`, message: `实体 kind 非法：${String(entity?.kind)}` })
    if (!entity?.domainCode || !domainCodes.has(entity.domainCode)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/domainCode`, message: `实体业务域未声明：${entity?.domainCode ?? ''}` })
    } else if (entity?.name?.trim()) {
      const names = entityNamesByDomain.get(entity.domainCode) ?? new Set<string>()
      const key = entity.name.trim().toLowerCase()
      if (names.has(key)) {
        add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/name`, message: `同域内实体名称重复：${entity.name}` })
      }
      names.add(key)
      entityNamesByDomain.set(entity.domainCode, names)
    }
    if (!entity?.grain?.trim()) add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/grain`, message: `实体 ${entity?.code ?? ''} 缺少 grain` })
    if (entity?.identityHints !== undefined) {
      if (!Array.isArray(entity.identityHints)) {
        add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/identityHints`, message: 'identityHints 必须是数组' })
      } else {
        entity.identityHints.forEach((hint, j) => {
          const table = hint?.tableAssetId ? index.tablesById.get(hint.tableAssetId) : undefined
          if (!table) {
            add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/identityHints/${j}/tableAssetId`, message: `identityHints 表不存在：${hint?.tableAssetId ?? ''}` })
          } else if (!hint?.column || !index.columnsByTableId.get(table.tableAssetId)?.byName.has(normalizeColumnName(hint.column))) {
            add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/identityHints/${j}/column`, message: `identityHints 列不存在：${table.tableName}.${hint?.column ?? ''}` })
          }
        })
      }
    }
  })

  // B2/B3/B5 tableDispositions
  const dispositions = Array.isArray(blueprint.tableDispositions) ? blueprint.tableDispositions : []
  const dispositionByTable = new Map<string, Blueprint['tableDispositions'][number]>()
  const tablesByEntity = new Map<string, string[]>()
  const aggregateCandidateById = new Map((facts?.tables ?? []).map(table => [table.tableAssetId, table.isAggregateCandidate]))
  dispositions.forEach((disposition, i) => {
    const path = `/tableDispositions/${i}`
    const tableId = disposition?.tableAssetId
    if (!tableId || !selectedTableIds.has(tableId)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/tableAssetId`, message: `表不在选定集合：${tableId ?? ''}` })
      return
    }
    if (dispositionByTable.has(tableId)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/tableAssetId`, message: `表处置重复：${tableId}` })
      return
    }
    dispositionByTable.set(tableId, disposition)
    const table = index.tablesById.get(tableId)!
    if (disposition.tableName && describeName(disposition.tableName) !== describeName(table.tableName)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/tableName`, message: `tableName 与上下文不一致：${disposition.tableName} vs ${table.tableName}` })
    }
    if (!TABLE_ROLES.has(String(disposition.role))) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/role`, message: `表处置 role 非法：${String(disposition.role)}` })
    }
    const entityCodes = Array.isArray(disposition.entityCodes) ? disposition.entityCodes : []
    if (disposition.role === 'ignored') {
      if (entityCodes.length > 0) add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/entityCodes`, message: 'ignored 表 entityCodes 必须为空' })
      if (!disposition.ignoredReason || !IGNORED_TABLE_REASONS.has(disposition.ignoredReason)) {
        add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/ignoredReason`, message: `ignoredReason 非法：${String(disposition.ignoredReason)}` })
      }
      if (disposition.ignoredReason === 'other' && !disposition.ignoredNote?.trim()) {
        add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/ignoredNote`, message: 'ignoredReason=other 时必须填写 ignoredNote' })
      }
      if (aggregateCandidateById.get(tableId)) {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path, message: `汇总候选表 ${table.tableName} 不得处置为 ignored` })
      }
      const evidenceIssues = validateEvidenceList(disposition.evidence, index, {
        allowedTables: new Set([tableId]),
        allowManual
      }, `${path}/evidence`)
      issues.push(...evidenceIssues)
      return
    }
    if (entityCodes.length === 0) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/entityCodes`, message: `${String(disposition.role)} 表必须声明 entityCodes` })
    }
    for (const code of entityCodes) {
      if (!entityByCode.has(code)) {
        add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/entityCodes`, message: `entityCodes 引用不存在实体：${code}` })
      } else {
        const list = tablesByEntity.get(code) ?? []
        if (!list.includes(tableId)) list.push(tableId)
        tablesByEntity.set(code, list)
      }
    }
    if (disposition.role === 'aggregate') {
      if (entityCodes.length !== 1 || entityByCode.get(entityCodes[0])?.kind !== 'aggregate') {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/entityCodes`, message: 'aggregate 表必须恰好映射到 1 个 kind=aggregate 实体' })
      }
      if (!aggregateCandidateById.get(tableId)) {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/role`, message: `非汇总候选表不得处置为 aggregate：${table.tableName}（仅 dws/ads/汇总/统计/日报/月报/聚合表可作为汇总数据集）` })
      }
    }
    if (!disposition.rowGrain?.trim()) {
      // rowGrain optional in blueprint; no error
    }
    const evidenceIssues = validateEvidenceList(disposition.evidence, index, {
      allowedTables: new Set([tableId]),
      allowManual
    }, `${path}/evidence`)
    issues.push(...evidenceIssues)
    if (aggregateCandidateById.get(tableId)) {
      if (disposition.role === 'carrier') {
        const override = disposition.aggregateOverride
        if (!override || !override.reason?.trim()) {
          add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/aggregateOverride`, message: `汇总候选表 ${table.tableName} 标为 carrier 时必须提供 aggregateOverride 反证` })
        } else {
          const overrideIssues = validateEvidenceList(override.evidence, index, {
            allowedTables: new Set([tableId]),
            allowManual
          }, `${path}/aggregateOverride/evidence`)
          if (overrideIssues.length > 0) issues.push(...overrideIssues)
        }
      } else if (disposition.role !== 'aggregate') {
        add({ code: 'V2_AGGREGATE_INVALID', severity: 'error', path: `${path}/role`, message: `汇总候选表 ${table.tableName} 必须处置为 aggregate` })
      }
    }
  })
  for (const tableId of selectedTableIds) {
    if (!dispositionByTable.has(tableId)) {
      const table = index.tablesById.get(tableId)
      add({ code: 'V2_TABLE_LEDGER', severity: 'error', path: '/tableDispositions', message: `表未处置：${table?.tableName ?? tableId}` })
    }
  }

  // B4: every entity mapped by carrier/aggregate; entity evidence allowed tables
  for (const [indexNumber, entity] of entities.entries()) {
    const path = `/entities/${indexNumber}`
    const mapped = tablesByEntity.get(entity.code) ?? []
    if (mapped.length === 0) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path, message: `实体 ${entity.code} 至少需要一张 carrier/aggregate 表映射` })
    }
    const evidenceIssues = validateEvidenceList(entity.evidence, index, {
      allowedTables: new Set(mapped),
      allowManual
    }, `${path}/evidence`)
    issues.push(...evidenceIssues)
    for (const [hintIndex, hint] of (entity.identityHints ?? []).entries()) {
      if (hint.tableAssetId && mapped.length > 0 && !mapped.includes(hint.tableAssetId)) {
        add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/identityHints/${hintIndex}/tableAssetId`, message: `identityHints 表未映射到实体 ${entity.code}：${hint.tableAssetId}` })
      }
    }
  }

  // B6 relations + candidates
  const relations = Array.isArray(blueprint.relations) ? blueprint.relations : []
  const relationKeys = new Set<string>()
  const relationCodes = new Set<string>()
  const claimedCandidates = new Set<string>()
  relations.forEach((relation, i) => {
    const path = `/relations/${i}`
    if (!relation?.code || !CODE_PATTERN.test(relation.code)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/code`, message: `关系编码非法：${relation?.code ?? ''}` })
    } else if (relationCodes.has(relation.code)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/code`, message: `关系编码重复：${relation.code}` })
    } else {
      relationCodes.add(relation.code)
    }
    if (!relation?.name?.trim()) add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/name`, message: '关系名称不能为空' })
    if (!relation?.fromEntity || !entityByCode.has(relation.fromEntity)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/fromEntity`, message: `关系起点实体不存在：${relation?.fromEntity ?? ''}` })
    }
    if (!relation?.toEntity || !entityByCode.has(relation.toEntity)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/toEntity`, message: `关系终点实体不存在：${relation?.toEntity ?? ''}` })
    }
    if (!RELATION_KINDS.has(String(relation?.kind))) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/kind`, message: `关系 kind 非法：${String(relation?.kind)}` })
    }
    if (relation?.cardinalityHint !== undefined && !CARDINALITIES.has(String(relation.cardinalityHint))) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path: `${path}/cardinalityHint`, message: `cardinalityHint 非法：${String(relation.cardinalityHint)}` })
    }
    if (relation?.fromEntity && relation.fromEntity === relation.toEntity) {
      if (!relation.fromRole?.trim() || !relation.toRole?.trim() || relation.fromRole.trim() === relation.toRole.trim()) {
        add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path, message: '自关联关系必须填写不同的 fromRole/toRole' })
      }
    }
    const key = `${relation?.fromEntity ?? ''}|${relation?.toEntity ?? ''}|${relation?.kind ?? ''}|${relation?.fromRole ?? ''}|${relation?.toRole ?? ''}`
    if (relationKeys.has(key)) {
      add({ code: 'V2_BLUEPRINT_INVALID', severity: 'error', path, message: '关系端点/类型/角色重复' })
    }
    relationKeys.add(key)
    const candidateIds = Array.isArray(relation?.candidateIds) ? relation.candidateIds : []
    for (const candidateId of candidateIds) {
      const candidate = declaredCandidates.get(candidateId)
      if (!declaredCandidates.has(candidateId)) {
        add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateIds`, message: `candidateIds 引用未知声明外键候选：${candidateId}` })
      } else if (claimedCandidates.has(candidateId)) {
        add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateIds`, message: `候选被多条关系声明：${candidateId}` })
      } else {
        claimedCandidates.add(candidateId)
      }
      if (candidate && relation?.fromEntity && candidate.fromTableAssetId) {
        const fromTables = tablesByEntity.get(relation.fromEntity) ?? []
        const toTables = tablesByEntity.get(relation.toEntity) ?? []
        const forwardOk = fromTables.includes(candidate.fromTableAssetId) &&
          (candidate.toTableAssetId === null || toTables.includes(candidate.toTableAssetId))
        const reverseOk = candidate.toTableAssetId !== null &&
          fromTables.includes(candidate.toTableAssetId) &&
          toTables.includes(candidate.fromTableAssetId)
        if ((fromTables.length > 0 || toTables.length > 0) && !forwardOk && !reverseOk) {
          add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateIds`, message: `候选两端表与关系端点实体不一致：${candidateId}` })
        }
      }
    }
  })

  // B7 candidate coverage + ignored candidates + external open questions
  const ignoredCandidates = Array.isArray(blueprint.ignoredRelationCandidates) ? blueprint.ignoredRelationCandidates : []
  const ignoredCandidateIds = new Set<string>()
  ignoredCandidates.forEach((entry, i) => {
    const path = `/ignoredRelationCandidates/${i}`
    const candidate = entry?.candidateId ? declaredCandidates.get(entry.candidateId) : undefined
    if (!candidate) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `ignoredRelationCandidates 引用未知候选：${entry?.candidateId ?? ''}` })
      return
    }
    if (candidate.toTableAssetId === null) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `外部目标候选不得写入 ignoredRelationCandidates：${entry.candidateId}` })
    }
    if (ignoredCandidateIds.has(entry.candidateId) || claimedCandidates.has(entry.candidateId)) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/candidateId`, message: `候选归属冲突或重复：${entry.candidateId}` })
    }
    if (!entry?.reason?.trim()) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: `${path}/reason`, message: 'ignoredRelationCandidates 必须填写 reason' })
    }
    ignoredCandidateIds.add(entry.candidateId)
  })

  const openQuestions = Array.isArray(blueprint.openQuestions) ? blueprint.openQuestions : []
  const openQuestionIssues = validateOpenQuestions(openQuestions, {
    entityCodes: new Set(entityByCode.keys()),
    relationCodes,
    tableIds: selectedTableIds,
    candidateIds: new Set(declaredCandidates.keys()),
    pathPrefix: '/openQuestions',
    validateEvidence: (evidence, path) => validateEvidenceList(evidence, index, { allowManual, allowDataProfile: false }, path)
  })
  issues.push(...openQuestionIssues)
  const externalOpenCandidates = new Set<string>()
  for (const question of openQuestions) {
    if (question?.category === 'relation' && question.target?.kind === 'relation_candidate') {
      externalOpenCandidates.add(question.target.candidateId)
    }
  }
  for (const candidate of declaredCandidates.values()) {
    if (candidate.toTableAssetId === null) {
      if (!externalOpenCandidates.has(candidate.candidateId)) {
        add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: '/openQuestions', message: `外部目标声明外键候选缺少 relation_candidate openQuestion：${candidate.candidateId}` })
      }
      continue
    }
    if (!claimedCandidates.has(candidate.candidateId) && !ignoredCandidateIds.has(candidate.candidateId)) {
      add({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: '/relations', message: `声明外键候选未被关系覆盖或忽略：${candidate.candidateId}` })
    }
  }

  // B8: deviation from deterministic family clustering requires reason/evidence
  if (facts) {
    const familyMembers = new Map<string, string[]>()
    for (const cluster of facts.familyClusters) familyMembers.set(cluster.familyKey, cluster.tableAssetIds)
    const entityOfTable = new Map<string, string>()
    for (const [entityCode, tableIds] of tablesByEntity) {
      for (const tableId of tableIds) entityOfTable.set(tableId, entityCode)
    }
    for (const [familyKey, tableIds] of familyMembers) {
      if (tableIds.length < 2) continue
      const mappedEntities = new Set(tableIds.map(tableId => entityOfTable.get(tableId)).filter(Boolean))
      if (mappedEntities.size > 1) {
        for (const entityCode of mappedEntities) {
          const entity = entityByCode.get(entityCode as string)
          const hasReason = Boolean(entity?.reason?.trim()) || (entity?.evidence?.length ?? 0) > 0 ||
            openQuestions.some(question => question.target?.kind === 'entity' && question.target.entityCode === entityCode)
          if (!hasReason) {
            add({ code: 'V2_BLUEPRINT_FAMILY_DEVIATION', severity: 'error', path: '/entities', message: `表族 ${familyKey} 被拆分到多个实体，缺少依据：${entityCode}` })
          }
        }
      }
    }
    const tablesByFamily = new Map<string, Set<string>>()
    for (const [entityCode, tableIds] of tablesByEntity) {
      for (const tableId of tableIds) {
        const fact = facts.tables.find(table => table.tableAssetId === tableId)
        if (!fact) continue
        const set = tablesByFamily.get(entityCode) ?? new Set<string>()
        set.add(fact.familyKey)
        tablesByFamily.set(entityCode, set)
      }
    }
    for (const [entityCode, familyKeys] of tablesByFamily) {
      if (familyKeys.size > 1) {
        const entity = entityByCode.get(entityCode)
        const hasReason = Boolean(entity?.reason?.trim()) || (entity?.evidence?.length ?? 0) > 0 ||
          openQuestions.some(question => question.target?.kind === 'entity' && question.target.entityCode === entityCode)
        if (!hasReason) {
          add({ code: 'V2_BLUEPRINT_FAMILY_DEVIATION', severity: 'error', path: '/entities', message: `实体 ${entityCode} 合并了多个表族（${[...familyKeys].join(',')}），缺少依据` })
        }
      }
    }
  }

  // FKs / helper imports used to keep otherwise-unused from tree-shaking; no extra checks.
  void isForeignKeyConstraint

  const errors = issues.filter(issue => issue.severity === 'error').length
  const warnings = issues.filter(issue => issue.severity === 'warning').length
  const conflicts = issues.filter(issue => issue.severity === 'conflict').length
  return { ok: errors === 0, issues, summary: { errors, warnings, conflicts } }
}

function describeName(value: string): string {
  return normalizeName(value.replace(/^.*[./]/, ''))
}
