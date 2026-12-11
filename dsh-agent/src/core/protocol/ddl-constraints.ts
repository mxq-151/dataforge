/**
 * 表约束的引擎无关语义 + 各引擎写法。
 *
 * 四个语义：primaryKey（主键列）、foreignKeys（逻辑外键）、businessDomains（业务域码）、
 * tableType（dim/fact/other）。**它们不属于任何引擎**；Hive 的 TBLPROPERTIES 只是其中一种写法。
 *
 * 各引擎写法（parse 与 render 双向一致）：
 * - hive / spark：TBLPROPERTIES ('primary_key','foreign_key.N','business_domains','table_type')
 * - doris / starrocks：UNIQUE KEY(...) 或 PRIMARY KEY(...) 键模型 + PROPERTIES("business_domains"=...)
 * - flink：PRIMARY KEY (...) NOT ENFORCED + WITH ('business_domains'=...)
 * - mysql / pg：原生 PRIMARY KEY (...) / FOREIGN KEY ... REFERENCES，业务域名用表 COMMENT 的 JSON
 * - clickhouse：ORDER BY / PRIMARY KEY 表达式 + COMMENT 'JSON'（无原生外键，不强制）
 *
 * 备注：业务域与表类型在任何引擎都没有原生槽位，统一走“扩展属性通道”
 * （props / WITH / COMMENT JSON），由本模块负责读写，避免各处自造格式。
 */

export type TableTypeCode = 'dim' | 'fact' | 'other'

export interface ForeignKeyRef {
  column: string
  refDb: string
  refTable: string
  refColumn: string
}

export interface EngineConstraints {
  primaryKey: string[]
  foreignKeys: ForeignKeyRef[]
  businessDomains: string[]
  tableType: TableTypeCode | ''
  /** 声明来自哪种写法，便于报错定位。 */
  source: 'tblproperties' | 'properties' | 'native' | 'comment-json' | 'none'
}

export const EMPTY_CONSTRAINTS: EngineConstraints = {
  primaryKey: [],
  foreignKeys: [],
  businessDomains: [],
  tableType: '',
  source: 'none',
}

/** 业务域/表类型的 JSON 载体（mysql/pg/clickhouse 的 COMMENT 用）。 */
export interface ExtendedAttributes {
  business_domains?: string[]
  table_type?: TableTypeCode
  foreign_key?: Record<string, string>
}

function splitList(value: string | undefined): string[] {
  return String(value ?? '')
    .split(/[,，]/)
    .map(item => item.trim())
    .filter(Boolean)
}

/** 解析 `col -> db.table(col)` / `col1,col2 -> db.table(a,b)`。 */
export function parseForeignKeySpec(spec: string): ForeignKeyRef[] {
  const match = String(spec ?? '').match(/^\s*([\w,\s]+?)\s*->\s*([\w.]+)\s*\(\s*([\w,\s]+?)\s*\)\s*$/)
  if (!match) return []
  const columns = splitList(match[1])
  const refColumns = splitList(match[3])
  const [refDb, refTable] = match[2].includes('.') ? match[2].split('.') : ['', match[2]]
  return columns.map((column, index) => ({
    column,
    refDb: refDb ?? '',
    refTable: refTable ?? '',
    refColumn: refColumns[index] ?? refColumns[0] ?? '',
  }))
}

export function formatForeignKeySpec(ref: ForeignKeyRef): string {
  return `${ref.column} -> ${ref.refDb ? `${ref.refDb}.` : ''}${ref.refTable}(${ref.refColumn})`
}

/** 归一化 props/with 片段里的键值（兼容 'k'='v' 与 "k"="v"）。 */
export function parsePropertyBlock(text: string): Record<string, string> {
  const props: Record<string, string> = {}
  for (const match of String(text ?? '').matchAll(/['"]([^'"]+)['"]\s*=\s*['"]([^'"]*)['"]/g)) {
    props[match[1]!.toLowerCase()] = match[2]!
  }
  return props
}

/** 从 PROPERTIES(...) / TBLPROPERTIES(...) / WITH(...) 中取属性块正文。 */
function propertyBody(ddl: string, keyword: RegExp): string {
  return ddl.match(keyword)?.[1] ?? ''
}

function blockBody(ddl: string): string {
  return ddl.match(/CREATE\s+TABLE[^(]*\(([\s\S]*?)\n\)/i)?.[1] ?? ''
}

function tableComment(ddl: string): string {
  // 表级 COMMENT：取列括号之后的表尾子句（mysql 的 COMMENT=、pg 的 COMMENT ON、
  // clickhouse 的 COMMENT '...'，JSON 载体优先）
  const tail = ddl.split(/\n\)\s*/).slice(1).join('\n)')
  return tail.match(/COMMENT(?:\s+ON\s+TABLE\s+\S+)?\s*=?\s*'(\{[\s\S]*?\})'/)?.[1]
    ?? tail.match(/^\s*COMMENT\s*=?\s*'([^']*)'/im)?.[1]
    ?? ''
}

