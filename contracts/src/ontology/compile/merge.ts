/** 编译合并：蓝图 + 单元输出 (+ 可选语义补丁) → BusinessModel v2 + report。 */
import type {
  Attribute,
  Blueprint,
  BusinessModel,
  ColumnBinding,
  CompiledModelResult,
  DdlContext,
  Entity,
  Evidence,
  FactBase,
  IgnoredColumn,
  OntologyIssue,
  OpenQuestion,
  Relation,
  TableMapping,
  UnitOutput
} from '../types'
import { MODEL_SCHEMA_VERSION } from '../types'
import { buildContextIndex, effectivePrimaryKeyColumns } from '../shared/context'
import { canonicalJson, normalizeColumnName } from '../shared/util'
import { extractFactBase } from '../facts/extractor'
import { computeDerivedAttributeHints } from '../facts/derived-hints'
import { computeModelStats, validateModel, summarizeIssues } from './validator'

export interface CompileInput {
  runId: string
  modelKey: string
  context: DdlContext
  blueprint: Blueprint
  facts?: FactBase
  units: UnitOutput[]
}

function dedupeEvidence(list: Evidence[]): Evidence[] {
  const seen = new Set<string>()
  const out: Evidence[] = []
  for (const item of list) {
    if (!item) continue
    const key = canonicalJson(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...item })
  }
  return out
}

function mergeStringList(base: string[] | undefined, addition: string[] | undefined): string[] {
  return [...new Set([...(base ?? []), ...(addition ?? [])].map(item => item.trim()).filter(Boolean))]
}

function attributeSemanticKey(attribute: Attribute): string {
  return canonicalJson({
    name: attribute.name,
    role: attribute.role,
    semanticType: attribute.semanticType,
    required: attribute.required ?? false,
    definition: attribute.definition ?? '',
    unit: attribute.unit ?? null,
    aggregation: attribute.aggregation ?? null,
    additivity: attribute.additivity ?? null,
    valueDomain: attribute.valueDomain ?? null,
    derived: attribute.derived === true
  })
}

function normalizeUnitAttribute(attribute: UnitOutput['attributes'][number]): Attribute {
  const { entityCode: _entityCode, ...rest } = attribute
  return {
    ...rest,
    evidence: dedupeEvidence(attribute.evidence ?? []),
    ...(attribute.aliases ? { aliases: [...attribute.aliases] } : {}),
    ...(attribute.caveats ? { caveats: [...attribute.caveats] } : {})
  }
}

