/** Phase 2 单元规划：实体连通组 → 超预算拆表/拆列 → 构造单元输入。 */
import type {
  Blueprint,
  BlueprintTableDisposition,
  CrossTableColumnHint,
  DdlContext,
  FactBase,
  TableFact,
  UnitInput,
  UnitInputEntity,
  UnitInputRelationEndpoint,
  UnitInputTable,
  UnitScopeOrder
} from '../types'
import { buildContextIndex } from '../shared/context'
import { canonicalJson, normalizeColumnName, normalizeName, sha256Hex } from '../shared/util'
import { computeDerivedAttributeHints } from '../facts/derived-hints'
import type { DerivedAttributeHint } from '../types'

export interface UnitPlanOptions {
  runId: string
  maxColumnsPerUnit?: number
  instruction?: string
}

export interface PlannedUnit {
  unitId: string
  groupId: string
  batchIndex: number
  batchCount: number
  entityCodes: string[]
  input: UnitInput
}

export interface UnitPlanResult {
  units: PlannedUnit[]
  groupByEntity: Map<string, string>
}

const DEFAULT_MAX_COLUMNS_PER_UNIT = 200

function sanitizeUnitKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'entity'
}

function unionFind<T>(items: T[]): { find: (item: T) => T; union: (a: T, b: T) => void } {
  const parent = new Map<T, T>()
  for (const item of items) parent.set(item, item)
  const find = (item: T): T => {
    let root = item
    while (parent.get(root) !== root) root = parent.get(root)!
    let current = item
    while (parent.get(current) !== current) {
      const next = parent.get(current)!
      parent.set(current, root)
      current = next
    }
    return root
  }
  const union = (a: T, b: T): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  return { find, union }
}

