/**
 * 阶段上下文：只组装当前阶段、当前 unit 真正需要的最小上下文。
 *
 * - 实体阶段：所有表名/表注释/表类型/业务域，不含字段与约束；
 * - 属性阶段：本 unit 实体 + 其承载表的字段（类型/注释/主键/是否可空/字段资产 id），不含约束；
 * - 关系阶段：实体索引 + 本 unit 表的外键约束 + 表名到表资产 id 的目录，不含字段明细。
 *
 * 跨阶段只传递已确认的模型（实体/属性），不传递其他阶段的表结构明细。
 */
import type { DdlContext, DdlContextTable, ModelSpec, ModelSpecEntity } from "./model-spec"
import { planStage, type ModelingStage, type StageUnit } from "./stages"

export interface StageContextEntity {
  entityCode: string
  name: string
  entityKind?: string
  entityNature?: string
  derivationKind?: string
  derivationNote?: string
  domainCodes: string[]
  representedBy: string[]
  grain?: string
  description?: string
}

export interface StageContextEntityIndex {
  entityCode: string
  name: string
  entityKind?: string
  entityNature?: string
  representedBy: string[]
  /** 关系阶段用于识别派生概念挂在哪些表/列上（不展开字段全量）。 */
  derivationKind?: string
  derivationSources?: Array<{ tableAssetId?: string; columns?: string[]; fieldIds?: string[] }>
  abstract?: boolean
  subClassOf?: string[]
}

export interface StageContextColumn {
  name: string
  type?: string | null
  comment?: string | null
  nullable: boolean
  primaryKey: boolean
  fieldAssetId: string
}

export interface StageContextConstraint {
  type?: string | null
  name?: string | null
  columns: string[]
  refTable?: string | null
  refColumns: string[]
}

export interface StageContextTable {
  tableAssetId: string
  tableName: string
  tableComment?: string | null
  tableKind?: string | null
  businessDomains: string[]
  existingEntities: Array<{ entityCode: string; name: string; entityKind?: string | null; domainCodes: string[] }>
  /** 仅属性阶段返回。 */
  columns?: StageContextColumn[]
  /** 仅关系阶段返回。 */
  constraints?: StageContextConstraint[]
  /** 仅关系阶段返回：承载该表的实体编码。 */
  entityCodes?: string[]
}

export interface StageContextBundle {
  stage: ModelingStage
  unit: {
    index: number
    total: number
    title: string
    tableAssetIds: string[]
    entityCodes: string[]
  }
  tables: StageContextTable[]
  /** 仅属性阶段：本 unit 要补属性的实体。 */
  entities?: StageContextEntity[]
  /** 仅关系阶段：全部实体索引，用于解析关系两端。 */
  entityIndex?: StageContextEntityIndex[]
  /** 仅关系阶段：表名 → 表资产 id，用于把外键目标解析成实体。 */
  tableDirectory?: Array<{ tableAssetId: string; tableName: string }>
  existingDomains: Array<{ domainCode: string; name: string }>
  referencedTables: Array<{ tableAssetId: string; tableName: string }>
  instruction?: string
  note?: string
}

export interface StageContextInput {
  context: DdlContext
  stage: ModelingStage
  unitIndex: number
  units?: StageUnit[]
  currentModel?: ModelSpec | null
  instruction?: string
}

const tableById = (context: DdlContext): Map<string, DdlContextTable> =>
  new Map((context.tables ?? []).map((table) => [table.tableAssetId, table] as const))

const toEntity = (entity: ModelSpecEntity): StageContextEntity => ({
  entityCode: entity.entityCode,
  name: entity.name,
  ...(entity.entityKind ? { entityKind: entity.entityKind } : {}),
  ...(entity.entityNature ? { entityNature: entity.entityNature } : {}),
  ...(entity.derivationKind ? { derivationKind: entity.derivationKind } : {}),
  ...(entity.derivationNote ? { derivationNote: entity.derivationNote } : {}),
  domainCodes: [...entity.domainCodes],
  representedBy: [...entity.representedBy],
  ...(entity.grain ? { grain: entity.grain } : {}),
  ...(entity.description ? { description: entity.description } : {}),
})

const toEntityIndex = (entity: ModelSpecEntity): StageContextEntityIndex => ({
  entityCode: entity.entityCode,
  name: entity.name,
  ...(entity.entityKind ? { entityKind: entity.entityKind } : {}),
  ...(entity.entityNature ? { entityNature: entity.entityNature } : {}),
  representedBy: [...entity.representedBy],
  ...(entity.derivationKind ? { derivationKind: entity.derivationKind } : {}),
  ...(entity.derivationSources && entity.derivationSources.length > 0
    ? {
        derivationSources: entity.derivationSources.map((source) => ({
          ...(source.tableAssetId ? { tableAssetId: source.tableAssetId } : {}),
          ...(source.columns && source.columns.length > 0 ? { columns: [...source.columns] } : {}),
          ...(source.fieldIds && source.fieldIds.length > 0 ? { fieldIds: [...source.fieldIds] } : {}),
        })),
      }
    : {}),
  ...(entity.abstract === true ? { abstract: true } : {}),
  ...(entity.subClassOf && entity.subClassOf.length > 0 ? { subClassOf: [...entity.subClassOf] } : {}),
})

