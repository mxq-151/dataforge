/**
 * SQL 结构检查（设计文档 5.2 / 5.3 的确定性部分）。
 *
 * 不做方言级解析，只抓会直接破坏正确性的结构：SELECT *、非幂等写入、GROUP BY
 * 与 grain 不一致、引用契约外的 FQN 表/字段、正文 $[。结论标注“非权威”，
 * 权威方言解析留给 G6 的 EXPLAIN / 目标引擎。
 */
import { CODES } from "./constants"
import { columnNames, tableByFqn, type Contract } from "./contract"
import type { ContractTable, Finding } from "./schema"

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
}

export function collectAliasMap(text: string): Map<string, string> {
  const map = new Map<string, string>()
  const regex = /alias_map\s*:\s*([^\n*]+)/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    for (const pair of match[1].split(/[,;]/)) {
      const [alias, fqn] = pair.split("=").map((item) => item.trim())
      if (alias && fqn) map.set(alias, fqn)
    }
  }
  return map
}

function normalizeExpression(expression: string): string {
  return expression
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/\s+/g, "")
    .replace(/^[a-z][a-z0-9_]*\./, "")
    .replace(/^(?:date|year|month|day)\((.*)\)$/, "$1")
}

export function checkSql(text: string, contract: Contract, table: ContractTable): Finding[] {
  const findings: Finding[] = []
  const clean = stripComments(text)
  const lower = clean.toLowerCase()

  if (/\$\s*\[/.test(clean)) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_DS_VAR,
      rule: "$[ 变量",
      msg: "SQL 正文禁止 $[...]（只能出现在 scheduling/ 的参数映射）",
    })
  }

  if (/\bselect\s+\*/i.test(clean)) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_OUTPUT,
      rule: "禁止 SELECT *",
      msg: "3.5：禁止 SELECT *，必须显式列名（契约列）",
    })
  }

  const hasOverwrite = /\binsert\s+overwrite\b/i.test(clean)
  const hasInto = /\binsert\s+into\b/i.test(clean)
  if (!hasOverwrite && hasInto) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_OUTPUT,
      rule: "幂等写入",
      msg: `${table.fqn} 是 SQL 任务：3.5 要求可幂等回刷，使用 INSERT OVERWRITE 而不是 INSERT INTO`,
    })
  } else if (!hasOverwrite && !hasInto) {
    findings.push({
      level: "warning",
      code: CODES.HEADER_OUTPUT,
      rule: "写入语句",
      msg: `未识别到 INSERT OVERWRITE，需人工确认该 SQL 的幂等性（非权威）`,
    })
  }

  // FQN 引用存在性（权威值来自契约）
  const tableRefs = new Set<string>()
  for (const match of clean.matchAll(/\bdw\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\b/g)) tableRefs.add(match[0])
  const columnRefs = new Set<string>()
  for (const match of clean.matchAll(/\bdw\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\b/g)) columnRefs.add(match[0])

  for (const ref of tableRefs) {
    if (!tableByFqn(contract, ref)) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_SOURCE,
        rule: "FQN 表存在",
        msg: `SQL 引用 ${ref} 不在契约中（禁止幻觉表）`,
      })
    }
  }
  for (const ref of columnRefs) {
    const parts = ref.split(".")
    const owner = parts.slice(0, 3).join(".")
    const column = parts[3]
    const contractTable = tableByFqn(contract, owner)
    if (!contractTable) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_SOURCE,
        rule: "FQN 字段存在",
        msg: `SQL 引用 ${ref} 的表 ${owner} 不在契约中`,
      })
      continue
    }
    if (!columnNames(contractTable).includes(column)) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_SOURCE,
        rule: "FQN 字段存在",
        msg: `SQL 引用 ${ref} 的字段 ${column} 不在契约 ${owner} 中`,
      })
    }
  }

  // GROUP BY 与 grain
  const aggregates = /\b(sum|count|avg|min|max|approx_count_distinct)\s*\(/i.test(clean)
  const groupMatch = /\bgroup\s+by\b([\s\S]*?)(?:\bhaving\b|\border\s+by\b|\blimit\b|$)/i.exec(clean)
  if (aggregates) {
    if (groupMatch) {
      const columns = groupMatch[1]
        .split(",")
        .map((item) => normalizeExpression(item.trim()))
        .filter(Boolean)
      const grain = table.grain.map(normalizeExpression)
      const groupSet = new Set(columns)
      const grainSet = new Set(grain)
      const missing = grain.filter((item) => !groupSet.has(item))
      const extra = columns.filter((item) => !grainSet.has(item))
      if (missing.length > 0 || extra.length > 0) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_OUTPUT,
          rule: "GROUP BY 与 grain",
          msg: `GROUP BY [${columns.join(",")}] 与契约 grain [${grain.join(",")}] 不一致` +
            `${missing.length ? `；缺 ${missing.join(",")}` : ""}${extra.length ? `；多 ${extra.join(",")}` : ""}（非权威，需 EXPLAIN 复核）`,
        })
      }
    } else if (table.grain.length > 1) {
      findings.push({
        level: "warning",
        code: CODES.HEADER_OUTPUT,
        rule: "GROUP BY",
        msg: `存在聚合但未识别 GROUP BY，契约 grain 为 [${table.grain.join(",")}]；需人工/EXPLAIN 复核`,
      })
    }
  }

  // 别名必须显式绑定 FQN
  const aliasMap = collectAliasMap(text)
  const aliasUses = new Set<string>()
  for (const match of clean.matchAll(/\b([a-z][a-z0-9]{0,3})\.([a-z][a-z0-9_]*)\b/g)) {
    const alias = match[1]
    if (alias === "dw") continue
    if (["ods", "dwd", "dws", "ads", "dim"].includes(alias)) continue
    aliasUses.add(alias)
  }
  for (const alias of aliasUses) {
    if (!aliasMap.has(alias)) {
      findings.push({
        level: "warning",
        code: CODES.HEADER_OUTPUT,
        rule: "alias_map",
        msg: `SQL 使用别名 ${alias}. 但未在同文件 alias_map 中绑定 FQN（3.1A）`,
      })
    } else {
      const fqn = aliasMap.get(alias) as string
      if (!tableByFqn(contract, fqn)) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_SOURCE,
          rule: "alias_map FQN",
          msg: `alias_map ${alias}=${fqn} 指向的表不在契约中`,
        })
      }
    }
  }

  return findings
}

export function isSqlFile(file: string): boolean {
  return /\.sql$/i.test(file)
}

export function summarizeSql(text: string): { insertOverwrite: boolean; groupBy: string | null; sourceTables: string[] } {
  const clean = stripComments(text)
  const groupMatch = /\bgroup\s+by\b([\s\S]*?)(?:\bhaving\b|\border\s+by\b|\blimit\b|$)/i.exec(clean)
  const tables = new Set<string>()
  for (const match of clean.matchAll(/\bdw\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\b/g)) tables.add(match[0])
  return {
    insertOverwrite: /\binsert\s+overwrite\b/i.test(clean),
    groupBy: groupMatch ? groupMatch[1].trim() : null,
    sourceTables: [...tables],
  }
}

export function usesLowercaseOnly(text: string): boolean {
  return !/[A-Z]/.test(text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/'[^']*'/g, ""))
}
