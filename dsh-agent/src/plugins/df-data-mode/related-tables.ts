/**
 * 从 /ontology/v2/ask-data/search 响应中确定性提取关联表（按 table asset_id 去重）。
 *
 * <p>依据：指标/字段/清洗规则/物理计划等定义与 asset_id 路径（`table|field|cleaning:hive/<db>/<table>...`）、
 * 定义中的 source_table 等表引用，以及 hits[].chain 中的表节点。
 * 只做证据提取，不猜测未返回的表；无法映射为规范表资产 ID 的裸表名保留原始引用。</p>
 */
import type { AskDataSearchResponseVO } from "../../core/gateway/client"

export interface RelatedTableRef {
  asset_id: string
  database?: string
  table_name?: string
  layer?: string
}

const LAYER_ORDER = ["ads", "dws", "dim", "dwd", "ods"] as const
const ASSET_PATH_RE = /^(?:table|field|cleaning):([^/\s:]+)\/([^/\s:]+)\/([^/\s:]+)(?:\/.*)?$/
const QUALIFIED_TABLE_RE = /^([A-Za-z_][\w$]*)\.([A-Za-z_][\w$]*)$/
const BARE_TABLE_RE = /^[A-Za-z_][\w$]*$/
const RAW_TABLE_KEYS = new Set([
  "source_table", "sourceTable", "physical_table", "physical_table_name",
  "fallback_table", "fallbackTable", "table_name", "tableName",
  "qualified_name", "qualifiedName", "target_table_id", "source_table_id",
  "table_asset_id", "tableAssetId",
])

function layerOf(ref: RelatedTableRef): string | undefined {
  if (ref.layer) return ref.layer.toLowerCase()
  const database = (ref.database ?? "").toLowerCase()
  const table = (ref.table_name ?? "").toLowerCase()
  for (const layer of LAYER_ORDER) {
    if (database.includes(layer) || table.startsWith(`${layer}_`)) return layer
  }
  return undefined
}

function layerRank(layer?: string): number {
  if (!layer) return 99
  const idx = LAYER_ORDER.indexOf(layer.toLowerCase() as typeof LAYER_ORDER[number])
  return idx < 0 ? 99 : idx + 1
}

/** 从检索响应提取关联表（资产定义/资产 ID/物理计划/血缘链节点），按层级与 asset_id 排序。 */
export function relatedTablesFromSearch(response: AskDataSearchResponseVO | unknown): RelatedTableRef[] {
  const tables = new Map<string, RelatedTableRef>()
  const pendingRaw: string[] = []

  const addCanonical = (engine: string, database: string, table: string, layer?: string): void => {
    const assetId = `table:${engine}/${database}/${table}`
    const existing = tables.get(assetId)
    if (existing) {
      if (!existing.layer && layer) existing.layer = layer.toLowerCase()
      return
    }
    tables.set(assetId, {
      asset_id: assetId,
      database,
      table_name: table,
      ...(layer ? { layer: layer.toLowerCase() } : {}),
    })
  }

  const inspectText = (text: string, layer?: string): boolean => {
    const match = text.trim().match(ASSET_PATH_RE)
    if (!match) return false
    addCanonical(match[1], match[2], match[3], layer)
    return true
  }

  const walk = (value: unknown, key?: string, layer?: string): void => {
    if (typeof value === "string") {
      const text = value.trim()
      if (!text) return
      if (inspectText(text, layer)) return
      if (key && RAW_TABLE_KEYS.has(key)) pendingRaw.push(text)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key, layer)
      return
    }
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    const nodeLayer = typeof record.layer === "string" && record.layer
      ? record.layer
      : layer
    if (record.asset_type === "table" && typeof record.asset_id === "string") {
      inspectText(record.asset_id, nodeLayer)
    }
    for (const [entryKey, entryValue] of Object.entries(record)) {
      // 映射键可能是表/字段/清洗规则资产 ID（如 asset_definitions 的键）
      if (!inspectText(entryKey)) {
        // 普通键不按表引用扫描
      }
      walk(entryValue, entryKey, nodeLayer)
    }
  }

  walk(response)

  for (const rawValue of pendingRaw) {
    const raw = rawValue.replace(/^['"]|['"]$/g, "").trim()
    if (!raw || tables.has(raw)) continue
    if (inspectText(raw)) continue
    let database: string | undefined
    let tableName: string | undefined
    const qualified = raw.match(QUALIFIED_TABLE_RE)
    if (qualified) {
      database = qualified[1]
      tableName = qualified[2]
    } else if (BARE_TABLE_RE.test(raw)) {
      tableName = raw
    } else {
      continue
    }
    const matches = [...tables.values()].filter(table =>
      table.table_name && table.table_name.toLowerCase() === tableName!.toLowerCase()
      && (!database || (table.database ?? "").toLowerCase() === database.toLowerCase()))
    if (matches.length >= 1) continue
    // 无法映射到已有规范表 ID 时保留定义中的原始表引用（后端按 db.table/裸表名解析）
    if (database) {
      tables.set(raw, { asset_id: raw, database, table_name: tableName })
    } else {
      tables.set(raw, { asset_id: raw, table_name: tableName })
    }
  }

  return [...tables.values()]
    .map(table => {
      const layer = layerOf(table)
      return layer && !table.layer ? { ...table, layer } : table
    })
    .sort((a, b) =>
      layerRank(a.layer) - layerRank(b.layer)
      || a.asset_id.localeCompare(b.asset_id))
}
