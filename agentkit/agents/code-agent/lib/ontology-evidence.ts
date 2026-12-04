/**
 * code-agent 的本体 JOIN 证据（run 会话缓存）。
 *
 * 数据源：发布版业务 Schema（GET /ontology/v2/business-schema/releases/{version}）
 * —— entities[].physical.tables（实体→物理表映射）+ relations[].join（语义 JOIN：
 * fromTable/fromColumns ↔ toTable/toColumns，仅 status=RESOLVED 的关系有可靠键）。
 *
 * 校验语义（joinPairIssues）：
 * - 键对的两张表在实体覆盖范围内、且该表对存在已解析关系，但键对不匹配任何
 *   证据列对 → E_JOIN_KEY_NOT_IN_ONTOLOGY（error，建模过这对表，键写错了）；
 * - 表对完全没有建模关系 → W_JOIN_PAIR_UNMODELED（warning，可能是本体缺口或
 *   设计期新表，提示补模，不硬拦）；
 * - 证据不可用（读取失败/无 schema）→ 跳过 JOIN 键校验，给
 *   W_JOIN_EVIDENCE_UNAVAILABLE（warning）。
 *
 * 多语言：SQL（.sql）全量校验；java/scala/python/kotlin 文件提取**内嵌 SQL
 * 字符串**（三引号/单双引号字面量，含 SELECT...FROM）按同样规则校验——
 * Spark SQL 字符串是数仓 ETL 主流写法。DataFrame API 式 join（.join(on=)、
 * === ）因别名追踪不可靠，不做硬校验。
 */
import type { ToolContext } from "../../types"
import { getBusinessSchemaRelease, getPublishCurrent } from "../../shared/lib/ontology"
import { normalizeTableName } from "./whitelist"

export interface JoinKeyPair {
  tableA: string
  columnA: string
  tableB: string
  columnB: string
}

export interface JoinEvidenceIndex {
  /** 本体实体覆盖的物理表（short 名归一集合）。 */
  tables: Set<string>
  /** 无序表对 key（"ta|tb"，short 归一排序）→ 允许的无序列对 key 集合（"ca|cb"）。 */
  pairs: Map<string, Set<string>>
  relationCount: number
  entityTableCount: number
}

const cache = new Map<string, JoinEvidenceIndex | null>()

export function resetJoinEvidence(sessionId: string): void {
  cache.delete(sessionId)
}

export function resetJoinEvidenceForTest(sessionId: string): void {
  resetJoinEvidence(sessionId)
}

/** 读取（并缓存）发布版业务 Schema 的 JOIN 证据；失败返回 null（可重试）。 */
export async function getJoinEvidence(ctx: {
  publishVersion?: number
  backend: unknown
}): Promise<JoinEvidenceIndex | null> {
  const cached = cache.get(ctx.publishVersion ? `v${ctx.publishVersion}` : ctx.sessionId ?? "default")
  if (cached !== undefined) return cached
  try {
    let version = ctx.publishVersion
    if (version === undefined) {
      const current = await getPublishCurrent().catch(() => null)
      version = current?.status === "ok" && current.data ? Number(current.data.publishVersion) || undefined : undefined
    }
    if (version === undefined) {
      cache.set(ctx.sessionId ?? "default", null)
      return null
    }
    const release = await getBusinessSchemaRelease(version)
    if (release.status !== "ok" || !release.data?.schema) {
      cache.set(`v${version}`, null)
      return null
    }
    const index = buildIndex(release.data.schema)
    cache.set(`v${version}`, index)
    if (ctx.sessionId) cache.set(ctx.sessionId, index)
    return index
  } catch {
    return null
  }
}

function buildIndex(schema: {
  entities?: Array<{ entityCode?: string; physical?: { tables?: string[] } | null }>
  relations?: Array<{
    join?: { status?: string; fromTable?: string; fromColumns?: string[]; toTable?: string; toColumns?: string[] } | null
  } | null>
}): JoinEvidenceIndex {
  const tables = new Set<string>()
  for (const entity of schema.entities ?? []) {
    for (const table of entity.physical?.tables ?? []) {
      const { short } = normalizeTableName(table)
      if (short) tables.add(short)
    }
  }
  const pairs = new Map<string, Set<string>>()
  let relationCount = 0
  for (const relation of schema.relations ?? []) {
    const join = relation?.join
    if (!join || join.status !== "RESOLVED") continue
    if (!join.fromTable || !join.toTable || !join.fromColumns?.length || !join.toColumns?.length) continue
    const from = normalizeTableName(join.fromTable).short
    const to = normalizeTableName(join.toTable).short
    if (!from || !to || from === to) continue
    const pairKey = [from, to].sort().join("|")
    const bucket = pairs.get(pairKey) ?? new Set<string>()
    const length = Math.min(join.fromColumns.length, join.toColumns.length)
    for (let index = 0; index < length; index += 1) {
      const colA = join.fromColumns[index]?.toLowerCase()
      const colB = join.toColumns[index]?.toLowerCase()
      if (!colA || !colB) continue
      bucket.add([colA, colB].sort().join("|"))
    }
    if (bucket.size > 0) {
      pairs.set(pairKey, bucket)
      relationCount += 1
    }
  }
  return { tables, pairs, relationCount, entityTableCount: tables.size }
}

