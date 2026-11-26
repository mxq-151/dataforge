/**
 * S5 推断提案的纯函数层：把对话模型产出的需求侧实体清单整理成
 * 「每域一条 proposal approval」的 payload。
 *
 * 校验分两层：这里只做结构性预检（身份规则/关系词表/基数/目标存在性），
 * 语义校验（SHACL + R-*）在后端 apply 时执行——violations 会原样返回给编排器转述。
 */
import type { OntologyDataset } from "../../shared/lib/dataset"

export const PROPOSAL_ENTITY_TYPES = [
  "Metric",
  "BusinessGoal",
  "AnalyticScene",
  "Dimension",
  "QualityRule",
  "AcceptanceItem",
  "OpenQuestion",
] as const
export type ProposalEntityType = (typeof PROPOSAL_ENTITY_TYPES)[number]

/** 词表 v1.0：各类实体允许的关系与基数（domain 侧）。 */
export const RELATIONS_BY_TYPE: Record<string, Record<string, "single" | "multi">> = {
  Metric: { serves: "multi", fromField: "multi", derivedFrom: "multi", inDomain: "single", hasDimension: "multi", timeField: "single" },
  AnalyticScene: { supports: "single", usesDimension: "multi" },
  BusinessGoal: {},
  Dimension: { resolvesTo: "multi", referencesDimension: "multi", inDomain: "single" },
  QualityRule: { on: "multi", inDomain: "single" },
  AcceptanceItem: { covers: "multi" },
  OpenQuestion: { affects: "multi", affectsAttribute: "multi" },
}

export type ProposeEntityInput = {
  entityType: string
  entityId?: string
  domainCode: string
  name: string
  payload: Record<string, unknown>
  relations: Record<string, string | string[]>
}

export type ProposalSpec = {
  entityType: string
  entityId: string
  scope: "project"
  domainCode: string
  name: string
  payload: Record<string, unknown>
  relations: Record<string, string[]>
}

export type PreparedProposals = {
  /** subjectKey（domain:{db}/{code}）→ 组 */
  groups: Array<{ subjectKey: string; domainCode: string; specs: ProposalSpec[] }>
  errors: string[]
  warnings: string[]
}

function slug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
}

function buildEntityId(spec: ProposeEntityInput, db: string): string | { error: string } {
  if (spec.entityId && spec.entityId.trim()) return spec.entityId.trim()
  const codeRaw = typeof spec.payload.code === "string" ? spec.payload.code.trim() : ""
  const code = codeRaw || slug(spec.name)
  if (!code) {
    return {
      error: `${spec.entityType}「${spec.name}」无法生成实体身份：请在 payload.code 提供英文/数字编码（后端身份段只保留 [0-9A-Za-z._-]）`,
    }
  }
  const prefix =
    spec.entityType === "Metric"
      ? "metric"
      : spec.entityType === "BusinessGoal"
        ? "goal"
        : spec.entityType === "AnalyticScene"
          ? "scene"
          : null
  if (!prefix) {
    return { error: `${spec.entityType} 必须显式提供 entityId（该类型没有约定的身份规则）` }
  }
  return `${prefix}:${db}/${code}`
}

/**
 * 把实体清单整理成按域分组的 proposal specs。
 * @param entities 编排器（对话模型）推断、且已向用户展示确认的清单
 */
