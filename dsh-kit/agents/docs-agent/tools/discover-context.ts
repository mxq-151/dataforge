/**
 * docs-discover-context：按需求、域、检索命中、文档依赖与关系读取发布版资源。
 *
 * - 相关表返回全部字段，不设 top-k；弱相关/未选中表只回摘要与展开句柄；
 * - 指定 domain 是其他域全文的硬边界；
 * - 文档已有资源默认只回标识/摘要，includeExisting=true 或 assetIds 可批量展开；
 * - 所有内部 list/search 分页仅用于完整取回，不作为业务结果截断。
 */
import { z } from "zod"
import type { ToolContext, ToolDefinition } from "../../types"
import {
  getAsset,
  listAssets,
  listBusinessDomains,
  listBusinessTerms,
  sanitizeForLlm,
  searchResources,
} from "../../../shared/lib/backend"
import { publishVersionOf } from "../../../shared/lib/context"
import { readDocumentResources } from "../lib/document-resources"
import {
  collectReferencedAssetIds,
  expansionHandle,
  normalizeAssetIds,
  selectAssetsById,
  selectRelevantMetrics,
  selectRelevantTables,
  type ResourceRelationLink,
} from "../lib/resource-selection"

const NUMERIC_TYPE = /^(?:int|bigint|smallint|tinyint|decimal|numeric|double|float|real|long|number)/i
const DATE_TYPE = /date|time|timestamp/i
const SEARCH_PAGE = 100

type Json = Record<string, unknown>

type FieldRecord = {
  id: string
  name: string
  type?: string
  pk?: boolean
  part?: boolean
  comment?: string
  payload: Json
}

type TableRecord = {
  name: string
  assetId: string
  comment?: string
  domain?: string
  payload: Json
}

type MetricRecord = {
  name: string
  assetId: string
  code?: string
  domain?: string
  payload: Json
}

type DomainSummary = { code: string; name: string; assetId: string; existing?: boolean; payload: Json }
type TermSummary = { code?: string; name?: string; assetId: string; domain?: string; existing?: boolean; payload: Json }
type RelationRecord = ResourceRelationLink & { assetId: string; code?: string; name?: string; domain?: string }
type SearchHit = { assetId: string; entityType: string; name?: string | null; score?: number }

function asObject(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {}
}

function payloadOf(row: Json): Json {
  const root = asObject(row.payload)
  const inner = asObject(root.payload)
  return Object.keys(inner).length > 0 ? inner : root
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const normalized = value.trim().replace(/\s+/g, " ")
  return normalized || undefined
}

function domainOf(payload: Json): string | undefined {
  const direct = text(payload.domainCode) ?? text(payload.domain)
  if (direct) return direct
  const domains = payload.domainCodes
  if (Array.isArray(domains)) return domains.find((item): item is string => typeof item === "string" && item.length > 0)
  return undefined
}

/** 字段排序只改善可读性，不裁剪任何字段。 */
function sortFields(fields: FieldRecord[]): FieldRecord[] {
  const score = (field: FieldRecord): number => {
    if (NUMERIC_TYPE.test(field.type ?? "")) return 0
    if (DATE_TYPE.test(field.type ?? "")) return 1
    if (field.pk || field.part) return 2
    return 3
  }
  return [...fields].sort((left, right) => score(left) - score(right) || left.name.localeCompare(right.name))
}

async function searchAll(
  query: string,
  publishVersion: number | undefined,
  warnings: string[],
): Promise<SearchHit[]> {
  if (!query.trim()) return []
  const hits: SearchHit[] = []
  const seen = new Set<string>()
  let offset = 0
  for (;;) {
    const result = await searchResources({ query, publishVersion, limit: SEARCH_PAGE, offset })
    if (result.status !== "ok") {
      warnings.push(`资源检索失败：${result.message}`)
      break
    }
    const page = (result.data.hits ?? []) as SearchHit[]
    let added = 0
    for (const hit of page) {
      if (!hit.assetId || seen.has(hit.assetId)) continue
      seen.add(hit.assetId)
      hits.push(hit)
      added += 1
    }
    if (page.length === 0 || added === 0) break
    offset += page.length
  }
  return hits
}

