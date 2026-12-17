/** 任务输入构造与任务记录辅助（平台无关，前端控制器与 E2E 共用）。 */
import type {
  Blueprint,
  BlueprintAmendment,
  BusinessModel,
  DdlContext,
  FactBase,
  OntologyIssue,
  ReconciliationPatch,
  RunState,
  TaskRecord,
  UnitInput,
  UnitOutput
} from './types'
import { inputDigestOf, sha256Hex, canonicalJson } from './shared/util'

export const BLUEPRINT_GUIDE = `输出 Blueprint v2 JSON（schemaVersion="blueprint/v2", revision=1, status="draft"）：
- domains:[{code,name,definition?,aliases?}]，code 小写 snake_case。
- entities:[{code,name,kind,domainCode,definition?,grain,aliases?,identityHints?,caveats?,evidence,reason?}]；kind:subject|event|reference|detail|aggregate；grain 写业务粒度。
- tableDispositions:[{tableAssetId,tableName,role,entityCodes?,rowGrain?,reason?,ignoredReason?,ignoredNote?,aggregateOverride?,evidence}]；恰好覆盖每张表一次；role:carrier|aggregate|ignored。
  aggregate 候选必须 aggregate（或 carrier+aggregateOverride{reason,evidence}），不得 ignored；非汇总候选表不得标记 role=aggregate / kind=aggregate（普通事实表、主表如 olist_orders 用 event/detail + carrier）；isTransient 表用 ignored+ignoredReason；同 familyClusters 的表合并到同一实体（拆分/合并不同表族必须在 reason/evidence 说明）。
- relations:[{code,name,fromEntity,toEntity,fromRole?,toRole?,kind,cardinalityHint?,optionalHint?,definition?,candidateIds?}]；kind:reference|composition|association|classification|derived。
  必须覆盖所有内部 declared_fk 候选（candidateId 放入某条关系 candidateIds 或 ignoredRelationCandidates{reason}）；外部目标候选写入 openQuestions{id,target:{kind:"relation_candidate",candidateId},category:"relation",blocking:false,status:"open"}。
- ignoredRelationCandidates、glossary、openQuestions 按 schema；openQuestions 必须有 id(oq_1…)/question/category/blocking(boolean)/status("open")。
- 业务抽象约束（强制）：
  1) 禁止机械一表一实体/照搬表定义：跨层/同主题表族合并；码表/翻译表建 reference 实体且只保留业务语义属性；grain 与 definition 用业务语言概括。
  2) identityHints 只放业务稳定标识（注释含“稳定唯一标识/正确口径/唯一标识”等正向语义）；注释明确“不能用于统计自然人数/非自然人/一单一号/每次下单生成”的行标识不要放入 identityHints（仍作为 role=key 行键保留）。
  3) relationshipHints 中的非外键业务关联（如邮编前缀→地理参考）应建为 relations（不带 candidateIds，kind=association，cardinalityHint/optionalHint 按 hint，definition 说明非唯一/去重口径）。
  4) 派生业务属性线索由单元处理；蓝图仅规划实体与关系。
- 所有 evidence.quote 用支撑结论的最短连续原文片段；禁止 manual_confirmed；禁止编造。`

