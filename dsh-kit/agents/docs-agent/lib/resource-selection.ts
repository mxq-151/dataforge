/**
 * docs-discover-context 的确定性资源选择与展开规则。
 *
 * 这里不做任何网络 IO，也不设置业务 top-k：相关集合由检索命中、显式域、
 * 文档依赖和关系闭包决定；未选中资源只保留摘要。调用方可以分页读取，
 * 但不能用固定数量截断已经判定为相关的集合。
 */

export interface SelectableResource {
  assetId: string
  name?: string
  code?: string
  domain?: string
}

export interface ResourceRelationLink {
  /** 关系证据涉及的表；任一表进入相关集合后，其余证据表也进入。 */
  tableIds: string[]
  /** 可选的关系自身 assetId/code/name，用于 query/检索直接命中。 */
  assetId?: string
  code?: string
  name?: string
  domain?: string
}

export interface TableSelectionInput<T extends SelectableResource> {
  tables: T[]
  query?: string
  domain?: string
  hitAssetIds?: Iterable<string>
  documentAssetIds?: Iterable<string>
  documentTableNames?: Iterable<string>
  /** 字段 assetId → 所属 table assetId，用于把字段命中映射回表。 */
  fieldTableIds?: Record<string, string>
  relations?: ResourceRelationLink[]
  /** 已选指标/字段 payload 中显式引用的表。 */
  dependencyTableIds?: Iterable<string>
}

export interface TableSelection<T extends SelectableResource> {
  relevant: T[]
  weak: T[]
  /** key=table assetId；value 为确定性入选原因。 */
  reasons: Record<string, string[]>
  excludedByDomain: number
}

const DIRECT_REASON = {
  search: "search",
  query: "query",
  domain: "domain",
  document: "document",
  dependency: "dependency",
  relation: "relation",
} as const

function normalize(value: unknown): string {
  return typeof value === "string" ? value.trim().toLocaleLowerCase() : ""
}

function queryTokens(query: string): string[] {
  const normalized = normalize(query)
  const tokens = normalized.match(/[a-z][a-z0-9_./-]{2,}|[0-9][a-z0-9_./-]{2,}/g) ?? []
  return [...new Set(tokens.map((token) => token.replace(/^[./_-]+|[./_-]+$/g, "")).filter((token) => token.length >= 3))]
}

/** 表名/编码/注释是否被需求明确点名；检索服务不可用时的确定性兜底。 */
export function isQueryMentioned(query: string, resource: SelectableResource & { comment?: string }): boolean {
  const normalizedQuery = normalize(query)
  if (!normalizedQuery) return false
  const candidates = [resource.name, resource.code, resource.comment]
    .map(normalize)
    .filter((value) => value.length >= 3)
  const tokens = queryTokens(normalizedQuery)
  return candidates.some((candidate) => {
    if (candidate.length >= 4 && normalizedQuery.includes(candidate)) return true
    // 中文注释通常是短语；只接受需求原文完整包含该短语，避免单字泛匹配。
    if (/^[\p{Script=Han}]+$/u.test(candidate) && candidate.length >= 2 && normalizedQuery.includes(candidate)) {
      return true
    }
    return tokens.some((token) => candidate.includes(token))
  })
}

function addReason(reasons: Map<string, Set<string>>, assetId: string, reason: string): void {
  const set = reasons.get(assetId) ?? new Set<string>()
  set.add(reason)
  reasons.set(assetId, set)
}

/**
 * 选择相关表并求关系证据闭包。
 *
 * 显式 domain 是硬边界：其他域的表不进入 relevant/weak，只计入 excludedByDomain。
 * 没有直接命中时不把全库表升级为 relevant；它们仍是 weak，可按 assetId 展开。
 */
