/**
 * 建模结果的结构化质量审计。
 *
 * 与 checkModelSpec 不同，本模块面向“完整阶段产物”的回归审计：
 * - 每张选中表恰好一个物理实体；
 * - 每个物理列恰好一个绑定该字段的属性；
 * - 有主键证据时 naturalKey/角色正确；
 * - 明确枚举注释进入属性值域；
 * - 每条 declared_fk（含反向）都有可匹配约束的证据；
 * - 不存在同语义重复关系。
 *
 * 不评价中文名是否优美，也不强制派生概念数量；业务可读性需结合报告人工评审。
 */
import { primaryKeyColumns, refTableName } from "./ddl-evidence"
import { enumIndividualsFromComment } from "./semantic-signals"
import type { DdlContext, ModelSpec, ModelSpecRelation } from "./model-spec"

export interface OntoQualityIssue {
  code: string
  severity: "error" | "warning"
  message: string
  entityCode?: string
  relationCode?: string
}

export interface OntoQualityReport {
  ok: boolean
  score: {
    tables: number
    physicalEntities: number
    columns: number
    boundAttributes: number
    declaredForeignKeys: number
    relations: number
  }
  issues: OntoQualityIssue[]
  entities: Array<{
    entityCode: string
    name: string
    kind?: string
    nature?: string
    tables: string[]
    naturalKey: string[]
    attributes: number
    valueDomains: number
  }>
}

const lower = (value: string): string => value.trim().toLowerCase()

function relationEvidenceKey(relation: ModelSpecRelation): string {
  return relation.evidence
    .map(item => `${item.tableAssetId}:${item.fromColumns.map(lower).join(",")}->${item.toColumns.map(lower).join(",")}`)
    .sort()
    .join("|")
}

