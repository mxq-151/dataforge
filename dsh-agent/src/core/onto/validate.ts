/**
 * ModelSpec 自检：只做确定性检查，不替代后端校验。
 *
 * 目的是在 Agent 输出返回给前端前，先把「编造资产 id / 关系断头 / 语义重复」
 * 这类问题挡下来，避免脏数据进入画布。检查项与后端 V1/V2/V9 的口径对齐。
 */
import {
  ATTRIBUTE_ROLES,
  CARDINALITIES,
  DERIVATION_KINDS,
  ENTITY_KINDS,
  ENTITY_NATURES,
  isNonPhysicalConcept,
  relationDerivation,
  type DdlContext,
  type DerivationKind,
  type EntityKind,
  type EntityNature,
  type AttributeRole,
  type Cardinality,
  type ModelSpec,
  type ModelSpecEntity,
} from "./model-spec"
import { primaryKeyColumns } from "./ddl-evidence"
import { normalizeValueDomain } from "./model-spec"
import {
  type SemanticSignalRules,
} from "./semantic-signals"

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
  derivation?: string
  inverseOf?: string
  evidence: Array<{ tableAssetId: string; fromColumns: string[]; toColumns: string[] }>
}): string => {
  if (relation.evidence.length === 0) {
    return `${relation.fromEntity}->${relation.toEntity}#${relation.derivation ?? "business_inference"}:${relation.inverseOf ? `inverse:${relation.inverseOf}` : relation.relationCode}`
  }
  const evidence = relation.evidence
    .map((item) => `${item.tableAssetId}:${item.fromColumns.join(",")}->${item.toColumns.join(",")}`)
    .sort()
    .join("|")
  return `${relation.fromEntity}->${relation.toEntity}#fk:${evidence}`
}

// ---------------------------------------------------------------------------
// 覆盖诊断：提示「有列证据但没产出对应概念/关系」的推导点。
// 只给 warning，不阻断提交；Agent 在输出前应逐条对照 DDL 处理。
// ---------------------------------------------------------------------------

/** 推导标记只用于说明口径，不能写进外键证据。 */
const DERIVATION_MARKER = /^(IDENTITY|AGG|TIME_SPLIT|VALUE_ENUM|ENUM|GEO|GEO_ROLLUP|ROLE|BUSINESS_INFERENCE)\s*:/i
const allowedSet = <T extends string>(values: string[] | undefined, fallback: readonly T[]): Set<string> =>
  new Set(values && values.length > 0 ? values : fallback)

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

export interface ModelCheckVocabulary {
  entityKinds?: string[]
  entityNatures?: string[]
  derivations?: string[]
  attributeRoles?: string[]
  cardinalities?: string[]
}

export interface ModelCheckOptions {
  /** 只对这些表做覆盖诊断（通常是本批表）；缺省时检查上下文全部表。 */
  tableAssetIds?: string[]
  /** 本次从服务端 schema release 读取的受控词表；缺省使用本地 schema 兜底。 */
  vocabulary?: ModelCheckVocabulary
  /** 覆盖诊断使用的语义词表；缺省使用通用结构词根。 */
  semanticSignalRules?: SemanticSignalRules
}

