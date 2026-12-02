/**
 * ModelSpec 自检：只做确定性检查，不替代后端校验。
 *
 * 目的是在 Agent 输出返回给前端前，先把「编造资产 id / 关系断头 / 语义重复」
 * 这类问题挡下来，避免脏数据进入画布。检查项与后端 V1/V2/V9 的口径对齐。
 */
import {
  ENTITY_NATURES,
  DERIVATION_KINDS,
  isNonPhysicalConcept,
  relationDerivation,
  type DdlContext,
  type DerivationKind,
  type ModelSpec,
  type ModelSpecEntity,
} from "./model-spec"

export type IssueSeverity = "error" | "warning"

export interface ModelIssue {
  code: string
  severity: IssueSeverity
  path: string
  message: string
  entityCode?: string
}

export interface ModelCheckResult {
  ok: boolean
  issues: ModelIssue[]
  summary: { errors: number; warnings: number }
}

const relationSemanticKey = (relation: {
  relationCode: string
  fromEntity: string
  toEntity: string
  evidence: Array<{ tableAssetId: string; fromColumns: string[]; toColumns: string[] }>
}): string => {
  const evidence = relation.evidence
    .map((item) => `${item.tableAssetId}:${item.fromColumns.join(",")}->${item.toColumns.join(",")}`)
    .sort()
    .join("|")
  return `${relation.fromEntity}->${relation.toEntity}#${evidence || `code:${relation.relationCode}`}`
}

// ---------------------------------------------------------------------------
// 覆盖诊断：提示「有列证据但没产出对应概念/关系」的推导点。
// 只给 warning，不阻断提交；Agent 在输出前应逐条对照 DDL 处理。
// ---------------------------------------------------------------------------

const ENUM_COLUMN = /(^|_)(status|state|type|kind|method|channel|category|level|grade|gender|flag|mode)($|_)/i
const ENUM_COMMENT = /(状态|类型|方式|类别|等级|渠道|标志|枚举)/
const GEO_COLUMN = /(^|_)(zip|zipcode|zip_code|postal|postal_code|postcode|cep|city|state|province|country|region|district)($|_)/i
const GEO_COMMENT = /(邮编|城市|联邦州|州|省|国家|地区|区域)/
const IDENTITY_COLUMN = /(unique_id|_uk)$/i
const TEMPORAL_COLUMN = /(_at|_date|_time|timestamp|datetime)$/i
const ROLE_NAME = /(customer|seller|buyer|merchant|supplier|vendor|user|agent|participant|顾客|客户|卖家|买家|商家|用户|参与者)/i
/** 推导标记只用于说明口径，不能写进外键证据。 */
const DERIVATION_MARKER = /^(IDENTITY|AGG|TIME_SPLIT|VALUE_ENUM|ENUM|GEO|GEO_ROLLUP|ROLE|BUSINESS_INFERENCE)\s*:/i

/** 派生概念的属性是否由 derivationSources 正向支撑。 */
function sourceCoversField(entity: ModelSpecEntity, fieldId: string): boolean {
  for (const source of entity.derivationSources ?? []) {
    if ((source.fieldIds ?? []).includes(fieldId)) return true
    if (!source.tableAssetId || !fieldId.startsWith(`${source.tableAssetId}/`)) continue
    const column = fieldId.slice(fieldId.lastIndexOf("/") + 1)
    const columns = source.columns ?? []
    if (columns.length === 0 || columns.includes(column)) return true
  }
  return false
}

interface CoverageFact {
  tableIds: Set<string>
  fieldIds: Set<string>
  columns: Set<string>
}