export function auditOntoModel(context: DdlContext, model: ModelSpec): OntoQualityReport {
  const issues: OntoQualityIssue[] = []
  const tables = new Map((context.tables ?? []).map(table => [table.tableAssetId, table]))
  const owners = new Map<string, string[]>()
  for (const entity of model.entities) {
    for (const tableId of entity.representedBy) {
      const list = owners.get(tableId) ?? []
      list.push(entity.entityCode)
      owners.set(tableId, list)
    }
  }

  let columns = 0
  let boundAttributes = 0
  const entities: OntoQualityReport["entities"] = []
  for (const table of context.tables ?? []) {
    const tableOwners = owners.get(table.tableAssetId) ?? []
    if (tableOwners.length === 0) {
      issues.push({ code: "Q_TABLE_MISSING", severity: "error", message: `表 ${table.tableName} 没有物理实体` })
    } else if (tableOwners.length > 1) {
      issues.push({
        code: "Q_TABLE_DUPLICATED",
        severity: "error",
        message: `表 ${table.tableName} 被多个物理实体承载：${tableOwners.join(", ")}`,
      })
    }
    const owner = model.entities.find(entity => entity.entityCode === tableOwners[0])
    if (!owner) continue
    const keys = primaryKeyColumns(table).map(lower)
    if (keys.length > 0) {
      const actual = owner.naturalKey.map(lower).sort()
      const expected = [...keys].sort()
      if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        issues.push({
          code: "Q_NATURAL_KEY",
          severity: "error",
          entityCode: owner.entityCode,
          message: `${owner.entityCode} naturalKey 应为 ${expected.join(",")}，实际 ${actual.join(",") || "空"}`,
        })
      }
    }
    const fields = new Map((table.columns ?? []).map(column => [column.fieldAssetId, column]))
    for (const column of table.columns ?? []) {
      columns += 1
      const matches = owner.attributes.filter(attribute => attribute.sourceFieldId === column.fieldAssetId)
      if (matches.length === 0) {
        issues.push({
          code: "Q_COLUMN_MISSING",
          severity: "error",
          entityCode: owner.entityCode,
          message: `${owner.entityCode}.${column.name} 缺少绑定属性`,
        })
      } else {
        boundAttributes += 1
        if (matches.length > 1) {
          issues.push({
            code: "Q_COLUMN_DUPLICATED",
            severity: "error",
            entityCode: owner.entityCode,
            message: `${owner.entityCode}.${column.name} 有 ${matches.length} 个重复属性`,
          })
        }
        const attribute = matches[0]!
        if (keys.includes(lower(column.name)) && attribute.role !== "natural_key") {
          issues.push({
            code: "Q_PRIMARY_KEY_ROLE",
            severity: "error",
            entityCode: owner.entityCode,
            message: `${owner.entityCode}.${column.name} 应为 natural_key`,
          })
        }
        const enumValues = enumIndividualsFromComment(column.comment)
        if (enumValues.length >= 2) {
          const codes = attribute.valueDomain?.allowedValues?.map(value => lower(value.code)) ?? []
          if (enumValues.some(value => !codes.includes(lower(value.code)))) {
            issues.push({
              code: "Q_ENUM_VALUE_DOMAIN",
              severity: "warning",
              entityCode: owner.entityCode,
              message: `${owner.entityCode}.${column.name} 注释中的明确枚举值未完整进入 valueDomain`,
            })
          }
        }
      }
    }
    // 指向其他表的字段 id 不能伪装成本表属性。
    for (const attribute of owner.attributes) {
      if (attribute.sourceFieldId && !fields.has(attribute.sourceFieldId)
        && attribute.sourceFieldId.startsWith("table:")) {
        issues.push({
          code: "Q_FIELD_FOREIGN",
          severity: "error",
          entityCode: owner.entityCode,
          message: `${owner.entityCode}.${attribute.attributeCode} 绑定了不属于承载表的字段`,
        })
      }
    }
  }

  const tableByName = new Map((context.tables ?? []).map(table => [refTableName(table.tableName), table]))
  const expectedFkSignatures = new Set<string>()
  for (const table of context.tables ?? []) {
    for (const constraint of table.constraints ?? []) {
      if (!constraint.refTable) continue
      const refName = refTableName(constraint.refTable)
      if (!tableByName.has(refName)) continue
      expectedFkSignatures.add(`${table.tableAssetId}:${(constraint.columns ?? []).map(lower).join(",")}->${(constraint.refColumns ?? []).map(lower).join(",")}`)
    }
  }

  const relationKeys = new Set<string>()
  for (const relation of model.relations) {
    if (!model.entities.some(entity => entity.entityCode === relation.fromEntity)
      || !model.entities.some(entity => entity.entityCode === relation.toEntity)) {
      issues.push({
        code: "Q_RELATION_ENDPOINT",
        severity: "error",
        relationCode: relation.relationCode,
        message: `${relation.relationCode} 端点不存在`,
      })
    }
    if (relation.derivation === "declared_fk") {
      if (relation.evidence.length === 0) {
        issues.push({
          code: "Q_FK_NO_EVIDENCE",
          severity: "error",
          relationCode: relation.relationCode,
          message: `${relation.relationCode} 是 declared_fk 但没有证据`,
        })
      }
      for (const evidence of relation.evidence) {
        const signature = `${evidence.tableAssetId}:${evidence.fromColumns.map(lower).join(",")}->${evidence.toColumns.map(lower).join(",")}`
        if (!expectedFkSignatures.has(signature)) {
          issues.push({
            code: "Q_FK_EVIDENCE_MISMATCH",
            severity: "error",
            relationCode: relation.relationCode,
            message: `${relation.relationCode} 的证据不匹配任何上下文外键：${signature}`,
          })
        }
      }
    }
    const key = `${relation.fromEntity}->${relation.toEntity}:${relation.derivation ?? "inferred"}:${relationEvidenceKey(relation)}`
    if (relationKeys.has(key)) {
      issues.push({
        code: "Q_RELATION_DUPLICATE",
        severity: "error",
        relationCode: relation.relationCode,
        message: `${relation.relationCode} 与已有关系重复`,
      })
    }
    relationKeys.add(key)
  }

  for (const entity of model.entities) {
    entities.push({
      entityCode: entity.entityCode,
      name: entity.name,
      ...(entity.entityKind ? { kind: entity.entityKind } : {}),
      ...(entity.entityNature ? { nature: entity.entityNature } : {}),
      tables: [...entity.representedBy],
      naturalKey: [...entity.naturalKey],
      attributes: entity.attributes.length,
      valueDomains: entity.attributes.filter(attribute => (attribute.valueDomain?.allowedValues?.length ?? 0) > 0).length,
    })
  }

  const errors = issues.filter(issue => issue.severity === "error").length
  return {
    ok: errors === 0,
    score: {
      tables: context.tables?.length ?? 0,
      physicalEntities: model.entities.filter(entity => entity.representedBy.length > 0).length,
      columns,
      boundAttributes,
      declaredForeignKeys: expectedFkSignatures.size,
      relations: model.relations.length,
    },
    issues,
    entities,
  }
}
