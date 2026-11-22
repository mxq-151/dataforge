/**
 * S0.5 数据摸底（必跑、只读、有界）。
 *
 * 目标：在写需求之前，把「这个业务在平台上真实有什么」摊开——
 * 相关表、表结构/负责人/主题域、已有指标、质量摘要，以及可选的样例预览聚合。
 * 结果写入 `run 目录下的 data-inventory.json`，供后续候选目标与审查复用。
 *
 * 边界（写死在代码里，不指望模型记住远处的小字）：
 * - 只读：只走 `/api/asset/**` 与 `/api/metadata/indicators/**`，不写任何平台数据；
 * - 有界：检索 ≤3 次、表 ≤8 张、HTTP 调用总数 ≤14、单次 8s，预览 ≤2 张且默认关闭；
 * - 失败可降级：auth/unavailable/业务错误都落 status 与 gaps，不中断写作，也不编造；
 * - 预览只落聚合（行数/列名/空值数/去重数），**不落原始值**；
 * - 不默认传 env：env 按库名后缀过滤，无后缀库会被整体筛掉，容易误判成「没有数据」。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { nowIso, workPath, writeJsonAtomic } from "../lib/constants"
import { refreshRunState } from "../lib/run-state"
import {
  assetSearch,
  assetTableDetail,
  assetTableIndicators,
  assetTablePreview,
  assetTableQuality,
  type AssetIndicator,
  type AssetQualitySummary,
  type AssetSearchHit,
  type CatalogResult,
  type CatalogStatus,
} from "../lib/catalog"
import { budgetNote, spendAdvisory } from "../lib/budget"
import { toolFail, toolResult } from "../lib/result"

const MAX_SEARCHES = 3
const MAX_TABLES_DEFAULT = 5
const MAX_TABLES_LIMIT = 8
const MAX_INDICATOR_TABLES = 3
const MAX_QUALITY_TABLES = 3
const MAX_PREVIEWS = 2
const MAX_HTTP_CALLS = 14
const PREVIEW_LIMIT = 20
const MAX_KEY_COLUMNS = 8
const MAX_REQUEST_TEXT = 2_000

type InventoryStatus = "ok" | "partial" | CatalogStatus

type TableCandidate = {
  id: number
  ref: string
  name: string
  comment?: string
  topic?: string
  layerCode?: string
  domainCode?: string
  owner?: string
  via: "table" | "column"
}

type InventoryTable = {
  id: number
  ref: string
  name: string
  comment?: string
  topic?: string
  layerCode?: string
  domainCode?: string
  owner?: string
  database?: string
  table?: string
  storageEngine?: string
  datasourceName?: string
  rowCount?: number | null
  sizeBytes?: number | null
  partitionColumns?: string[]
  columnCount?: number
  keyColumns?: Array<{ name?: string; type?: string; comment?: string; partition?: boolean; primaryKey?: boolean }>
  detailStatus: "ok" | CatalogStatus
  detailError?: string
  via: "table" | "column"
}

type InventoryIndicator = {
  id?: number
  code?: string
  name: string
  topic?: string
  owner?: string
  fieldName?: string
  tableId?: number
  tableRef?: string
  source: "table" | "search"
}

type InventoryQuality = {
  tableId: number
  tableRef: string
  status: CatalogStatus
  ruleCount?: number
  enabledRuleCount?: number
  lastRunStatus?: string
  lastRunTime?: string
  errorCount?: number
  failCount?: number
  problemRuleCount?: number
  error?: string
}

type InventoryPreview = {
  tableId: number
  tableRef: string
  status: "ok" | "failed" | "skipped"
  rowCount?: number
  columnCount?: number
  columnStats?: Array<{ name: string; nullCount: number; distinctCount: number }>
  error?: string
  reason?: string
}

const STATUS_REQUIREMENTS: Record<string, string[]> = {
  unauthenticated: [
    "未登录或访问凭证已失效（缺少 token、token 无效或已过期）",
    "重新登录后重启 agent：token 只在进程启动时注入，运行中的进程不会自动刷新",
  ],
  forbidden: [
    "当前账号没有资产目录读取权限",
    "请与数据平台管理员申请资产目录读取授权后重试",
  ],
  // 兼容值：历史落盘数据未区分 401/403，给中性说明与两条排查路径。
  auth: [
    "认证或授权失败（历史记录未区分 401/403）",
    "重新登录并重启 agent；若仍失败，再申请资产目录读取授权",
  ],
  unavailable: ["确认 dataforge-server 可访问", "确认 DATAFORGE_API_HOST 已注入"],
  bad_request: ["检查关键词与检索参数"],
  conflict: ["刷新后重试，或确认表是否正在变更"],
  not_found: ["确认关键词是否正确"],
}

function isFatal(status: CatalogStatus): boolean {
  return status === "unauthenticated" || status === "forbidden" || status === "auth" || status === "unavailable"
}

function trim(value: string | undefined | null, limit = 200): string | undefined {
  if (!value) return undefined
  const text = String(value).replace(/\s+/g, " ").trim()
  if (!text) return undefined
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function uniqueKeywords(businessName: string, extra?: string[]): string[] {
  const values = [businessName, ...(extra ?? [])]
    .map((item) => item.trim())
    .filter(Boolean)
  return [...new Set(values)].slice(0, MAX_SEARCHES)
}

function tableRefOf(hit: AssetSearchHit): string {
  const subtitle = trim(hit.subtitle, 160)
  if (subtitle) return subtitle
  return hit.assetType === "column" ? `column#${hit.id ?? "?"}` : `table#${hit.id ?? hit.tableMetadataId ?? "?"}`
}

function candidateFromHit(hit: AssetSearchHit, via: "table" | "column"): TableCandidate | null {
  const id = via === "table" ? hit.id : hit.tableMetadataId
  if (typeof id !== "number") return null
  return {
    id,
    ref: tableRefOf(hit),
    name: trim(hit.title, 120) ?? tableRefOf(hit),
    owner: trim(hit.ownerName, 80),
    layerCode: trim(hit.layerCode, 40),
    domainCode: trim(hit.domainCode, 40),
    via,
  }
}

/** 预览只做聚合：不把任何原始值写入证据文件或返回值。 */
function aggregatePreview(tableId: number, tableRef: string, preview: { columns?: string[]; rows?: Array<Array<unknown>> }) {
  const columns = (preview.columns ?? []).map((name) => String(name))
  const rows = preview.rows ?? []
  const columnStats = columns.map((name, index) => {
    let nullCount = 0
    const distinct = new Set<string>()
    for (const row of rows) {
      const value = row[index]
      if (value === null || value === undefined || value === "") {
        nullCount += 1
        continue
      }
      distinct.add(String(value))
    }
    return { name, nullCount, distinctCount: distinct.size }
  })
  return {
    tableId,
    tableRef,
    status: "ok" as const,
    rowCount: rows.length,
    columnCount: columns.length,
    columnStats,
  }
}

