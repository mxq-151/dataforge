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
import {
  foreignKeyCardinality,
  foreignKeyOptional,
  foreignKeysOf,
  primaryKeyColumns,
  semanticJoinCandidates,
  type SemanticJoinCandidate,
} from "./ddl-evidence"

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
  /** 仅属性阶段：由列标记与主键约束合并后的有效主键。 */
  primaryKeyColumns?: string[]
  /** 仅关系阶段：由 DDL 推导出的基数/可空性提示。 */
  foreignKeyHints?: Array<{
    constraintName?: string
    columns: string[]
    refTable: string
    cardinality: "one_to_one" | "many_to_one"
    optional: boolean
  }>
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
  /** 仅关系阶段：无声明外键时的共享稳定列候选，不是已证实关系。 */
  semanticJoinCandidates?: Array<SemanticJoinCandidate & {
    fromTableName: string
    toTableName: string
  }>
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
      "本轮只确定物理表对应的业务实体、实体类别、粒度和业务域；不要展开属性或关系。",
      "每张表优先保留一个物理实体，并优先复用 existingEntities 中同表/同编码的已有概念；entityCode、name 应稳定、简洁。",
      "semanticSignals 只是列级线索，不要求据此创建新实体：普通状态/类型列保留为属性，只有独立码表、跨表复用或明确业务分类体系才考虑独立枚举概念。",
      "identityColumns 不意味着要再建一个“某主体ID”实体；除非同一身份跨多张表归并且有独立业务价值，否则保留为原实体属性。",
      "geo/temporal 同理：没有明确层级或独立过程价值时，不创建地理、时间或阶段概念。",
      "如确需派生概念，必须填写 derivationKind、derivationNote 与 derivationSources，不复制承载表；不确定时不建。",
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
      primaryKeyColumns: primaryKeyColumns(table),
    }))
    if (bundle.entities.length === 0) {
      bundle.note = "本 unit 没有实体；先完成实体类阶段再补属性。"
    } else {
      bundle.note = [
        "只提交本 unit 实体的增量属性；属性嵌套在实体内，字段 id 直接复制 columns[].fieldAssetId。",
        "primaryKeyColumns 是有效行主键：物理实体 naturalKey 必须与其一致，主键属性 role=natural_key；不要用 unique_id 等其他列替换已声明主键。",
        "缺失的物理列与 required 会由代码按 DDL 补齐；你只需给出简洁中文名、判断 role、补充值域。",
        "注释明确列出枚举取值时，把 allowedValues 写到该属性的 valueDomain，source=ddl_declared；除非确有独立枚举实体价值，不要再创建 value_enum 实体。",
        "identity_merge/geo_rollup/time_split 等派生概念只有在具备独立业务含义与来源时才创建；不要为每个 unique_id、城市或时间列复制一个概念。",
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
    foreignKeyHints: foreignKeysOf(table).map(foreignKey => ({
      ...(foreignKey.constraintName ? { constraintName: foreignKey.constraintName } : {}),
      columns: foreignKey.columns,
      refTable: foreignKey.refTable,
      cardinality: foreignKeyCardinality(table, foreignKey),
      optional: foreignKeyOptional(table, foreignKey),
    })),
  }))
  const unitTableIds = new Set(unit.tableAssetIds)
  const tableNames = new Map((input.context.tables ?? []).map(table => [table.tableAssetId, table.tableName]))
  bundle.semanticJoinCandidates = semanticJoinCandidates(input.context)
    .filter(candidate => unitTableIds.has(candidate.fromTableAssetId) || unitTableIds.has(candidate.toTableAssetId))
    .map(candidate => ({
      ...candidate,
      ...(entitiesByTable.has(candidate.fromTableAssetId)
        ? { fromEntity: entitiesByTable.get(candidate.fromTableAssetId)?.[0] }
        : {}),
      ...(entitiesByTable.has(candidate.toTableAssetId)
        ? { toEntity: entitiesByTable.get(candidate.toTableAssetId)?.[0] }
        : {}),
      fromTableName: tableNames.get(candidate.fromTableAssetId)
        ?? candidate.fromTableAssetId.split("/").pop()
        ?? candidate.fromTableAssetId,
      toTableName: tableNames.get(candidate.toTableAssetId)
        ?? candidate.toTableAssetId.split("/").pop()
        ?? candidate.toTableAssetId,
    }))
  if (bundle.tableDirectory.length === 0) {
    bundle.note = "上下文中没有可解析的表。"
  } else {
    bundle.note = [
      "先处理声明外键，再判断 semanticJoinCandidates；候选只是共享键提示，不是已证实关系，证据不足时不要提交。",
      "声明外键：按 constraints/foreignKeyHints 的真实列对填写 evidence、cardinality 与 optional；代码会补漏并校正机械字段。",
      "同一对实体若存在不同外键列对，应保留为不同关系，不能只按实体对去重。",
      "业务推断关系使用 derivation=business_inference，derivationNote 写清依据；如填写 evidence，只能使用真实表和列，不能伪造 constraintName 或外键类型。",
      "不要为了凑数量创建身份/枚举/地理/时间关系，也不要给每条业务推断关系复制反向边；互反关系由代码仅对声明外键成对补全。",
      "完全没有可信关系的孤立表可以返回空 relations；把重要但不确定的问题写入 openQuestions。",
      "只合并本 unit 的关系；同一关系与同一证据列对不要重复提交。",
    ].join("\n")
  }
  return bundle
}