const toTableBase = (table: DdlContextTable): StageContextTable => ({
  tableAssetId: table.tableAssetId,
  tableName: table.tableName,
  tableComment: table.tableComment ?? null,
  tableKind: table.tableKind ?? null,
  businessDomains: [...(table.businessDomains ?? [])],
  existingEntities: (table.existingEntities ?? []).map((entity) => ({
    entityCode: entity.entityCode,
    name: entity.name,
    ...(entity.entityKind ? { entityKind: entity.entityKind } : {}),
    domainCodes: [...(entity.domainCodes ?? [])],
  })),
})

const toColumns = (table: DdlContextTable): StageContextColumn[] =>
  (table.columns ?? []).map((column) => ({
    name: column.name,
    type: column.type ?? null,
    comment: column.comment ?? null,
    nullable: column.nullable === true,
    primaryKey: column.primaryKey === true,
    fieldAssetId: column.fieldAssetId,
  }))

const toConstraints = (table: DdlContextTable): StageContextConstraint[] =>
  (table.constraints ?? []).map((constraint) => ({
    type: constraint.type ?? null,
    name: constraint.name ?? null,
    columns: [...(constraint.columns ?? [])],
    refTable: constraint.refTable ?? null,
    refColumns: [...(constraint.refColumns ?? [])],
  }))

/** 组装某一阶段某一 unit 的上下文；unitIndex 从 1 开始，越界直接抛错。 */
export function buildStageContext(input: StageContextInput): StageContextBundle {
  const units = input.units && input.units.length > 0
    ? input.units
    : planStage(input.context, input.stage, input.currentModel ?? null)
  const index = Math.trunc(input.unitIndex)
  if (!Number.isFinite(index) || index < 1 || index > units.length) {
    throw new Error(`unitIndex 越界：${input.unitIndex}（${input.stage} 阶段共 ${units.length} 个 unit，index 从 1 开始）`)
  }
  const unit = units[index - 1]
  const tables = tableById(input.context)
  const unitTables = unit.tableAssetIds
    .map((id) => tables.get(id))
    .filter((table): table is DdlContextTable => !!table)

  const entities = input.currentModel?.entities ?? []
  const entitiesByTable = new Map<string, string[]>()
  for (const entity of entities) {
    for (const tableAssetId of entity.representedBy) {
      const list = entitiesByTable.get(tableAssetId) ?? []
      list.push(entity.entityCode)
      entitiesByTable.set(tableAssetId, list)
    }
  }

  const bundle: StageContextBundle = {
    stage: input.stage,
    unit: {
      index,
      total: units.length,
      title: unit.title,
      tableAssetIds: [...unit.tableAssetIds],
      entityCodes: [...unit.entityCodes],
    },
    tables: [],
    existingDomains: (input.context.existingDomains ?? []).map((domain) => ({
      domainCode: domain.domainCode,
      name: domain.name,
    })),
    referencedTables: (input.context.referencedTables ?? []).map((table) => ({
      tableAssetId: table.tableAssetId,
      tableName: table.tableName,
    })),
    ...(input.instruction?.trim() ? { instruction: input.instruction.trim() } : {}),
  }

  if (input.stage === "entities") {
    // 只要表级信息：不返回 columns / constraints，避免把字段带进上下文。
    bundle.tables = unitTables.map(toTableBase)
    return bundle
  }

  if (input.stage === "attributes") {
    const wanted = new Set(unit.entityCodes)
    bundle.entities = entities.filter((entity) => wanted.has(entity.entityCode)).map(toEntity)
    bundle.tables = unitTables.map((table) => ({
      ...toTableBase(table),
      columns: toColumns(table),
    }))
    if (bundle.entities.length === 0) {
      bundle.note = "本 unit 没有实体；先完成实体类阶段再补属性。"
    }
    return bundle
  }

  // relations：实体索引全局给（端点解析），表结构只给外键约束。
  bundle.entityIndex = entities.map(toEntityIndex)
  bundle.tableDirectory = [
    ...(input.context.tables ?? []).map((table) => ({ tableAssetId: table.tableAssetId, tableName: table.tableName })),
    ...(input.context.referencedTables ?? []).map((table) => ({ tableAssetId: table.tableAssetId, tableName: table.tableName })),
  ]
  bundle.tables = unitTables.map((table) => ({
    ...toTableBase(table),
    constraints: toConstraints(table),
    entityCodes: entitiesByTable.get(table.tableAssetId) ?? [],
  }))
  if (bundle.tableDirectory.length === 0) {
    bundle.note = "上下文中没有可解析的表。"
  }
  return bundle
}
