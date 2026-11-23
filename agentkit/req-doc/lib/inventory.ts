/**
 * 数据摸底引擎：检索/详情/指标/质量/预览/evidence/status 计算。
 *
 * 与 run 解耦：不读写 `workPath`、不依赖 active run，供两处复用：
 * - `data-inventory`（业务 run，S0.5 必跑）；
 * - `probe-catalog`（临时探索 run，只需要库名/主题词/关键词）。
 *
 * 边界不变：只读、有界、失败可降级、预览只落聚合、禁止编造。
 */
import { nowIso } from "./constants"
import { groupInventoryDomains, type DomainGroup } from "./domains"
import {
  assetSearch,
  searchTables,
  assetTableDetail,
  assetTableIndicators,
  assetTablePreview,
  assetTableQuality,
  type AssetIndicator,
  type AssetQualitySummary,
  type AssetSearchHit,
  type CatalogResult,
  type CatalogStatus,
  type TableCandidate,
} from "./catalog"

export const MAX_SEARCHES = 5
export const SEARCH_SIZE = 50
export const MAX_CANDIDATES = 50
export const MAX_TABLES_DEFAULT = 10
export const MAX_TABLES_LIMIT = 25
const MAX_INDICATOR_TABLES = 3
const MAX_QUALITY_TABLES = 3
const MAX_PREVIEWS = 2
/** 按库路径：1 次检索 + 25 次详情 + 3 次指标 + 3 次质量；关键词路径的检索次数从同一预算扣减。 */
export const MAX_HTTP_CALLS = 1 + MAX_TABLES_LIMIT + MAX_INDICATOR_TABLES + MAX_QUALITY_TABLES
const PREVIEW_LIMIT = 20
const MAX_KEY_COLUMNS = 8
export const MAX_REQUEST_TEXT = 2_000

export type InventoryStatus = "ok" | "partial" | CatalogStatus

