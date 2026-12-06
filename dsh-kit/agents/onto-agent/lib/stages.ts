/**
 * 建模阶段规划（替代按业务域分批）。
 *
 * 模仿人类业务建模的顺序，固定三个阶段：
 * 1. entities  ：只看表名/表注释/表类型/业务域，先确定有哪些实体类、怎么抽象；
 * 2. attributes：按实体找到承载表，只加载该实体的字段，定义属性/自然键/枚举个体；
 * 3. relations ：沿外键链路加载约束图，定义实体之间的关系。
 *
 * 每个阶段再拆成若干 unit：每个 unit 只暴露该阶段必需的最小上下文，
 * 由 Agent 逐个 unit 生成片段并按阶段合并，避免一次性把全部表和字段塞进上下文。
 */
import type { DdlContext, DdlContextConstraint, DdlContextTable, ModelSpec } from "./model-spec"

export type ModelingStage = "entities" | "attributes" | "relations"

export const MODELING_STAGES: readonly ModelingStage[] = ["entities", "attributes", "relations"]

export const STAGE_LABELS: Record<ModelingStage, string> = {
  entities: "实体类",
  attributes: "属性",
  relations: "关系",
}

export interface StageUnit {
  /** 阶段内序号，从 1 开始。 */
  index: number
  stage: ModelingStage
  title: string
  /** 本 unit 需要的表；实体阶段为表级清单，属性阶段为承载表，关系阶段为外键链路涉及的表。 */
  tableAssetIds: string[]
  /** 属性阶段：本 unit 要补属性的实体编码。其他阶段为空数组。 */
  entityCodes: string[]
}

export interface ForeignKey {
  columns: string[]
  refTable: string
  refColumns: string[]
  constraintName?: string
}

/** 约束里只要出现 refTable 就按外键处理，不依赖 type 的大小写/写法。 */
export function foreignKeys(table: DdlContextTable): ForeignKey[] {
  const out: ForeignKey[] = []
  for (const constraint of table.constraints ?? []) {
    const refTable = (constraint.refTable ?? "").trim()
    if (!refTable) continue
    out.push(toForeignKey(constraint, refTable))
  }
  return out
}

const toForeignKey = (constraint: DdlContextConstraint, refTable: string): ForeignKey => ({
  columns: (constraint.columns ?? []).map((column) => column.trim()).filter(Boolean),
  refTable,
  refColumns: (constraint.refColumns ?? []).map((column) => column.trim()).filter(Boolean),
  ...(constraint.name ? { constraintName: constraint.name } : {}),
})

export interface StagePlanOptions {
  /** 实体阶段单 unit 表数上限，默认 200（表级信息很小，通常一次即可）。 */
  maxTablesPerUnit?: number
  /** 属性阶段单 unit 实体数上限，默认 8。 */
  maxEntitiesPerUnit?: number
  /** 关系阶段单 unit 表数上限，默认 10。 */
  maxRelationTablesPerUnit?: number
}

export const DEFAULT_ENTITY_TABLES_PER_UNIT = 200
export const DEFAULT_ENTITIES_PER_UNIT = 8
export const DEFAULT_RELATION_TABLES_PER_UNIT = 10

const clamp = (value: number | undefined, fallback: number, max: number): number =>
  Math.min(max, Math.max(1, Math.floor(value ?? fallback)))

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let cursor = 0; cursor < items.length; cursor += size) {
    out.push(items.slice(cursor, cursor + size))
  }
  return out
}

const byTableName = (left: DdlContextTable, right: DdlContextTable): number =>
  left.tableName.localeCompare(right.tableName)

/** 表名索引：上下文表 + 被引用外表。 */
function tableIndex(context: DdlContext): Map<string, DdlContextTable> {
  const index = new Map<string, DdlContextTable>()
  for (const table of context.tables ?? []) index.set(table.tableName.toLowerCase(), table)
  return index
}

/** 实体阶段：只按表分组，unit 里只有表资产 id，不携带任何字段。 */
function planEntityUnits(context: DdlContext, options: StagePlanOptions): StageUnit[] {
  const tables = [...(context.tables ?? [])].sort(byTableName)
  if (tables.length === 0) return []
  const size = clamp(options.maxTablesPerUnit, DEFAULT_ENTITY_TABLES_PER_UNIT, 500)
  const groups = chunk(tables, size)
  return groups.map((group, groupIndex) => ({
    index: groupIndex + 1,
    stage: "entities",
    title: groups.length === 1 ? "实体类 · 全部表" : `实体类 · 第 ${groupIndex + 1}/${groups.length} 组`,
    tableAssetIds: group.map((table) => table.tableAssetId),
    entityCodes: [],
  }))
}

