/**
 * code-write / code-check：白名单写入与自检。
 *
 * 目录结构规范（lib/code-structure.ts）：sql/、ddl/、etl/ 下必须按数仓分层组织
 * （第二级 ∈ ods|dwd|dws|ads，E_CODE_PATH_LAYER 硬校验）；warehouse/src/scripts 自由。
 *
 * code-check 除文件/SQL 基本检查外，还有四类一致性校验：
 * 1. SQL 表引用与表白名单（发布版资产 ∪ 文档设计表）比对：expectedTables 已交接
 *    时越界 → E_SQL_TABLE_LEAK（error）；未交接 → W_SQL_TABLE_LEAK（warning）；
 * 2. JOIN 键对与发布版本体业务 Schema 对齐：SQL 的 `a.x = b.y` 键对经别名解析后，
 *    表对已建模但键不匹配证据 → E_JOIN_KEY_NOT_IN_ONTOLOGY（error）；表对无建模
 *    关系 → W_JOIN_PAIR_UNMODELED（warning，本体缺口/设计新表）；证据不可用 → 跳过；
 * 3. 代码头块注释约定（@datasource/@engine/@upstream/@params）：缺失/越枚举 →
 *    W_CODE_HEADER_*（warning）；
 * 4. 多语言：.sql 全量校验；java/scala/python/kotlin 提取**内嵌 SQL 字符串**按同样
 *    规则校验（Spark SQL 字符串是数仓 ETL 主流写法）。DataFrame API 式 join 因
 *    别名追踪不可靠不做硬校验；执行计划深检走 code-run-harness + code-plan-validate。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { fileExists, readTextFile, writeTextFile } from "../../../shared/lib/util"
import { extractSqlTables, fetchPublishedTables, getWhitelist, mergeWhitelist, stringArrayFrom, tableViolations } from "../lib/whitelist"
import {
  extractEmbeddedSql,
  extractJoinKeyPairs,
  getJoinEvidence,
  joinPairVerdict,
  resetJoinEvidence,
  type JoinKeyPair,
} from "../lib/ontology-evidence"
import { CODE_TOP_PREFIXES, codeHeaderIssues, resolveCodePath, upstreamGraphIssues } from "../lib/code-structure"

export { CODE_TOP_PREFIXES as WRITE_PREFIXES }

export function assertWritable(path: string): string {
  const info = resolveCodePath(path)
  if (!info) {
    throw Object.assign(
      new Error(
        `路径不合法：${path}；代码文件（.sql/.py/.scala/.java/.kt）必须位于 ddls/<engine>/、sqls/<layer>/、python/<layer>/、spark-app|flink-app/src/main/{java|scala}/{groupId}/{layer}/ 分层结构（layer ∈ ods|dwd|dws|ads），非代码文件可在上述目录内自由放置`,
      ),
      { code: "E_CODE_PATH" },
    )
  }
  return info.normalized
}

const FileSchema = z.object({
  path: z.string().min(1),
  // 编排器 review 阶段只有文件路径（从 facts 交接），content 缺省时从磁盘读取。
  content: z.string().optional(),
})

export const writeTool: ToolDefinition<{ files: z.infer<typeof FileSchema>[] }, Record<string, unknown>> = {
  name: "code-write",
  description:
    "把生成的文件写入工作区。目录结构：ddls/<engine>/（DDL 按引擎分目录）、sqls/<layer>/（SQL）、python/<layer>/（Python）、spark-app|flink-app/src/main/{java|scala}/{groupId}/{layer}/（作业程序）；layer ∈ ods|dwd|dws|ads，非代码文件自由放置。代码文件应带约定头注释（@datasource/@engine/@upstream/@params）。越界路径直接失败。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: z.any(),
  fatalCodes: ["E_CODE_PATH"],
  execute(args, ctx) {
    const files = args.files.map((file) => {
      const target = assertWritable(file.path)
      return writeTextFile(ctx.workspace, target, file.content)
    })
    return { files }
  },
}

type CheckIssue = { code: string; message: string; severity: string }

/** 语言感知的 SQL 片段：.sql 取全文；java/scala/python/kotlin 取内嵌 SQL 字符串。 */
function sqlChunksOf(path: string, content: string): Array<{ chunk: string; embedded: boolean }> {
  if (/\.sql$/i.test(path)) return [{ chunk: content, embedded: false }]
  if (/\.(scala|java|py|kt)$/i.test(path)) {
    return extractEmbeddedSql(content).map((chunk) => ({ chunk, embedded: true }))
  }
  return []
}

