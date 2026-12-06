/**
 * docs-discover-context：按用户需求检索发布版资源，并与文档已有资源去重。
 *
 * 设计原则：
 * - 不写死字段/条目上限：相关资源全部返回，交由模型按需使用；
 * - 相关性来自用户需求文本（本轮 requestText/instruction）与后端检索接口，
 *   检索结果为空时才回退到当前域的全部表，避免把不该省的资源省掉；
 * - 文档里已经出现的资源（assetId / 表名 / 指标编码）不再重复下发，
 *   只在 documentResources 里回传标识，供增量更新时复用编码、避免重复定义；
 * - 字段返回全量（含 assetId 与完整注释），不再按“可度量/维度”截断。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { listAssets, listBusinessDomains, listBusinessTerms, searchResources } from "../../../shared/lib/backend"
import { publishVersionOf } from "../../../shared/lib/context"
import { readDocumentResources } from "../lib/document-resources"

const NUMERIC_TYPE = /^(int|bigint|smallint|tinyint|decimal|numeric|double|float|real|long|number)/i
const DATE_TYPE = /date|time|timestamp/i
const SEARCH_PAGE = 100

type FieldSummary = {
  id?: string
  name: string
  type?: string
  pk?: boolean
  part?: boolean
  comment?: string
}

type TableSummary = {
  name: string
  assetId: string
  comment?: string
  domain?: string
  existing?: boolean
}

type MetricSummary = {
  name: string
  assetId: string
  code?: string
  existing?: boolean
}

type DomainSummary = { code: string; name: string; assetId: string; existing?: boolean }
type TermSummary = { code?: string; name?: string; assetId: string; existing?: boolean }

type SearchHit = { assetId: string; entityType: string; name?: string | null; score?: number }

function trimComment(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim().replace(/\s+/g, " ")
  return text || undefined
}

/** 相关性排序：数值/时间/主键优先，维度字段兜底；不截断。 */
function sortFields(fields: FieldSummary[]): FieldSummary[] {
  const score = (field: FieldSummary): number => {
    if (NUMERIC_TYPE.test(field.type ?? "")) return 0
    if (DATE_TYPE.test(field.type ?? "")) return 1
    if (field.pk || field.part) return 2
    return 3
  }
  return [...fields].sort((left, right) => score(left) - score(right) || left.name.localeCompare(right.name))
}

/** 分页取回检索的全部命中；以“无新增”作为终止条件，不设业务上限。 */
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
      if (seen.has(hit.assetId)) continue
      seen.add(hit.assetId)
      hits.push(hit)
      added += 1
    }
    if (page.length === 0 || added === 0) break
    offset += page.length
  }
  return hits
}