function parseCommentJson(ddl: string): ExtendedAttributes | null {
  const raw = tableComment(ddl).trim()
  if (!raw.startsWith('{')) return null
  try {
    const parsed = JSON.parse(raw) as ExtendedAttributes
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 原生 PRIMARY KEY / ORDER BY 子句里的列。 */
function nativePrimaryKey(ddl: string): string[] {
  const primary = ddl.match(/PRIMARY\s+KEY\s*\(([^)]*)\)/i)?.[1]
  if (primary) return splitList(primary.replace(/[`"]/g, ''))
  // Doris 的键模型写法是 UNIQUE KEY(...)
  const unique = ddl.match(/UNIQUE\s+KEY\s*\(([^)]*)\)/i)?.[1]
  if (unique) return splitList(unique.replace(/[`\"]/g, ''))
  const order = ddl.match(/ORDER\s+BY\s*\(([^)]*)\)/i)?.[1]
  if (order) return splitList(order.replace(/[`\"]/g, ''))
  return []
}

/** 原生 FOREIGN KEY ... REFERENCES 子句。 */
function nativeForeignKeys(ddl: string): ForeignKeyRef[] {
  const out: ForeignKeyRef[] = []
  for (const match of ddl.matchAll(/FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+([\w.`"]+)\s*\(([^)]*)\)/gi)) {
    const columns = splitList(match[1]!.replace(/[`"]/g, ''))
    const ref = match[2]!.replace(/[`"]/g, '')
    const refColumns = splitList(match[3]!.replace(/[`"]/g, ''))
    const [refDb, refTable] = ref.includes('.') ? ref.split('.') : ['', ref]
    columns.forEach((column, index) => {
      out.push({ column, refDb: refDb ?? '', refTable: refTable ?? '', refColumn: refColumns[index] ?? refColumns[0] ?? '' })
    })
  }
  return out
}

/**
 * 解析某引擎的 DDL，取出四个语义。写法不认识时返回空结构（调用方据此报缺失）。
 */
export function parseEngineConstraints(engine: string, ddl: string): EngineConstraints {
  const normalizedEngine = String(engine ?? '').toLowerCase()
  // 块结束一律取“行首的 )”：属性值里可能含 (col)，不能用第一个 ) 收口
  const props = {
    ...parsePropertyBlock(propertyBody(ddl, /TBLPROPERTIES\s*\(([\s\S]*?)\n\)/i)),
    ...parsePropertyBlock(propertyBody(ddl, /PROPERTIES\s*\(([\s\S]*?)\n\)/i)),
    ...parsePropertyBlock(propertyBody(ddl, /WITH\s*\(([\s\S]*?)\n\)/i)),
  }
  const json = parseCommentJson(ddl)

  const primaryKey = splitList(props['primary_key'])
  const propertyForeignKeys = Object.entries(props)
    .filter(([key]) => /^foreign_key(\.\d+)?$/.test(key))
    .flatMap(([, value]) => parseForeignKeySpec(value))
  const propertyDomains = splitList(props['business_domains'])
  const propertyType = (props['table_type'] ?? '').toLowerCase() as TableTypeCode | ''

  const resolvedPrimaryKey = primaryKey.length ? primaryKey : nativePrimaryKey(ddl)
  const foreignKeys = propertyForeignKeys.length ? propertyForeignKeys : nativeForeignKeys(ddl)
  const businessDomains = propertyDomains.length ? propertyDomains : (json?.business_domains ?? [])
  const tableType = propertyType || (json?.table_type ? String(json.table_type).toLowerCase() as TableTypeCode : '')

  const source: EngineConstraints['source'] = props['primary_key'] || props['table_type']
    ? 'tblproperties'
    : Object.keys(props).length && /PROPERTIES|WITH/i.test(ddl)
      ? 'properties'
      : json
        ? 'comment-json'
        : resolvedPrimaryKey.length || foreignKeys.length
          ? 'native'
          : 'none'

  return {
    primaryKey: resolvedPrimaryKey,
    foreignKeys,
    businessDomains,
    tableType: ['dim', 'fact', 'other'].includes(tableType) ? tableType : '',
    source: normalizedEngine ? source : 'none',
  }
}

export interface RenderConstraintOptions {
  primaryKey: string[]
  foreignKeys?: ForeignKeyRef[]
  businessDomains: string[]
  tableType: TableTypeCode
}

function propertyPairs(options: RenderConstraintOptions): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  if (options.primaryKey.length) pairs.push(['primary_key', options.primaryKey.join(',')])
  ;(options.foreignKeys ?? []).forEach((ref, index) => pairs.push([`foreign_key.${index + 1}`, formatForeignKeySpec(ref)]))
  if (options.businessDomains.length) pairs.push(['business_domains', options.businessDomains.join(',')])
  if (options.tableType) pairs.push(['table_type', options.tableType])
  return pairs
}

/**
 * 渲染某引擎的约束写法。`inline` 用于 mysql/pg 的表体内约束（PK/FK），
 * 其余内容按引擎放进 props / WITH / COMMENT JSON。
 */
export function renderEngineConstraints(
  engine: string,
  options: RenderConstraintOptions,
): { inline: string[]; afterBody: string[] } {
  const normalizedEngine = String(engine ?? '').toLowerCase()
  const inline: string[] = []
  const afterBody: string[] = []
  const json: ExtendedAttributes = {
    ...(options.businessDomains.length ? { business_domains: options.businessDomains } : {}),
    ...(options.tableType ? { table_type: options.tableType } : {}),
  }

  switch (normalizedEngine) {
    case 'hive':
    case 'spark': {
      const pairs = propertyPairs(options)
      if (pairs.length) {
        afterBody.push(`TBLPROPERTIES (\n${pairs.map(([key, value]) => `  '${key}'='${value}'`).join(',\n')}\n)`)
      }
      return { inline, afterBody }
    }
    case 'doris':
    case 'starrocks': {
      if (options.primaryKey.length) {
        const keyword = normalizedEngine === 'starrocks' ? 'PRIMARY KEY' : 'UNIQUE KEY'
        afterBody.push(`${keyword} (${options.primaryKey.map(column => `\`${column}\``).join(', ')})`)
      }
      const pairs = propertyPairs(options).filter(([key]) => key === 'business_domains' || key === 'table_type')
      if (pairs.length) {
        afterBody.push(`PROPERTIES (\n${pairs.map(([key, value]) => `  "${key}" = "${value}"`).join(',\n')}\n)`)
      }
      return { inline, afterBody }
    }
    case 'flink': {
      if (options.primaryKey.length) inline.push(`PRIMARY KEY (${options.primaryKey.join(', ')}) NOT ENFORCED`)
      const pairs = propertyPairs(options).filter(([key]) => key !== 'primary_key')
      if (pairs.length) {
        afterBody.push(`WITH (\n${pairs.map(([key, value]) => `  '${key}' = '${value}'`).join(',\n')}\n)`)
      }
      return { inline, afterBody }
    }
    case 'mysql': {
      if (options.primaryKey.length) inline.push(`PRIMARY KEY (${options.primaryKey.map(c => `\`${c}\``).join(', ')})`)
      ;(options.foreignKeys ?? []).forEach((ref, index) => {
        inline.push(`CONSTRAINT \`fk_${index + 1}\` FOREIGN KEY (\`${ref.column}\`) REFERENCES ${ref.refDb ? `\`${ref.refDb}\`.` : ''}\`${ref.refTable}\` (\`${ref.refColumn}\`)`)
      })
      if (json.business_domains || json.table_type) afterBody.push(`COMMENT='${JSON.stringify(json)}'`)
      return { inline, afterBody }
    }
    case 'pg': {
      if (options.primaryKey.length) inline.push(`PRIMARY KEY (${options.primaryKey.join(', ')})`)
      ;(options.foreignKeys ?? []).forEach((ref, index) => {
        inline.push(`CONSTRAINT fk_${index + 1} FOREIGN KEY (${ref.column}) REFERENCES ${ref.refDb ? `${ref.refDb}.` : ''}${ref.refTable} (${ref.refColumn})`)
      })
      if (json.business_domains || json.table_type) afterBody.push(`COMMENT ON TABLE %TABLE% IS '${JSON.stringify(json)}'`)
      return { inline, afterBody }
    }
    case 'clickhouse': {
      // ClickHouse 无原生外键：PK 走 ORDER BY，业务域/表类型进 COMMENT JSON
      if (options.primaryKey.length) afterBody.push(`ORDER BY (${options.primaryKey.join(', ')})`)
      if (json.business_domains || json.table_type) afterBody.push(`COMMENT '${JSON.stringify(json)}'`)
      return { inline, afterBody }
    }
    default:
      return { inline, afterBody }
  }
}
