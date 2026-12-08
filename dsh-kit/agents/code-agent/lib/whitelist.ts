/**
 * code-agent 的表白名单（run 会话缓存）。
 *
 * 组成：发布版资产清单（code-context 拉取的 SourceEntity）∪ 文档设计表——
 * 后者来自 ctx.input.expectedTables（docs-agent finalize tables 的交接，可信）
 * 与 code-plan 的 designTables 参数（模型从文档第 8 章显式登记）。code-plan 与
 * code-check 共享同一份缓存；code-load-doc（每次 run 的强制首步）负责重置，
 * 因此缓存天然按 run 隔离。
 *
 * 严格语义：expectedTables 已交接时视为可信白名单——计划表 / SQL 表引用越界
 * 判 E_TABLE_NOT_DECLARED / E_SQL_TABLE_LEAK（error，状态不推进）；没有交接时
 * 只警告（W_TABLE_NOT_IN_ASSETS / W_SQL_TABLE_LEAK），避免裸跑（仅给 docPath、
 * 设计期新表不在发布版资产里）被硬卡死。
 */
import type { ToolContext } from "../../types"
import { listAssets } from "../../../shared/lib/backend"
import { publishVersionOf } from "../../../shared/lib/context"

export interface TableWhitelist {
  tables: Set<string>
  /** true = expectedTables 已交接；越界按 error 处理。 */
  strict: boolean
}

const cache = new Map<string, TableWhitelist>()

export function resetWhitelist(sessionId: string): void {
  cache.delete(sessionId)
}

export function resetWhitelistForTest(sessionId: string): void {
  resetWhitelist(sessionId)
}

/** 表名归一化：去引号、小写；full = 全名，short = 末段（库前缀可省略）。 */
export function normalizeTableName(name: string): { full: string; short: string } {
  const cleaned = name.trim().toLowerCase().replace(/[`"'[\]]/g, "")
  const short = cleaned.split(".").pop() ?? cleaned
  return { full: cleaned, short }
}

function addToSet(set: Set<string>, name: string): void {
  const { full, short } = normalizeTableName(name)
  if (full) set.add(full)
  if (short) set.add(short)
}

export function mergeWhitelist(sessionId: string, tables: readonly string[], strict = false): TableWhitelist {
  const existing = cache.get(sessionId) ?? { tables: new Set<string>(), strict: false }
  for (const table of tables) addToSet(existing.tables, table)
  existing.strict = existing.strict || strict
  cache.set(sessionId, existing)
  return existing
}

export function getWhitelist(sessionId: string): TableWhitelist | undefined {
  return cache.get(sessionId)
}

/** 从资产记录里提取表名（与 code-context 的映射保持一致）。 */
export function assetTableNames(records: Array<Record<string, unknown>>): string[] {
  return records
    .map((row) => {
      const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
      return String(payload.table ?? payload.name ?? row.assetId)
    })
    .filter(Boolean)
}

/** 拉取发布版资产表名；失败降级为空表 + warning（不阻断编码流程）。 */
export async function fetchPublishedTables(ctx: {
  publishVersion?: number
  backend: unknown
}): Promise<{ tables: string[]; warnings: string[] }> {
  try {
    const publishVersion = publishVersionOf(ctx as never)
    const result = await listAssets({
      entityType: "SourceEntity",
      scope: "published",
      publishVersion,
      size: 300,
      includePayload: false,
    })
    if (result.status !== "ok") {
      return { tables: [], warnings: [`发布版表清单读取失败：${result.message}`] }
    }
    return { tables: assetTableNames(result.data.records as Array<Record<string, unknown>>), warnings: [] }
  } catch (error) {
    return { tables: [], warnings: [`发布版表清单读取失败：${error instanceof Error ? error.message : String(error)}`] }
  }
}

const MODEL_TABLE_KEYS = new Set([
  "targettable",
  "targettablename",
  "table",
  "tablename",
  "physicaltable",
  "physicaltablename",
  "outputtable",
  "resulttable",
])

/** 只从设计模型的明确表字段递归提取，不把实体名/来源资产 ID 当成物理表。 */
export function designModelTables(value: unknown): string[] {
  const tables = new Set<string>()
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (!node || typeof node !== "object") return
    for (const [key, raw] of Object.entries(node as Record<string, unknown>)) {
      if (MODEL_TABLE_KEYS.has(key.replace(/[_-]/g, "").toLowerCase()) && typeof raw === "string") {
        const table = raw.trim()
        if (table) tables.add(table)
      } else {
        visit(raw)
      }
    }
  }
  visit(value)
  return [...tables].sort()
}

/** 从 run input / 工具参数里读取字符串数组字段。 */
export function stringArrayFrom(source: unknown, field: string): string[] {
  if (!source || typeof source !== "object") return []
  const value = (source as Record<string, unknown>)[field]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
}

const NON_TABLE_REFS = new Set(["values", "unnest", "dual", "lateral", "generate_series"])

/**
 * 从 SQL 内容提取表引用：FROM/JOIN（读）与 INSERT INTO / CREATE TABLE（写）
 * 的目标表都算。先剥注释（-- 与 ），再排除同语句定义的 CTE 别名（`name as (`）
 * 与子查询占位（`FROM (` 天然不匹配）。
 */
export function extractSqlTables(content: string): string[] {
  const stripped = content.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ")
  const ctes = new Set<string>()
  for (const match of stripped.matchAll(/\b([a-zA-Z_][\w]*)\s+as\s*\(/gi)) {
    ctes.add(match[1].toLowerCase())
  }
  const refs = new Set<string>()
  const re = /\b(?:(?:from|join)\s+|insert\s+into\s+|create\s+(?:external\s+)?table\s+(?:if\s+not\s+exists\s+)?)([a-zA-Z_][\w.$]*)/gi
  for (const match of stripped.matchAll(re)) {
    const lower = match[1].toLowerCase()
    if (ctes.has(lower) || NON_TABLE_REFS.has(lower)) continue
    refs.add(match[1])
  }
  return [...refs]
}

/** 表引用越界判定：全名与末段都不在白名单内才算越界。 */
export function tableViolations(refs: readonly string[], tables: Set<string>): string[] {
  return refs.filter((ref) => {
    const { full, short } = normalizeTableName(ref)
    return !tables.has(full) && !tables.has(short)
  })
}
