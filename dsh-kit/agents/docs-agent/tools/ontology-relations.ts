/**
 * docs-ontology-relations：读取发布版业务实体、业务关系与枚举摘要。
 *
 * 指标挖掘不能只看表字段，还要看实体之间的关系（明细→商品、订单→支付、
 * 商品→品类、卖家→订单、订单→状态等）与枚举生命周期。本工具只回紧凑摘要，
 * 供 req-writer / design-reviewer 生成关系差异型、转化型、时效型指标。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { listAssets } from "../../../shared/lib/ontology"
import { publishVersionOf } from "../../../shared/lib/context"
import { readDocumentResources } from "../lib/document-resources"

const ROLE_SCORE: Record<string, number> = { measure: 0, natural_key: 1, descriptor: 2 }

type Json = Record<string, unknown>

const asObject = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {}

/** 兼容 { payload, relations } 双包与内层直接是 payload 的形态。 */
const payloadOf = (row: Json): Json => {
  const root = asObject(row.payload)
  const inner = asObject(root.payload)
  return Object.keys(inner).length > 0 ? inner : root
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

const text = (source: Json, key: string): string | undefined => {
  const value = source[key]
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function mapEntity(row: Json): Json | null {
  const payload = payloadOf(row)
  const code = text(payload, "entityCode")
  if (!code) return null
  const attributes = (Array.isArray(payload.attributes) ? payload.attributes : [])
    .map((item) => {
      const attribute = asObject(item)
      const attributeCode = text(attribute, "attributeCode")
      if (!attributeCode) return null
      return {
        code: attributeCode,
        name: text(attribute, "name") ?? attributeCode,
        role: text(attribute, "role") ?? "descriptor",
        ...(text(attribute, "sourceFieldId") ? { field: text(attribute, "sourceFieldId") } : {}),
      }
    })
    .filter((item): item is Json => Boolean(item))
    .sort((left, right) => (ROLE_SCORE[String(left.role)] ?? 9) - (ROLE_SCORE[String(right.role)] ?? 9))
  const enums = (Array.isArray(payload.enumIndividuals) ? payload.enumIndividuals : [])
    .map((item) => text(asObject(item), "code"))
    .filter((item): item is string => Boolean(item))
  return {
    id: row.assetId,
    code,
    name: text(payload, "name") ?? code,
    kind: text(payload, "entityKind") ?? null,
    nature: text(payload, "entityNature") ?? null,
    domains: strings(payload.domainCodes),
    ...(attributes.length > 0 ? { attributes } : {}),
    ...(enums.length > 0 ? { enums } : {}),
  }
}

function mapRelation(row: Json): Json | null {
  const payload = payloadOf(row)
  const code = text(payload, "relationCode")
  if (!code) return null
  const evidence = (Array.isArray(payload.evidence) ? payload.evidence : [])
    .map(asObject)
    .find((item) => text(item, "tableAssetId"))
  return {
    id: row.assetId,
    code,
    name: text(payload, "name") ?? code,
    fromRole: text(payload, "fromRole") ?? null,
    toRole: text(payload, "toRole") ?? null,
    cardinality: text(payload, "cardinality") ?? null,
    domains: strings(payload.domainCodes),
    confidence: text(payload, "confidence") ?? null,
    ...(evidence
      ? {
          evidence: {
            table: text(evidence, "tableAssetId"),
            from: strings(evidence.fromColumns),
            to: strings(evidence.toColumns),
          },
        }
      : {}),
  }
}

export const ontologyRelationsTool: ToolDefinition<
  { domain?: string; entityLimit?: number; relationLimit?: number },
  Record<string, unknown>
> = {
  name: "docs-ontology-relations",
  description:
    "读取发布版业务实体（含度量/主键/来源字段、全部枚举个体）与业务关系（明细→商品、订单→支付、商品→品类、卖家→订单、订单→状态等），默认返回全部结果。用于围绕业务关系差异、状态转化、时效与结构生成指标，不只依赖常规五类视角。",
  inputSchema: z.object({
    domain: z.string().optional().describe("按业务域过滤关系；缺省返回全部关系摘要"),
    entityLimit: z.number().int().min(1).optional().describe("需要主动收敛时的实体条数；缺省返回全部"),
    relationLimit: z.number().int().min(1).optional().describe("需要主动收敛时的关系条数；缺省返回全部"),
  }),
  outputSchema: z.any(),
  // 实体/关系全部返回；不设业务上限，交给调用方接受全部结果。
  maxResultBytes: Number.MAX_SAFE_INTEGER,
  maxResultChars: Number.MAX_SAFE_INTEGER,
  timeoutMs: 60_000,
  async execute(args, ctx) {
    let publishVersion: number
    try {
      publishVersion = publishVersionOf(ctx)
    } catch (error) {
      return {
        ok: false,
        code: "E_NO_PUBLISH_VERSION",
        message: error instanceof Error ? error.message : String(error),
        entities: [],
        relations: [],
      }
    }
    const [entityResult, relationResult] = await Promise.all([
      listAssets({
        entityType: "BusinessEntity",
        scope: "published",
        publishVersion,
        all: true,
        includePayload: true,
      }),
      listAssets({
        entityType: "BusinessRelation",
        scope: "published",
        publishVersion,
        all: true,
        includePayload: true,
      }),
    ])
    if (entityResult.status !== "ok" && relationResult.status !== "ok") {
      return {
        ok: false,
        code: entityResult.status !== "ok" ? entityResult.code : relationResult.code,
        message: entityResult.status !== "ok" ? entityResult.message : relationResult.message,
        entities: [],
        relations: [],
      }
    }

    const domain = args.domain?.trim()
    const allEntities = (entityResult.status === "ok" ? entityResult.data.records : [])
      .map((row) => mapEntity(row as unknown as Json))
      .filter((item): item is Json => Boolean(item))
    const rankedEntities = domain
      ? [
          ...allEntities.filter((entity) => strings(entity.domains).includes(domain)),
          ...allEntities.filter((entity) => !strings(entity.domains).includes(domain)),
        ]
      : allEntities

    const allRelations = (relationResult.status === "ok" ? relationResult.data.records : [])
      .map((row) => mapRelation(row as unknown as Json))
      .filter((item): item is Json => Boolean(item))
    const filteredRelations = domain
      ? allRelations.filter((relation) => strings(relation.domains).includes(domain))
      : allRelations

    const warnings: string[] = []
    if (entityResult.status !== "ok") warnings.push(`实体读取失败：${entityResult.message}`)
    if (relationResult.status !== "ok") warnings.push(`关系读取失败：${relationResult.message}`)

    // 增量更新：文档里已经出现的实体/关系不再重复下发，只回传标识供复用。
    const documentResources = readDocumentResources(ctx, [], warnings)
    const deduped = { entities: [] as string[], relations: [] as string[] }
    const newEntities = rankedEntities.filter((entity) => {
      const id = typeof entity.id === "string" ? entity.id : ""
      if (id && documentResources.assetIds.has(id)) {
        deduped.entities.push(id)
        return false
      }
      return true
    })
    const newRelations = filteredRelations.filter((relation) => {
      const id = typeof relation.id === "string" ? relation.id : ""
      if (id && documentResources.assetIds.has(id)) {
        deduped.relations.push(id)
        return false
      }
      return true
    })

    return {
      ok: true,
      domain: domain ?? null,
      entities: typeof args.entityLimit === "number" ? newEntities.slice(0, args.entityLimit) : newEntities,
      relations:
        typeof args.relationLimit === "number"
          ? newRelations.slice(0, args.relationLimit)
          : newRelations,
      documentResources: deduped,
      totals: { entities: allEntities.length, relations: filteredRelations.length },
      warnings,
    }
  },
}
