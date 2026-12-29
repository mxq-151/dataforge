/** code 任务包组装器（02 §4）：结构化输入包，stale 组装期阻断，transitionalEntities 白名单。 */
import fs from "node:fs"
import path from "node:path"
import type { WarehouseDesign } from "@dataforge/contracts"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { VdsStore } from "../vds/store"
import type { SemspecClient, SemspecEntityVO } from "../gateway/client"
import { listWorkspaceFiles } from "../../shared/workspace-paths"
import { readWorkspaceTableSchemas, type TargetTableSchema } from "./target-schema"

export interface TaskPackageInput {
  task: string
  runId?: string
  /** 关注实体（metricId / tableId 等）；缺省 = 全量相关。 */
  metricId?: string
  tableId?: string
  /** 开发基准发布版本；缺省取 /releases/current。 */
  publishVersion?: number
  /** 过渡名单：允许消费的未发布实体（默认空）。 */
  transitionalEntities?: string[]
}

export interface CodeBaseline {
  file: string
  version: number
  outline: Array<{ blockId: string; segmentId: string; lineStart: number; lineEnd: number; entityAnchors: string[] }>
}

export interface TaskPackage {
  runId?: string
  task: string
  baseline: { publishVersion: number; schemaVersion?: string | null }
  entities: {
    metrics: SemspecEntityVO[]
    tables: SemspecEntityVO[]
    fields: SemspecEntityVO[]
    cleaning: SemspecEntityVO[]
    dimensions: SemspecEntityVO[]
    qualityRules: SemspecEntityVO[]
    lineage: SemspecEntityVO[]
  }
  codeBaseline?: CodeBaseline
  userEdits: ReturnType<VdsStore["getUserEdits"]>
  transitionalEntities: string[]
  /** 引擎权威值（目标表 SourceEntity.payload.engine；缺失时 undefined → 任务包显式标注）。 */
  engine?: string
  /** 数仓设计段（来自已验证设计文档模型 design；分层、物理表映射与规则元数据映射的唯一权威）。 */
  design?: WarehouseDesign
  /** 工作区 ddl/ 产物解析出的目标表 schema（列/主键/分区/外键），供 SQL 输出列对齐。 */
  tableSchemas?: TargetTableSchema[]
  warnings: string[]
}

/** CleaningRule 实体（payload.cleaningVersion 等属性）→ 模板/骨架消费的清洗规则元数据卡片。 */
export interface CleaningRuleMeta {
  entityId: string
  ruleCode: string
  name?: string
  action?: string
  cleaningVersion?: string
  executionOrder?: number
  sourceTable?: string
  target?: { level?: string; fields?: string[] }
  params?: Record<string, unknown>
  remark?: string
}

export function cleaningRuleMeta(entity: SemspecEntityVO): CleaningRuleMeta {
  const payload = (entity.payload ?? {}) as Record<string, unknown>
  const codeFromId = entity.entityId.replace(/^cleaning:/i, "").split("/").filter(Boolean).pop() ?? entity.entityId
  const ruleCode = typeof payload.ruleCode === "string" && payload.ruleCode.trim()
    ? payload.ruleCode.trim()
    : codeFromId
  const targetRaw = payload.target && typeof payload.target === "object"
    ? payload.target as Record<string, unknown>
    : undefined
  const relationFields = entity.relations?.["targetsField"]
  const fieldsRaw = Array.isArray(targetRaw?.fields)
    ? targetRaw.fields.map(String)
    : Array.isArray(relationFields)
      ? relationFields.map(String)
      : typeof relationFields === "string"
        ? [relationFields]
        : []
  const action = typeof payload.action === "string" ? payload.action : undefined
  const level = typeof targetRaw?.level === "string"
    ? targetRaw.level
    : action === "filter-rows"
      ? "row"
      : action === "dedupe"
        ? "row"
        : "field"
  const params = payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)
    ? payload.params as Record<string, unknown>
    : undefined
  const executionOrder = typeof payload.executionOrder === "number"
    ? payload.executionOrder
    : typeof payload.executionOrder === "string" && /^\d+$/.test(payload.executionOrder)
      ? Number(payload.executionOrder)
      : undefined
  return {
    entityId: entity.entityId,
    ruleCode,
    ...(typeof payload.name === "string" ? { name: payload.name } : {}),
    ...(action ? { action } : {}),
    ...(typeof payload.cleaningVersion === "string" ? { cleaningVersion: payload.cleaningVersion } : {}),
    ...(executionOrder !== undefined ? { executionOrder } : {}),
    ...(typeof payload.sourceTable === "string" ? { sourceTable: payload.sourceTable } : {}),
    target: { level, ...(fieldsRaw.length ? { fields: fieldsRaw } : {}) },
    ...(params ? { params } : {}),
    ...(typeof payload.remark === "string" ? { remark: payload.remark } : {}),
  }
}