export type InventoryTableCandidate = {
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

export type InventoryTable = {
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

export type InventoryIndicator = {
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

export type InventoryQuality = {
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

export type InventoryPreview = {
  tableId: number
  tableRef: string
  status: "ok" | "failed" | "skipped"
  rowCount?: number
  columnCount?: number
  columnStats?: Array<{ name: string; nullCount: number; distinctCount: number }>
  error?: string
  reason?: string
}

export type InventoryEvidence = {
  kind: "table" | "indicator" | "quality" | "preview"
  id?: number
  ref: string
  name: string
  reason: string
}

export type InventoryTruncation = {
  /** 单关键词单次检索请求上限；达到即标记可能被截断。 */
  searchSize: number
  maxSearches: number
  maxTables: number
  candidateCount: number
  returnedTableCount: number
  candidatesReturned: number
  candidatesTruncated: boolean
  tablesTruncated: boolean
  searchHitLimitReached: boolean
  httpCallLimit: number
  /** 按库枚举的库名；仅当 databaseName 参与检索时有值。 */
  databaseName: string | null
  /** 按库枚举走的接口；retrieval 表示 /api/agent/retrieval/tables。 */
  databaseVia: "retrieval" | null
  /** 按库检索返回的表是否带 asset id（带 id 才能继续读详情）。 */
  databaseDetailAvailable: boolean
  /** 按库检索返回但缺少 id、只能列名不能读详情的条目数。 */
  databaseItemsWithoutId: number
}

export type InventoryFile = {
  businessName: string
  requestText: string
  queriedAt: string
  source: "asset-catalog"
  status: InventoryStatus
  env: string | null
  keywords: string[]
  stats: {
    tableCount: number
    candidateCount: number
    indicatorCount: number
    qualityCount: number
    previewCount: number
    evidenceCount: number
    domainCount: number
    httpCalls: number
    httpCallLimit: number
    budgetExhausted: boolean
  }
  candidates: InventoryTableCandidate[]
  truncation: InventoryTruncation
  tables: InventoryTable[]
  /** 主题域划分：按 topic/domainCode/表注释聚类，每张表带归属依据。 */
  domains: DomainGroup[]
  indicators: InventoryIndicator[]
  quality: InventoryQuality[]
  previews: InventoryPreview[]
  evidence: InventoryEvidence[]
  errors: Array<{ scope: string; status: CatalogStatus; message?: string }>
  gaps: string[]
}

export type CollectInventoryOptions = {
  keywords: string[]
  /** 按库枚举的库名；走 /api/agent/retrieval/tables，而不是 assetSearch 关键词。 */
  databaseName?: string
  businessName?: string
  requestText?: string
  env?: string
  maxTables?: number
  includeQuality?: boolean
  includePreview?: boolean
  /** 预算记账回调；probe 模式不占用业务 run 预算时可不传。 */
  spend?: (label: string) => void
}

export type CollectInventoryResult = {
  full: InventoryFile
  payload: {
    status: InventoryStatus
    source: "asset-catalog"
    env: string | null
    keywords: string[]
    stats: InventoryFile["stats"]
    candidates: Array<Record<string, unknown>>
    truncation: InventoryTruncation
    tables: Array<Record<string, unknown>>
    domains: Array<{
      name: string
      code: string
      tableCount: number
      weak?: boolean
      weakReason?: string
      mergedFrom?: string[]
      tables: Array<{ ref: string; basis: string; reason: string; sourceDomain?: string }>
    }>
    indicators: Array<Record<string, unknown>>
    quality: Array<Record<string, unknown>>
    previews: Array<Record<string, unknown>>
    evidence: InventoryEvidence[]
    errors: Array<{ scope: string; status: CatalogStatus; message?: string }>
    gaps: string[]
    requirements: string[]
    note: string
  }
}

export const STATUS_REQUIREMENTS: Record<string, string[]> = {
  unauthenticated: [
    "未登录或访问凭证已失效（缺少 token、token 无效或已过期）",
    "重新登录后重启 agent：token 只在进程启动时注入，运行中的进程不会自动刷新",
  ],
  forbidden: ["当前账号没有资产目录读取权限", "请与数据平台管理员申请资产目录读取授权后重试"],
  auth: [
    "认证或授权失败（历史记录未区分 401/403）",
    "重新登录并重启 agent；若仍失败，再申请资产目录读取授权",
  ],
  unavailable: ["确认 dataforge-server 可访问", "确认 DATAFORGE_API_HOST 已注入"],
  bad_request: ["检查关键词与检索参数"],
  conflict: ["刷新后重试，或确认表是否正在变更"],
  not_found: ["确认关键词是否正确"],
}

export function isFatal(status: CatalogStatus): boolean {
  return status === "unauthenticated" || status === "forbidden" || status === "auth" || status === "unavailable"
}

function trim(value: string | undefined | null, limit = 200): string | undefined {
  if (!value) return undefined
  const text = String(value).replace(/\s+/g, " ").trim()
  if (!text) return undefined
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export function normalizeKeywords(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.map((item) => (item ?? "").trim()).filter(Boolean))].slice(0, MAX_SEARCHES)
}

function tableRefOf(hit: AssetSearchHit): string {
  const subtitle = trim(hit.subtitle, 160)
  if (subtitle) return subtitle
  return hit.assetType === "column" ? `column#${hit.id ?? "?"}` : `table#${hit.id ?? hit.tableMetadataId ?? "?"}`
}

function candidateFromHit(hit: AssetSearchHit, via: "table" | "column"): InventoryTableCandidate | null {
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

/** 按库检索（retrieval）命中的表：id 与 asset 表详情同源，可直接继续读详情。 */
function candidateFromRetrieval(item: TableCandidate): InventoryTableCandidate | null {
  if (typeof item.id !== "number") return null
  const database = trim(item.database, 120)
  const table = trim(item.table ?? item.name, 160)
  const ref = database && table ? `${database}.${table}` : table ?? `table#${item.id}`
  return {
    id: item.id,
    ref,
    name: table ?? ref,
    comment: trim(item.comment, 200),
    layerCode: trim(item.layerCode, 40),
    domainCode: trim(item.domainCode, 40),
    via: "table",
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

export function inventoryPayload(full: InventoryFile): CollectInventoryResult["payload"] {
  const status = full.status
  return {
    status,
    source: "asset-catalog" as const,
    env: full.env,
    keywords: full.keywords,
    stats: full.stats,
    candidates: full.candidates.slice(0, MAX_CANDIDATES).map((item) => ({
      id: item.id,
      ref: item.ref,
      name: item.name,
      owner: item.owner,
      layerCode: item.layerCode,
      domainCode: item.domainCode,
      via: item.via,
    })),
    truncation: full.truncation,
    tables: full.tables.slice(0, MAX_TABLES_LIMIT).map((table) => ({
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
    domains: full.domains.slice(0, 12).map((domain) => ({
      name: domain.name,
      code: domain.code,
      tableCount: domain.tables.length,
      ...(domain.weak ? { weak: true, weakReason: domain.weakReason } : {}),
      ...(domain.mergedFrom?.length ? { mergedFrom: domain.mergedFrom } : {}),
      tables: domain.tables.slice(0, 6).map((table) => ({
        ref: table.ref,
        basis: table.basis,
        reason: table.reason,
        ...(table.sourceDomain ? { sourceDomain: table.sourceDomain } : {}),
      })),
    })),
    indicators: full.indicators.slice(0, 8).map((item) => ({
      id: item.id,
      name: item.name,
      topic: item.topic,
      owner: item.owner,
      tableRef: item.tableRef,
      source: item.source,
    })),
    quality: full.quality.slice(0, 5).map((item) => ({
      tableRef: item.tableRef,
      status: item.status,
      ruleCount: item.ruleCount,
      problemRuleCount: item.problemRuleCount,
      lastRunStatus: item.lastRunStatus,
      error: item.error,
    })),
    previews: full.previews.slice(0, MAX_PREVIEWS).map((item) => ({
      tableRef: item.tableRef,
      status: item.status,
      rowCount: item.rowCount,
      columnCount: item.columnCount,
      columnStats: item.columnStats?.slice(0, 6),
      error: item.error,
      reason: item.reason,
    })),
    evidence: full.evidence.slice(0, 12),
    errors: full.errors.slice(0, 5),
    gaps: full.gaps.slice(0, 8),
    requirements: STATUS_REQUIREMENTS[status] ?? [],
    note:
      status === "ok"
        ? "已写入 data-inventory.json；表名/字段名仅供理解与落数判断，禁止写进需求正文（R15）。"
        : status === "partial"
          ? "已写入 data-inventory.json；部分数据未取全（接口失败或预算耗尽），未核实项需登记第 9 章，表名/字段名不得写进正文（R15）。"
          : "数据摸底不可用：不要中断写作，按用户口述继续，并把未能核实的源系统/指标登记第 9 章。",
  }
}

/**
 * 指标/质量抽样优先事实表：维度表通常没有关联指标与质量规则，先选会得到 0 结果。
 * 纯评分排序，同分保持原顺序（稳定）。
 */
function analysisPriority(table: InventoryTable): number {
  const text = `${table.name} ${table.comment ?? ""} ${table.topic ?? ""}`
  let score = 0
  if (/事实|快照/.test(text)) score += 10
  if (/(_sales|_returns|inventory)/i.test(`${table.ref} ${table.table ?? ""} ${table.name}`)) score += 8
  if ((table.columnCount ?? 0) >= 10) score += 2
  if (text.includes("维度")) score -= 10
  return score
}

function pickAnalysisTables(tables: InventoryTable[], limit: number): InventoryTable[] {
  return tables
    .filter((table) => table.detailStatus === "ok")
    .map((table, index) => ({ table, index, score: analysisPriority(table) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.table)
}

export async function collectInventory(options: CollectInventoryOptions): Promise<CollectInventoryResult> {
  const maxTables = Math.min(options.maxTables ?? MAX_TABLES_DEFAULT, MAX_TABLES_LIMIT)
  const includeQuality = options.includeQuality !== false
  const includePreview = options.includePreview === true
  const keywords = normalizeKeywords(options.keywords)
  const env = options.env
  options.spend?.("data-inventory")

  if (keywords.length === 0) {
    throw new Error("keywords 为空，无法摸底")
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
  const tableCandidates = new Map<number, InventoryTableCandidate>()
  const searchIndicators: InventoryIndicator[] = []
  let searchSucceeded = false
  let searchHitLimitReached = false
  let fatalStatus: CatalogStatus | null = null

  const databaseName = trim(options.databaseName, 120)
  let databaseSearchUsed = false
  let databaseSearchSucceeded = false
  let databaseItemsWithoutId = 0

  // 按库枚举必须走 retrieval：assetSearch 的 keyword 不匹配库名，传 test_db 会 0 命中。
  if (databaseName && takeCall(`按库检索「${databaseName}」`)) {
    const result = await searchTables({ keywords: [databaseName], limit: MAX_CANDIDATES })
    databaseSearchUsed = true
    if (result.status === "ok" && result.data) {
      searchSucceeded = true
      databaseSearchSucceeded = true
      for (const item of result.data) {
        const itemDatabase = trim(item.database, 120)
        if (itemDatabase && itemDatabase.toLowerCase() !== databaseName.toLowerCase()) continue
        const candidate = candidateFromRetrieval(item)
        if (!candidate) {
          databaseItemsWithoutId += 1
          continue
        }
        if (!tableCandidates.has(candidate.id)) tableCandidates.set(candidate.id, candidate)
      }
    } else {
      recordFailure(`按库检索「${databaseName}」`, result)
      if (isFatal(result.status)) fatalStatus = result.status
    }
  }

  for (const keyword of keywords) {
    // 按库枚举成功时已拿到库内表清单，关键词检索只会重复烧预算（含业务名与库名不同的情况）。
    if (databaseSearchSucceeded) break
    if (!takeCall(`检索「${keyword}」`)) break
    if (fatalStatus) break
    const result = await assetSearch({ keyword, types: ["table", "column", "indicator"], size: SEARCH_SIZE, env })
    if (result.status !== "ok" || !result.data) {
      recordFailure(`检索「${keyword}」`, result)
      if (isFatal(result.status)) fatalStatus = result.status
      continue
    }
    searchSucceeded = true
    if (
      (result.data.tables?.length ?? 0) >= SEARCH_SIZE ||
      (result.data.columns?.length ?? 0) >= SEARCH_SIZE ||
      (result.data.indicators?.length ?? 0) >= SEARCH_SIZE
    ) {
      searchHitLimitReached = true
    }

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

  const allCandidates = [...tableCandidates.values()]
  const selected = allCandidates.slice(0, maxTables)
  if (selected.length === 0 && searchSucceeded) {
    gaps.push(
      env
        ? `按 env=${env} 检索无命中：env 按库名后缀过滤，无后缀库会被整体筛掉，请确认是否应去掉 env 再查`
        : "未检索到相关表或指标：不要据此断言「没有数据」，把检索词与缺口登记到第 9 章",
    )
  }
  if (allCandidates.length > maxTables) {
    gaps.push(
      `检索到 ${allCandidates.length} 张候选表，本次按 maxTables=${maxTables} 只读取前 ${maxTables} 张详情；`
      + `如需更多，调大 maxTables（上限 ${MAX_TABLES_LIMIT}）或缩小检索词。`,
    )
  }
  if (searchHitLimitReached) {
    gaps.push(
      `单次检索达到上限 ${SEARCH_SIZE} 条，结果可能被截断；建议加库名或更具体的主题词，`
      + `不要据此断言「只有这些表」。`,
    )
  }
  if (databaseName && databaseSearchSucceeded && tableCandidates.size === 0) {
    gaps.push(
      `按库检索「${databaseName}」没有返回表：已改用 retrieval 接口仍为空，`
      + `不要据此断言库为空；把库名与检索结果登记到第 9 章。`,
    )
  }
  if (databaseItemsWithoutId > 0) {
    gaps.push(
      `按库检索返回 ${databaseItemsWithoutId} 条表缺少 asset id，已保留表名但无法读取详情；`
      + `不要用关键词猜表名代替，把缺少 id 的条目登记到第 9 章。`,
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
        id: candidate.id,
        ref: candidate.ref,
        name: candidate.name,
        comment: candidate.comment,
        topic: candidate.topic,
        layerCode: candidate.layerCode,
        domainCode: candidate.domainCode,
        owner: candidate.owner,
        detailStatus: result.status,
        detailError: trim(result.error, 300),
        via: candidate.via,
      })
      continue
    }
    const detail = result.data
    const columns = detail.columns ?? []
    const keyColumns = [...columns]
      .sort(
        (a, b) =>
          Number(Boolean(b.isPrimaryKey)) - Number(Boolean(a.isPrimaryKey)) ||
          Number(Boolean(b.isPartition)) - Number(Boolean(a.isPartition)),
      )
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

  for (const table of pickAnalysisTables(tables, MAX_INDICATOR_TABLES)) {
    if (!takeCall(`表指标 ${table.ref}`)) break
    const result = await assetTableIndicators(table.id)
    if (result.status !== "ok") {
      recordFailure(`表指标 ${table.ref}`, result)
      continue
    }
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
    for (const table of pickAnalysisTables(tables, MAX_QUALITY_TABLES)) {
      if (!takeCall(`质量摘要 ${table.ref}`)) break
      const result = await assetTableQuality(table.id)
      if (result.status !== "ok") {
        recordFailure(`质量摘要 ${table.ref}`, result)
        quality.push({ tableId: table.id, tableRef: table.ref, status: result.status, error: trim(result.error, 300) })
        continue
      }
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
        previews.push({ tableId: table.id, tableRef: table.ref, status: "failed", error: trim(result.error, 300) })
        continue
      }
      previews.push(aggregatePreview(table.id, table.ref, result.data))
    }
  }

  // ── 6. 统一证据条目：供后续候选目标/审查引用，避免各处再拼 ───────────
  const evidence: InventoryEvidence[] = [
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

  // ── 7. 主题域划分：按 topic/domainCode/表注释聚类，结果供 finalize 按域扇出 ──
  const domains = groupInventoryDomains(tables.length ? tables : allCandidates)

  // ── 8. 汇总状态 ─────────────────────────────────────────────────────
  let status: InventoryStatus
  if (!searchSucceeded) {
    status = fatalStatus ?? errors[0]?.status ?? "unavailable"
  } else if (errors.length > 0 || budgetExhausted) {
    status = "partial"
  } else {
    status = "ok"
  }

  const candidates = allCandidates.slice(0, MAX_CANDIDATES)
  const truncation: InventoryTruncation = {
    searchSize: SEARCH_SIZE,
    maxSearches: MAX_SEARCHES,
    maxTables,
    candidateCount: allCandidates.length,
    returnedTableCount: tables.length,
    candidatesReturned: candidates.length,
    candidatesTruncated: allCandidates.length > candidates.length,
    tablesTruncated: allCandidates.length > tables.length,
    searchHitLimitReached,
    httpCallLimit: MAX_HTTP_CALLS,
    databaseName: databaseName ?? null,
    databaseVia: databaseSearchSucceeded ? "retrieval" : null,
    databaseDetailAvailable: databaseItemsWithoutId === 0,
    databaseItemsWithoutId,
  }

  const stats = {
    tableCount: tables.length,
    candidateCount: allCandidates.length,
    indicatorCount: indicators.length,
    qualityCount: quality.length,
    previewCount: previews.filter((item) => item.status === "ok").length,
    evidenceCount: evidence.length,
    domainCount: domains.length,
    httpCalls: usedCalls,
    httpCallLimit: MAX_HTTP_CALLS,
    budgetExhausted,
  }

  if (status === "partial") {
    gaps.push("部分数据未取全（接口失败或预算耗尽）：按已获取的数据继续，并把未核实项登记第 9 章")
  }

  const full: InventoryFile = {
    businessName: options.businessName ?? "",
    requestText: (options.requestText ?? "").replace(/\r\n?/g, "\n").trim().slice(0, MAX_REQUEST_TEXT),
    queriedAt: nowIso(),
    source: "asset-catalog",
    status,
    env: env ?? null,
    keywords,
    stats,
    candidates,
    truncation,
    tables,
    domains,
    indicators,
    quality,
    previews,
    evidence,
    errors,
    gaps,
  }

  const payload = inventoryPayload(full)

  return { full, payload }
}