export function planUnits(blueprint: Blueprint, context: DdlContext, facts: FactBase, options: UnitPlanOptions): UnitPlanResult {
  const maxColumns = Math.max(10, Math.floor(options.maxColumnsPerUnit ?? DEFAULT_MAX_COLUMNS_PER_UNIT))
  const index = buildContextIndex(context)
  const factsByTable = new Map(facts.tables.map(table => [table.tableAssetId, table]))
  const dispositionByTable = new Map(blueprint.tableDispositions.map(item => [item.tableAssetId, item]))
  const entityByCode = new Map(blueprint.entities.map(entity => [entity.code, entity]))
  const allDerivedHints = computeDerivedAttributeHints(blueprint, facts, context)
  const hintRelevantColumns = new Map<string, Set<string>>()
  for (const hint of facts.relationshipHints) {
    for (const [tableId, columns] of [
      [hint.fromTableAssetId, hint.fromColumns],
      [hint.toTableAssetId, hint.toColumns]
    ] as const) {
      const set = hintRelevantColumns.get(tableId) ?? new Set<string>()
      for (const column of columns) set.add(normalizeColumnName(column))
      hintRelevantColumns.set(tableId, set)
    }
  }

  // 1) 实体连通分量（共享 carrier/aggregate 表的实体合并为一个单元组）
  const dsu = unionFind(blueprint.entities.map(entity => entity.code))
  for (const disposition of blueprint.tableDispositions) {
    if (disposition.role === 'ignored') continue
    const codes = (disposition.entityCodes ?? []).filter(code => entityByCode.has(code))
    for (let i = 1; i < codes.length; i += 1) dsu.union(codes[0], codes[i])
  }
  const componentMap = new Map<string, string[]>()
  for (const entity of blueprint.entities) {
    const root = dsu.find(entity.code)
    const list = componentMap.get(root) ?? []
    list.push(entity.code)
    componentMap.set(root, list)
  }
  const components = [...componentMap.values()]
    .map(codes => codes.sort((a, b) => a.localeCompare(b)))
    .sort((a, b) => a[0].localeCompare(b[0]))

  const groupByEntity = new Map<string, string>()
  const units: PlannedUnit[] = []
  const tablesByEntity = new Map<string, string[]>()
  for (const disposition of blueprint.tableDispositions) {
    if (disposition.role === 'ignored') continue
    for (const code of disposition.entityCodes ?? []) {
      const list = tablesByEntity.get(code) ?? []
      list.push(disposition.tableAssetId)
      tablesByEntity.set(code, list)
    }
  }

  for (let componentIndex = 0; componentIndex < components.length; componentIndex += 1) {
    const codes = components[componentIndex]
    const groupId = `ug_${String(componentIndex + 1).padStart(2, '0')}_${sanitizeUnitKey(codes.join('_'))}`
    for (const code of codes) groupByEntity.set(code, groupId)
    const codeSet = new Set(codes)
    const groupDispositions = blueprint.tableDispositions.filter(disposition =>
      disposition.role !== 'ignored' && (disposition.entityCodes ?? []).some(code => codeSet.has(code))
    ).sort((a, b) => a.tableAssetId.localeCompare(b.tableAssetId))

    // 2) 生成批次（按表贪心；单表超限时按列序分块）
    interface Batch {
      scope: UnitScopeOrder[]
    }
    const batches: Batch[] = []
    let current: UnitScopeOrder[] = []
    let currentCount = 0
    const flush = (): void => {
      if (current.length > 0) {
        batches.push({ scope: current })
        current = []
        currentCount = 0
      }
    }
    for (const disposition of groupDispositions) {
      const table = index.tablesById.get(disposition.tableAssetId)
      if (!table) continue
      const columns = (table.columns ?? []).map(column => column.name)
      if (columns.length > maxColumns) {
        flush()
        for (let cursor = 0; cursor < columns.length; cursor += maxColumns) {
          batches.push({ scope: [{ tableAssetId: table.tableAssetId, columns: columns.slice(cursor, cursor + maxColumns) }] })
        }
        continue
      }
      if (currentCount + columns.length > maxColumns && current.length > 0) flush()
      current.push({ tableAssetId: table.tableAssetId, columns })
      currentCount += columns.length
    }
    flush()
    if (batches.length === 0) continue

    const batchCount = batches.length
    batches.forEach((batch, batchIndexZero) => {
      const batchIndex = batchIndexZero + 1
      const unitId = batchCount === 1 ? groupId : `${groupId}_b${batchIndex}`
      const scopeByTable = new Map(batch.scope.map(item => [item.tableAssetId, item.columns]))
      const scopeColumnSet = new Map<string, Set<string>>()
      for (const item of batch.scope) scopeColumnSet.set(item.tableAssetId, new Set(item.columns.map(normalizeColumnName)))

      const primaryFor: string[] = []
      for (const code of codes) {
        const entity = entityByCode.get(code)!
        const entityTableIds = tablesByEntity.get(code) ?? []
        let primaryBatch = 1
        const hintColumns = new Set((entity.identityHints ?? []).map(hint => `${hint.tableAssetId}:${normalizeColumnName(hint.column)}`))
        const hintBatch = batches.findIndex(candidate => candidate.scope.some(item =>
          item.columns.some(column => hintColumns.has(`${item.tableAssetId}:${normalizeColumnName(column)}`))
        ))
        if (hintBatch >= 0) primaryBatch = hintBatch + 1
        else {
          let pkBatch = -1
          for (let b = 0; b < batches.length && pkBatch < 0; b += 1) {
            const scope = batches[b].scope
            for (const item of scope) {
              if (!entityTableIds.includes(item.tableAssetId)) continue
              const fact = factsByTable.get(item.tableAssetId)
              const pkSet = new Set((fact?.primaryKeyColumns ?? []).map(normalizeColumnName))
              if (item.columns.some(column => pkSet.has(normalizeColumnName(column)))) {
                pkBatch = b
                break
              }
            }
          }
          if (pkBatch >= 0) primaryBatch = pkBatch + 1
          else {
            const firstWithTable = batches.findIndex(candidate => candidate.scope.some(item => entityTableIds.includes(item.tableAssetId)))
            primaryBatch = firstWithTable >= 0 ? firstWithTable + 1 : 1
          }
        }
        if (primaryBatch === batchIndex) primaryFor.push(code)
      }

      const entities: UnitInputEntity[] = codes.map(code => {
        const entity = entityByCode.get(code)!
        return {
          code: entity.code,
          name: entity.name,
          kind: entity.kind,
          domainCode: entity.domainCode,
          ...(entity.definition ? { definition: entity.definition } : {}),
          grain: entity.grain,
          ...(entity.aliases ? { aliases: [...entity.aliases] } : {}),
          ...(entity.identityHints ? { identityHints: entity.identityHints.map(hint => ({ ...hint })) } : {}),
          ...(entity.caveats ? { caveats: [...entity.caveats] } : {}),
          // 实体级证据已在蓝图基线保存，单元输入无需重复（减少上下文体积）
          evidence: [],
          isPrimaryBatchFor: primaryFor
        }
      })

      const tables: UnitInputTable[] = batch.scope.map(scopeItem => {
        const disposition = dispositionByTable.get(scopeItem.tableAssetId)!
        const fact = factsByTable.get(scopeItem.tableAssetId)
        const table = index.tablesById.get(scopeItem.tableAssetId)!
        const columns = scopeItem.columns.map(columnName => {
          const factColumn = fact?.columns.find(column => normalizeColumnName(column.name) === normalizeColumnName(columnName))
          const contextColumn = index.columnsByTableId.get(table.tableAssetId)?.byName.get(normalizeColumnName(columnName))
          return {
            fieldAssetId: contextColumn?.fieldAssetId ?? factColumn?.fieldAssetId ?? '',
            name: contextColumn?.name ?? factColumn?.name ?? columnName,
            type: String(contextColumn?.type ?? factColumn?.type ?? ''),
            nullable: contextColumn?.nullable === true || factColumn?.nullable === true,
            primaryKey: contextColumn?.primaryKey === true || factColumn?.primaryKey === true,
            comment: contextColumn?.comment ?? factColumn?.comment ?? null,
            // commentFacts 已用于 Phase 0/蓝图；单元直接阅读原始 comment 即可，避免重复膨胀上下文
            commentFacts: null
          }
        })
        return {
          tableAssetId: table.tableAssetId,
          tableName: table.tableName,
          tableComment: table.tableComment ?? null,
          role: disposition.role,
          ...(disposition.rowGrain ? { rowGrain: disposition.rowGrain } : fact?.rowGrainHint ? { rowGrain: fact.rowGrainHint } : {}),
          constraints: [...(table.constraints ?? [])],
          columns
        }
      })

      const componentTableIds = new Set(groupDispositions.map(item => item.tableAssetId))
      const ownerRelations = blueprint.relations.filter(relation => codeSet.has(relation.fromEntity))
      const referencedCandidateIds = new Set(ownerRelations.flatMap(relation => relation.candidateIds ?? []))
      const factForTable = (tableId: string): FactBase['tables'][number] | undefined => factsByTable.get(tableId)
      const isForeignKeyConstraintSafe = (constraint: NonNullable<DdlContext['tables'][number]['constraints']>[number]): boolean => {
        if (String(constraint.refTable ?? '').trim()) return true
        const label = `${constraint.type ?? ''} ${constraint.name ?? ''}`.toLowerCase()
        return label.includes('foreign_key') || label.includes('foreign key')
      }
      const relationCandidates = facts.relationCandidates.filter(candidate =>
        componentTableIds.has(candidate.fromTableAssetId) ||
        (candidate.toTableAssetId ? componentTableIds.has(candidate.toTableAssetId) : false) ||
        referencedCandidateIds.has(candidate.candidateId)
      ).map(candidate => ({
        ...candidate,
        constraintConfidence: null,
        evidenceSummary: '',
        resolvableToTable: true
      }))

      const buildSide = (entityCode: string, relation: Blueprint['relations'][number]): UnitInputRelationEndpoint['fromSide'] => {
        const entity = entityByCode.get(entityCode)
        const entityTables = tablesByEntity.get(entityCode) ?? []
        const header: UnitInputEntity = entity
          ? {
              code: entity.code,
              name: entity.name,
              kind: entity.kind,
              domainCode: entity.domainCode,
              ...(entity.definition ? { definition: entity.definition } : {}),
              grain: entity.grain,
              ...(entity.aliases ? { aliases: [...entity.aliases] } : {}),
              ...(entity.identityHints ? { identityHints: entity.identityHints.map(hint => ({ ...hint })) } : {}),
              ...(entity.caveats ? { caveats: [...entity.caveats] } : {}),
              evidence: []
            }
          : { code: entityCode, name: entityCode, kind: 'subject' as const, domainCode: '', grain: '', evidence: [] }
        // 仅为“无声明外键候选”的概念/推断关系提供端点表上下文；候选关系所需的表/列/字段 id/约束
        // 已在 relationCandidates 中，避免重复膨胀输入。
        const keepColumnsByTable = new Map<string, Set<string>>()
        for (const tableId of entityTables) {
          const table = index.tablesById.get(tableId)
          if (!table) continue
          const keep = new Set<string>()
          for (const pk of factForTable(tableId)?.primaryKeyColumns ?? []) keep.add(normalizeColumnName(pk))
          for (const hint of entity?.identityHints ?? []) {
            if (hint.tableAssetId === tableId) keep.add(normalizeColumnName(hint.column))
          }
          for (const constraint of table.constraints ?? []) {
            if (isForeignKeyConstraintSafe(constraint)) {
              for (const col of constraint.columns ?? []) keep.add(normalizeColumnName(col))
            }
          }
          for (const col of hintRelevantColumns.get(tableId) ?? []) keep.add(col)
          keepColumnsByTable.set(tableId, keep)
        }
        const sideTables: UnitInputTable[] = entityTables
          .map(tableId => dispositionByTable.get(tableId))
          .filter((item): item is BlueprintTableDisposition => Boolean(item))
          .sort((a, b) => a.tableAssetId.localeCompare(b.tableAssetId))
          .map(disposition => {
            const table = index.tablesById.get(disposition.tableAssetId)!
            const keep = keepColumnsByTable.get(table.tableAssetId)
            const selectedColumns = (table.columns ?? []).filter(column =>
              !keep || keep.size === 0 || keep.has(normalizeColumnName(column.name))
            )
            const columns = selectedColumns.map(column => ({
              fieldAssetId: column.fieldAssetId,
              name: column.name,
              type: String(column.type ?? ''),
              nullable: column.nullable === true,
              primaryKey: column.primaryKey === true,
              comment: column.comment ?? null,
              commentFacts: null
            }))
            return {
              tableAssetId: table.tableAssetId,
              tableName: table.tableName,
              tableComment: table.tableComment ?? null,
              role: disposition.role,
              ...(disposition.rowGrain ? { rowGrain: disposition.rowGrain } : {}),
              constraints: [...(table.constraints ?? [])],
              columns
            }
          })
        void relation
        return {
          entityCode,
          header,
          tables: sideTables
        }
      }

      const relationEndpoints: UnitInputRelationEndpoint[] = ownerRelations
        .filter(relation => !(relation.candidateIds && relation.candidateIds.length > 0))
        .map(relation => ({
          relationCode: relation.code,
          fromEntity: relation.fromEntity,
          toEntity: relation.toEntity,
          ...(relation.candidateIds ? { candidateIds: [...relation.candidateIds] } : {}),
          fromSide: buildSide(relation.fromEntity, relation),
          toSide: buildSide(relation.toEntity, relation)
        }))

      const columnGroups = new Map<string, CrossTableColumnHint['columns']>()
      for (const scopeItem of groupDispositions.map(item => ({
        tableAssetId: item.tableAssetId,
        columns: index.tablesById.get(item.tableAssetId)?.columns ?? []
      }))) {
        for (const column of scopeItem.columns) {
          const key = normalizeColumnName(column.name)
          const list = columnGroups.get(key) ?? []
          list.push({ tableAssetId: scopeItem.tableAssetId, column: column.name, fieldAssetId: column.fieldAssetId })
          columnGroups.set(key, list)
        }
      }
      const crossTableColumnHints: CrossTableColumnHint[] = [...columnGroups.entries()]
        .filter(([, columns]) => columns.length > 1)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([normalizedColumn, columns]) => ({ normalizedColumn, columns }))

      const input: UnitInput = {
        runId: options.runId,
        blueprintRevision: blueprint.revision,
        unitId,
        batchIndex,
        batchCount,
        entities,
        entityTables: Object.fromEntries(codes.map(code => [code, [...(tablesByEntity.get(code) ?? [])]])),
        columnScope: batch.scope.map(item => ({ tableAssetId: item.tableAssetId, columns: [...item.columns] })),
        tables,
        relationCandidates,
        relationEndpoints,
        crossTableColumnHints,
        derivedAttributeHints: allDerivedHints
          .filter(hint => batch.scope.some(item => item.tableAssetId === hint.tableAssetId) &&
            (!hint.entityCode || codes.includes(hint.entityCode)))
          .map(hint => ({ ...hint, evidence: hint.evidence.map(item => ({ ...item })) })),
        glossary: (blueprint.glossary ?? []).map(entry => ({ ...entry })),
        blueprintSlice: { relations: ownerRelations.map(relation => ({ ...relation })) },
        ...(options.instruction?.trim() ? { instruction: options.instruction.trim() } : {})
      }
      units.push({
        unitId,
        groupId,
        batchIndex,
        batchCount,
        entityCodes: codes,
        input
      })
      void scopeColumnSet
      void scopeByTable
    })
  }
  return { units: mergeSmallUnits(units, maxColumns), groupByEntity }
}

