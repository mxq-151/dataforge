/**
 * DDL 证据归一化与关系推断。
 *
 * 元数据同步可能只写 constraints 而没有回填 columns.primaryKey，因此主键必须
 * 同时参考列标记与 PRIMARY_KEY 约束。本模块只做有结构依据的判断：
 * - 主键/唯一键决定子到父是 one_to_one 还是 many_to_one；
 * - 外键列可空性决定 optional；
 * - 无声明外键时，只对跨表同名、稳定的标识/编码列给业务推断候选。
 *
 * 不包含任何具体数据集的表名、列名或关系答案。
 */
import type {
  DdlContext,
  DdlContextColumn,
  DdlContextConstraint,
  DdlContextTable,
  ModelSpecEvidence,
} from "./model-spec"

export interface DeclaredForeignKey {
  constraint: DdlContextConstraint
  columns: string[]
  refTable: string
  refColumns: string[]
  constraintName?: string
}

export interface SemanticJoinCandidate {
  fromTableAssetId: string
  toTableAssetId: string
  fromEntity?: string
  toEntity?: string
  columns: string[]
  refColumns: string[]
  cardinality: "many_to_one" | "one_to_one"
  optional: boolean
  reason: string
}

const normalizeName = (value: string | null | undefined): string =>
  (value ?? "").trim().replace(/[`"[\]]/g, "").toLowerCase()

/** 保留约束中的原始列名风格，仅去掉首尾空白。 */
const rawColumns = (constraint: DdlContextConstraint): string[] =>
  (constraint.columns ?? []).map(column => column.trim()).filter(Boolean)

const rawRefColumns = (constraint: DdlContextConstraint): string[] =>
  (constraint.refColumns ?? []).map(column => column.trim()).filter(Boolean)

export function isPrimaryKeyConstraint(constraint: DdlContextConstraint): boolean {
  return /PRIMARY[_\s-]*KEY/i.test(`${constraint.type ?? ""} ${constraint.name ?? ""}`)
}

export function isForeignKeyConstraint(constraint: DdlContextConstraint): boolean {
  return Boolean((constraint.refTable ?? "").trim())
    || /FOREIGN[_\s-]*KEY/i.test(`${constraint.type ?? ""} ${constraint.name ?? ""}`)
}

/** 表名去掉 schema/database 与引号，用于解析 REFERENCES 目标。 */
export function refTableName(refTable: string | null | undefined): string {
  const parts = (refTable ?? "").trim().split(".")
  return normalizeName(parts[parts.length - 1])
}

export function tableNameKey(table: DdlContextTable): string {
  return normalizeName(table.tableName || table.tableAssetId.split("/").pop())
}

export function columnNameKey(column: DdlContextColumn | string): string {
  return normalizeName(typeof column === "string" ? column : column.name)
}

export function columnMap(table: DdlContextTable): Map<string, DdlContextColumn> {
  return new Map((table.columns ?? []).map(column => [columnNameKey(column), column]))
}

/**
 * 有效主键：优先使用显式 PRIMARY_KEY 约束（通常最完整），否则使用列标记。
 * 返回 DDL 中的原始列名与顺序；没有可靠证据时返回空数组。
 */
export function primaryKeyColumns(table: DdlContextTable): string[] {
  const fromConstraints: string[] = []
  for (const constraint of table.constraints ?? []) {
    if (!isPrimaryKeyConstraint(constraint)) continue
    for (const column of rawColumns(constraint)) {
      if (!fromConstraints.some(item => normalizeName(item) === normalizeName(column))) {
        fromConstraints.push(column)
      }
    }
  }
  if (fromConstraints.length > 0) return fromConstraints
  return (table.columns ?? [])
    .filter(column => column.primaryKey === true)
    .map(column => column.name)
    .filter(Boolean)
}

/** 所有可靠候选键：主键（若存在）和每个显式 UNIQUE 约束。 */
export function uniqueKeySets(table: DdlContextTable): string[][] {
  const keys: string[][] = []
  const add = (columns: string[]): void => {
    if (columns.length === 0) return
    const signature = columns.map(normalizeName).join(",")
    if (!keys.some(key => key.map(normalizeName).join(",") === signature)) keys.push(columns)
  }
  add(primaryKeyColumns(table))
  for (const constraint of table.constraints ?? []) {
    if (isForeignKeyConstraint(constraint)) continue
    const type = (constraint.type ?? "").trim()
    const name = (constraint.name ?? "").trim()
    // 不能用名称里的任意 "unique" 判断：fk_unique_xxx 是外键。
    const uniqueByType = /UNIQUE/i.test(type)
    const uniqueByPrefix = !type && /^(?:uk|unique)(?:_|$)/i.test(name)
    if (!uniqueByType && !uniqueByPrefix) continue
    add(rawColumns(constraint))
  }
  return keys
}

/** 兼容旧调用：返回首选主键；需要判断备用唯一键时使用 uniqueKeySets。 */
export function uniqueKeyColumns(table: DdlContextTable): string[] {
  return uniqueKeySets(table)[0] ?? []
}

/** 某列是否是某个完整候选键的一部分；共享键候选只接受单列唯一键。 */
function isSingleColumnUnique(table: DdlContextTable, column: string): boolean {
  const wanted = normalizeName(column)
  return uniqueKeySets(table).some(key => key.length === 1 && normalizeName(key[0]) === wanted)
}

export function foreignKeysOf(table: DdlContextTable): DeclaredForeignKey[] {
  const result: DeclaredForeignKey[] = []
  for (const constraint of table.constraints ?? []) {
    if (!isForeignKeyConstraint(constraint)) continue
    const refTable = refTableName(constraint.refTable)
    const columns = rawColumns(constraint)
    if (!refTable || columns.length === 0) continue
    const refColumns = rawRefColumns(constraint)
    result.push({
      constraint,
      columns,
      refTable,
      refColumns: refColumns.length > 0 ? refColumns : columns,
      ...(constraint.name?.trim() ? { constraintName: constraint.name.trim() } : {}),
    })
  }
  return result
}

export function evidenceOfForeignKey(
  table: DdlContextTable,
  foreignKey: DeclaredForeignKey,
): ModelSpecEvidence {
  return {
    tableAssetId: table.tableAssetId,
    ...(foreignKey.constraintName ? { constraintName: foreignKey.constraintName } : {}),
    fromColumns: [...foreignKey.columns],
    toColumns: [...foreignKey.refColumns],
  }
}

function sameColumns(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  // 外键列与唯一键列的顺序可以不同；集合相同即可视为完整唯一约束。
  const wanted = right.map(normalizeName)
  const actual = left.map(normalizeName)
  return wanted.every(column => actual.filter(item => item === column).length === 1)
    && actual.every(column => wanted.filter(item => item === column).length === 1)
}

/** 外键列恰好构成子表主键/唯一键时才视为一对一，否则保守使用多对一。 */
export function foreignKeyCardinality(
  child: DdlContextTable,
  foreignKey: DeclaredForeignKey,
): "one_to_one" | "many_to_one" {
  return uniqueKeySets(child).some(key => sameColumns(foreignKey.columns, key))
    ? "one_to_one"
    : "many_to_one"
}

/** 主键列即使元数据 nullable=true 也按非空处理；其他列必须有明确可空证据。 */
export function foreignKeyOptional(child: DdlContextTable, foreignKey: DeclaredForeignKey): boolean {
  const primary = new Set(primaryKeyColumns(child).map(normalizeName))
  const columns = columnMap(child)
  return foreignKey.columns.some((name) => {
    const key = normalizeName(name)
    if (primary.has(key)) return false
    return columns.get(key)?.nullable === true
  })
}

export function findTableByName(
  context: DdlContext,
  name: string,
): DdlContextTable | undefined {
  const wanted = normalizeName(name)
  return (context.tables ?? []).find(table => tableNameKey(table) === wanted)
}

/** 稳定标识/编码列才参与无外键候选，排除状态、类型、时间和普通名称。 */
function isStableJoinColumn(name: string): boolean {
  const value = normalizeName(name)
  if (!value || ["id", "code", "key", "no", "number", "status", "state", "type", "kind"].includes(value)) {
    return false
  }
  return /(?:^|_)(?:id|code|key|no)$/.test(value)
}

export interface SemanticJoinOptions {
  /** 最多返回的候选数，防止宽表之间产生笛卡尔式提示。 */
  limit?: number
}

/**
 * 无声明外键时的共享键候选。
 *
 * 只比较同名稳定列；若一端是主键/唯一键，则该端作为父实体。否则保留确定性的
 * 方向并在 reason 中明确“需确认”，由 Agent 决定是否写入业务推断关系。
 */
export function semanticJoinCandidates(
  context: DdlContext,
  options: SemanticJoinOptions = {},
): SemanticJoinCandidate[] {
  const tables = context.tables ?? []
  const byColumn = new Map<string, DdlContextTable[]>()
  for (const table of tables) {
    const seen = new Set<string>()
    for (const column of table.columns ?? []) {
      const key = columnNameKey(column)
      if (!isStableJoinColumn(key) || seen.has(key)) continue
      seen.add(key)
      const list = byColumn.get(key) ?? []
      list.push(table)
      byColumn.set(key, list)
    }
  }

  const declared = new Set<string>()
  for (const table of tables) {
    for (const foreignKey of foreignKeysOf(table)) {
      for (const column of foreignKey.columns.map(normalizeName)) {
        declared.add(`${table.tableAssetId}:${foreignKey.refTable}:${column}`)
      }
    }
  }

  const candidates: SemanticJoinCandidate[] = []
  const seenPairs = new Set<string>()
  for (const [column, owners] of byColumn) {
    if (owners.length < 2 || owners.length > 20) continue
    for (let leftIndex = 0; leftIndex < owners.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < owners.length; rightIndex += 1) {
        const left = owners[leftIndex]
        const right = owners[rightIndex]
        if (left.tableAssetId === right.tableAssetId) continue
        const leftUnique = isSingleColumnUnique(left, column)
        const rightUnique = isSingleColumnUnique(right, column)
        // 两端都不是唯一键时，同名外键列很可能只是兄弟事实表的共同维度，
        // 直接给“互相引用”候选会制造误导；交给表注释和已有实体语义判断。
        if (!leftUnique && !rightUnique) continue
        let child = left
        let parent = right
        if (rightUnique && !leftUnique) {
          child = left
          parent = right
        } else if (leftUnique && !rightUnique) {
          child = right
          parent = left
        } else {
          // 两端都是唯一键时可能是一对一扩展；按表名固定顺序，避免方向抖动。
          [child, parent] = tableNameKey(left).localeCompare(tableNameKey(right)) <= 0
            ? [left, right]
            : [right, left]
        }
        const fkLike = `${child.tableAssetId}:${tableNameKey(parent)}:${column}`
        if (declared.has(fkLike)) continue
        const pairKey = `${child.tableAssetId}->${parent.tableAssetId}:${column}`
        if (seenPairs.has(pairKey)) continue
        seenPairs.add(pairKey)
        const childColumn = columnMap(child).get(column)
        const optional = childColumn?.nullable === true && !isSingleColumnUnique(child, column)
        candidates.push({
          fromTableAssetId: child.tableAssetId,
          toTableAssetId: parent.tableAssetId,
          columns: [column],
          refColumns: [column],
          cardinality: leftUnique && rightUnique ? "one_to_one" : "many_to_one",
          optional,
          reason: leftUnique !== rightUnique
            ? `两表共有稳定列 ${column}，且 ${tableNameKey(parent)} 的该列是单列主键/唯一键；未发现声明外键，需确认业务引用`
            : `两表的 ${column} 都是单列主键/唯一键，可能是一对一扩展；未发现声明外键，需人工确认`,
        })
      }
    }
  }
  return candidates
    .sort((left, right) => left.fromTableAssetId.localeCompare(right.fromTableAssetId)
      || left.toTableAssetId.localeCompare(right.toTableAssetId)
      || left.columns.join(",").localeCompare(right.columns.join(",")))
    .slice(0, Math.max(1, options.limit ?? 200))
}
