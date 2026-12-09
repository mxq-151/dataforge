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
import type { StageModelingContract } from "./modeling-contract"
import {
  DEFAULT_SEMANTIC_SIGNAL_RULES,
  detectTableSemanticSignals,
  type SemanticSignalRules,
  type TableSemanticSignals,
} from "./semantic-signals"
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
  /** 仅实体阶段返回：高置信语义候选列，供派生概念/业务域判断。 */
  semanticSignals?: TableSemanticSignals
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
  /** 本阶段受控词表与关系抽取口径；结构字段由工具 JSON Schema 提供。 */
  contract?: StageModelingContract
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
  contract?: StageModelingContract
  /** 实体阶段识别候选列使用的词表；缺省为通用结构词根。 */
  semanticSignalRules?: SemanticSignalRules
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
    ...(input.contract ? { contract: input.contract } : {}),
  }

  if (input.stage === "entities") {
    // 表级信息 + 少量高置信语义列：不返回全量字段/约束，避免实体阶段退化成抄表，
    // 同时让模型能在首次抽象时看到状态、自然标识、地理与时间证据。
    bundle.tables = unitTables.map(table => ({
      ...toTableBase(table),
      semanticSignals: detectTableSemanticSignals(
        table,
        input.semanticSignalRules ?? DEFAULT_SEMANTIC_SIGNAL_RULES,
      ),
    }))
    bundle.note = [
      "semanticSignals 是按列名/注释识别的候选，不是结论；先阅读 tableComment、businessDomains 与列证据，再决定是否抽象。",
      "enumColumns：只有取值边界明确时才提升为枚举概念，个体必须来自注释、码表或已知事实；外键指向的码表不重复提升。",
      "identityColumns：稳定业务标识可用于跨记录归并主体；仅技术主键不意味着存在第二个主体。",
      "geoColumns：区域/地址/坐标字段可用于地理归属或上卷；没有层级证据时不要编造行政区划关系。",
      "temporalColumns：同一业务过程的多个时间节点可拆成过程/阶段概念；普通时间戳不必拆分。",
      "派生概念用 derivationSources 指向来源表/列，不复制承载表，不编造 sourceFieldId；概念层级用 subClassOf。",
      "业务域优先复用 existingDomains、table.businessDomains 与已合并实体的域；没有可靠依据时不要按表名猜新域，也不要为近义名称重复建域。",
    ].join("\n")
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
    } else {
      bundle.note = [
        "只提交本 unit 实体的增量属性；属性嵌套在实体内，字段 id 直接复制 columns[].fieldAssetId。",
        "缺失的物理列、主键与 required 会由代码按 DDL 补齐；你只需命名业务语义、判断 role、补充派生属性/枚举个体。",
        "派生概念的属性必须能由其 derivationSources 支撑；不要复制来源实体的全部列。",
      ].join("\n")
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
  } else {
    bundle.note = [
      "先抽取有明确证据的关系，再补充有业务依据的关系；端点只能取 entityIndex 中的 entityCode。",
      "声明外键：按 constraints 的真实列对填写 evidence，代码也会补漏；不要把推导标记写进证据列。",
      "概念关系：派生概念与其来源主体之间用对应 derivation 表达；分类/归属/汇总/时间过程等关系不需要伪造外键，写 derivationNote。",
      "概念层级用 subClassOf；互反关系用 inverseOf，反向关系由代码成对补全。",
      "cardinality 由两端实例的实际对应关系判断，optional 由外键可空性与业务约束判断；不要仅凭列名猜测。",
      "只合并本 unit 的关系；同一对端点、同一证据列对不要重复提交。证据不足但可能重要的关系写入 openQuestions。",
    ].join("\n")
  }
  return bundle
}