export function selectRelevantTables<T extends SelectableResource>(input: TableSelectionInput<T>): TableSelection<T> {
  const domain = input.domain?.trim() || undefined
  const scoped = input.tables.filter((table) => !domain || !table.domain || table.domain === domain)
  const excludedByDomain = input.tables.length - scoped.length
  const byId = new Map(scoped.map((table) => [table.assetId, table]))
  const reasons = new Map<string, Set<string>>()
  const hitIds = new Set(input.hitAssetIds ?? [])
  const documentAssetIds = new Set(input.documentAssetIds ?? [])
  const documentTableNames = new Set(input.documentTableNames ?? [])
  const query = input.query ?? ""

  for (const table of scoped) {
    // 显式 domain 与 query/依赖/关系是并集：同域资源属于相关集合；
    // 其他域不参与全文选择，只在下方 weak 中保留摘要和展开句柄。
    if (domain && table.domain === domain) addReason(reasons, table.assetId, DIRECT_REASON.domain)
    if (hitIds.has(table.assetId)) addReason(reasons, table.assetId, DIRECT_REASON.search)
    if (isQueryMentioned(query, table)) addReason(reasons, table.assetId, DIRECT_REASON.query)
    if (documentTableNames.has(table.name) || documentAssetIds.has(table.assetId)) {
      addReason(reasons, table.assetId, DIRECT_REASON.document)
    }
    for (const [fieldId, parentId] of Object.entries(input.fieldTableIds ?? {})) {
      if (parentId === table.assetId && (hitIds.has(fieldId) || documentAssetIds.has(fieldId))) {
        addReason(reasons, table.assetId, documentAssetIds.has(fieldId) ? DIRECT_REASON.document : DIRECT_REASON.search)
      }
    }
  }
  for (const tableId of input.dependencyTableIds ?? []) {
    if (byId.has(tableId)) addReason(reasons, tableId, DIRECT_REASON.dependency)
  }

  const relations = input.relations ?? []
  const relevantRelation = (relation: ResourceRelationLink): boolean => {
    if (relation.assetId && hitIds.has(relation.assetId)) return true
    if (relation.assetId && documentAssetIds.has(relation.assetId)) return true
    return Boolean(
      isQueryMentioned(query, {
        assetId: relation.assetId ?? "",
        name: relation.name,
        code: relation.code,
      }),
    )
  }

  // 关系证据把已选表与关联表连接起来；迭代到不动点，但不限制跳数或条数。
  let changed = true
  while (changed) {
    changed = false
    for (const relation of relations) {
      const direct = relevantRelation(relation)
      const touched = relation.tableIds.filter((id) => byId.has(id))
      const connected = direct || touched.some((id) => reasons.has(id))
      if (!connected) continue
      for (const tableId of touched) {
        if (!byId.has(tableId) || reasons.get(tableId)?.has(DIRECT_REASON.relation)) continue
        addReason(reasons, tableId, DIRECT_REASON.relation)
        changed = true
      }
    }
  }

  const relevant = scoped.filter((table) => reasons.has(table.assetId))
  const relevantIds = new Set(relevant.map((table) => table.assetId))
  // weak 包含其他域未选中资产，但只有摘要；展开仍需显式 assetIds。
  const weak = input.tables.filter((table) => !relevantIds.has(table.assetId))
  const reasonRecord: Record<string, string[]> = {}
  for (const table of relevant) reasonRecord[table.assetId] = [...(reasons.get(table.assetId) ?? [])]
  return { relevant, weak, reasons: reasonRecord, excludedByDomain }
}

export interface MetricSelectionInput<T extends SelectableResource> {
  metrics: T[]
  query?: string
  domain?: string
  hitAssetIds?: Iterable<string>
  documentAssetIds?: Iterable<string>
  documentMetricCodes?: Iterable<string>
  /** 已被文档依赖或 query 点名的指标 assetId。 */
  dependencyMetricIds?: Iterable<string>
}

/** 指标只返回相关集合；指定域时其他域不进入输出。 */
export function selectRelevantMetrics<T extends SelectableResource>(input: MetricSelectionInput<T>): {
  relevant: T[]
  weak: T[]
  excludedByDomain: number
} {
  const domain = input.domain?.trim() || undefined
  const hitIds = new Set(input.hitAssetIds ?? [])
  const documentAssetIds = new Set(input.documentAssetIds ?? [])
  const documentCodes = new Set(input.documentMetricCodes ?? [])
  const dependencyIds = new Set(input.dependencyMetricIds ?? [])
  const scoped = input.metrics.filter((metric) => !domain || !metric.domain || metric.domain === domain)
  const relevant = scoped.filter(
    (metric) =>
      (domain && metric.domain === domain) ||
      dependencyIds.has(metric.assetId) ||
      hitIds.has(metric.assetId) ||
      documentAssetIds.has(metric.assetId) ||
      (metric.code ? documentCodes.has(metric.code) : false) ||
      isQueryMentioned(input.query ?? "", metric),
  )
  const selected = new Set(relevant.map((metric) => metric.assetId))
  return {
    relevant,
    weak: input.metrics.filter((metric) => !selected.has(metric.assetId)),
    excludedByDomain: input.metrics.length - scoped.length,
  }
}

/** assetIds 入参规范化：一次调用可展开多个 ID，去重但不截断。 */
export function normalizeAssetIds(assetIds: readonly string[] | undefined): string[] {
  if (!Array.isArray(assetIds)) return []
  return [
    ...new Set(
      assetIds
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ]
}

/** 按请求顺序返回已加载的完整资源；missing 交给单资产读取通道。 */
export function selectAssetsById<T extends { assetId: string }>(
  assetIds: readonly string[],
  assets: readonly T[],
): { selected: T[]; missing: string[] } {
  const requested = normalizeAssetIds(assetIds)
  const byId = new Map(assets.map((asset) => [asset.assetId, asset]))
  const selected: T[] = []
  const missing: string[] = []
  for (const assetId of requested) {
    const asset = byId.get(assetId)
    if (asset) selected.push(asset)
    else missing.push(assetId)
  }
  return { selected, missing }
}

/** 从指标/字段 payload 中提取显式资产依赖；只识别稳定 ID，不做名称猜测。 */
export function collectReferencedAssetIds(value: unknown): Set<string> {
  const ids = new Set<string>()
  const visit = (node: unknown, seen: Set<object>): void => {
    if (typeof node === "string") {
      for (const match of node.matchAll(/\b(?:table|field|metric):[A-Za-z0-9_./-]+/g)) ids.add(match[0])
      return
    }
    if (!node || typeof node !== "object" || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) visit(item, seen)
    } else {
      for (const item of Object.values(node as Record<string, unknown>)) visit(item, seen)
    }
    seen.delete(node)
  }
  visit(value, new Set<object>())
  return ids
}

/** 弱相关/已去重资源的统一展开句柄；模型只需把它回传给同一工具。 */
export function expansionHandle(assetIds: readonly string[]): {
  tool: "docs-discover-context"
  includeExisting: true
  assetIds: string[]
} {
  return { tool: "docs-discover-context", includeExisting: true, assetIds: normalizeAssetIds(assetIds) }
}