export const UNIT_GUIDE = `输出一个 UnitOutput JSON：
{runId, blueprintRevision, unitId,
 entities:[{code, identityAttributes?, caveats?, evidence?}]（仅主批次可提交 caveats/evidence；identityAttributes 引用 role=key 属性 code）,
 attributes:[{entityCode, code, name, role, semanticType, required?, definition?, aliases?, unit?, aggregation?, additivity?, valueDomain?, derived?, caveats?, evidence}],
 columnBindings:[{tableAssetId, column, fieldAssetId, entityCode, attributeCode}],
 ignoredColumns:[{tableAssetId, column, reason, note?}],
 relations:[{code, name, fromEntity, toEntity, fromRole?, toRole?, kind, cardinality, optional, definition?, bindings, evidence}],
 tableEvidence?:[{tableAssetId, evidence}],
 blueprintAmendments?:[], openQuestions?:[]}
硬性要求：
- 业务抽象约束（强制）：
  1) 必须采纳输入 derivedAttributeHints：每个 hint 输出为 derived=true 属性（沿用 code/name/role/semanticType/definition/unit/aggregation/additivity/evidence，formulaNote 写入 caveats），不占用 columnBindings；可按业务补充更多派生属性。
  2) identityAttributes 只放业务稳定标识（遵循 identityHints 正向语义；禁止放入注释写明“非自然人/一单一号/不能用于统计/每次下单生成”的行标识）；物理主键仍保持 role=key。
  3) 同一业务含义的跨列合并为一个属性多绑定；不要逐字复制注释作为 definition（写简洁业务定义）；evidence.quote 用支撑结论的最短连续原文片段（列注释带 column，表注释不带 column）。
- columnScope 中每一列必须恰好进入 columnBindings 或 ignoredColumns 之一；columnBindings.attributeCode 必须在该输出 attributes 中定义；技术/审计/分区/无业务含义列进入 ignoredColumns（note 规则按 schema）。
- role: key|dimension|measure；semanticType: identifier|code|name|status|category|time|geo|amount|quantity|rate|flag|text|reference|other。
  measure 必须填 aggregation(sum|avg|count|min|max|none|unknown) 与 additivity(additive|semi_additive|non_additive|ratio|unknown)，semanticType 用 amount/quantity/rate/other；unknown 或缺单位时需在 openQuestions 加语义问题。
- evidence 必须真实可回查：ddl_comment 带 tableAssetId、列注释带 column、quote 用最短连续原文片段即可；值域 values 的 code 与 label、range 边界、unit 都必须出现在该属性自身 ddl_comment quote 中；禁止 manual_confirmed。
- valueDomain 若填写必须是完整对象：{source:"ddl_comment"|"dictionary_table"|"manual_confirmed", values?:[{code,label?,terminal?}], range?:{min?,max?,kind:"declared"|"comment_mentioned"}, sourceRef?}；缺 source 会被拒绝；不确定能否通过证据校验时直接省略 valueDomain。
- openQuestions 每项必须有 id(局部 oq_<unit>_<n>)、question、category、blocking(boolean)、status:"open"；target 结构按 openQuestions 约定；无问题时输出 []。
- tableEvidence 可省略或输出 []（表级证据已在蓝图基线）。blueprintAmendments 无建议时输出 []。
- derived=true 属性可无绑定但必须 definition+evidence；非 derived 属性必须有绑定。
- 每个 physics PK 列必须绑定到 role=key 属性，或进入 ignoredColumns 并填写 note。
- 必须为 blueprintSlice.relations 每条 owner 关系输出一条 relations（不输出反向副本）：
  bindings:[{bindingId, fromTableAssetId, fromColumns, fromFieldAssetIds, toTableAssetId, toColumns, toFieldAssetIds, type, constraintName?, note?}]
  declared_fk binding 必须匹配真实外键约束并采用其机械 cardinality/optional；含 declared_fk 的关系必须有 ddl_constraint evidence。
  binding 的 fromTable/fromColumns 对应 fromEntity 侧、toTable/toColumns 对应 toEntity 侧；外键约束可以声明在 from 表（正向 many_to_one）或 to 表（反向 one_to_many，如父→子关系），两种都支持。反向关系 cardinality 取外键基数的逆向（one_to_many），optional 不受机械强制。
  非外键关系（无 candidateIds，如 association）使用 comment_inferred（或目标列有唯一键时 join_key）+ note + evidence（可用 relationEndpoints 中的列）；不输出 blueprintSlice 之外的额外关系。
- openQuestions 可用局部 id（oq_<unit>_<n>），target 结构按模型约定。blocking 默认 false；只有无法确定实体身份/粒度/关键关系时才设 true；度量缺单位、聚合口径等说明性缺口写 blocking:false 的 semantics 问题。`