function matchingCandidateClaimed(relation: Relation, candidateId: string, facts: FactBase, context: DdlContext): boolean {
  const candidate = facts.relationCandidates.find(item => item.candidateId === candidateId)
  if (!candidate || candidate.toTableAssetId === null) return false
  const index = buildContextIndex(context)
  for (const binding of relation.bindings ?? []) {
    if (binding.type !== 'declared_fk') continue
    if (binding.fromTableAssetId !== candidate.fromTableAssetId) continue
    const toTable = index.tablesById.get(binding.toTableAssetId)
    if (!toTable) continue
    const toName = toTable.tableName.trim().replace(/[`"\[\]]/g, '').toLowerCase()
    if (toName !== candidate.toRefTableName) continue
    const norm = (items: string[]) => items.map(item => String(item).trim().replace(/[`"\[\]]/g, '').toLowerCase()).join(',')
    if (norm(binding.fromColumns) !== norm(candidate.fromColumns)) continue
    if (norm(binding.toColumns) !== norm(candidate.toColumns)) continue
    if (binding.constraintName && candidate.constraintName && norm([binding.constraintName]) !== norm([candidate.constraintName])) continue
    return true
  }
  return false
}

export function compileModel(input: CompileInput): CompiledModelResult {
  const { runId, modelKey, context, blueprint } = input
  const facts = input.facts ?? extractFactBase(context)
  const index = buildContextIndex(context)
  const issues: OntologyIssue[] = []
  const conflicts: OntologyIssue[] = []
  const addIssue = (issue: OntologyIssue): void => { issues.push(issue) }
  const addConflict = (issue: OntologyIssue): void => { conflicts.push(issue); issues.push(issue) }

  if (blueprint.status !== 'confirmed') {
    addIssue({ code: 'E_BLUEPRINT_NOT_CONFIRMED', severity: 'error', path: '/blueprint', message: '蓝图尚未确认，不能编译最终模型' })
  }

  const blueprintEntityByCode = new Map(blueprint.entities.map(entity => [entity.code, entity]))
  const attributesByEntity = new Map<string, Map<string, Attribute>>()
  const entityMeta = new Map<string, { identity: Set<string>; caveats: string[]; evidence: Evidence[] }>()
  for (const entity of blueprint.entities) {
    attributesByEntity.set(entity.code, new Map())
    entityMeta.set(entity.code, { identity: new Set(), caveats: [...(entity.caveats ?? [])], evidence: dedupeEvidence(entity.evidence ?? []) })
  }

  const bindingsByTable = new Map<string, UnitOutput['columnBindings'][number][]>()
  const ignoredByTable = new Map<string, UnitOutput['ignoredColumns'][number][]>()
  const tableEvidenceByTable = new Map<string, Evidence[]>()
  const relationByCode = new Map<string, Relation>()
  const openQuestions: OpenQuestion[] = []
  let openQuestionSequence = 0
  const assignQuestionId = (): string => {
    openQuestionSequence += 1
    return `oq_${openQuestionSequence}`
  }

  // blueprint openQuestions first
  for (const question of blueprint.openQuestions ?? []) {
    openQuestions.push({ ...question, id: assignQuestionId() })
  }

  const sortedOutputs = [...input.units].sort((a, b) => String(a.unitId).localeCompare(String(b.unitId)))
  for (const output of sortedOutputs) {
    for (const entity of output.entities ?? []) {
      const meta = entityMeta.get(entity.code)
      if (!meta) {
        addIssue({ code: 'V2_ENTITY_INTEGRITY', severity: 'error', path: `/units/${output.unitId}`, message: `单元输出引用未知实体：${entity.code}` })
        continue
      }
      for (const code of entity.identityAttributes ?? []) meta.identity.add(code)
      if (entity.caveats) meta.caveats = mergeStringList(meta.caveats, entity.caveats)
      if (entity.evidence) meta.evidence = dedupeEvidence([...meta.evidence, ...entity.evidence])
    }
    for (const rawAttribute of output.attributes ?? []) {
      const entityAttrMap = attributesByEntity.get(rawAttribute.entityCode)
      if (!entityAttrMap) {
        addIssue({ code: 'V2_BINDING_INTEGRITY', severity: 'error', path: `/units/${output.unitId}`, message: `属性引用未知实体：${rawAttribute.entityCode}` })
        continue
      }
      const attribute = normalizeUnitAttribute(rawAttribute)
      const existing = entityAttrMap.get(attribute.code)
      if (!existing) {
        entityAttrMap.set(attribute.code, attribute)
      } else if (attributeSemanticKey(existing) !== attributeSemanticKey(attribute)) {
        addConflict({
          code: 'V2_ATTRIBUTE_CONFLICT',
          severity: 'conflict',
          path: `/entities/${rawAttribute.entityCode}/attributes/${attribute.code}`,
          message: `跨单元/批次属性语义冲突：${rawAttribute.entityCode}.${attribute.code}`,
          entityCode: rawAttribute.entityCode
        })
      } else {
        entityAttrMap.set(attribute.code, {
          ...existing,
          ...(existing.aliases || attribute.aliases ? { aliases: mergeStringList(existing.aliases, attribute.aliases) } : {}),
          ...(existing.caveats || attribute.caveats ? { caveats: mergeStringList(existing.caveats, attribute.caveats) } : {}),
          evidence: dedupeEvidence([...(existing.evidence ?? []), ...(attribute.evidence ?? [])])
        })
      }
    }
    for (const binding of output.columnBindings ?? []) {
      const list = bindingsByTable.get(binding.tableAssetId) ?? []
      list.push({ ...binding })
      bindingsByTable.set(binding.tableAssetId, list)
    }
    for (const ignored of output.ignoredColumns ?? []) {
      const list = ignoredByTable.get(ignored.tableAssetId) ?? []
      list.push({ ...ignored })
      ignoredByTable.set(ignored.tableAssetId, list)
    }
    for (const entry of output.tableEvidence ?? []) {
      if (!entry?.tableAssetId) continue
      const list = tableEvidenceByTable.get(entry.tableAssetId) ?? []
      list.push(...dedupeEvidence(entry.evidence ?? []))
      tableEvidenceByTable.set(entry.tableAssetId, list)
    }
    for (const relation of output.relations ?? []) {
      if (relationByCode.has(relation.code)) {
        addConflict({ code: 'V2_RELATION_DUPLICATE', severity: 'conflict', relationCode: relation.code, message: `关系重复输出：${relation.code}` })
        continue
      }
      relationByCode.set(relation.code, {
        ...relation,
        bindings: (relation.bindings ?? []).map(binding => ({
          ...binding,
          fromColumns: [...(binding.fromColumns ?? [])],
          fromFieldAssetIds: [...(binding.fromFieldAssetIds ?? [])],
          toColumns: [...(binding.toColumns ?? [])],
          toFieldAssetIds: [...(binding.toFieldAssetIds ?? [])]
        })),
        evidence: dedupeEvidence(relation.evidence ?? [])
      })
    }
    for (const question of output.openQuestions ?? []) {
      const newId = assignQuestionId()
      openQuestions.push({ ...question, id: newId })
    }
  }

  // build tableMappings from blueprint dispositions + unit output bindings
  const dispositionsSorted = [...blueprint.tableDispositions].sort((a, b) => a.tableAssetId.localeCompare(b.tableAssetId))
  const tableMappings: TableMapping[] = []
  for (const disposition of dispositionsSorted) {
    const table = index.tablesById.get(disposition.tableAssetId)
    if (!table) {
      addIssue({ code: 'V2_TABLE_LEDGER', severity: 'error', path: '/tableMappings', message: `蓝图表处置引用未知表：${disposition.tableAssetId}` })
      continue
    }
    const baseEvidence = dedupeEvidence([
      ...(disposition.evidence ?? []),
      ...(tableEvidenceByTable.get(disposition.tableAssetId) ?? [])
    ])
    if (disposition.role === 'ignored') {
      tableMappings.push({
        tableAssetId: table.tableAssetId,
        tableName: table.tableName,
        role: 'ignored',
        entityCodes: [],
        ...(disposition.rowGrain ? { rowGrain: disposition.rowGrain } : {}),
        ...(disposition.ignoredReason ? { ignoredReason: disposition.ignoredReason } : {}),
        ...(disposition.ignoredNote ? { ignoredNote: disposition.ignoredNote } : {}),
        columnBindings: [],
        ignoredColumns: [],
        evidence: baseEvidence
      })
      continue
    }
    const columnOrder = new Map((table.columns ?? []).map((column, i) => [column.name.trim().toLowerCase(), i]))
    const bindings = (bindingsByTable.get(disposition.tableAssetId) ?? [])
      .map(binding => ({ ...binding }))
      .sort((a, b) => (columnOrder.get(a.column.trim().toLowerCase()) ?? 9999) - (columnOrder.get(b.column.trim().toLowerCase()) ?? 9999) || a.column.localeCompare(b.column))
    const ignored = (ignoredByTable.get(disposition.tableAssetId) ?? [])
      .map(item => ({ ...item }))
      .sort((a, b) => (columnOrder.get(a.column.trim().toLowerCase()) ?? 9999) - (columnOrder.get(b.column.trim().toLowerCase()) ?? 9999) || a.column.localeCompare(b.column))
    const columnBindings: ColumnBinding[] = bindings.map(({ tableAssetId: _t, ...rest }) => rest)
    const ignoredColumns: IgnoredColumn[] = ignored.map(({ tableAssetId: _t, ...rest }) => rest)
    tableMappings.push({
      tableAssetId: table.tableAssetId,
      tableName: table.tableName,
      role: disposition.role,
      entityCodes: [...(disposition.entityCodes ?? [])],
      ...(disposition.rowGrain ? { rowGrain: disposition.rowGrain } : {}),
      columnBindings,
      ignoredColumns,
      evidence: baseEvidence
    })
  }

  // entities
  const bindingByField = new Map<string, { entityCode: string; attributeCode: string }>()
  for (const mapping of tableMappings) {
    for (const binding of mapping.columnBindings) {
      bindingByField.set(`${mapping.tableAssetId}:${binding.column.trim().toLowerCase()}`, {
        entityCode: binding.entityCode,
        attributeCode: binding.attributeCode
      })
    }
  }
  const derivedHints = computeDerivedAttributeHints(blueprint, facts, context)
  const entities: Entity[] = blueprint.entities.map(blueprintEntity => {
    const attrMap = attributesByEntity.get(blueprintEntity.code) ?? new Map()
    const attributes = [...attrMap.values()].sort((a, b) => a.code.localeCompare(b.code))
    const meta = entityMeta.get(blueprintEntity.code)!
    // 确定性补登业务派生属性线索（LLM 已产出同 code 时跳过；即使漏写也保证业务抽象落地）
    if (blueprintEntity.kind !== 'aggregate') {
      for (const hint of derivedHints.filter(item => item.entityCode === blueprintEntity.code)) {
        if (attrMap.has(hint.code)) continue
        let code = hint.code
        let suffix = 2
        while (attrMap.has(code)) {
          code = `${hint.code}_${suffix}`
          suffix += 1
        }
        const derivedAttribute: Attribute = {
          code,
          name: hint.name,
          role: hint.role,
          semanticType: hint.semanticType,
          required: false,
          definition: hint.definition,
          ...(hint.unit ? { unit: hint.unit } : {}),
          ...(hint.aggregation ? { aggregation: hint.aggregation } : {}),
          ...(hint.additivity ? { additivity: hint.additivity } : {}),
          derived: true,
          caveats: [hint.formulaNote],
          evidence: dedupeEvidence(hint.evidence)
        }
        attrMap.set(code, derivedAttribute)
      }
    }
    const sortedAttributes = [...attrMap.values()].sort((a, b) => a.code.localeCompare(b.code))
    // identityAttributes：仅采用业务身份线索（过滤“不能用于统计自然人数/非自然人/一单一号”等行标识）
    const identity = new Set<string>()
    const positiveHints = (blueprintEntity.identityHints ?? []).filter(hint =>
      !/(不能用于|非自然人|一单一号|每次下单都会生成|不能作为).*/.test(hint.note ?? '')
    )
    if (positiveHints.length > 0) {
      for (const hint of positiveHints) {
        const bound = bindingByField.get(`${hint.tableAssetId}:${hint.column.trim().toLowerCase()}`)
        if (!bound) continue
        const attribute = sortedAttributes.find(item => item.code === bound.attributeCode)
        if (attribute?.role === 'key') identity.add(attribute.code)
      }
    }
    if (identity.size === 0) {
      for (const code of meta.identity) {
        if (sortedAttributes.some(attribute => attribute.code === code && attribute.role === 'key')) identity.add(code)
      }
    }
    if (identity.size === 0) {
      for (const hint of blueprintEntity.identityHints ?? []) {
        const bound = bindingByField.get(`${hint.tableAssetId}:${hint.column.trim().toLowerCase()}`)
        if (!bound) continue
        const attribute = sortedAttributes.find(item => item.code === bound.attributeCode)
        if (attribute?.role === 'key') identity.add(attribute.code)
      }
    }
    if (identity.size === 0) {
      const mappedTables = tableMappings.filter(mapping => mapping.entityCodes.includes(blueprintEntity.code))
      for (const mapping of mappedTables) {
        const table = index.tablesById.get(mapping.tableAssetId)
        if (!table) continue
        for (const pk of effectivePrimaryKeyColumns(table)) {
          const bound = bindingByField.get(`${table.tableAssetId}:${pk.trim().toLowerCase()}`)
          if (!bound || bound.entityCode !== blueprintEntity.code) continue
          const attribute = attributes.find(item => item.code === bound.attributeCode)
          if (attribute?.role === 'key') identity.add(attribute.code)
        }
      }
    }
    return {
      code: blueprintEntity.code,
      name: blueprintEntity.name,
      kind: blueprintEntity.kind,
      domainCode: blueprintEntity.domainCode,
      ...(blueprintEntity.aliases ? { aliases: [...blueprintEntity.aliases] } : {}),
      ...(blueprintEntity.definition ? { definition: blueprintEntity.definition } : {}),
      grain: blueprintEntity.grain,
      ...(identity.size > 0 ? { identityAttributes: [...identity].sort() } : {}),
      attributes: sortedAttributes,
      ...(meta.caveats.length > 0 ? { caveats: meta.caveats } : {}),
      evidence: meta.evidence
    }
  })

  // 度量语义缺口自动登记为非阻断 openQuestion（不编造业务含义，仅把“缺单位/unknown”显式暴露）
  let nextQuestionNumber = openQuestions.reduce((max, question) => {
    const match = /^oq_(\d+)$/.exec(question.id)
    return match ? Math.max(max, Number(match[1])) : max
  }, 0)
  const addAutoQuestion = (entityCode: string, attributeCode: string, questionText: string): void => {
    nextQuestionNumber += 1
    openQuestions.push({
      id: `oq_${nextQuestionNumber}`,
      question: questionText,
      category: 'semantics',
      blocking: false,
      status: 'open',
      target: { kind: 'attribute', entityCode, attributeCode }
    })
  }
  for (const entity of entities) {
    for (const attribute of entity.attributes ?? []) {
      if (attribute.role !== 'measure') continue
      const hasQuestion = openQuestions.some(question =>
        question.category === 'semantics' &&
        question.target?.kind === 'attribute' &&
        question.target.entityCode === entity.code &&
        question.target.attributeCode === attribute.code
      )
      if (hasQuestion) continue
      if (attribute.aggregation === 'unknown' || attribute.additivity === 'unknown') {
        addAutoQuestion(entity.code, attribute.code, `度量属性 ${entity.code}.${attribute.code} 的 aggregation/additivity 为 unknown，需业务确认默认聚合方式与可加性`)
      } else if (['amount', 'quantity', 'rate'].includes(attribute.semanticType) && !(attribute.unit ?? '').trim()) {
        addAutoQuestion(entity.code, attribute.code, `度量属性 ${entity.code}.${attribute.code} 缺少单位/量纲，需业务确认`)
      }
    }
  }

  // relations
  const relations: Relation[] = []
  for (const blueprintRelation of blueprint.relations) {
    const relation = relationByCode.get(blueprintRelation.code)
    if (!relation) {
      addIssue({ code: 'V2_RELATION_INVALID', severity: 'error', path: '/relations', message: `缺少单元输出的 owner 关系：${blueprintRelation.code}` })
      continue
    }
    if (relation.fromEntity !== blueprintRelation.fromEntity || relation.toEntity !== blueprintRelation.toEntity) {
      addIssue({ code: 'V2_RELATION_INVALID', severity: 'error', path: `/relations/${blueprintRelation.code}`, message: `关系端点与蓝图不一致：${blueprintRelation.code}` })
    }
    relations.push(relation)
  }
  for (const code of relationByCode.keys()) {
    if (!blueprint.relations.some(relation => relation.code === code)) {
      addConflict({ code: 'V2_RELATION_INVALID', severity: 'conflict', relationCode: code, message: `关系未在蓝图中声明：${code}` })
    }
  }
  // 确定性补充非外键业务关联（语义后缀线索，如邮编前缀→地理参考）；LLM 已建同端点/列关系时跳过
  const entityOfTableFinal = new Map<string, string[]>()
  for (const mapping of tableMappings) {
    if (mapping.role !== 'ignored') entityOfTableFinal.set(mapping.tableAssetId, [...mapping.entityCodes])
  }
  const relationCodes = new Set(relations.map(relation => relation.code))
  const bindingSignature = (relation: Relation): string[] =>
    (relation.bindings ?? []).map(binding => `${binding.fromTableAssetId}:${binding.fromColumns.map(normalizeColumnName).join(',')}->${binding.toTableAssetId}:${binding.toColumns.map(normalizeColumnName).join(',')}`)
  const existingBindingSigs = new Set(relations.flatMap(bindingSignature))
  const entityNameByCode = new Map(entities.map(entity => [entity.code, entity.name]))
  const tableNameByAsset = new Map(tableMappings.map(mapping => [mapping.tableAssetId, mapping.tableName]))
  for (const hint of facts.relationshipHints) {
    if (!hint.hintId.startsWith('suffix:')) continue
    const fromEntities = entityOfTableFinal.get(hint.fromTableAssetId) ?? []
    const toEntities = entityOfTableFinal.get(hint.toTableAssetId) ?? []
    const fromEntity = fromEntities[0]
    const toEntity = toEntities[0]
    if (!fromEntity || !toEntity || fromEntity === toEntity) continue
    const fromTable = index.tablesById.get(hint.fromTableAssetId)
    const toTable = index.tablesById.get(hint.toTableAssetId)
    if (!fromTable || !toTable) continue
    const fromCols = hint.fromColumns
    const toCols = hint.toColumns
    const fromFieldIds = fromCols.map(col => index.columnsByTableId.get(fromTable.tableAssetId)?.byName.get(normalizeColumnName(col))?.fieldAssetId ?? '')
    const toFieldIds = toCols.map(col => index.columnsByTableId.get(toTable.tableAssetId)?.byName.get(normalizeColumnName(col))?.fieldAssetId ?? '')
    if (fromFieldIds.some(id => !id) || toFieldIds.some(id => !id)) continue
    const sig = `${hint.fromTableAssetId}:${fromCols.map(normalizeColumnName).join(',')}->${hint.toTableAssetId}:${toCols.map(normalizeColumnName).join(',')}`
    if (existingBindingSigs.has(sig)) continue
    let codeBase = `${fromEntity}_to_${toEntity}_${hint.toColumns[0] ? normalizeColumnName(hint.toColumns[0]).replace(/^[a-z]+_/, '') : 'associated'}`
    let code = codeBase.replace(/[^a-z0-9_]+/g, '_')
    let suffix = 2
    while (relationCodes.has(code)) {
      code = `${codeBase.replace(/[^a-z0-9_]+/g, '_')}_${suffix}`
      suffix += 1
    }
    relationCodes.add(code)
    const cardinality = hint.derivedCardinality
    relations.push({
      code,
      name: `${entityNameByCode.get(fromEntity) ?? fromEntity}关联${entityNameByCode.get(toEntity) ?? toEntity}`,
      fromEntity,
      toEntity,
      fromRole: entityNameByCode.get(fromEntity) ?? fromEntity,
      toRole: entityNameByCode.get(toEntity) ?? toEntity,
      kind: 'association',
      cardinality,
      optional: true,
      definition: hint.reason,
      bindings: [{
        bindingId: 'b1',
        fromTableAssetId: fromTable.tableAssetId,
        fromColumns: [...fromCols],
        fromFieldAssetIds: fromFieldIds,
        toTableAssetId: toTable.tableAssetId,
        toColumns: [...toCols],
        toFieldAssetIds: toFieldIds,
        type: hint.kind === 'join_key' ? 'join_key' : 'comment_inferred',
        note: hint.reason
      }],
      evidence: [{ type: 'business_inference', note: hint.reason }]
    })
  }

  // relation ledger (must be built after auto openQuestions in case they include relation_candidate; currently not)
  const ignoredCandidates = (blueprint.ignoredRelationCandidates ?? []).map(entry => ({ ...entry }))
  const ignoredIds = new Set(ignoredCandidates.map(entry => entry.candidateId))
  const openQuestionCandidates: Array<{ candidateId: string; openQuestionId: string }> = []
  for (const candidate of facts.relationCandidates) {
    if (candidate.toTableAssetId === null) {
      const question = openQuestions.find(item =>
        item.category === 'relation' &&
        item.target?.kind === 'relation_candidate' &&
        item.target.candidateId === candidate.candidateId
      )
      if (question) openQuestionCandidates.push({ candidateId: candidate.candidateId, openQuestionId: question.id })
    }
  }
  // ensure ignored entries only for candidate ids that exist; validator will flag invalid
  for (const ignored of ignoredCandidates) {
    if (!ignored.reason?.trim()) {
      addIssue({ code: 'V2_RELATION_COVERAGE', severity: 'error', path: '/meta/relationLedger/ignoredCandidates', message: `候选 ${ignored.candidateId} 缺少忽略原因` })
    }
  }
  const carrierOverrides = blueprint.tableDispositions
    .filter(disposition => disposition.role === 'carrier' && disposition.aggregateOverride)
    .map(disposition => ({
      tableAssetId: disposition.tableAssetId,
      reason: disposition.aggregateOverride!.reason,
      evidence: disposition.aggregateOverride!.evidence
    }))

  const model: BusinessModel = {
    schemaVersion: MODEL_SCHEMA_VERSION,
    meta: {
      modelKey,
      ...(context.digest ? { sourceDigest: context.digest } : {}),
      ...(context.databaseName ? { databaseName: context.databaseName } : {}),
      blueprintRevision: blueprint.revision,
      generatedAt: new Date().toISOString(),
      stats: {
        tables: 0, columns: 0, ignoredTables: 0, ignoredColumns: 0,
        entities: 0, attributes: 0, relations: 0, openQuestions: 0
      },
      relationLedger: { ignoredCandidates, openQuestionCandidates },
      tableLedger: { carrierOverrides }
    },
    domains: blueprint.domains.map(domain => ({ ...domain, ...(domain.aliases ? { aliases: [...domain.aliases] } : {}) })),
    entities,
    relations,
    tableMappings,
    openQuestions
  }
  model.meta.stats = computeModelStats(context, model)

  // Ensure candidate coverage issue check before final validation (validator does it); run final validation
  const validation = validateModel(model, context, { facts, allowManualEvidence: false })
  const allIssues = [...issues, ...validation.issues]
  const report = {
    schemaVersion: 'build-report/v1' as const,
    runId,
    modelKey,
    blueprintRevision: blueprint.revision,
    stats: model.meta.stats,
    validation: { ok: validation.ok && issues.length === 0, issues: allIssues },
    ignoredTables: tableMappings.filter(mapping => mapping.role === 'ignored').map(mapping => ({
      tableAssetId: mapping.tableAssetId,
      tableName: mapping.tableName,
      ...(mapping.ignoredReason ? { ignoredReason: mapping.ignoredReason } : {}),
      ...(mapping.ignoredNote ? { ignoredNote: mapping.ignoredNote } : {})
    })),
    ignoredColumns: tableMappings.filter(mapping => mapping.role !== 'ignored').flatMap(mapping =>
      mapping.ignoredColumns.map(column => ({
        tableAssetId: mapping.tableAssetId,
        tableName: mapping.tableName,
        column: column.column,
        reason: column.reason,
        ...(column.note ? { note: column.note } : {})
      }))
    ),
    relationLedger: model.meta.relationLedger,
    tableLedger: model.meta.tableLedger,
    openQuestions: model.openQuestions,
    attempts: {},
    generatedAt: new Date().toISOString()
  }

  const combined: OntologyIssue[] = [...allIssues]
  const allConflicts = conflicts
  void summarizeIssues
  void ignoredIds
  return {
    model,
    issues: combined,
    conflicts: allConflicts,
    report
  }
}

export function validateCompiled(model: BusinessModel, context: DdlContext, facts?: FactBase): CompiledModelResult['issues'] {
  return validateModel(model, context, { facts }).issues
}