/** 按推导方式汇总「已覆盖」的表/字段/列名，供覆盖诊断比对。 */
function derivationFacts(entity: ModelSpecEntity): Map<DerivationKind, CoverageFact> {
  const facts = new Map<DerivationKind, CoverageFact>()
  const kind =
    entity.derivationKind ??
    (entity.entityNature === "enumerated" || (entity.enumIndividuals?.length ?? 0) > 0 ? "value_enum" : undefined)
  if (!kind) return facts
  const fact: CoverageFact = { tableIds: new Set(), fieldIds: new Set(), columns: new Set() }
  for (const source of entity.derivationSources ?? []) {
    if (source.tableAssetId) fact.tableIds.add(source.tableAssetId)
    for (const fieldId of source.fieldIds ?? []) fact.fieldIds.add(fieldId)
    for (const column of source.columns ?? []) fact.columns.add(column.trim().toLowerCase())
  }
  for (const attribute of entity.attributes) {
    if (attribute.sourceFieldId) fact.fieldIds.add(attribute.sourceFieldId)
    fact.columns.add(attribute.attributeCode.trim().toLowerCase())
  }
  facts.set(kind, fact)
  return facts
}

export interface ModelCheckOptions {
  /** 只对这些表做覆盖诊断（通常是本批表）；缺省时检查上下文全部表。 */
  tableAssetIds?: string[]
}

