/**
 * docs-discover-context：读取发布版的业务域、表、指标、术语与可度量字段摘要。
 *
 * 字段摘要只保留“可支撑指标挖掘”的信息（类型/主键/分区/短注释），
 * 数值型优先，避免把整张字段清单塞进提示词。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { listAssets, listBusinessDomains, listBusinessTerms } from "../../../shared/lib/backend"
import { publishVersionOf } from "../../../shared/lib/context"

const NUMERIC_TYPE = /^(int|bigint|smallint|tinyint|decimal|numeric|double|float|real|long|number)/i
const DATE_TYPE = /date|time|timestamp/i
const FIELD_LIMIT_PER_TABLE = 6
const COMMENT_LIMIT = 28

type FieldSummary = {
  id?: string
  name: string
  type?: string
  pk?: boolean
  part?: boolean
  comment?: string
}

function trimComment(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim().replace(/\s+/g, " ")
  return text ? text.slice(0, COMMENT_LIMIT) : undefined
}

/** 数值/时间/主键字段优先，维度字段兜底；每表限量，避免提示词膨胀。 */
function pickFields(fields: FieldSummary[]): FieldSummary[] {
  const score = (field: FieldSummary): number => {
    if (NUMERIC_TYPE.test(field.type ?? "")) return 0
    if (DATE_TYPE.test(field.type ?? "")) return 1
    if (field.pk || field.part) return 2
    return 3
  }
  return [...fields]
    .sort((left, right) => score(left) - score(right) || left.name.localeCompare(right.name))
    .slice(0, FIELD_LIMIT_PER_TABLE)
    // 只有数值/时间字段需要完整 assetId 做血缘种子；维度字段只留名称，控制响应体积。
    .map((field) => {
      const measurable = NUMERIC_TYPE.test(field.type ?? "") || DATE_TYPE.test(field.type ?? "")
      const { id, comment, ...rest } = field
      return {
        ...(measurable && id ? { id } : {}),
        ...rest,
        ...(measurable && comment ? { comment: comment.slice(0, COMMENT_LIMIT) } : {}),
      }
    })
}

export const discoverContextTool: ToolDefinition<{ domain?: string }, Record<string, unknown>> = {
  name: "docs-discover-context",
  description:
    "读取当前发布版的业务域、表（含可度量字段：类型/主键/分区/短注释）、已发布指标与术语摘要，用于需求文档的数据现状、主题划分与指标挖掘。只返回摘要，不返回发布版本号。",
  inputSchema: z.object({ domain: z.string().optional() }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  retry: 1,
  async execute(args, ctx) {
    const warnings: string[] = []
    // 发布版未钉定时降级为 warning，让模型继续并显式记录缺失，而不是把工具整体判失败。
    let publishVersion: number | undefined
    try {
      publishVersion = publishVersionOf(ctx)
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error))
    }
    const [domains, terms, tables, metrics, fields] = await Promise.all([
      safeList<{ code: string; name: string }>(
        async () => {
          const result = await listBusinessDomains({ publishVersion, size: 200 })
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
      safeList<{ code?: string; name?: string }>(
        async () => {
          const result = await listBusinessTerms({ publishVersion, size: 200 })
          return result.status === "ok" ? result.data.records.map((item) => ({ code: item.termCode, name: item.canonicalName })) : []
        },
        warnings,
        "术语读取失败",
      ),
      safeList<{ name: string; comment?: string; domain?: string }>(
        async () => {
          const result = await listAssets({
            entityType: "SourceEntity",
            scope: "published",
            publishVersion,
            size: 300,
            includePayload: true,
          })
          if (result.status !== "ok") return []
          return result.data.records.map((row) => {
            const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
            return {
              name: String(payload.table ?? payload.name ?? row.assetId),
              assetId: row.assetId,
              comment: typeof payload.comment === "string" ? payload.comment : undefined,
              domain: typeof payload.domainCode === "string" ? payload.domainCode : undefined,
            }
          })
        },
        warnings,
        "表清单读取失败",
      ),
      safeList<{ name: string; code?: string }>(
        async () => {
          const result = await listAssets({
            entityType: "Metric",
            scope: "published",
            publishVersion,
            size: 300,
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
            size: 300,
            includePayload: true,
          })
          if (result.status !== "ok") return []
          return result.data.records.map((row) => {
            const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
            const type = typeof payload.type === "string" ? payload.type : undefined
            const comment = trimComment(payload.comment)
            return {
              id: row.assetId,
              name: String(payload.column ?? payload.name ?? row.assetId.split("/").pop() ?? row.assetId),
              ...(type ? { type } : {}),
              ...(payload.isPrimaryKey === true ? { pk: true } : {}),
              ...(payload.isPartition === true ? { part: true } : {}),
              ...(comment ? { comment } : {}),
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
    const tablesWithFields = tables.map((table) => ({
      ...table,
      fields: pickFields(fieldsByTable.get(table.assetId) ?? []),
    }))
    const selected = args.domain?.trim() || domains[0]?.code || "default"
    return {
      domain: selected,
      domains,
      tables: tablesWithFields.filter((table) => !args.domain || !table.domain || table.domain === args.domain),
      metrics,
      terms,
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