async function safeList<T>(load: () => Promise<T[]>, warnings: string[], label: string): Promise<T[]> {
  try {
    return await load()
  } catch (error) {
    warnings.push(`${label}：${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

async function listPayloadRows(entityType: string, publishVersion: number | undefined, warnings: string[], label: string): Promise<Json[]> {
  return safeList(
    async () => {
      const result = await listAssets({
        entityType,
        scope: "published",
        publishVersion,
        all: true,
        includePayload: true,
      })
      if (result.status !== "ok") {
        warnings.push(`${label}：${result.message}`)
        return []
      }
      return result.data.records as unknown as Json[]
    },
    warnings,
    label,
  )
}

function tableSummary(table: TableRecord): Json {
  return {
    name: table.name,
    assetId: table.assetId,
    ...(table.comment ? { comment: table.comment } : {}),
    ...(table.domain ? { domain: table.domain } : {}),
  }
}

function metricSummary(metric: MetricRecord): Json {
  return {
    name: metric.name,
    assetId: metric.assetId,
    ...(metric.code ? { code: metric.code } : {}),
    ...(metric.domain ? { domain: metric.domain } : {}),
  }
}

export const discoverContextTool: ToolDefinition<
  { domain?: string; query?: string; includeExisting?: boolean; assetIds?: string[] },
  Record<string, unknown>
> = {
  name: "docs-discover-context",
  description:
    "按需求/业务域/检索命中/文档依赖与关系返回相关表的全部字段（无 top-k），其他资源只给计数、摘要和展开句柄。" +
    "文档已有资源默认不重复全文；传 includeExisting=true 可随相关集合返回，传 assetIds 可批量展开指定表/指标/字段的完整定义。" +
    "query 缺省读取本轮 requestText/instruction。不返回发布版本号。",
  inputSchema: z.object({
    domain: z.string().optional().describe("业务域编码；指定后其他域不返回表全文"),
    query: z.string().optional().describe("用户需求原文；缺省读取本轮 requestText/instruction"),
    includeExisting: z.boolean().optional().describe("是否在相关集合中包含文档已有资源的完整定义；默认 false"),
    assetIds: z.array(z.string().min(1)).optional().describe("批量展开的已去重资源 ID；可一次传多个，不截断"),
  }),
  outputSchema: z.any(),
  maxResultBytes: Number.MAX_SAFE_INTEGER,
  maxResultChars: Number.MAX_SAFE_INTEGER,
  timeoutMs: 60_000,
  retry: 1,
  async execute(args, ctx) {
    const warnings: string[] = []
    let publishVersion: number | undefined
    try {
      publishVersion = publishVersionOf(ctx)
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error))
    }
    const input = (ctx.input ?? {}) as Record<string, unknown>
    const requestText = typeof input.requestText === "string" ? input.requestText : ""
    const instruction = typeof input.instruction === "string" ? input.instruction : ""
    const query = args.query?.trim() || `${requestText}\n${instruction}`.trim()
    const domain = args.domain?.trim() || (typeof input.domain === "string" ? input.domain.trim() : undefined) || undefined
    const requestedAssetIds = normalizeAssetIds(args.assetIds)
    const expandMode = requestedAssetIds.length > 0
    const includeExisting = args.includeExisting === true

    const [domainRows, termRows, tableRows, metricRows, fieldRows, relationRows] = await Promise.all([
      safeList<DomainSummary>(
        async () => {
          const result = await listBusinessDomains({ publishVersion, size: Number.MAX_SAFE_INTEGER })
          if (result.status !== "ok") {
            warnings.push(`业务域读取失败：${result.message}`)
            return []
          }
          return result.data.records.map((item) => {
            const code = item.domainCode ?? ""
            return {
              code,
              name: item.name ?? "",
              assetId: `bdomain:${code}`,
              payload: item as unknown as Json,
            }
          })
        },
        warnings,
        "业务域读取失败",
      ),
      safeList<TermSummary>(
        async () => {
          const result = await listBusinessTerms({ publishVersion, size: Number.MAX_SAFE_INTEGER })
          if (result.status !== "ok") {
            warnings.push(`术语读取失败：${result.message}`)
            return []
          }
          return result.data.records.map((item) => ({
            code: item.termCode,
            name: item.canonicalName,
            assetId: typeof item.id === "string" ? item.id : `term:${item.termCode ?? ""}`,
            ...(item.domainCode ? { domain: item.domainCode } : {}),
            payload: item as unknown as Json,
          }))
        },
        warnings,
        "术语读取失败",
      ),
      listPayloadRows("SourceEntity", publishVersion, warnings, "表清单读取失败"),
      listPayloadRows("Metric", publishVersion, warnings, "指标读取失败"),
      listPayloadRows("SourceField", publishVersion, warnings, "字段清单读取失败"),
      listPayloadRows("BusinessRelation", publishVersion, warnings, "业务关系读取失败"),
    ])

    const tables: TableRecord[] = tableRows.map((row) => {
      const payload = payloadOf(row)
      return {
        name: String(payload.table ?? payload.tableName ?? payload.name ?? row.assetId),
        assetId: String(row.assetId),
        comment: text(payload.comment) ?? text(payload.description),
        domain: domainOf(payload),
        payload,
      }
    })
    const metrics: MetricRecord[] = metricRows.map((row) => {
      const payload = payloadOf(row)
      const code = text(payload.metricCode) ?? text(payload.code)
      return {
        name: text(payload.name) ?? code ?? String(row.assetId),
        assetId: String(row.assetId),
        ...(code ? { code } : {}),
        domain: domainOf(payload),
        payload,
      }
    })
    const fields: FieldRecord[] = fieldRows.map((row) => {
      const payload = payloadOf(row)
      const type = text(payload.type) ?? text(payload.dataType)
      const comment = text(payload.comment) ?? text(payload.description)
      return {
        id: String(row.assetId),
        name: text(payload.column) ?? text(payload.columnName) ?? text(payload.name) ?? String(row.assetId).split("/").pop() ?? String(row.assetId),
        ...(type ? { type } : {}),
        ...(payload.isPrimaryKey === true || payload.primaryKey === true ? { pk: true } : {}),
        ...(payload.isPartition === true || payload.partition === true ? { part: true } : {}),
        ...(comment ? { comment } : {}),
        payload,
      }
    })

    const fieldsByTable = new Map<string, FieldRecord[]>()
    const fieldTableIds: Record<string, string> = {}
    for (const field of fields) {
      const index = field.id.lastIndexOf("/")
      const owner = text(field.payload.tableAssetId) ?? text(field.payload.sourceTableId)
      const tableId = owner ?? (field.id.startsWith("table:") && index > 0 ? field.id.slice(0, index) : undefined)
      if (!tableId) continue
      fieldTableIds[field.id] = tableId
      const list = fieldsByTable.get(tableId) ?? []
      list.push(field)
      fieldsByTable.set(tableId, list)
    }

    const relations: RelationRecord[] = relationRows.flatMap((row) => {
      const payload = payloadOf(row)
      const code = text(payload.relationCode) ?? text(payload.code)
      if (!code) return []
      const evidence = Array.isArray(payload.evidence) ? payload.evidence : []
      const tableIds = [
        ...new Set(
          evidence
            .map((item) => text(asObject(item).tableAssetId))
            .filter((id): id is string => Boolean(id)),
        ),
      ]
      const relationDomain = domainOf(payload)
      return [
        {
          assetId: String(row.assetId),
          code,
          name: text(payload.name) ?? code,
          ...(relationDomain ? { domain: relationDomain } : {}),
          tableIds,
        },
      ]
    })

    const documentResources = readDocumentResources(
      ctx,
      tables.map((table) => table.name),
      warnings,
    )

    const hits = expandMode ? [] : await searchAll(query, publishVersion, warnings)
    const hitAssetIds = new Set(hits.map((hit) => hit.assetId))

    // 只有已被文档/检索/需求点名的资源，其 payload 中的显式引用才作为依赖；
    // 不能扫描全库指标后把它们引用的所有表重新升级为相关集合。
    const dependencyTableIds = new Set<string>()
    const dependencyMetricIds = new Set<string>()
    const tableIdOfReference = (ref: string): string => {
      const slash = ref.lastIndexOf("/")
      return slash > "table:".length ? ref.slice(0, slash) : ref
    }
    for (const metric of metrics) {
      const selected =
        documentResources.assetIds.has(metric.assetId) ||
        (metric.code ? documentResources.metricCodes.has(metric.code) : false) ||
        hitAssetIds.has(metric.assetId) ||
        Boolean(query && (metric.name.includes(query) || (metric.code && query.includes(metric.code))))
      if (!selected) continue
      for (const ref of collectReferencedAssetIds(metric.payload)) {
        if (ref.startsWith("table:")) dependencyTableIds.add(tableIdOfReference(ref))
        if (ref.startsWith("metric:") && ref !== metric.assetId) dependencyMetricIds.add(ref)
      }
    }
    for (const field of fields) {
      const selected = documentResources.assetIds.has(field.id) || hitAssetIds.has(field.id)
      if (!selected) continue
      const tableId = fieldTableIds[field.id]
      if (tableId) dependencyTableIds.add(tableId)
      for (const ref of collectReferencedAssetIds(field.payload)) {
        if (ref.startsWith("table:")) dependencyTableIds.add(tableIdOfReference(ref))
      }
    }

    const tableSelection = selectRelevantTables({
      tables,
      query,
      domain,
      hitAssetIds,
      documentAssetIds: documentResources.assetIds,
      documentTableNames: documentResources.tableNames,
      fieldTableIds,
      relations,
      dependencyTableIds,
    })
    const metricSelection = selectRelevantMetrics({
      metrics,
      query,
      domain,
      hitAssetIds,
      documentAssetIds: documentResources.assetIds,
      documentMetricCodes: documentResources.metricCodes,
      dependencyMetricIds,
    })

    const isExistingTable = (table: TableRecord): boolean =>
      documentResources.assetIds.has(table.assetId) || documentResources.tableNames.has(table.name)
    const isExistingMetric = (metric: MetricRecord): boolean =>
      documentResources.assetIds.has(metric.assetId) ||
      (metric.code ? documentResources.metricCodes.has(metric.code) : false)

    const relevantTables = tableSelection.relevant
    const returnedTables = includeExisting
      ? relevantTables
      : relevantTables.filter((table) => !isExistingTable(table))
    const existingRelevantTables = relevantTables.filter(isExistingTable)
    const weakTables = tableSelection.weak
    const relevantMetrics = metricSelection.relevant
    const returnedMetrics = includeExisting
      ? relevantMetrics
      : relevantMetrics.filter((metric) => !isExistingMetric(metric))
    const existingRelevantMetrics = relevantMetrics.filter(isExistingMetric)
    const weakMetrics = metricSelection.weak

    const deduped = {
      tables: existingRelevantTables.map((table) => table.assetId),
      metrics: existingRelevantMetrics.map((metric) => metric.assetId),
      domains: [] as string[],
      terms: [] as string[],
    }

    const selectedDomainCode = domain ?? domainRows[0]?.code ?? "default"
    const domainScoped = domainRows.filter((item) => !domain || item.code === domain)
    const termRelevant = termRows.filter(
      (term) =>
        hitAssetIds.has(term.assetId) ||
        documentResources.assetIds.has(term.assetId) ||
        (domain && term.domain === domain),
    )
    const returnedDomains = domainScoped.filter((item) => {
      const existing = documentResources.assetIds.has(item.assetId)
      if (existing && !includeExisting) {
        deduped.domains.push(item.assetId)
        return false
      }
      return true
    })
    const returnedTerms = termRelevant.filter((item) => {
      const existing = documentResources.assetIds.has(item.assetId)
      if (existing && !includeExisting) {
        deduped.terms.push(item.assetId)
        return false
      }
      return true
    })

    const fullTable = (table: TableRecord): Json => ({
      ...table.payload,
      ...tableSummary(table),
      relevant: Boolean(tableSelection.reasons[table.assetId]),
      existing: isExistingTable(table),
      relevance: tableSelection.reasons[table.assetId] ?? (expandMode ? ["assetIds"] : []),
      fields: sortFields(fieldsByTable.get(table.assetId) ?? []).map((field) => ({
        ...field.payload,
        id: field.id,
        assetId: field.id,
        name: field.name,
        ...(field.type ? { type: field.type } : {}),
        ...(field.pk ? { pk: true } : {}),
        ...(field.part ? { part: true } : {}),
        ...(field.comment ? { comment: field.comment } : {}),
      })),
    })
    const fullMetric = (metric: MetricRecord): Json => ({
      ...metric.payload,
      ...metricSummary(metric),
      existing: isExistingMetric(metric),
    })
    const fullField = (field: FieldRecord): Json => ({
      ...field.payload,
      id: field.id,
      assetId: field.id,
      name: field.name,
      ...(field.type ? { type: field.type } : {}),
      ...(field.pk ? { pk: true } : {}),
      ...(field.part ? { part: true } : {}),
      ...(field.comment ? { comment: field.comment } : {}),
      ...(fieldTableIds[field.id] ? { tableAssetId: fieldTableIds[field.id] } : {}),
    })

    let expandedAssets: Json[] | undefined
    let missingAssetIds: string[] | undefined
    if (expandMode) {
      const allById = new Map<string, Json>()
      for (const table of tables) allById.set(table.assetId, fullTable(table))
      for (const metric of metrics) allById.set(metric.assetId, fullMetric(metric))
      for (const field of fields) allById.set(field.id, fullField(field))
      for (const term of termRows) allById.set(term.assetId, { ...term.payload, ...term, existing: documentResources.assetIds.has(term.assetId) })
      for (const domainRow of domainRows) allById.set(domainRow.assetId, { ...domainRow.payload, ...domainRow })
      for (const relation of relations) {
        allById.set(relation.assetId, {
          assetId: relation.assetId,
          code: relation.code,
          name: relation.name,
          ...(relation.domain ? { domain: relation.domain } : {}),
          tableIds: relation.tableIds,
        })
      }
      const expanded = selectAssetsById(requestedAssetIds, [...allById.entries()].map(([assetId, value]) => ({ assetId, value })))
      const resolved = new Map(expanded.selected.map((item) => [item.assetId, item.value]))
      const fallback = await Promise.all(
        expanded.missing.map(async (assetId) => {
          try {
            const detail = await getAsset(assetId, publishVersion)
            if (detail.status === "ok") return { assetId, value: detail.data as unknown as Json }
            warnings.push(`资产展开失败 ${assetId}：${detail.message}`)
          } catch (error) {
            warnings.push(`资产展开失败 ${assetId}：${error instanceof Error ? error.message : String(error)}`)
          }
          return { assetId, value: undefined }
        }),
      )
      for (const item of fallback) {
        if (item.value) resolved.set(item.assetId, item.value)
      }
      expandedAssets = requestedAssetIds.flatMap((assetId) => {
        const value = resolved.get(assetId)
        return value ? [value] : []
      })
      missingAssetIds = requestedAssetIds.filter((assetId) => !resolved.has(assetId))
    }

    const result: Record<string, unknown> = {
      domain: selectedDomainCode,
      query: query || null,
      mode: expandMode ? "expand" : "search",
      ...(expandedAssets ? { assets: expandedAssets } : {}),
      ...(missingAssetIds && missingAssetIds.length > 0 ? { missingAssetIds } : {}),
      ...(!expandMode
        ? {
            domains: returnedDomains.map((item) => ({
              code: item.code,
              name: item.name,
              assetId: item.assetId,
              existing: documentResources.assetIds.has(item.assetId),
              ...(includeExisting && documentResources.assetIds.has(item.assetId) ? item.payload : {}),
            })),
            terms: returnedTerms.map((item) => ({
              code: item.code,
              name: item.name,
              assetId: item.assetId,
              ...(item.domain ? { domain: item.domain } : {}),
              existing: documentResources.assetIds.has(item.assetId),
              ...(includeExisting && documentResources.assetIds.has(item.assetId) ? item.payload : {}),
            })),
            tables: returnedTables.map(fullTable),
            metrics: returnedMetrics.map(fullMetric),
            existingTables: existingRelevantTables.map(tableSummary),
            existingMetrics: existingRelevantMetrics.map(metricSummary),
            weakTables: weakTables.map(tableSummary),
            weakMetrics: weakMetrics.map(metricSummary),
            totals: {
              tables: tables.length,
              relevantTables: relevantTables.length,
              returnedTables: returnedTables.length,
              existingRelevantTables: existingRelevantTables.length,
              weakTables: weakTables.length,
              excludedTablesByDomain: tableSelection.excludedByDomain,
              metrics: metrics.length,
              relevantMetrics: relevantMetrics.length,
              returnedMetrics: returnedMetrics.length,
              weakMetrics: weakMetrics.length,
              excludedMetricsByDomain: metricSelection.excludedByDomain,
            },
            // 摘要不是相关集合的替代正文；需要时把 ID 回传即可批量展开。
            expand: expansionHandle([
              ...existingRelevantTables.map((table) => table.assetId),
              ...existingRelevantMetrics.map((metric) => metric.assetId),
            ]),
            expandWeakTables: expansionHandle(weakTables.map((table) => table.assetId)),
            expandWeakMetrics: expansionHandle(weakMetrics.map((metric) => metric.assetId)),
          }
        : {}),
      documentResources: {
        ...deduped,
        metricCodes: [...documentResources.metricCodes],
        tableNames: [...documentResources.tableNames],
      },
      warnings,
    }
    //  payload 可能带后端版本字段；模型可见出口统一移除，错误文本中的凭据也脱敏。
    return sanitizeForLlm(result) as Record<string, unknown>
  },
}