/**
 * 小分量调度合并：在保持“每张表/每列只归属一个单元”的前提下，把多个完整的单批次
 * 单元按列预算合并进同一个 LLM 单元任务，降低建模调用次数与成本；已拆分的超宽单元
 * 不参与合并，保持原批次。
 */
function mergeSmallUnits(units: PlannedUnit[], maxColumns: number): PlannedUnit[] {
  const mergeable: PlannedUnit[] = []
  const fixed: PlannedUnit[] = []
  for (const unit of units) {
    if (unit.batchCount === 1) mergeable.push(unit)
    else fixed.push(unit)
  }
  mergeable.sort((a, b) => a.unitId.localeCompare(b.unitId))
  const columnCountOf = (unit: PlannedUnit): number =>
    unit.input.columnScope.reduce((sum, item) => sum + item.columns.length, 0)
  const batches: PlannedUnit[][] = []
  let current: PlannedUnit[] = []
  let currentColumns = 0
  for (const unit of mergeable) {
    const count = columnCountOf(unit)
    if (current.length > 0 && currentColumns + count > maxColumns) {
      batches.push(current)
      current = []
      currentColumns = 0
    }
    current.push(unit)
    currentColumns += count
  }
  if (current.length > 0) batches.push(current)

  const mergedUnits: PlannedUnit[] = batches.map((batch, index) => {
    if (batch.length === 1) return batch[0]
    const unitId = `ug_batch_${String(index + 1).padStart(2, '0')}`
    const groupId = unitId
    const first = batch[0]
    const entitiesMap = new Map<string, UnitInputEntity>()
    const entityTables: Record<string, string[]> = {}
    const scopeByTable = new Map<string, string[]>()
    const tablesMap = new Map<string, UnitInputTable>()
    const candidates = new Map<string, UnitInput['relationCandidates'][number]>()
    const endpoints = new Map<string, UnitInputRelationEndpoint>()
    const relationsMap = new Map<string, Blueprint['relations'][number]>()
    const derivedHintsMap = new Map<string, DerivedAttributeHint>()
    for (const unit of batch) {
      for (const entity of unit.input.entities) {
        const existing = entitiesMap.get(entity.code)
        if (existing) {
          existing.isPrimaryBatchFor = [...new Set([...(existing.isPrimaryBatchFor ?? []), ...(entity.isPrimaryBatchFor ?? [])])]
        } else {
          entitiesMap.set(entity.code, { ...entity, isPrimaryBatchFor: [...(entity.isPrimaryBatchFor ?? [])] })
        }
      }
      for (const [code, tableIds] of Object.entries(unit.input.entityTables ?? {})) {
        const list = entityTables[code] ?? []
        for (const id of tableIds) if (!list.includes(id)) list.push(id)
        entityTables[code] = list
      }
      for (const item of unit.input.columnScope) {
        const list = scopeByTable.get(item.tableAssetId) ?? []
        for (const column of item.columns) if (!list.includes(column)) list.push(column)
        scopeByTable.set(item.tableAssetId, list)
      }
      for (const table of unit.input.tables) tablesMap.set(table.tableAssetId, table)
      for (const candidate of unit.input.relationCandidates) candidates.set(candidate.candidateId, candidate)
      for (const endpoint of unit.input.relationEndpoints) {
        if (!endpoints.has(endpoint.relationCode)) endpoints.set(endpoint.relationCode, endpoint)
      }
      for (const relation of unit.input.blueprintSlice?.relations ?? []) relationsMap.set(relation.code, relation)
      for (const hint of unit.input.derivedAttributeHints ?? []) {
        derivedHintsMap.set(`${hint.entityCode ?? ''}.${hint.code}`, hint)
      }
    }
    const sortedTableIds = [...scopeByTable.keys()].sort((a, b) => a.localeCompare(b))
    const tables = sortedTableIds
      .map(tableId => tablesMap.get(tableId))
      .filter((table): table is UnitInputTable => Boolean(table))
    const columnGroups = new Map<string, CrossTableColumnHint['columns']>()
    for (const table of tables) {
      for (const column of table.columns) {
        const key = normalizeColumnName(column.name)
        const list = columnGroups.get(key) ?? []
        list.push({ tableAssetId: table.tableAssetId, column: column.name, fieldAssetId: column.fieldAssetId })
        columnGroups.set(key, list)
      }
    }
    const crossTableColumnHints: CrossTableColumnHint[] = [...columnGroups.entries()]
      .filter(([, columns]) => columns.length > 1)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([normalizedColumn, columns]) => ({ normalizedColumn, columns }))
    const entityCodes = [...entitiesMap.keys()].sort((a, b) => a.localeCompare(b))
    const input: UnitInput = {
      runId: first.input.runId,
      blueprintRevision: first.input.blueprintRevision,
      unitId,
      batchIndex: 1,
      batchCount: 1,
      entities: [...entitiesMap.values()],
      entityTables,
      columnScope: sortedTableIds.map(tableId => ({ tableAssetId: tableId, columns: scopeByTable.get(tableId) ?? [] })),
      tables,
      relationCandidates: [...candidates.values()].sort((a, b) => a.candidateId.localeCompare(b.candidateId)),
      relationEndpoints: [...endpoints.values()].sort((a, b) => a.relationCode.localeCompare(b.relationCode)),
      crossTableColumnHints,
      ...(derivedHintsMap.size > 0 ? { derivedAttributeHints: [...derivedHintsMap.values()] } : {}),
      glossary: first.input.glossary.map(item => ({ ...item })),
      blueprintSlice: { relations: [...relationsMap.values()].sort((a, b) => a.code.localeCompare(b.code)) },
      ...(first.input.instruction ? { instruction: first.input.instruction } : {})
    }
    return {
      unitId,
      groupId,
      batchIndex: 1,
      batchCount: 1,
      entityCodes,
      input
    }
  })
  return [...mergedUnits, ...fixed].sort((a, b) => a.unitId.localeCompare(b.unitId))
}

export function unitInputDigest(input: UnitInput): string {
  return sha256Hex(canonicalJson(input))
}

export function blueprintCatalogDigest(blueprint: Blueprint): string {
  return sha256Hex(canonicalJson({ status: blueprint.status, revision: blueprint.revision, entities: blueprint.entities.length }))
}

export function safeUnitKey(unitId: string): string {
  return encodeURIComponent(unitId)
}

export function entityDisplayKey(code: string, name?: string): string {
  return name ? `${name}(${code})` : code
}

void normalizeName
void (null as unknown as TableFact)