export const RECONCILE_GUIDE = `输出 ReconciliationPatch JSON：{runId, blueprintRevision, patchVersion, operations:[...]}
只允许语义修正，不得改变实体集合/编码、属性编码、表/列绑定与关系 binding；operations 仅支持：
- set_name/set_aliases/set_definition/set_caveats/set_grain：{op,target:{kind,entityCode?,attributeCode?,relationCode?},value,reason?,evidence}（必须带真实 evidence）
- update_relation_metadata：{op,relationCode,name?,fromRole?,toRole?,kind?,cardinality?,optional?,definition?,evidence}（不得改 bindings）
- resolve_open_question：{op,openQuestionId,resolution,evidence?}（blocking 需 evidence）
- accept_open_question_risk：{op,openQuestionId,reason,acceptedBy?,acceptedAt?}
- add_open_question：{op,question,category,blocking,target?,evidence?}
- apply_metadata_amendment：{op,amendmentId,evidence?}（仅 set_metadata 类）
无需修正时返回 operations: []；evidence.quote 用最短原文片段；禁止 manual_confirmed，也禁止在补丁 evidence 中使用 data_profile（数据画像证据由系统自动写入，补丁只能引用 DDL 事实/命名/业务推断证据）。`

export function searchTermInput(facts: FactBase, context: DdlContext, instruction?: string): Record<string, unknown> {
  return {
    instruction: instruction?.trim() || '',
    outputContract: BLUEPRINT_GUIDE,
    databaseName: context.databaseName ?? '',
    selectedTableIds: facts.selectedTableIds,
    existingDomains: facts.existingDomains,
    tables: facts.catalog,
    familyClusters: facts.familyClusters,
    relationCandidates: facts.relationCandidates.map(candidate => ({
      candidateId: candidate.candidateId,
      fromTableAssetId: candidate.fromTableAssetId,
      fromColumns: candidate.fromColumns,
      toTableAssetId: candidate.toTableAssetId,
      toRefTableName: candidate.toRefTableName,
      toColumns: candidate.toColumns,
      constraintName: candidate.constraintName,
      constraintConfidence: candidate.constraintConfidence,
      derivedCardinality: candidate.derivedCardinality,
      derivedOptional: candidate.derivedOptional,
      resolvableToTable: candidate.resolvableToTable
    })),
    relationshipHints: facts.relationshipHints,
    qualitySignals: facts.qualitySignals
  }
}

export function createTaskRecord(args: {
  taskId: string
  taskType: TaskRecord['taskType']
  runId: string
  blueprintRevision: number
  unitId?: string
  groupId?: string
  input: unknown
}): TaskRecord {
  const inputDigest = inputDigestOf({
    taskId: args.taskId,
    taskType: args.taskType,
    runId: args.runId,
    blueprintRevision: args.blueprintRevision,
    unitId: args.unitId ?? null,
    groupId: args.groupId ?? null,
    input: args.input
  })
  const taskDigest = sha256Hex(canonicalJson({
    runId: args.runId,
    taskId: args.taskId,
    inputDigest
  }))
  return {
    taskId: args.taskId,
    taskType: args.taskType,
    runId: args.runId,
    blueprintRevision: args.blueprintRevision,
    ...(args.unitId ? { unitId: args.unitId } : {}),
    ...(args.groupId ? { groupId: args.groupId } : {}),
    inputDigest,
    taskDigest,
    attempts: 0,
    status: 'pending'
  }
}

export function taskInputFilePayload(task: TaskRecord, input: unknown): Record<string, unknown> {
  return {
    taskId: task.taskId,
    taskType: task.taskType,
    runId: task.runId,
    blueprintRevision: task.blueprintRevision,
    ...(task.unitId ? { unitId: task.unitId } : {}),
    ...(task.groupId ? { groupId: task.groupId } : {}),
    inputDigest: task.inputDigest,
    input
  }
}