/** 属性阶段：按实体分组；每个 unit 只关联这些实体自己的承载表/派生来源表。 */
function planAttributeUnits(
  context: DdlContext,
  currentModel: ModelSpec | null | undefined,
  options: StagePlanOptions,
): StageUnit[] {
  // 抽象/角色概念没有承载表也没有字段来源，不需要属性 unit；其余实体都要补属性。
  const entities = (currentModel?.entities ?? []).filter(
    (entity) =>
      entity.representedBy.length > 0 ||
      (entity.derivationSources ?? []).some((source) => Boolean(source.tableAssetId)),
  )
  if (entities.length === 0) return []
  const knownTables = new Set((context.tables ?? []).map((table) => table.tableAssetId))
  const size = clamp(options.maxEntitiesPerUnit, DEFAULT_ENTITIES_PER_UNIT, 50)
  const groups = chunk(entities, size)
  return groups.map((group, groupIndex) => {
    const tableAssetIds = new Set<string>()
    for (const entity of group) {
      for (const tableAssetId of entity.representedBy) {
        if (knownTables.has(tableAssetId)) tableAssetIds.add(tableAssetId)
      }
      for (const source of entity.derivationSources ?? []) {
        if (source.tableAssetId && knownTables.has(source.tableAssetId)) tableAssetIds.add(source.tableAssetId)
      }
    }
    return {
      index: groupIndex + 1,
      stage: "attributes" as const,
      title:
        groups.length === 1
          ? `属性 · ${group.map((entity) => entity.name || entity.entityCode).join("、")}`
          : `属性 · 第 ${groupIndex + 1}/${groups.length} 组`,
      tableAssetIds: [...tableAssetIds],
      entityCodes: group.map((entity) => entity.entityCode),
    }
  })
}

/**
 * 关系阶段：以外键为无向边求连通分量，每个分量是一个 unit。
 * 只有存在外键边的表才会进入关系建模；孤立表不产生关系上下文。
 */
function planRelationUnits(context: DdlContext, options: StagePlanOptions): StageUnit[] {
  const tables = [...(context.tables ?? [])].sort(byTableName)
  if (tables.length === 0) return []
  const byName = tableIndex(context)
  const adjacency = new Map<string, Set<string>>()
  const idOfName = new Map<string, string>()
  for (const table of tables) {
    adjacency.set(table.tableAssetId, new Set())
    idOfName.set(table.tableName.toLowerCase(), table.tableAssetId)
  }
  const connect = (left: string, right: string): void => {
    if (left === right) return
    adjacency.get(left)?.add(right)
    adjacency.get(right)?.add(left)
  }
  for (const table of tables) {
    for (const foreignKey of foreignKeys(table)) {
      const target = byName.get(foreignKey.refTable.toLowerCase())
      if (!target) continue
      connect(table.tableAssetId, target.tableAssetId)
    }
  }

  const remaining = new Set(tables.map((table) => table.tableAssetId))
  const tableById = new Map(tables.map((table) => [table.tableAssetId, table] as const))
  const hasForeignKey = new Set(
    tables.filter((table) => foreignKeys(table).length > 0).map((table) => table.tableAssetId),
  )
  const components: DdlContextTable[][] = []
  for (const table of tables) {
    if (!remaining.has(table.tableAssetId)) continue
    const stack = [table.tableAssetId]
    const component: DdlContextTable[] = []
    while (stack.length > 0) {
      const id = stack.pop()!
      if (!remaining.delete(id)) continue
      const current = tableById.get(id)
      if (current) component.push(current)
      for (const neighbor of adjacency.get(id) ?? []) {
        if (remaining.has(neighbor)) stack.push(neighbor)
      }
    }
    // 只有存在外键的链路才产出关系；单表链路可能是“指向上下文外表”的外键，也要保留。
    if (component.some((item) => hasForeignKey.has(item.tableAssetId))) {
      components.push(component.sort(byTableName))
    }
  }

  const size = clamp(options.maxRelationTablesPerUnit, DEFAULT_RELATION_TABLES_PER_UNIT, 50)
  const units: StageUnit[] = []
  for (const component of components.sort((left, right) => left[0].tableName.localeCompare(right[0].tableName))) {
    for (const group of chunk(component, size)) {
      units.push({
        index: units.length + 1,
        stage: "relations",
        title:
          group.length === component.length
            ? `关系 · ${group.map((table) => table.tableName).join("、")}`
            : `关系 · 第 ${units.length + 1} 组`,
        tableAssetIds: group.map((table) => table.tableAssetId),
        entityCodes: [],
      })
    }
  }
  return units
}

/** 生成某一阶段的 unit 列表；索引从 1 开始。 */
export function planStage(
  context: DdlContext,
  stage: ModelingStage,
  currentModel?: ModelSpec | null,
  options: StagePlanOptions = {},
): StageUnit[] {
  if (stage === "entities") return planEntityUnits(context, options)
  if (stage === "attributes") return planAttributeUnits(context, currentModel, options)
  return planRelationUnits(context, options)
}
