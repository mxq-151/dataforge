/**
 * 已发布本体 / 当前建模记录 / 草稿读取。
 *
 * onto-agent 只读不写：建模记录由前端保存，agent 读取它做基线并复用已有概念；
 * 后端缺失或接口不可用时显式标注 warnings，不能把“读不到”伪装成空数据。
 */
import type { OntologyClient } from "../gateway/client"
import { normalizeModelSpec, type ModelSpec } from "./model-spec"
import { modelCounts, modelHashOf, type OntoExistingSnapshot } from "./model-store"

export interface LoadedExisting {
  snapshot: OntoExistingSnapshot
  draftModel?: ModelSpec
}

export interface LoadExistingOptions {
  modelKey?: string
  publishVersion?: number
  limit?: number
}

function parseDraftModel(raw: unknown): ModelSpec | undefined {
  if (!raw) return undefined
  if (typeof raw === "string") {
    try {
      return normalizeModelSpec(JSON.parse(raw))
    } catch {
      return undefined
    }
  }
  if (typeof raw === "object") return normalizeModelSpec(raw)
  return undefined
}

function recordDomains(record: Record<string, unknown>): OntoExistingSnapshot["domains"] {
  const tableJson = record.tableJson && typeof record.tableJson === "object"
    ? record.tableJson as Record<string, unknown>
    : undefined
  const declared = Array.isArray(tableJson?.existingDomains)
    ? (tableJson?.existingDomains as Array<Record<string, unknown>>)
    : []
  return declared
    .map(domain => ({
      code: String(domain.domainCode ?? "").trim(),
      name: String(domain.name ?? domain.domainCode ?? "").trim(),
    }))
    .filter(domain => domain.code)
}

/**
 * 加载已发布本体摘要 + 当前建模记录。
 *
 * - 建模记录存在时，其 ontologyJson 作为当前草稿；
 * - 已发布资产只取 BusinessEntity 摘要做复用线索，失败只记 warning；
 * - 缺发布版不影响首次建模。
 */
export async function loadExistingOntology(
  client: OntologyClient,
  options: LoadExistingOptions = {},
): Promise<LoadedExisting> {
  const warnings: string[] = []
  let publishVersion = options.publishVersion
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 200)))

  if (!publishVersion || publishVersion <= 0) {
    try {
      const current = await client.publishCurrent()
      if (typeof current?.publishVersion === "number" && current.publishVersion > 0) {
        publishVersion = current.publishVersion
      }
    } catch {
      warnings.push("读取当前发布版失败：已跳过已发布实体摘要；DDL 与本地建模继续可用")
    }
  }

  const domains: OntoExistingSnapshot["domains"] = []
  const terms: OntoExistingSnapshot["terms"] = []
  const entities: NonNullable<OntoExistingSnapshot["entities"]> = []

  if (publishVersion) {
    try {
      const published = await client.publishedAssets({
        entityType: "BusinessEntity,BusinessDomain,BusinessTerm",
        publishVersion,
        offset: 0,
        limit,
        includePayload: true,
      })
      for (const asset of published.list ?? []) {
        const payload = asset.payload ?? {}
        if (asset.entityType === "BusinessDomain") {
          const code = String(payload.domainCode ?? payload.code ?? "").trim()
          if (code) domains.push({ code, name: String(payload.name ?? code) })
        } else if (asset.entityType === "BusinessTerm") {
          const code = String(payload.termCode ?? payload.code ?? "").trim()
          if (code) terms.push({ code, name: String(payload.canonicalName ?? payload.name ?? code) })
        } else if (asset.entityType === "BusinessEntity") {
          const code = String(payload.entityCode ?? payload.code ?? asset.entityId.split("/").at(-1) ?? "").trim()
          if (!code) continue
          const representedBy = Array.isArray(payload.representedBy)
            ? (payload.representedBy as unknown[]).map(String).filter(Boolean)
            : []
          entities.push({ code, name: String(payload.name ?? code), representedBy })
        }
      }
    } catch (error) {
      warnings.push(`读取已发布本体失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let draftModel: ModelSpec | undefined
  let draft: OntoExistingSnapshot["draft"] = { available: false, reason: "尚未读取建模记录" }
  if (options.modelKey) {
    try {
      const record = await client.modelingRecord(options.modelKey)
      const tableDomains = recordDomains(record)
      for (const domain of tableDomains) {
        if (!domains.some(item => item.code === domain.code)) domains.push(domain)
      }
      draftModel = parseDraftModel(record.ontologyJson)
      draft = draftModel
        ? {
            available: true,
            modelHash: typeof record.contentMd5 === "string" && record.contentMd5 ? record.contentMd5 : modelHashOf(draftModel),
            counts: modelCounts(draftModel),
          }
        : { available: false, reason: "建模记录没有 ontologyJson" }
    } catch (error) {
      draft = { available: false, reason: `读取建模记录失败：${error instanceof Error ? error.message : String(error)}` }
      warnings.push(draft.reason ?? "读取建模记录失败")
    }
  } else {
    draft = { available: false, reason: "未提供 modelKey" }
  }

  const available = Boolean(publishVersion) || draft.available
  return {
    snapshot: {
      available,
      ...(publishVersion ? { publishVersion } : {}),
      domains: [...new Map(domains.map(domain => [domain.code, domain])).values()],
      terms,
      ...(entities.length > 0 ? { entities } : {}),
      draft,
      warnings,
    },
    ...(draftModel ? { draftModel } : {}),
  }
}
