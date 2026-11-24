/**
 * 本体实体 DTO 的本地前置检查（只覆盖设计文档里“工具必须自己判”的部分）。
 *
 * 注意：这里不是 SHACL，也不替代 `/graph/validate`。SHACL 是建议性校验；
 * 本文件只拦“提交前就能确定写错”的契约问题：状态、关系名、列清单、维度目标、公式占位符。
 */
import type { EntityCommit } from "./ontology"

export const ENTITY_TYPES = new Set([
  "BusinessGoal",
  "AnalyticScene",
  "Metric",
  "ExternalIndicator",
  "Dimension",
  "SourceEntity",
  "SourceField",
  "SubjectDomain",
  "TimeRequirement",
  "QualityRule",
  "AcceptanceItem",
  "DeliveryObject",
  "OpenQuestion",
  "EvidenceArtifact",
  "ReviewFinding",
  "ArchiveArtifact",
])

export const RELATION_NAMES = new Set([
  "supports",
  "serves",
  "fromField",
  "derivedFrom",
  "basedOnExternal",
  "inDomain",
  "contains",
  "shares",
  "hasField",
  "referencesDimension",
  "hasTimeRequirement",
  "hasDimension",
  "usesDimension",
  "affects",
  "affectsAttribute",
  "covers",
  "on",
  "resolvesTo",
  "timeField",
  "materializes",
])

export type ContractIssue = {
  entityId: string
  path: string
  code: string
  message: string
}

export type ContractCheck = {
  issues: ContractIssue[]
  warnings: string[]
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

function issue(entityId: string, path: string, message: string): ContractIssue {
  return { entityId, path, code: "E_INVALID_REQUEST", message }
}

export type ContractCheckOptions = {
  /** 用户确认的共享维表清单（设计文档 §3.2 `sharedDimensionTables`）；shares 只能来自这里。 */
  confirmedSharedTables?: string[]
}

export function checkEntityContracts(
  entities: EntityCommit[],
  options: ContractCheckOptions = {},
): ContractCheck {
  const issues: ContractIssue[] = []
  const warnings: string[] = []
  const byId = new Map(entities.map((entity) => [entity.entityId, entity]))
  const confirmedShared = new Set(options.confirmedSharedTables ?? [])

  for (const entity of entities) {
    if (!entity.entityId) issues.push(issue("<unknown>", "entityId", "entityId 不能为空"))
    if (!ENTITY_TYPES.has(entity.entityType)) {
      issues.push(issue(entity.entityId, "entityType", `未登记实体类型：${entity.entityType}`))
    }
    if (entity.status !== "confirmed") {
      issues.push(issue(entity.entityId, "status", "commit 只接受 status=confirmed"))
    }

    const relations = asObject(entity.relations) ?? {}
    for (const name of Object.keys(relations)) {
      if (!RELATION_NAMES.has(name)) {
        issues.push(issue(entity.entityId, `relations.${name}`, `未登记关系：${name}`))
      }
    }

    const payload = asObject(entity.payload) ?? {}
    switch (entity.entityType) {
      case "SourceEntity": {
        const inventory = payload.columnInventory
        if (inventory !== "complete" && inventory !== "partial" && inventory !== "unknown") {
          issues.push(
            issue(entity.entityId, "payload.columnInventory", "columnInventory 必须是 complete/partial/unknown"),
          )
        }
        if (inventory === "complete") {
          const count = payload.columnCount
          const fields = asArray(relations.hasField) ?? []
          if (typeof count !== "number") {
            issues.push(issue(entity.entityId, "payload.columnCount", "columnInventory=complete 时必须给 columnCount"))
          } else if (count !== fields.length) {
            issues.push(
              issue(
                entity.entityId,
                "relations.hasField",
                `columnInventory=complete 时 columnCount(${count}) 必须等于 hasField 数(${fields.length})`,
              ),
            )
          }
        }
        break
      }
      case "Metric": {
        if (!relations.inDomain) {
          issues.push(issue(entity.entityId, "relations.inDomain", "Metric 必须有 inDomain"))
        }
        const derived = asArray(relations.derivedFrom) ?? []
        const formula = typeof payload.formula === "string" ? payload.formula : ""
        if (derived.length > 0) {
          if (!formula) {
            issues.push(issue(entity.entityId, "payload.formula", "派生指标必须有 formula"))
          } else {
            const placeholders = formula.match(/\{ref\d+\}/g) ?? []
            const unique = new Set(placeholders)
            if (unique.size !== placeholders.length) {
              issues.push(issue(entity.entityId, "payload.formula", "formula 的占位符不能重复"))
            }
            if (placeholders.length !== derived.length) {
              issues.push(
                issue(
                  entity.entityId,
                  "payload.formula",
                  `formula 占位符数(${placeholders.length}) 必须等于 derivedFrom 数(${derived.length})`,
                ),
              )
            }
          }
        } else if (formula) {
          issues.push(issue(entity.entityId, "payload.formula", "非派生指标不应写 formula"))
        }
        break
      }
      case "AnalyticScene": {
        const dims = asArray(relations.usesDimension) ?? []
        if (dims.length === 0) {
          issues.push(issue(entity.entityId, "relations.usesDimension", "AnalyticScene 至少要有 1 个 usesDimension"))
        }
        for (const target of dims) {
          if (typeof target !== "string" || !target.startsWith("dim:")) {
            issues.push(
              issue(entity.entityId, "relations.usesDimension", `usesDimension 目标必须是 dim: 前缀：${String(target)}`),
            )
          }
        }
        break
      }
      case "Dimension":
      case "QualityRule": {
        if (!relations.inDomain) {
          issues.push(issue(entity.entityId, "relations.inDomain", `${entity.entityType} 必须有 inDomain`))
        }
        break
      }
      case "SubjectDomain": {
        const shares = asArray(relations.shares) ?? []
        for (const target of shares) {
          if (typeof target !== "string") {
            issues.push(issue(entity.entityId, "relations.shares", "shares 目标必须是实体 id"))
            continue
          }
          if (!confirmedShared.has(target)) {
            issues.push(
              issue(
                entity.entityId,
                "relations.shares",
                `shares 只允许用户确认的共享维表（${target} 不在 confirmedSharedTables 里）；模型不得自行写 shares`,
              ),
            )
            continue
          }
          const shared = byId.get(target)
          if (!shared) {
            warnings.push(`${entity.entityId} 的 shares 目标 ${target} 不在本次批次里，无法核实 tableKind=dim`)
          } else if (shared.entityType !== "SourceEntity" || asObject(shared.payload)?.tableKind !== "dim") {
            issues.push(
              issue(entity.entityId, "relations.shares", `shares 目标 ${target} 不是 tableKind=dim 的 SourceEntity`),
            )
          }
        }
        break
      }
      default:
        break
    }
  }

  return { issues, warnings }
}

export function renderContractIssues(check: ContractCheck): {
  ok: boolean
  issues: ContractIssue[]
  warnings: string[]
  requirements: string[]
} {
  return {
    ok: check.issues.length === 0,
    issues: check.issues,
    warnings: check.warnings,
    requirements: check.issues.map((item) => `${item.entityId} ${item.path}: ${item.message}`),
  }
}