export function checkModelSpec(context: DdlContext, model: ModelSpec, options: ModelCheckOptions = {}): ModelCheckResult {
  const issues: ModelIssue[] = []
  const entityKinds = allowedSet<EntityKind>(options.vocabulary?.entityKinds, ENTITY_KINDS)
  const entityNatures = allowedSet<EntityNature>(options.vocabulary?.entityNatures, ENTITY_NATURES)
  const derivations = allowedSet<DerivationKind>(options.vocabulary?.derivations, DERIVATION_KINDS)
  const attributeRoles = allowedSet<AttributeRole>(options.vocabulary?.attributeRoles, ATTRIBUTE_ROLES)
  const cardinalities = allowedSet<Cardinality>(options.vocabulary?.cardinalities, CARDINALITIES)
  const add = (issue: ModelIssue): void => {
    issues.push(issue)
  }

  const tableIndex = new Map<string, {
    tableName: string
    fieldIds: Set<string>
    columnNames: Set<string>
    primaryKeys: string[]
    foreignKeys: Array<{ name?: string; columns: string[]; refColumns: string[] }>
  }>()
  const remember = (table: DdlContext["tables"][number]): void => {
    tableIndex.set(table.tableAssetId, {
      tableName: table.tableName,
      fieldIds: new Set((table.columns ?? []).map(column => column.fieldAssetId)),
      columnNames: new Set((table.columns ?? []).map(column => column.name.trim().toLowerCase()).filter(Boolean)),
      primaryKeys: primaryKeyColumns(table),
      foreignKeys: (table.constraints ?? [])
        .filter(constraint => Boolean(constraint.refTable))
        .map(constraint => ({
          ...(constraint.name ? { name: constraint.name } : {}),
          columns: (constraint.columns ?? []).map(column => column.trim()),
          refColumns: (constraint.refColumns ?? []).map(column => column.trim()),
        })),
    })
  }
  for (const table of context.tables ?? []) remember(table)
  for (const table of context.referencedTables ?? []) {
    remember({
      tableAssetId: table.tableAssetId,
      tableName: table.tableName,
      columns: [],
      constraints: [],
    })
  }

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
    if (entity.entityKind !== undefined && !entityKinds.has(entity.entityKind)) {
      add({
        code: "E_ENTITY_KIND_INVALID",
        severity: "error",
        path,
        message: `实体「${entity.name}」的 entityKind 不在服务端词表内：${entity.entityKind}；允许值：${[...entityKinds].join(", ")}`,
        entityCode: entity.entityCode,
      })
    }
    if (entity.entityNature !== undefined && !entityNatures.has(entity.entityNature)) {
      add({
        code: "E_ENTITY_NATURE_INVALID",
        severity: "error",
        path,
        message: `实体「${entity.name}」的 entityNature 不在服务端词表内：${entity.entityNature}；允许值：${[...entityNatures].join(", ")}`,
        entityCode: entity.entityCode,
      })
    }
    if (entity.derivationKind !== undefined && !derivations.has(entity.derivationKind)) {
      add({
        code: "E_ENTITY_DERIVATION_INVALID",
        severity: "error",
        path,
        message: `实体「${entity.name}」的 derivationKind 不在服务端词表内：${entity.derivationKind}；允许值：${[...derivations].join(", ")}`,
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
      if (attribute.role !== undefined && !attributeRoles.has(attribute.role)) {
        add({
          code: "E_ATTRIBUTE_ROLE_INVALID",
          severity: "error",
          path: attributePath,
          message: `属性 ${attribute.attributeCode} 的 role 不在服务端词表内：${attribute.role}；允许值：${[...attributeRoles].join(", ")}`,
          entityCode: entity.entityCode,
        })
      }
      if (attribute.valueDomain !== undefined) {
        const normalized = normalizeValueDomain(attribute.valueDomain)
        if (!normalized) {
          add({
            code: "E_VALUE_DOMAIN_EMPTY",
            severity: "error",
            path: `${attributePath}/valueDomain`,
            message: `属性 ${attribute.attributeCode} 的 valueDomain 为空或缺少有效边界/枚举值`,
            entityCode: entity.entityCode,
          })
        }
        const allowed = normalized?.allowedValues ?? []
        const allowedCodes = new Set<string>()
        for (const value of allowed) {
          if (allowedCodes.has(value.code)) {
            add({
              code: "E_VALUE_DOMAIN_DUPLICATE",
              severity: "error",
              path: `${attributePath}/valueDomain/allowedValues`,
              message: `属性 ${attribute.attributeCode} 的允许值重复：${value.code}`,
              entityCode: entity.entityCode,
            })
          }
          allowedCodes.add(value.code)
        }
      }
      if (!attribute.sourceFieldId) {
        // 派生概念常含计算属性（时长、比率、标记等），没有单一源字段是正常的；
        // 只有物理实体的属性缺少字段锚点时才提示。
        if (!derived) {
          add({
            code: "W_ATTRIBUTE_NO_FIELD",
            severity: "warning",
            path: attributePath,
            message: `属性「${attribute.name}」未绑定源字段`,
            entityCode: entity.entityCode,
          })
        }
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

    const declaredKeys = new Set<string>()
    for (const tableAssetId of entity.representedBy) {
      const table = tableIndex.get(tableAssetId)
      if (!table) continue
      for (const key of table.primaryKeys) declaredKeys.add(key.toLowerCase())
    }
    if (declaredKeys.size > 0 && !derived) {
      const actualKeys = entity.naturalKey.map(key => key.toLowerCase())
      const expected = [...declaredKeys].sort()
      const actual = [...new Set(actualKeys)].sort()
      if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        add({
          code: "E_NATURAL_KEY_MISMATCH",
          severity: "error",
          path: `${path}/naturalKey`,
          message: `实体「${entity.name}」的 naturalKey 必须与主键约束一致：期望 ${expected.join(", ")}，实际 ${actual.join(", ") || "空"}`,
          entityCode: entity.entityCode,
        })
      }
      for (const attribute of entity.attributes) {
        const isKey = declaredKeys.has(attribute.attributeCode.toLowerCase())
        if (isKey && attribute.role !== "natural_key") {
          add({
            code: "E_PRIMARY_KEY_ROLE",
            severity: "error",
            path: `${path}/attributes`,
            message: `主键属性 ${attribute.attributeCode} 的 role 必须为 natural_key`,
            entityCode: entity.entityCode,
          })
        }
      }
    }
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
        code: "E_RELATION_NO_EVIDENCE",
        severity: "error",
        path,
        message: `声明外键关系 ${relation.relationCode} 没有外键证据；反向关系也必须复用源约束证据`,
      })
    }
    if (!cardinalities.has(relation.cardinality)) {
      add({
        code: "E_RELATION_CARDINALITY_INVALID",
        severity: "error",
        path,
        message: `关系 ${relation.relationCode} 的 cardinality 不在服务端词表内：${relation.cardinality}；允许值：${[...cardinalities].join(", ")}`,
      })
    }
    if (relation.derivation !== undefined && !derivations.has(relation.derivation)) {
      add({
        code: "E_RELATION_DERIVATION_INVALID",
        severity: "error",
        path,
        message: `关系 ${relation.relationCode} 的 derivation 不在服务端词表内：${relation.derivation}；允许值：${[...derivations].join(", ")}`,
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
      if (relation.derivation === "declared_fk") {
        const from = evidence.fromColumns.map(column => column.trim().toLowerCase())
        const to = evidence.toColumns.map(column => column.trim().toLowerCase())
        const constraintName = evidence.constraintName?.trim()
        const matched = table.foreignKeys.some(fk => {
          if (constraintName && fk.name && constraintName !== fk.name) return false
          return fk.columns.map(column => column.toLowerCase()).join(",") === from.join(",")
            && fk.refColumns.map(column => column.toLowerCase()).join(",") === to.join(",")
        })
        if (!matched) {
          add({
            code: "E_FK_CONSTRAINT_MISMATCH",
            severity: "error",
            path,
            message: `关系 ${relation.relationCode} 的外键证据与元数据约束不匹配：${constraintName || from.join(",")}`,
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

  // 不再把“缺少枚举/地理/时间/身份/派生关系/反向边”当成覆盖缺口。
  // 这些概念只有在独立业务价值和证据同时存在时才应创建；没有关系的孤立表也可通过。

  const errors = issues.filter((issue) => issue.severity === "error").length
  return { ok: errors === 0, issues, summary: { errors, warnings: issues.length - errors } }
}