const CODE_DIRS = ["sql", "ddl", "spark-app", "flink-app"]

async function fetchAllPublished(client: SemspecClient, entityType: string, publishVersion?: number): Promise<SemspecEntityVO[]> {
  const out: SemspecEntityVO[] = []
  const limit = 100
  for (let offset = 0; ; offset += limit) {
    const page = await client.publishedAssets({ entityType, publishVersion, offset, limit, includePayload: true })
    const rows = page.list
    out.push(...rows)
    if (rows.length < limit) break
  }
  return out
}

/** 代码基线定位：扫描代码目录中 @entity 锚定命中关注实体的文件（取最新版本）。 */
export function locateCodeBaseline(store: VdsStore, root: string, entityIds: string[]): CodeBaseline | undefined {
  const wanted = new Set(entityIds)
  let best: { file: string; hits: number } | undefined
  for (const dir of CODE_DIRS) {
    const absDir = path.join(root, dir)
    if (!fs.existsSync(absDir)) continue
    for (const file of listWorkspaceFiles(root, dir)) {
      const rel = path.relative(root, file).split(path.sep).join("/")
      try {
        const parsed = store.parse(rel, fs.readFileSync(file, "utf8"))
        const hits = parsed.code!.segments.reduce((n, seg) => n + seg.entityAnchors.filter((e) => wanted.has(e)).length, 0)
        if (hits > 0 && (!best || hits > best.hits)) best = { file: rel, hits }
      } catch {
        // 不可解析跳过
      }
    }
  }
  if (!best) return undefined
  const outline = store.codeOutline(best.file)
  return {
    file: best.file,
    version: store.latestVersion(best.file)?.version ?? 0,
    outline: outline.segments.map((s) => ({ blockId: s.blockId, segmentId: s.segmentId ?? "", lineStart: s.lineStart, lineEnd: s.lineEnd, entityAnchors: s.entityAnchors ?? [] })),
  }
}