export function prepareProposals(dataset: OntologyDataset, entities: ProposeEntityInput[]): PreparedProposals {
  const errors: string[] = []
  const warnings: string[] = []
  const knownEntityIds = new Set(dataset.entities.map((item) => item.entityId))
  const domainsByCode = new Map(dataset.domains.map((item) => [item.code, item]))
  const taken = new Set<string>()
  const built: Array<{ spec: ProposalSpec; domainCode: string }> = []

  // 第一遍：先解析本批所有实体的身份，建立「本批可用目标集」。
  // 关系校验必须基于完整集合，否则后出现的目标会被误判为不存在（前向引用）。
  // 解析失败的实体记为 unresolved，关系校验时给出「目标身份无效」而非含糊的「目标不存在」。
  const resolved = new Map<number, string>()
  const unresolved = new Map<number, string>()
  for (const [index, entity] of entities.entries()) {
    if (!(PROPOSAL_ENTITY_TYPES as readonly string[]).includes(entity.entityType)) continue
    const domain = domainsByCode.get(entity.domainCode)
    if (!domain?.db) continue
    const rawId = entity.entityId?.trim() ? entity.entityId.trim() : buildEntityId(entity, domain.db)
    if (typeof rawId !== "string") {
      unresolved.set(index, rawId.error)
      continue
    }
    resolved.set(index, rawId)
    if (taken.has(rawId) || knownEntityIds.has(rawId)) {
      errors.push(`entityId 重复：${rawId}（本批或快照中已存在）`)
    }
    taken.add(rawId)
  }

  for (const [index, entity] of entities.entries()) {
    if (!(PROPOSAL_ENTITY_TYPES as readonly string[]).includes(entity.entityType)) {
      errors.push(`entityType「${entity.entityType}」不在需求侧词表内（${PROPOSAL_ENTITY_TYPES.join("/")}）`)
      continue
    }
    const domain = domainsByCode.get(entity.domainCode)
    if (!domain) {
      errors.push(`domainCode「${entity.domainCode}」不在快照 ${dataset.snapshotId} 的域清单中（${dataset.domains.map((d) => d.code).join("/")}）`)
      continue
    }
    if (!domain.db) {
      errors.push(`域 ${entity.domainCode} 缺少 db 元数据（SubjectDomain.payload.db 为空），无法生成实体身份`)
      continue
    }
    const id = resolved.get(index)
    if (!id) {
      errors.push(unresolved.get(index) ?? `实体「${entity.name}」身份无法解析`)
      continue
    }

    const allowed = RELATIONS_BY_TYPE[entity.entityType] ?? {}
    const allowedList = Object.keys(allowed)
    const relations: Record<string, string[]> = {}
    for (const [name, raw] of Object.entries(entity.relations ?? {})) {
      const arity = allowed[name]
      if (!arity) {
        // 域归属请用 domainCode 字段表达，不是关系；把这点显式写进错误，避免整批反复被拒。
        const hint = name === "inDomain" ? "；主题域归属请用实体的 domainCode 字段表达，不要作为 relations" : ""
        errors.push(
          `${id} 的关系「${name}」不在词表 ${entity.entityType} 的允许列表（${allowedList.join("/") || "该类实体无任何关系"}）${hint}`,
        )
        continue
      }
      const targets = (Array.isArray(raw) ? raw : [raw]).map((item) => String(item).trim()).filter(Boolean)
      if (targets.length === 0) {
        errors.push(`${id} 的关系「${name}」目标为空：请至少给一个实体 ID`)
        continue
      }
      if (arity === "single" && targets.length > 1) {
        errors.push(`${id} 的关系「${name}」是单值关系，传了 ${targets.length} 个目标`)
        continue
      }
      for (const target of targets) {
        if (!knownEntityIds.has(target) && !taken.has(target)) {
          const candidates = [...taken].filter((item) => !knownEntityIds.has(item)).slice(0, 3)
          const hint = candidates.length ? `；本批可用的目标如 ${candidates.join("、")}` : ""
          errors.push(`${id} 的关系「${name}」目标不存在：${target}（须为快照实体或本批实体${hint}）`)
        }
      }
      relations[name] = targets
    }

    if (entity.entityType === "Metric") {
      for (const field of ["code", "caliber", "sourceTable"] as const) {
        const value = entity.payload[field]
        if (typeof value !== "string" || !value.trim()) {
          warnings.push(`指标 ${id} 缺少 payload.${field}（metric-contract 建议，SHACL 不强制）`)
        }
      }
      const computation = entity.payload.computation as { kind?: string } | undefined
      if (!computation || typeof computation !== "object") {
        warnings.push(`指标 ${id} 缺少 payload.computation（v0.4 契约；agg 最稳）`)
      } else if (!["agg", "derived", "expr"].includes(String(computation.kind))) {
        warnings.push(`指标 ${id} 的 computation.kind=${String(computation.kind)} 不在 agg/derived/expr 内`)
      }
    }

    built.push({
      domainCode: entity.domainCode,
      spec: {
        entityType: entity.entityType,
        entityId: id,
        scope: "project",
        domainCode: entity.domainCode,
        name: entity.name,
        payload: entity.payload ?? {},
        relations,
      },
    })
  }

  if (errors.length > 0) {
    return { groups: [], errors, warnings }
  }

  const byDomain = new Map<string, ProposalSpec[]>()
  for (const item of built) {
    const list = byDomain.get(item.domainCode) ?? []
    list.push(item.spec)
    byDomain.set(item.domainCode, list)
  }

  const groups = [...byDomain.entries()].map(([domainCode, specs]) => {
    const db = domainsByCode.get(domainCode)?.db ?? ""
    return { subjectKey: `domain:${db}/${domainCode}`, domainCode, specs }
  })
  return { groups, errors, warnings }
}