export const discoverContextTool: ToolDefinition<{ domain?: string; query?: string }, Record<string, unknown>> = {
  name: "docs-discover-context",
  description:
    "按用户需求检索当前发布版的业务域、表（含完整字段：类型/主键/分区/注释）、已发布指标与术语，并与文档已有资源去重。query 缺省时读取本轮 requestText/instruction；相关资源全部返回，不设字段或条目上限。不返回发布版本号。",
  inputSchema: z.object({
    domain: z.string().optional().describe("业务域编码；用于收敛范围"),
    query: z.string().optional().describe("用户需求原文；缺省读取本轮 requestText/instruction"),
  }),
  outputSchema: z.any(),
  // 不做业务裁剪：结果大小由相关性决定，交给调用方接受全部结果。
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

    const [domains, terms, tables, metrics, fields] = await Promise.all([
      safeList<DomainSummary>(
        async () => {
          const result = await listBusinessDomains({ publishVersion, size: Number.MAX_SAFE_INTEGER })
          return result.status === "ok"
            ? result.data.records.map((item) => ({
                code: item.domainCode ?? "",
                name: item.name ?? "",
                assetId: `bdomain:${item.domainCode ?? ""}`,
              }))
            : []
        },
        warnings,
        "业务域读取失败",
      ),
      safeList<TermSummary>(
        async () => {
          const result = await listBusinessTerms({ publishVersion, size: Number.MAX_SAFE_INTEGER })
          return result.status === "ok"
            ? result.data.records.map((item) => ({
                code: item.termCode,
                name: item.canonicalName,
                assetId: typeof item.id === "string" ? item.id : `term:${item.termCode ?? ""}`,
              }))
            : []
        },
        warnings,
        "术语读取失败",
      ),
      safeList<TableSummary>(
        async () => {
          const result = await listAssets({
            entityType: "SourceEntity",
            scope: "published",
            publishVersion,
            all: true,
            includePayload: true,
          })
          if (result.status !== "ok") return []
          return result.data.records.map((row) => {
            const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
            return {
              name: String(payload.table ?? payload.name ?? row.assetId),
              assetId: row.assetId,
              comment: trimComment(payload.comment),
              domain: typeof payload.domainCode === "string" ? payload.domainCode : undefined,
            }
          })
        },
        warnings,
        "表清单读取失败",
      ),
      safeList<MetricSummary>(
        async () => {
          const result = await listAssets({
            entityType: "Metric",
            scope: "published",
            publishVersion,
            all: true,
            includePayload: true,
          })
          if (result.status !== "ok") return []
          return result.data.records.map((row) => {
            const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
            return {
              name: String(payload.name ?? payload.metricCode ?? row.assetId),
              assetId: row.assetId,
              code: typeof payload.metricCode === "string" ? payload.metricCode : undefined,
            }
          })
        },
        warnings,
        "指标读取失败",
      ),
      safeList<FieldSummary>(
        async () => {
          const result = await listAssets({
            entityType: "SourceField",
            scope: "published",
            publishVersion,
            all: true,
            includePayload: true,
          })
          if (result.status !== "ok") return []
          return result.data.records.map((row) => {
            const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
            const type = typeof payload.type === "string" ? payload.type : undefined
            return {
              id: row.assetId,
              name: String(payload.column ?? payload.name ?? row.assetId.split("/").pop() ?? row.assetId),
              ...(type ? { type } : {}),
              ...(payload.isPrimaryKey === true ? { pk: true } : {}),
              ...(payload.isPartition === true ? { part: true } : {}),
              ...(trimComment(payload.comment) ? { comment: trimComment(payload.comment) } : {}),
            }
          })
        },
        warnings,
        "字段清单读取失败",
      ),
    ])

    const fieldsByTable = new Map<string, FieldSummary[]>()
    for (const field of fields) {
      if (!field.id) continue
      const index = field.id.lastIndexOf("/")
      if (index <= 0) continue
      const tableId = field.id.slice(0, index)
      const list = fieldsByTable.get(tableId) ?? []
      list.push(field)
      fieldsByTable.set(tableId, list)
    }

    // 相关性：用检索命中与需求中点名的表做优先排序，但不丢弃任何表——
    // 字段、维度、扩展表可能未被需求点名，仍属于本轮需要“接受全部结果”的资源。
    const hits = await searchAll(query, publishVersion, warnings)
    const hitTableIds = new Set(hits.filter((hit) => hit.entityType === "SourceEntity").map((hit) => hit.assetId))
    const namedTables = new Set(tables.filter((table) => query.includes(table.name)).map((table) => table.assetId))
    const isRelevant = (table: TableSummary): boolean =>
      hitTableIds.has(table.assetId) || namedTables.has(table.assetId)
    let selectedTables = [...tables]
    if (args.domain?.trim()) {
      selectedTables = selectedTables.filter((table) => !table.domain || table.domain === args.domain?.trim())
    }
    selectedTables.sort((left, right) => Number(isRelevant(right)) - Number(isRelevant(left)))

    const documentResources = readDocumentResources(
      ctx,
      tables.map((table) => table.name),
      warnings,
    )
    const deduped = {
      tables: [] as string[],
      metrics: [] as string[],
      domains: [] as string[],
      terms: [] as string[],
    }

    const newTables = selectedTables.filter((table) => {
      if (documentResources.assetIds.has(table.assetId) || documentResources.tableNames.has(table.name)) {
        deduped.tables.push(table.assetId)
        return false
      }
      return true
    })
    const newMetrics = metrics.filter((metric) => {
      if (
        documentResources.assetIds.has(metric.assetId) ||
        (metric.code ? documentResources.metricCodes.has(metric.code) : false)
      ) {
        deduped.metrics.push(metric.assetId)
        return false
      }
      return true
    })
    const newDomains = domains.filter((domain) => {
      if (documentResources.assetIds.has(domain.assetId)) {
        deduped.domains.push(domain.assetId)
        return false
      }
      return true
    })
    const newTerms = terms.filter((term) => {
      if (documentResources.assetIds.has(term.assetId)) {
        deduped.terms.push(term.assetId)
        return false
      }
      return true
    })

    const selected = args.domain?.trim() || domains[0]?.code || "default"
    return {
      domain: selected,
      query: query || null,
      domains: newDomains,
      terms: newTerms,
      tables: newTables.map((table) => ({
        ...table,
        ...(isRelevant(table) ? { relevant: true } : {}),
        fields: sortFields(fieldsByTable.get(table.assetId) ?? []),
      })),
      metrics: newMetrics,
      // 已去重（文档已有）的资源只回传标识，供增量更新复用编码、避免重复定义。
      documentResources: {
        ...deduped,
        metricCodes: [...documentResources.metricCodes],
        tableNames: [...documentResources.tableNames],
      },
      warnings,
    }
  },
}

async function safeList<T>(load: () => Promise<T[]>, warnings: string[], label: string): Promise<T[]> {
  try {
    return await load()
  } catch (error) {
    warnings.push(`${label}：${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}