export function checkModelSpec(context: DdlContext, model: ModelSpec, options: ModelCheckOptions = {}): ModelCheckResult {
  const issues: ModelIssue[] = []
  const add = (issue: ModelIssue): void => {
    issues.push(issue)
  }

  const tableIndex = new Map<string, { tableName: string; fieldIds: Set<string>; columnNames: Set<string> }>()
  const remember = (
    tableAssetId: string,
    tableName: string,
    columns: Array<{ name?: string; fieldAssetId: string }>,
  ): void => {
    tableIndex.set(tableAssetId, {
      tableName,
      fieldIds: new Set(columns.map((column) => column.fieldAssetId)),
      columnNames: new Set(columns.map((column) => (column.name ?? "").trim().toLowerCase()).filter(Boolean)),
    })
  }
  for (const table of context.tables ?? []) remember(table.tableAssetId, table.tableName, table.columns ?? [])
  for (const table of context.referencedTables ?? []) remember(table.tableAssetId, table.tableName, [])

  const knownDomains = new Set<string>((context.existingDomains ?? []).map((domain) => domain.domainCode))
  for (const table of context.tables ?? []) {
    for (const code of table.businessDomains ?? []) knownDomains.add(code)
  }
  for (const domain of model.domains ?? []) knownDomains.add(domain.domainCode)

  const entityCodes = new Set<string>()
  const tableOwners = new Map<string, string>()

  model.entities.forEach((entity, index) => {
    const path = `/entities/${index}`
    if (entityCodes.has(entity.entityCode)) {
      add({
        code: "E_ENTITY_CODE_DUPLICATE",
        severity: "error",
        path,
        message: `实体编码重复：${entity.entityCode}`,
        entityCode: entity.entityCode,
      })
    }
    entityCodes.add(entity.entityCode)

    const derived = isNonPhysicalConcept(entity)
    if (entity.representedBy.length === 0 && !derived) {
      add({
        code: "E_ENTITY_NO_REPRESENTED_BY",
        severity: "error",
        path,
        message: `实体「${entity.name}」没有承载表`,
        entityCode: entity.entityCode,
      })
    }
    if (entity.entityNature !== undefined && !(ENTITY_NATURES as readonly string[]).includes(entity.entityNature)) {
      add({
        code: "E_ENTITY_NATURE_INVALID",
        severity: "error",
        path,
        message: `实体「${entity.name}」的 entityNature 非法：${entity.entityNature}`,
        entityCode: entity.entityCode,
      })
    }
    if (entity.derivationKind !== undefined && !(DERIVATION_KINDS as readonly string[]).includes(entity.derivationKind)) {
      add({
        code: "E_ENTITY_DERIVATION_INVALID",
        severity: "error",
        path,
        message: `实体「${entity.name}」的 derivationKind 非法：${entity.derivationKind}`,
        entityCode: entity.entityCode,
      })
    }
    if (derived) {
      const hasBasis =
        (entity.derivationSources?.length ?? 0) > 0 ||
        (entity.derivationNote?.trim().length ?? 0) > 0 ||
        (entity.subClassOf?.length ?? 0) > 0 ||
        (entity.enumIndividuals?.length ?? 0) > 0 ||
        entity.abstract === true
      if (!hasBasis) {
        add({
          code: "E_DERIVED_ENTITY_NO_BASIS",
          severity: "error",
          path,
          message: `派生概念「${entity.name}」缺少推导来源、推导说明、父概念或枚举个体`,
          entityCode: entity.entityCode,
        })
      }
      if ((entity.entityNature === "enumerated" || (entity.enumIndividuals?.length ?? 0) > 0) && (entity.enumIndividuals?.length ?? 0) === 0) {
        add({
          code: "E_ENUM_NO_INDIVIDUALS",
          severity: "error",
          path,
          message: `枚举概念「${entity.name}」没有 enumIndividuals`,
          entityCode: entity.entityCode,
        })
      }
    }
    const enumCodes = new Set<string>()
    for (const [individualIndex, individual] of (entity.enumIndividuals ?? []).entries()) {
      if (enumCodes.has(individual.code)) {
        add({
          code: "E_ENUM_INDIVIDUAL_DUPLICATE",
          severity: "error",
          path: `${path}/enumIndividuals/${individualIndex}`,
          message: `枚举个体重复：${individual.code}`,
          entityCode: entity.entityCode,
        })
      }
      enumCodes.add(individual.code)
    }
    for (const tableAssetId of entity.representedBy) {
      if (!tableIndex.has(tableAssetId)) {
        add({
          code: "E_TABLE_UNKNOWN",
          severity: "error",
          path,
          message: `承载表不在上下文中：${tableAssetId}`,
          entityCode: entity.entityCode,
        })
        continue
      }
      // 承载表重复只约束物理实体；派生概念用 derivationSources 独立表达来源。
      if (derived) continue
      const previous = tableOwners.get(tableAssetId)
      if (previous) {
        add({
          code: "E_DUPLICATE_REPRESENTED_BY",
          severity: "error",
          path,
          message: `承载表 ${tableAssetId} 同时被实体 ${previous} 与 ${entity.entityCode} 使用`,
          entityCode: entity.entityCode,
        })
      } else {
        tableOwners.set(tableAssetId, entity.entityCode)
      }
    }

    if (entity.attributes.length === 0 && !derived) {
      add({
        code: "W_ENTITY_NO_ATTRIBUTE",
        severity: "warning",
        path,
        message: `实体「${entity.name}」没有属性（若为占位实体可忽略）`,
        entityCode: entity.entityCode,
      })
    }
    const attributeCodes = new Set<string>()
    entity.attributes.forEach((attribute, attributeIndex) => {
      const attributePath = `${path}/attributes/${attributeIndex}`
      if (attributeCodes.has(attribute.attributeCode)) {
        add({
          code: "E_ATTRIBUTE_CODE_DUPLICATE",
          severity: "error",
          path: attributePath,
          message: `实体 ${entity.entityCode} 内属性编码重复：${attribute.attributeCode}`,
          entityCode: entity.entityCode,
        })
      }
      attributeCodes.add(attribute.attributeCode)
      if (!attribute.sourceFieldId) {
        add({
          code: "W_ATTRIBUTE_NO_FIELD",
          severity: "warning",
          path: attributePath,
          message: `属性「${attribute.name}」未绑定源字段`,
          entityCode: entity.entityCode,
        })
        return
      }
      if (derived) {
        // 正向要求：派生概念的属性只能引用 derivationSources 中声明的字段，不能照搬基础实体列。
        if (!sourceCoversField(entity, attribute.sourceFieldId)) {
          add({
            code: "E_DERIVED_ATTRIBUTE_UNSOURCED",
            severity: "error",
            path: attributePath,
            message: `派生概念「${entity.name}」的属性 ${attribute.attributeCode} 不在 derivationSources 中`,
            entityCode: entity.entityCode,
          })
        }
        return
      }
      const owner = entity.representedBy.find((tableAssetId) => tableIndex.get(tableAssetId)?.fieldIds.has(attribute.sourceFieldId!))
      if (!owner) {
        add({
          code: "E_FIELD_UNKNOWN",
          severity: "error",
          path: attributePath,
          message: `属性「${attribute.name}」的 sourceFieldId 不属于承载表：${attribute.sourceFieldId}`,
          entityCode: entity.entityCode,
        })
      }
    })

    for (const key of entity.naturalKey) {
      if (!attributeCodes.has(key)) {
        add({
          code: "W_NATURAL_KEY_UNMAPPED",
          severity: "warning",
          path,
          message: `自然键 ${key} 没有对应属性`,
          entityCode: entity.entityCode,
        })
      }
    }
    for (const domainCode of entity.domainCodes) {
      if (!knownDomains.has(domainCode)) {
        add({
          code: "W_DOMAIN_UNKNOWN",
          severity: "warning",
          path,
          message: `业务域未在上下文或模型中声明：${domainCode}`,
          entityCode: entity.entityCode,
        })
      }
    }
  })

  // 子类/角色层级：父概念必须存在，且不能成环
  const parentOf = new Map<string, string[]>()
  for (const entity of model.entities) {
    const parents = entity.subClassOf ?? []
    if (parents.length > 0) {
      parentOf.set(entity.entityCode, parents)
    }
    parents.forEach((parent, parentIndex) => {
      if (parent === entity.entityCode || !entityCodes.has(parent)) {
        add({
          code: "E_SUBCLASS_INVALID",
          severity: "error",
          path: `/entities/${model.entities.indexOf(entity)}/subClassOf/${parentIndex}`,
          message: `父概念不存在或指向自身：${parent}`,
          entityCode: entity.entityCode,
        })
      }
    })
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const hasCycle = (code: string): boolean => {
    if (visiting.has(code)) return true
    if (visited.has(code)) return false
    visiting.add(code)
    for (const parent of parentOf.get(code) ?? []) {
      if (hasCycle(parent)) return true
    }
    visiting.delete(code)
    visited.add(code)
    return false
  }
  for (const code of parentOf.keys()) {
    if (hasCycle(code)) {
      add({
        code: "E_SUBCLASS_CYCLE",
        severity: "error",
        path: `/entities/${model.entities.findIndex((entity) => entity.entityCode === code)}/subClassOf`,
        message: `概念层级存在环：${code}`,
        entityCode: code,
      })
    }
  }

  const relationSemantics = new Set<string>()
  const relationCodes = new Set(model.relations.map((relation) => relation.relationCode))
  model.relations.forEach((relation, index) => {
    const path = `/relations/${index}`
    if (!entityCodes.has(relation.fromEntity)) {
      add({
        code: "E_RELATION_ENDPOINT_MISSING",
        severity: "error",
        path,
        message: `关系 ${relation.relationCode} 的起点实体不存在：${relation.fromEntity}`,
      })
    }
    if (!entityCodes.has(relation.toEntity)) {
      add({
        code: "E_RELATION_ENDPOINT_MISSING",
        severity: "error",
        path,
        message: `关系 ${relation.relationCode} 的终点实体不存在：${relation.toEntity}`,
      })
    }
    if (relationDerivation(relation) === "declared_fk" && relation.evidence.length === 0) {
      add({
        code: "W_RELATION_NO_EVIDENCE",
        severity: "warning",
        path,
        message: `声明外键关系 ${relation.relationCode} 没有外键证据`,
      })
    }
    if (relation.derivation !== undefined && !(DERIVATION_KINDS as readonly string[]).includes(relation.derivation)) {
      add({
        code: "E_RELATION_DERIVATION_INVALID",
        severity: "error",
        path,
        message: `关系 ${relation.relationCode} 的 derivation 非法：${relation.derivation}`,
      })
    }
    if (relation.inverseOf) {
      if (relation.inverseOf === relation.relationCode || !relationCodes.has(relation.inverseOf)) {
        add({
          code: "E_INVERSE_INVALID",
          severity: "error",
          path,
          message: `关系 ${relation.relationCode} 的反向关系不存在或指向自身：${relation.inverseOf}`,
        })
      }
    }
    for (const evidence of relation.evidence) {
      const markers = [evidence.constraintName, ...evidence.fromColumns, ...evidence.toColumns].filter(
        (value): value is string => Boolean(value) && DERIVATION_MARKER.test(value!.trim()),
      )
      if (markers.length > 0) {
        add({
          code: "W_EVIDENCE_MARKER",
          severity: "warning",
          path,
          message: `关系 ${relation.relationCode} 的外键证据写入了推导标记（${markers.join(", ")}），推导标记只能放在 derivation/derivationNote`,
        })
      }
      const table = tableIndex.get(evidence.tableAssetId)
      if (!table) {
        add({
          code: "E_EVIDENCE_TABLE_UNKNOWN",
          severity: "error",
          path,
          message: `关系 ${relation.relationCode} 的证据表不在上下文中：${evidence.tableAssetId}`,
        })
        continue
      }
      for (const column of evidence.fromColumns) {
        if (DERIVATION_MARKER.test(column.trim())) continue
        if (table.columnNames.size > 0 && !table.columnNames.has(column.trim().toLowerCase())) {
          add({
            code: "E_EVIDENCE_COLUMN_UNKNOWN",
            severity: "error",
            path,
            message: `证据列 ${column} 不在表 ${table.tableName} 中`,
          })
        }
      }
    }
    const semantic = relationSemanticKey(relation)
    if (relationSemantics.has(semantic)) {
      add({
        code: "E_DUPLICATE_RELATION",
        severity: "error",
        path,
        message: `关系 ${relation.relationCode} 与已有关系语义重复（同两端 + 同证据列对）`,
      })
    }
    relationSemantics.add(semantic)
  })

  // 覆盖诊断：有推导证据但结果只剩物理表/声明外键时给出 warning。
  const coverage = new Map<DerivationKind, CoverageFact[]>()
  for (const entity of model.entities) {
    for (const [kind, fact] of derivationFacts(entity)) {
      const list = coverage.get(kind) ?? []
      list.push(fact)
      coverage.set(kind, list)
    }
  }
  const factsOf = (kind: DerivationKind): CoverageFact[] => coverage.get(kind) ?? []
  const sameColumn = (left: string, right: string): boolean =>
    left === right || left.endsWith(`_${right}`) || right.endsWith(`_${left}`)
  const coveredField = (kind: DerivationKind, fieldId: string, columnName: string): boolean => {
    const column = columnName.trim().toLowerCase()
    return factsOf(kind).some(
      (fact) => fact.fieldIds.has(fieldId) || [...fact.columns].some((item) => sameColumn(item, column)),
    )
  }
  const coveredTable = (kind: DerivationKind, tableAssetId: string): boolean =>
    factsOf(kind).some((fact) => fact.tableIds.has(tableAssetId))
  const warnCoverage = (code: string, path: string, message: string): void => {
    issues.push({ code, severity: "warning", path, message })
  }

  const coverageTableIds = options.tableAssetIds ? new Set(options.tableAssetIds) : null

  for (const table of context.tables ?? []) {
    if (coverageTableIds && !coverageTableIds.has(table.tableAssetId)) continue
    const enumColumns: string[] = []
    const geoColumns: string[] = []
    const temporalColumns: string[] = []
    let hasIdentityKey = false
    for (const column of table.columns ?? []) {
      const name = (column.name ?? "").trim()
      if (!name) continue
      const comment = column.comment ?? ""
      const geoLike =
        (GEO_COLUMN.test(name) || GEO_COMMENT.test(comment)) && !/状态|status/i.test(comment)
      if (geoLike) {
        if (!coveredField("geo_rollup", column.fieldAssetId, name)) geoColumns.push(name)
        continue
      }
      if ((ENUM_COLUMN.test(name) || ENUM_COMMENT.test(comment)) && !coveredField("value_enum", column.fieldAssetId, name)) {
        enumColumns.push(name)
      }
      if (IDENTITY_COLUMN.test(name) && !coveredField("identity_merge", column.fieldAssetId, name)) {
        hasIdentityKey = true
      }
      if (!coveredTable("time_split", table.tableAssetId) &&
        (TEMPORAL_COLUMN.test(name) || /date|time|timestamp/i.test(column.type ?? ""))) {
        temporalColumns.push(name)
      }
    }
    if (enumColumns.length > 0) {
      warnCoverage("COVERAGE_ENUM_MISSING", "/entities",
        `表 ${table.tableName} 的 ${enumColumns.join(", ")} 像枚举列，但没有对应的 value_enum 概念与个体`)
    }
    if (geoColumns.length > 0) {
      warnCoverage("COVERAGE_GEO_MISSING", "/entities",
        `表 ${table.tableName} 的 ${geoColumns.join(", ")} 是地理列，但没有对应的 geo_rollup 概念与归属链`)
    }
    if (temporalColumns.length >= 2) {
      warnCoverage("COVERAGE_TIME_SPLIT_MISSING", "/entities",
        `表 ${table.tableName} 有多个时间列（${temporalColumns.slice(0, 4).join(", ")}），但没有 time_split 拆出的履约/过程概念`)
    }
    if (hasIdentityKey) {
      warnCoverage("COVERAGE_IDENTITY_MERGE_MISSING", "/entities",
        `表 ${table.tableName} 存在业务唯一键/代理键列，但没有 identity_merge 归并出的主体概念`)
    }
  }

  const roleNamed =
    model.entities.some((entity) => ROLE_NAME.test(`${entity.entityCode} ${entity.name}`)) ||
    (context.tables ?? []).some(
      (table) =>
        (!coverageTableIds || coverageTableIds.has(table.tableAssetId)) &&
        ROLE_NAME.test(`${table.tableName} ${table.tableComment ?? ""}`),
    )
  const hasRoleModel = model.entities.some(
    (entity) =>
      entity.entityNature === "role" ||
      entity.abstract === true ||
      (entity.subClassOf?.length ?? 0) > 0,
  )
  if (roleNamed && !hasRoleModel) {
    warnCoverage("COVERAGE_ROLE_MISSING", "/entities",
      "上下文存在顾客/卖家/用户等参与者，但没有抽象父类、角色概念或 subClassOf 层级")
  }

  const allDeclared = model.relations.length > 0 &&
    model.relations.every((relation) => relationDerivation(relation) === "declared_fk")
  if (allDeclared) {
    warnCoverage("COVERAGE_DERIVATION_MISSING", "/relations",
      "所有关系都是声明外键，缺少身份归并/聚合/时间拆分/取值分类/地理归属/业务推演关系")
  }

  const reciprocal = new Set<string>()
  for (const relation of model.relations) {
    if (!relation.inverseOf) continue
    const other = model.relations.find((candidate) => candidate.relationCode === relation.inverseOf)
    if (other && other.inverseOf === relation.relationCode) {
      reciprocal.add(relation.relationCode)
      reciprocal.add(other.relationCode)
    }
  }
  const unpaired = model.relations
    .filter((relation) => !reciprocal.has(relation.relationCode))
    .map((relation) => relation.relationCode)
  if (unpaired.length > 0) {
    warnCoverage("COVERAGE_INVERSE_MISSING", "/relations",
      `${unpaired.length} 条关系没有成对的反向属性：${unpaired.slice(0, 5).join(", ")}${unpaired.length > 5 ? " …" : ""}`)
  }

  const errors = issues.filter((issue) => issue.severity === "error").length
  return { ok: errors === 0, issues, summary: { errors, warnings: issues.length - errors } }
}