export const checkTool: ToolDefinition<{ files: z.infer<typeof FileSchema>[] }, Record<string, unknown>> = {
  name: "code-check",
  description:
    "自检已写入文件：存在性、SQL 危险语句/空文件检查、SQL 表引用与表白名单（发布版资产 ∪ 文档设计表）一致性，以及 JOIN 键对与发布版本体业务 Schema 的对齐（内嵌 SQL 字符串同样校验）。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: z.any(),
  async execute(args, ctx) {
    const issues: CheckIssue[] = []
    let whitelist = getWhitelist(ctx.sessionId)
    if (!whitelist || whitelist.tables.size === 0) {
      // plan 被跳过时兜底：补拉一次资产清单；失败则跳过表引用校验（降级为警告）。
      const expectedTables = stringArrayFrom(ctx.input, "expectedTables")
      const fetched = await fetchPublishedTables(ctx)
      if (fetched.tables.length > 0 || expectedTables.length > 0) {
        whitelist = mergeWhitelist(ctx.sessionId, [...fetched.tables, ...expectedTables], expectedTables.length > 0)
      } else {
        issues.push({
          code: "W_SQL_WHITELIST_UNAVAILABLE",
          message: "表白名单不可用（资产清单读取失败且未交接 expectedTables），跳过 SQL 表引用一致性校验",
          severity: "warning",
        })
      }
    }
    let evidenceNotified = false
    const checkedTargets: string[] = []
    for (const file of args.files) {
      const target = assertWritable(file.path)
      checkedTargets.push(target)
      if (!fileExists(ctx.workspace, target)) {
        issues.push({ code: "E_FILE_MISSING", message: `文件不存在：${target}`, severity: "error" })
        continue
      }
      const content = file.content ?? readTextFile(ctx.workspace, target)
      if (!content.trim()) {
        issues.push({ code: "E_FILE_EMPTY", message: `文件为空：${target}`, severity: "error" })
        continue
      }
      issues.push(...codeHeaderIssues(target, content))
      for (const { chunk, embedded } of sqlChunksOf(target, content)) {
        if (!/\b(select|insert|create|with)\b/i.test(chunk)) {
          if (!embedded) {
            issues.push({ code: "E_SQL_NO_STATEMENT", message: `SQL 文件没有可识别语句：${target}`, severity: "error" })
          }
          continue
        }
        if (/\b(drop\s+database|truncate\s+table)\b/i.test(chunk)) {
          issues.push({
            code: "E_SQL_DANGEROUS",
            message: `SQL 含危险语句：${target}${embedded ? "（内嵌 SQL）" : ""}`,
            severity: "error",
          })
        }
        if (whitelist && whitelist.tables.size > 0) {
          const refs = extractSqlTables(chunk)
          const leaked = tableViolations(refs, whitelist.tables)
          for (const table of leaked) {
            issues.push({
              code: whitelist.strict ? "E_SQL_TABLE_LEAK" : "W_SQL_TABLE_LEAK",
              message: `SQL 引用了白名单外的表：${table}（白名单=发布版资产 ∪ 文档设计表${whitelist.strict ? "" : "；未交接 expectedTables，仅警告"}）：${target}`,
              severity: whitelist.strict ? "error" : "warning",
            })
          }
        }
        // JOIN 键对与本体证据对齐：仅当存在键对时才拉取证据。
        const keyPairs: JoinKeyPair[] = extractJoinKeyPairs(chunk)
        if (keyPairs.length === 0) continue
        let evidence = await getJoinEvidence(ctx)
        if (!evidence) {
          if (!evidenceNotified) {
            issues.push({
              code: "W_JOIN_EVIDENCE_UNAVAILABLE",
              message: "发布版本体业务 Schema 不可用，跳过 JOIN 键对齐校验",
              severity: "warning",
            })
            evidenceNotified = true
          }
          continue
        }
        for (const pair of keyPairs) {
          const verdict = joinPairVerdict(pair, evidence)
          if (verdict === "ok") continue
          const described = `${pair.tableA}.${pair.columnA} = ${pair.tableB}.${pair.columnB}`
          if (verdict === "mismatch") {
            issues.push({
              code: "E_JOIN_KEY_NOT_IN_ONTOLOGY",
              message: `JOIN 键对 ${described} 不在本体已建模的关系证据中：${target}${embedded ? "（内嵌 SQL）" : ""}`,
              severity: "error",
            })
          } else {
            issues.push({
              code: "W_JOIN_PAIR_UNMODELED",
              message: `JOIN 涉及的表对（${pair.tableA} ↔ ${pair.tableB}）在本体中没有已解析的建模关系：${target}${embedded ? "（内嵌 SQL）" : ""}`,
              severity: "warning",
            })
          }
        }
      }
    }
    // @upstream 依赖图校验：存在性 + 环检测（沿 upstream 递归闭包）；异常降级为警告。
    if (checkedTargets.length > 0) {
      try {
        issues.push(...upstreamGraphIssues(ctx.workspace, checkedTargets))
      } catch (error) {
        issues.push({
          code: "W_UPSTREAM_GRAPH_UNAVAILABLE",
          message: `依赖图校验不可用：${error instanceof Error ? error.message : String(error)}`,
          severity: "warning",
        })
      }
    }
    return { ok: !issues.some((issue) => issue.severity === "error"), issues }
  },
}