/** SQL 关键字：出现在表名别名位时视为无别名。 */
const ALIAS_STOPWORDS = new Set([
  "where",
  "on",
  "and",
  "or",
  "group",
  "order",
  "limit",
  "having",
  "join",
  "left",
  "right",
  "inner",
  "outer",
  "full",
  "cross",
  "union",
  "set",
  "into",
  "values",
  "select",
  "from",
  "as",
  "with",
  "using",
])

/**
 * 提取别名映射：FROM/JOIN 后的 `表 [AS] 别名`；表名末段也注册为自身别名
 * （`FROM db.t1` 后可用 `t1.col` 限定）。子查询 `FROM (` 天然不匹配。
 */
export function extractSqlAliases(sql: string): Map<string, string> {
  const aliases = new Map<string, string>()
  // 注意别名捕获用 \w*：单字符别名（o、c）合法，\w+ 会漏掉。
  const re = /\b(?:from|join)\s+([a-zA-Z_][\w.$]*)(?:\s+(?:as\s+)?([a-zA-Z_][\w]*))?/gi
  for (const match of sql.matchAll(re)) {
    const table = normalizeTableName(match[1]).short
    if (!table) continue
    aliases.set(table.toLowerCase(), table)
    const alias = match[2]?.toLowerCase()
    if (alias && !ALIAS_STOPWORDS.has(alias)) aliases.set(alias, table)
  }
  return aliases
}

/**
 * 提取 JOIN 键对：限定符列等式 `a.x = b.y`（覆盖 ON/WHERE 隐式关联），
 * 经别名映射解析成 (表, 列) 无序对；解析不了别名的等式跳过。
 */
export function extractJoinKeyPairs(sql: string): JoinKeyPair[] {
  const aliases = extractSqlAliases(sql)
  const stripped = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ")
  const pairs: JoinKeyPair[] = []
  const seen = new Set<string>()
  const re = /\b([a-zA-Z_][\w]*)\s*\.\s*([a-zA-Z_][\w]*)\s*=\s*([a-zA-Z_][\w]*)\s*\.\s*([a-zA-Z_][\w]*)\b/g
  for (const match of stripped.matchAll(re)) {
    const resolve = (qualifier: string): string | undefined => {
      const table = aliases.get(qualifier.toLowerCase())
      if (!table) return undefined
      return normalizeTableName(table).short
    }
    const tableA = resolve(match[1])
    const tableB = resolve(match[3])
    if (!tableA || !tableB || tableA === tableB) continue
    const pair: JoinKeyPair = { tableA, columnA: match[2].toLowerCase(), tableB, columnB: match[4].toLowerCase() }
    const key = [pair.tableA, pair.columnA, pair.tableB, pair.columnB].sort().join("|")
    if (seen.has(key)) continue
    seen.add(key)
    pairs.push(pair)
  }
  return pairs
}

/** 判定一个键对：ok / mismatch（表对已建模但键不对）/ unmodeled（表对无建模关系）。 */
export function joinPairVerdict(pair: JoinKeyPair, index: JoinEvidenceIndex): "ok" | "mismatch" | "unmodeled" {
  const tableA = normalizeTableName(pair.tableA).short
  const tableB = normalizeTableName(pair.tableB).short
  const rels = index.pairs.get([tableA, tableB].sort().join("|"))
  if (!rels) return "unmodeled"
  const key = [pair.columnA.toLowerCase(), pair.columnB.toLowerCase()].sort().join("|")
  return rels.has(key) ? "ok" : "mismatch"
}

const SQL_SHAPE = /\bselect\b[\s\S]*\bfrom\b/i

/** 提取 java/scala/python/kotlin 文件里的内嵌 SQL 字符串（三引号优先，再单双引号）。 */
export function extractEmbeddedSql(content: string): string[] {
  const chunks: string[] = []
  const triple = /("""([\s\S]*?)"""|'''([\s\S]*?)''')/g
  let rest = content
  for (const match of rest.matchAll(triple)) {
    const body = match[2] ?? match[3] ?? ""
    if (SQL_SHAPE.test(body)) chunks.push(body)
  }
  rest = rest.replace(triple, " ")
  for (const match of rest.matchAll(/"([^"\\\n]{20,})"|'([^'\\\n]{20,})'/g)) {
    const body = match[1] ?? match[2] ?? ""
    if (SQL_SHAPE.test(body)) chunks.push(body)
  }
  return chunks
}