export function buildBlueprintTaskInput(
  facts: FactBase,
  context: DdlContext,
  instruction?: string
): Record<string, unknown> {
  return searchTermInput(facts, context, instruction)
}

export function buildUnitTaskInput(unitInput: UnitInput): UnitInput & { outputContract: string } {
  return { ...unitInput, outputContract: UNIT_GUIDE }
}

export function buildReconcileTaskInput(args: {
  runId: string
  blueprintRevision: number
  model: BusinessModel
  blueprint: Blueprint
  issues: OntologyIssue[]
  conflicts: OntologyIssue[]
  amendments?: BlueprintAmendment[]
  instruction?: string
}): Record<string, unknown> {
  return {
    instruction: args.instruction?.trim() || '',
    outputContract: RECONCILE_GUIDE,
    runId: args.runId,
    blueprintRevision: args.blueprintRevision,
    modelSummary: summarizeModel(args.model),
    issues: args.issues.filter(item => item.severity === 'error' || item.severity === 'conflict').slice(0, 80),
    conflicts: args.conflicts.slice(0, 80),
    amendments: args.amendments ?? [],
    openQuestions: args.model.openQuestions
  }
}

export function summarizeModel(model: BusinessModel): Record<string, unknown> {
  return {
    schemaVersion: model.schemaVersion,
    domains: model.domains,
    entities: model.entities.map(entity => ({
      code: entity.code,
      name: entity.name,
      kind: entity.kind,
      domainCode: entity.domainCode,
      grain: entity.grain,
      definition: entity.definition,
      aliases: entity.aliases,
      identityAttributes: entity.identityAttributes,
      caveats: entity.caveats,
      attributes: entity.attributes.map(attribute => ({
        code: attribute.code,
        name: attribute.name,
        role: attribute.role,
        semanticType: attribute.semanticType,
        unit: attribute.unit,
        aggregation: attribute.aggregation,
        additivity: attribute.additivity,
        definition: attribute.definition,
        aliases: attribute.aliases,
        caveats: attribute.caveats,
        derived: attribute.derived,
        valueDomain: attribute.valueDomain
      }))
    })),
    relations: model.relations.map(relation => ({
      code: relation.code,
      name: relation.name,
      fromEntity: relation.fromEntity,
      toEntity: relation.toEntity,
      fromRole: relation.fromRole,
      toRole: relation.toRole,
      kind: relation.kind,
      cardinality: relation.cardinality,
      optional: relation.optional,
      definition: relation.definition,
      bindings: relation.bindings.map(binding => ({ ...binding }))
    })),
    tableMappings: model.tableMappings.map(mapping => ({
      tableAssetId: mapping.tableAssetId,
      tableName: mapping.tableName,
      role: mapping.role,
      entityCodes: mapping.entityCodes,
      rowGrain: mapping.rowGrain,
      ignoredReason: mapping.ignoredReason,
      ignoredNote: mapping.ignoredNote,
      boundColumns: mapping.columnBindings.length,
      ignoredColumns: mapping.ignoredColumns
    })),
    openQuestions: model.openQuestions,
    stats: model.meta.stats
  }
}

export function emptyRunState(runId: string, modelKey: string, ddlDigest: string): RunState {
  const now = new Date().toISOString()
  return {
    runId,
    modelKey,
    ddlDigest,
    status: 'facts_ready',
    blueprintRevision: 1,
    createdAt: now,
    updatedAt: now,
    attempts: {},
    errors: [],
    lastError: null,
    tasks: {}
  }
}

export function makeEmptyPatch(runId: string, blueprintRevision: number): ReconciliationPatch {
  return { runId, blueprintRevision, patchVersion: 1, operations: [] }
}

export type { UnitOutput }