/** 组装任务包：任一输入实体 stale → SEMSPEC_ENTITY_STALE 阻断（02 §7 W6）。 */
export async function buildTaskPackage(
  store: VdsStore,
  client: SemspecClient,
  opts: TaskPackageInput & { workspaceRoot: string; currentPublishVersion?: number; schemaVersion?: string | null },
): Promise<TaskPackage> {
  const publishVersion = opts.publishVersion ?? opts.currentPublishVersion ?? (await client.publishCurrent()).publishVersion

  const [metrics, tables, fields, cleaning, dimensions, qualityRules, lineage] = await Promise.all([
    fetchAllPublished(client, "Metric", publishVersion),
    fetchAllPublished(client, "SourceEntity", publishVersion),
    fetchAllPublished(client, "SourceField", publishVersion),
    fetchAllPublished(client, "CleaningRule", publishVersion),
    fetchAllPublished(client, "Dimension", publishVersion),
    fetchAllPublished(client, "QualityRule", publishVersion),
    fetchAllPublished(client, "LineageEdge", publishVersion),
  ])

  // 关注实体过滤
  const focusMetrics = opts.metricId ? metrics.filter((m) => m.entityId === opts.metricId) : metrics
  if (opts.metricId && focusMetrics.length === 0 && !(opts.transitionalEntities ?? []).includes(opts.metricId)) {
    throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `发布快照 v${publishVersion} 中不存在指标 ${opts.metricId}（未发布实体仅在 transitionalEntities 名单内可见）`)
  }
  const focusTables = opts.tableId ? tables.filter((t) => t.entityId === opts.tableId) : tables

  // 关联展开：metrics → usesCleaning/sliceableBy；tables → fields
  const usedCleaningIds = new Set(focusMetrics.flatMap((m) => toList(m.relations?.["usesCleaning"])))
  const usedDimIds = new Set(focusMetrics.flatMap((m) => toList(m.relations?.["sliceableBy"])))
  const tableIds = new Set(focusTables.map((t) => t.entityId))

  // stale 组装期阻断
  const staleEntities = [...new Set([...focusMetrics, ...focusTables, ...cleaning].filter((e) => isStale(store, e.entityId)).map((e) => e.entityId))]
  if (staleEntities.length > 0) {
    throw new ToolFailure(ErrCodes.SEMSPEC_ENTITY_STALE, "任务包内存在 stale 实体（用户手改文档未回写），请回 docs-agent 重新校验/升版后解除", {
      details: { staleEntities },
    })
  }

  // transitionalEntities：名单内未发布实体经工作区头可见
  const transitional = (opts.transitionalEntities ?? [])
    .filter((id) => !tableIds.has(id))
    .map((id) => ({ id, head: undefined as SemspecEntityVO | undefined }))
  for (const t of transitional) {
    t.head = await client.assetDetail(t.id).catch(() => undefined)
  }

  const warnings: string[] = []
  const targetTables = focusTables.filter((t) => t.entityId.startsWith("dwd") || t.entityId.startsWith("dws") || t.entityId.startsWith("ads"))
  const engine = targetTables[0] ? ((targetTables[0].payload ?? {})["engine"] as string | undefined) : undefined
  if (targetTables.length > 0 && !engine) {
    warnings.push(`目标表 ${targetTables[0].entityId} payload.engine 未回填（R-E1 warn），任务包未标注引擎，须由用户指定`)
  }

  const package_: TaskPackage = {
    runId: opts.runId,
    task: opts.task,
    baseline: { publishVersion, schemaVersion: opts.schemaVersion },
    entities: {
      metrics: focusMetrics,
      tables: focusTables,
      fields: fields.filter((f) => [...tableIds].some(tableId => f.entityId.startsWith(`${tableId}/`))),
      cleaning: cleaning.filter((c) => usedCleaningIds.has(c.entityId)),
      dimensions: dimensions.filter((d) => usedDimIds.has(d.entityId)),
      qualityRules: qualityRules.filter((q) => toList(q.relations?.["on"]).some((on) =>
        tableIds.has(on) ||
        [...tableIds].some(tableId => on.startsWith(`${tableId}/`)) ||
        on.startsWith("dwd_") || on.startsWith("dws_"),
      )),
      lineage: lineage.filter((e) => tableIds.has(upstream(e)) || tableIds.has(downstream(e))),
    },
    userEdits: [],
    transitionalEntities: transitional.map((t) => t.id),
    engine,
    tableSchemas: Object.values(readWorkspaceTableSchemas(opts.workspaceRoot)),
    warnings,
  }

  // 代码基线 + 用户手改
  const anchorEntityIds = [...focusMetrics.map((m) => m.entityId), ...tableIds, ...usedCleaningIds]
  const codeBaseline = locateCodeBaseline(store, opts.workspaceRoot, anchorEntityIds)
  if (codeBaseline) {
    package_.codeBaseline = codeBaseline
    package_.userEdits = store.getUserEdits(codeBaseline.file)
  }
  return package_
}

function isStale(store: VdsStore, entityId: string): boolean {
  return store.anchors({ entityId }).some((a) => a.stale === true)
}

function toList(value: string | string[] | null | undefined): string[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}
function upstream(edge: SemspecEntityVO): string {
  return String((edge.payload ?? {})["upstreamTable"] ?? "")
}
function downstream(edge: SemspecEntityVO): string {
  return String((edge.payload ?? {})["downstreamTable"] ?? "")
}
