/** code 模式复合工具（02 §3.1）：metricDevKit / tableSchema / qualityKit / lineageOf。
 * 聚合展开 = 发布快照行内 payload；computation.operands 的 fromField 做字段路径展开导航。
 */
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { OntologyClient, OntologyEntityVO } from "./client"

async function fetchAll(client: OntologyClient, entityType: string, opts?: { publishVersion?: number; includePayload?: boolean }): Promise<OntologyEntityVO[]> {
  const out: OntologyEntityVO[] = []
  const limit = 100
  for (let offset = 0; ; offset += limit) {
    const page = await client.publishedAssets({ entityType, publishVersion: opts?.publishVersion, offset, limit, includePayload: opts?.includePayload ?? true })
    const rows = page.list
    out.push(...rows)
    if (rows.length < limit) break
  }
  return out
}

function requireOne(rows: OntologyEntityVO[], entityId: string): OntologyEntityVO {
  const hit = rows.find((r) => r.entityId === entityId)
  if (!hit) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `发布快照中不存在实体: ${entityId}`)
  return hit
}

/** fromField（{表}/{列}）展开：字段类型 + 表清单。 */
async function expandFromFields(client: OntologyClient, fromFields: string[], publishVersion?: number): Promise<{ fields: OntologyEntityVO[]; tables: OntologyEntityVO[] }> {
  const tableIds = [...new Set(fromFields.map((f) => f.split("/")[0]).filter((v): v is string => Boolean(v)))]
  const sourceFields = await fetchAll(client, "SourceField", { publishVersion })
  const tables = await fetchAll(client, "SourceEntity", { publishVersion })
  const fields = sourceFields.filter((f) => fromFields.includes(f.entityId))
  return { fields, tables: tables.filter((t) => tableIds.includes(t.entityId)) }
}

/** 指标开发套件：指标卡 + 操作数字段展开 + 清洗规则（CleaningRule，清洗版本在 payload.cleaningVersion）+ 可切维度。 */
export async function metricDevKit(client: OntologyClient, metricId: string, publishVersion?: number): Promise<Record<string, unknown>> {
  const metrics = await fetchAll(client, "Metric", { publishVersion })
  const metric = requireOne(metrics, metricId)
  const payload = metric.payload ?? {}
  const fromFields: string[] = []
  const operands = (payload["computation"] as Record<string, unknown> | undefined)?.["operands"] as Record<string, unknown> | undefined
  for (const op of Object.values(operands ?? {})) {
    for (const f of ((op as Record<string, unknown>)?.["fromField"] as string[] | undefined) ?? []) fromFields.push(f)
  }
  const timeBinding = payload["timeBinding"] as { eventTimeField?: string } | undefined
  if (timeBinding?.eventTimeField) fromFields.push(timeBinding.eventTimeField)

  const expanded = fromFields.length > 0 ? await expandFromFields(client, fromFields, publishVersion) : { fields: [], tables: [] }

  const relations = metric.relations ?? {}
  const usesCleaning = toList(relations["usesCleaning"])
  const sliceableBy = toList(relations["sliceableBy"])
  const cleanings = usesCleaning.length > 0 ? (await fetchAll(client, "CleaningRule", { publishVersion })).filter((c) => usesCleaning.includes(c.entityId)) : []
  const dims = sliceableBy.length > 0 ? (await fetchAll(client, "Dimension", { publishVersion })).filter((d) => sliceableBy.includes(d.entityId)) : []

  return {
    metric,
    operandFields: expanded.fields,
    sourceTables: expanded.tables,
    cleaningRules: cleanings,
    dimensions: dims,
    baseline: publishVersion,
  }
}

/** 表 schema 套件：表卡 + 字段清单（分区列标注）。 */
export async function tableSchema(client: OntologyClient, tableId: string, publishVersion?: number): Promise<Record<string, unknown>> {
  const tables = await fetchAll(client, "SourceEntity", { publishVersion })
  const table = requireOne(tables, tableId)
  const fields = (await fetchAll(client, "SourceField", { publishVersion })).filter((f) => f.entityId.startsWith(`${tableId}/`))
  const partitionKeys = ((table.payload ?? {})["partitionKeys"] as string[] | undefined) ?? []
  return {
    table,
    fields: fields.map((f) => ({ ...f, isPartitionKey: partitionKeys.includes(((f.payload ?? {})["column"] as string | undefined) ?? "") })),
    uniqueKeys: (table.payload ?? {})["uniqueKeys"],
    baseline: publishVersion,
  }
}

/** 质检套件：某表（或全部）QualityRule 清单 + remediation。 */
export async function qualityKit(client: OntologyClient, tableId?: string, publishVersion?: number): Promise<Record<string, unknown>> {
  const rules = await fetchAll(client, "QualityRule", { publishVersion })
  const filtered = tableId ? rules.filter((r) => toList(r.relations?.["on"]).some((t) => t === tableId || t.startsWith(`${tableId}/`))) : rules
  return { rules: filtered, baseline: publishVersion }
}

/** 血缘导航：某表的上下游边 + 相邻表。 */
export async function lineageOf(client: OntologyClient, tableId: string, publishVersion?: number): Promise<Record<string, unknown>> {
  const edges = await fetchAll(client, "LineageEdge", { publishVersion })
  const upstream = edges.filter((e) => downstreamOf(e) === tableId)
  const downstream = edges.filter((e) => upstreamOf(e) === tableId)
  const neighborIds = [...new Set([...upstream.map(upstreamOf), ...downstream.map(downstreamOf)].filter((v) => v && v !== tableId))]
  const tables = neighborIds.length > 0 ? (await fetchAll(client, "SourceEntity", { publishVersion })).filter((t) => neighborIds.includes(t.entityId)) : []
  return { upstream, downstream, neighbors: tables, baseline: publishVersion }
}

function toList(value: string | string[] | null | undefined): string[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}
function upstreamOf(edge: OntologyEntityVO): string {
  return String((edge.payload ?? {})["upstreamTable"] ?? "")
}
function downstreamOf(edge: OntologyEntityVO): string {
  return String((edge.payload ?? {})["downstreamTable"] ?? "")
}