export default tool({
  description:
    "S0.5 只读数据摸底：按业务词检索资产目录，读取相关表结构与负责人、已有指标、质量摘要，可选读取样例预览的聚合统计；"
    + "结果写入 run 目录下的 data-inventory.json。有界（检索≤3、表≤8、HTTP≤14、单次8s），预览默认关闭、质量摘要默认开启；"
    + "auth/unavailable/业务错误只降级不中断写作，禁止编造。",
  args: {
    businessName: z.string().min(1).describe("业务名称，作为首选检索词"),
    requestText: z.string().optional().describe("用户需求描述，仅用于落盘留痕，不直接当检索词"),
    keywords: z
      .array(z.string().min(1))
      .max(5)
      .optional()
      .describe("补充检索词（业务名之外，最多 2 个更稳），由编排器从需求描述提炼"),
    maxTables: z
      .number()
      .int()
      .min(1)
      .max(MAX_TABLES_LIMIT)
      .optional()
      .describe(`最多读取多少张表，默认 ${MAX_TABLES_DEFAULT}，上限 ${MAX_TABLES_LIMIT}`),
    includeQuality: z.boolean().optional().describe("是否读取质量摘要，默认 true"),
    includePreview: z.boolean().optional().describe("是否读取样例预览聚合，默认 false（依赖 Kyuubi 实际执行）"),
    env: z
      .string()
      .optional()
      .describe("仅在用户明确指定环境时传；env 按库名后缀过滤，无后缀库会被整体筛掉"),
  },
  async execute(args, context) {
    const root = context.directory
    const maxTables = Math.min(args.maxTables ?? MAX_TABLES_DEFAULT, MAX_TABLES_LIMIT)
    const includeQuality = args.includeQuality !== false
    const includePreview = args.includePreview === true
    const keywords = uniqueKeywords(args.businessName, args.keywords)
    spendAdvisory(root, { calls: 1 }, "data-inventory")

    if (keywords.length === 0) {
      const message = "businessName 与 keywords 均为空，无法摸底"
      return toolFail("E00_INVENTORY_BAD_REQUEST", message, {
        // dw-dev 同款兼容：老调用方仍读 `error`，新调用方读 `message`。
        error: message,
        status: "bad_request",
        source: "asset-catalog",
        keywords,
        file: null,
        budget: budgetNote(root),
        note: "先向用户确认业务名称，再调用 data-inventory。",
      })
    }

    let usedCalls = 0
    let budgetExhausted = false
    const errors: Array<{ scope: string; status: CatalogStatus; message?: string }> = []
    const gaps: string[] = []

    const takeCall = (scope: string): boolean => {
      if (usedCalls >= MAX_HTTP_CALLS) {
        budgetExhausted = true
        gaps.push(`HTTP 调用达到上限 ${MAX_HTTP_CALLS}，${scope} 未执行`)
        return false
      }
      usedCalls += 1
      return true
    }

    const recordFailure = (scope: string, result: CatalogResult<unknown>) => {
      errors.push({ scope, status: result.status, message: trim(result.error, 300) })
      if (isFatal(result.status)) gaps.push(`${scope} 不可用（${result.status}），已停止继续请求`)
    }

    // ── 1. 统一检索：table / column / indicator 一次拿全 ─────────────────
    const tableCandidates = new Map<number, TableCandidate>()
    const searchIndicators: InventoryIndicator[] = []
    let searchSucceeded = false
    let fatalStatus: CatalogStatus | null = null

    for (const keyword of keywords) {
      if (!takeCall(`检索「${keyword}」`)) break
      if (fatalStatus) break
      const result = await assetSearch({ keyword, types: ["table", "column", "indicator"], size: 10, env: args.env })
      if (result.status !== "ok" || !result.data) {
        recordFailure(`检索「${keyword}」`, result)
        if (isFatal(result.status)) fatalStatus = result.status
        continue
      }
      searchSucceeded = true

      for (const hit of result.data.tables ?? []) {
        const candidate = candidateFromHit(hit, "table")
        if (candidate && !tableCandidates.has(candidate.id)) tableCandidates.set(candidate.id, candidate)
      }
      for (const hit of result.data.columns ?? []) {
        const candidate = candidateFromHit(hit, "column")
        if (candidate && !tableCandidates.has(candidate.id)) tableCandidates.set(candidate.id, candidate)
      }
      for (const hit of result.data.indicators ?? []) {
        const name = trim(hit.title, 120)
        if (!name) continue
        if (searchIndicators.some((item) => item.id === hit.id)) continue
        searchIndicators.push({
          id: hit.id,
          name,
          owner: trim(hit.ownerName, 80),
          source: "search",
        })
      }
    }

    const selected = [...tableCandidates.values()].slice(0, maxTables)
    if (selected.length === 0 && searchSucceeded) {
      gaps.push(
        args.env
          ? `按 env=${args.env} 检索无命中：env 按库名后缀过滤，无后缀库会被整体筛掉，请确认是否应去掉 env 再查`
          : "未检索到相关表或指标：不要据此断言「没有数据」，把检索词与缺口登记到第 9 章",
      )
    }

    // ── 2. 表详情 ────────────────────────────────────────────────────────
    const tables: InventoryTable[] = []
    for (const candidate of selected) {
      if (!takeCall(`表详情 ${candidate.ref}`)) break
      const result = await assetTableDetail(candidate.id)
      if (result.status !== "ok" || !result.data) {
        recordFailure(`表详情 ${candidate.ref}`, result)
        tables.push({
          ...candidate,
          detailStatus: result.status,
          detailError: trim(result.error, 300),
        })
        continue
      }
      const detail = result.data
      const columns = detail.columns ?? []
      const keyColumns = [...columns]
        .sort((a, b) => Number(Boolean(b.isPrimaryKey)) - Number(Boolean(a.isPrimaryKey)) || Number(Boolean(b.isPartition)) - Number(Boolean(a.isPartition)))
        .slice(0, MAX_KEY_COLUMNS)
        .map((column) => ({
          name: trim(column.columnName, 80),
          type: trim(column.columnType, 40),
          comment: trim(column.columnComment ?? column.businessDesc, 100),
          partition: Boolean(column.isPartition),
          primaryKey: Boolean(column.isPrimaryKey),
        }))
      const database = trim(detail.databaseName, 120)
      const table = trim(detail.tableName, 120)
      tables.push({
        id: candidate.id,
        ref: database && table ? `${database}.${table}` : candidate.ref,
        name: trim(detail.tableComment, 160) ?? candidate.name,
        comment: trim(detail.tableComment, 200),
        topic: trim(detail.topic, 80) ?? candidate.topic,
        layerCode: trim(detail.layerCode, 40) ?? candidate.layerCode,
        domainCode: trim(detail.domainCode, 40) ?? candidate.domainCode,
        owner: trim(detail.businessOwner, 80) ?? trim(detail.techOwner, 80) ?? candidate.owner,
        database,
        table,
        storageEngine: trim(detail.storageEngine, 60),
        datasourceName: trim(detail.datasourceName, 120),
        rowCount: detail.rowCount ?? null,
        sizeBytes: detail.sizeBytes ?? null,
        partitionColumns: (detail.partitionColumns ?? []).slice(0, MAX_KEY_COLUMNS),
        columnCount: columns.length,
        keyColumns,
        detailStatus: "ok",
        via: candidate.via,
      })
    }

    // ── 3. 指标：表关联指标 + 检索命中的全局指标 ─────────────────────────
    const indicators: InventoryIndicator[] = []
    for (const indicator of searchIndicators) indicators.push(indicator)

    for (const table of tables.filter((item) => item.detailStatus === "ok").slice(0, MAX_INDICATOR_TABLES)) {
      if (!takeCall(`表指标 ${table.ref}`)) break
      const result = await assetTableIndicators(table.id)
      if (result.status !== "ok") {
        recordFailure(`表指标 ${table.ref}`, result)
        continue
      }
      // 指标表当前可能为 0 行：空数组/空 data 都是正常，不是失败。
      for (const item of (result.data ?? []) as AssetIndicator[]) {
        const name = trim(item.name, 120)
        if (!name) continue
        if (indicators.some((existing) => existing.id === item.id && existing.tableId === table.id)) continue
        indicators.push({
          id: item.id,
          code: trim(item.code, 80),
          name,
          topic: trim(item.topic, 80),
          owner: trim(item.businessOwner, 80),
          fieldName: trim(item.fieldName, 80),
          tableId: table.id,
          tableRef: table.ref,
          source: "table",
        })
      }
    }

    // ── 4. 质量摘要（默认开启）──────────────────────────────────────────
    const quality: InventoryQuality[] = []
    if (includeQuality) {
      for (const table of tables.filter((item) => item.detailStatus === "ok").slice(0, MAX_QUALITY_TABLES)) {
        if (!takeCall(`质量摘要 ${table.ref}`)) break
        const result = await assetTableQuality(table.id)
        if (result.status !== "ok") {
          recordFailure(`质量摘要 ${table.ref}`, result)
          quality.push({ tableId: table.id, tableRef: table.ref, status: result.status, error: trim(result.error, 300) })
          continue
        }
        // 质检规则表当前可能为 0 行：空摘要按 0 条规则处理，正常。
        const summary = (result.data ?? {}) as AssetQualitySummary
        quality.push({
          tableId: table.id,
          tableRef: table.ref,
          status: "ok",
          ruleCount: summary.ruleCount ?? 0,
          enabledRuleCount: summary.enabledRuleCount ?? 0,
          lastRunStatus: trim(summary.lastRunStatus, 40),
          lastRunTime: trim(summary.lastRunTime, 40),
          errorCount: summary.errorCount ?? 0,
          failCount: summary.failCount ?? 0,
          problemRuleCount: summary.problemRuleCount ?? 0,
        })
      }
    }

    // ── 5. 样例预览（默认关闭；只落聚合）─────────────────────────────────
    const previews: InventoryPreview[] = []
    if (includePreview) {
      for (const table of tables.filter((item) => item.detailStatus === "ok").slice(0, MAX_PREVIEWS)) {
        if (!takeCall(`样例预览 ${table.ref}`)) {
          previews.push({ tableId: table.id, tableRef: table.ref, status: "skipped", reason: "budget" })
          continue
        }
        const result = await assetTablePreview(table.id, { limit: PREVIEW_LIMIT })
        if (result.status !== "ok" || !result.data) {
          recordFailure(`样例预览 ${table.ref}`, result)
          // 预览依赖 Kyuubi 实际执行：失败不等于表为空。
          previews.push({
            tableId: table.id,
            tableRef: table.ref,
            status: "failed",
            error: trim(result.error, 300),
          })
          continue
        }
        previews.push(aggregatePreview(table.id, table.ref, result.data))
      }
    }

    // ── 6. 统一证据条目：供后续候选目标/审查引用，避免各处再拼 ───────────
    const evidence = [
      ...tables
        .filter((table) => table.detailStatus === "ok")
        .map((table) => ({
          kind: "table" as const,
          id: table.id,
          ref: table.ref,
          name: table.name,
          reason: table.comment ?? table.topic ?? "表详情可读",
        })),
      ...indicators.map((item) => ({
        kind: "indicator" as const,
        id: item.id,
        ref: item.code ?? item.name,
        name: item.name,
        reason: item.tableRef ? `关联表 ${item.tableRef}` : "统一检索命中",
      })),
      ...quality
        .filter((item) => item.status === "ok")
        .map((item) => ({
          kind: "quality" as const,
          id: item.tableId,
          ref: item.tableRef,
          name: "质量摘要",
          reason: `规则 ${item.ruleCount ?? 0} 条，待处理问题 ${item.problemRuleCount ?? 0} 条`,
        })),
      ...previews
        .filter((item) => item.status === "ok")
        .map((item) => ({
          kind: "preview" as const,
          id: item.tableId,
          ref: item.tableRef,
          name: "样例预览",
          reason: `返回 ${item.rowCount ?? 0} 行 / ${item.columnCount ?? 0} 列（仅聚合）`,
        })),
    ]

    // ── 7. 汇总状态与落盘 ───────────────────────────────────────────────
    let status: InventoryStatus
    if (!searchSucceeded) {
      status = fatalStatus ?? (errors[0]?.status ?? "unavailable")
    } else if (errors.length > 0 || budgetExhausted) {
      status = "partial"
    } else {
      status = "ok"
    }

    const stats = {
      tableCount: tables.length,
      indicatorCount: indicators.length,
      qualityCount: quality.length,
      previewCount: previews.filter((item) => item.status === "ok").length,
      evidenceCount: evidence.length,
      httpCalls: usedCalls,
      httpCallLimit: MAX_HTTP_CALLS,
      budgetExhausted,
    }

    if (status === "partial") {
      gaps.push("部分数据未取全（接口失败或预算耗尽）：按已获取的数据继续，并把未核实项登记第 9 章")
    }

    const full = {
      businessName: args.businessName,
      requestText: (args.requestText ?? "").replace(/\r\n?/g, "\n").trim().slice(0, MAX_REQUEST_TEXT),
      queriedAt: nowIso(),
      source: "asset-catalog" as const,
      status,
      env: args.env ?? null,
      keywords,
      stats,
      tables,
      indicators,
      quality,
      previews,
      evidence,
      errors,
      gaps,
    }
    writeJsonAtomic(workPath(root, "data-inventory.json"), full)
    refreshRunState(root)

    const requirements = STATUS_REQUIREMENTS[status] ?? []

    return toolResult({
      ok: status === "ok" || status === "partial",
      status,
      source: "asset-catalog",
      env: args.env ?? null,
      keywords,
      file: workPath(root, "data-inventory.json"),
      stats,
      budget: budgetNote(root),
      tables: tables.slice(0, MAX_TABLES_LIMIT).map((table) => ({
        id: table.id,
        ref: table.ref,
        name: table.name,
        comment: table.comment,
        topic: table.topic,
        layerCode: table.layerCode,
        domainCode: table.domainCode,
        owner: table.owner,
        rowCount: table.rowCount,
        columnCount: table.columnCount,
        keyColumns: table.keyColumns?.slice(0, 5),
        detailStatus: table.detailStatus,
        via: table.via,
      })),
      indicators: indicators.slice(0, 8).map((item) => ({
        id: item.id,
        name: item.name,
        topic: item.topic,
        owner: item.owner,
        tableRef: item.tableRef,
        source: item.source,
      })),
      quality: quality.slice(0, 5).map((item) => ({
        tableRef: item.tableRef,
        status: item.status,
        ruleCount: item.ruleCount,
        problemRuleCount: item.problemRuleCount,
        lastRunStatus: item.lastRunStatus,
        error: item.error,
      })),
      previews: previews.slice(0, MAX_PREVIEWS).map((item) => ({
        tableRef: item.tableRef,
        status: item.status,
        rowCount: item.rowCount,
        columnCount: item.columnCount,
        columnStats: item.columnStats?.slice(0, 6),
        error: item.error,
        reason: item.reason,
      })),
      evidence: evidence.slice(0, 12),
      errors: errors.slice(0, 5),
      gaps: gaps.slice(0, 8),
      requirements,
      note:
        status === "ok"
          ? "已写入 run 目录下的 data-inventory.json；表名/字段名仅供理解与落数判断，禁止写进需求正文（R15）。"
          : status === "partial"
            ? "已写入 run 目录下的 data-inventory.json；部分数据未取全（接口失败或预算耗尽），未核实项需登记第 9 章，表名/字段名不得写进正文（R15）。"
            : "数据摸底不可用：不要中断写作，按用户口述继续，并把未能核实的源系统/指标登记第 9 章。",
    })
  },
})
