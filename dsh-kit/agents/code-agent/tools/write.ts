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
import { toolFail } from "../../../shared/lib/http"
import { getDocMetricState } from "../lib/requirement-metric-state"
import { readVerifiedDocLedger } from "../lib/doc-ledger"
import { extractSqlTables, fetchPublishedTables, getWhitelist, mergeWhitelist, stringArrayFrom, tableViolations } from "../lib/whitelist"
import {
  extractEmbeddedSql,
  extractJoinKeyPairs,
  getJoinEvidence,
  joinPairVerdict,
  resetJoinEvidence,
  type JoinKeyPair,
} from "../lib/ontology-evidence"
import { CODE_TOP_PREFIXES, codeHeaderIssues, isPlanArtifactPath, resolveCodePath, upstreamGraphIssues } from "../../../shared/code-artifact/code-structure"
import { successObjectSchema, ToolFileSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"
import { inspectProjectTests, verifyCodeSyntax } from "../../../shared/code-artifact/verification"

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

/** 旧文件中出现的已知指标编码；用于增量写入时防止静默丢指标。 */
function metricsIn(content: string, known: Set<string>): Set<string> {
  if (known.size === 0) return new Set()
  const pattern = [...known]
    .sort((left, right) => right.length - left.length)
    .map((code) => code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")
  const safe = new RegExp(`\\b(?:${pattern})\\b`, "gi")
  return new Set([...content.matchAll(safe)].map((match) => match[0].toUpperCase()))
}

export const writeTool: ToolDefinition<{ files: z.infer<typeof FileSchema>[] }, Record<string, unknown>> = {
  name: "code-write",
  description:
    "把生成的文件写入工作区。目录结构：ddls/<engine>/（DDL 按引擎分目录）、sqls/<layer>/（SQL）、python/<layer>/（Python）、spark-app|flink-app/src/main/{java|scala}/{groupId}/{layer}/（作业程序）；layer ∈ ods|dwd|dws|ads，非代码文件自由放置。代码文件应带约定头注释（@datasource/@engine/@upstream/@params）。越界路径直接失败。增量重写已有文件时不得删除未在设计中标为删除的指标编码。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: successObjectSchema({ files: z.array(ToolFileSchema) }),
  fatalCodes: ["E_CODE_PATH"],
  execute(args, ctx) {
    const state = getDocMetricState(ctx.sessionId)
    const parentInput = (ctx.input ?? {}) as Record<string, unknown>
    // code-write 在 sql/job 子 agent 中执行，sessionId 与父编排器不同；
    // 缓存未继承时从同一已验证需求模型读取，不做 Markdown 正则提取。
    let known = state?.active
    let deleted = state?.deleted
    if (!known) {
      const docPath = typeof parentInput.docPath === "string"
        ? parentInput.docPath
        : typeof ctx.guardFacts?.docPath === "string" ? ctx.guardFacts.docPath : ""
      const docHash = typeof parentInput.docHash === "string"
        ? parentInput.docHash
        : typeof ctx.guardFacts?.docHash === "string" ? ctx.guardFacts.docHash : undefined
      if (docPath) {
        const verified = readVerifiedDocLedger(ctx.workspace, docPath, docHash, { useHistory: false })
        if (verified.model) {
          const metricItems = verified.model.indicators
          known = new Set(metricItems.map((item) => item.code.toUpperCase()))
          deleted = new Set(metricItems
            .filter((item) => item.changeStatus === "removed" || /(?:删除|废弃|下线)/.test(item.fields.status ?? ""))
            .map((item) => item.code.toUpperCase()))
        }
      }
    }
    known ??= new Set(
      (Array.isArray(parentInput.metricCodes) ? parentInput.metricCodes : []).map((code) => String(code).toUpperCase()),
    )
    deleted ??= new Set(
      (Array.isArray(parentInput.deletedMetricCodes) ? parentInput.deletedMetricCodes : []).map((code) => String(code).toUpperCase()),
    )
    const invalid: Array<{ path: string; message: string }> = []
    const prepared: Array<{ target: string; content: string }> = []
    for (const file of args.files) {
      let target: string
      try {
        target = assertWritable(file.path)
      } catch (error) {
        // 单个非法路径不能拖垮整批：先记录，合法文件继续落盘。
        invalid.push({ path: file.path, message: error instanceof Error ? error.message : String(error) })
        continue
      }
      const content = file.content ?? ""
      if (fileExists(ctx.workspace, target)) {
        const previous = readTextFile(ctx.workspace, target)
        const before = metricsIn(previous, known)
        const after = metricsIn(content, known)
        const removed = [...before].filter((code) => !after.has(code) && !deleted.has(code))
        if (removed.length > 0) {
          return toolFail(
            "E_INCREMENTAL_METRIC_REMOVED",
            `增量重写不得删除未在设计中标为删除的指标：${removed.join("、")}；保留原指标代码，或在第 5 章登记状态=删除后再删除`,
            { path: target, removed, deleted: [...deleted] },
          )
        }
      }
      prepared.push({ target, content })
    }
    if (prepared.length === 0) {
      throw Object.assign(new Error(invalid.map((item) => item.message).join("；")), {
        code: "E_CODE_PATH",
        invalid,
      })
    }
    const files = prepared.map((item) => writeTextFile(ctx.workspace, item.target, item.content))
    if (invalid.length > 0) {
      const written = files.map((file) => file.path).join("、")
      const bad = invalid.map((item) => item.path).join("、")
      throw Object.assign(
        new Error(
          `已写入合法文件：${written}；以下路径不合法未写入：${bad}。请只重试不合法路径（sqls/<layer>、python/<layer>、spark-app|flink-app/src/main/{java|scala}/{groupId}/<layer>），不要重写已落盘文件。`,
        ),
        { code: "E_CODE_PATH", invalid, files },
      )
    }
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
    "自检已写入文件：存在性、SQL 危险语句/空文件检查、SQL 表引用与表白名单（发布版资产 ∪ 文档设计表）一致性，以及 JOIN 键对与发布版本体业务 Schema 的对齐（内嵌 SQL 字符串同样校验）。plans/*.json 只校验存在性与 JSON 结构。files 只需传 path，content 从磁盘读取，避免重复传输。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: successObjectSchema({
    ok: z.boolean(),
    issues: z.array(ToolIssueSchema),
    verificationStatus: z.enum(["passed", "failed", "unavailable", "not-required"]).optional(),
    verificationChecks: z.array(z.object({
      kind: z.string(),
      command: z.string().optional(),
      exitCode: z.number().optional(),
      status: z.enum(["passed", "failed", "unavailable", "not-required"]),
    })).optional(),
    testStatus: z.enum(["no-tests", "not-run"]).optional(),
    testEvidence: z.object({ status: z.string(), basis: z.string() }).optional(),
  }),
  // 多文件检查会产生大量 issues；放宽预算，避免只保留前 5 条。
  maxResultBytes: 256 * 1024,
  maxResultChars: 128_000,
  async execute(args, ctx) {
    const issues: CheckIssue[] = []
    // 续跑时进程内白名单缓存为空：从 run input / facts / plan 三处补齐，避免把已知源表误判为越界。
    const inherited = [
      ...new Set([
        ...stringArrayFrom(ctx.input, "publishedTables"),
        ...stringArrayFrom(ctx.guardFacts, "publishedTables"),
        ...stringArrayFrom(ctx.guardFacts?.plan, "tables"),
      ]),
    ]
    const expectedTables = [
      ...new Set([...stringArrayFrom(ctx.input, "expectedTables"), ...stringArrayFrom(ctx.guardFacts, "expectedTables")]),
    ]
    let whitelist = getWhitelist(ctx.sessionId)
    if (!whitelist || whitelist.tables.size === 0) {
      // plan 被跳过时兜底：优先用父 agent 交接的发布版表清单；否则补拉一次资产清单。
      const fetched = inherited.length > 0 ? { tables: [], warnings: [] } : await fetchPublishedTables(ctx)
      const tables = [...new Set([...inherited, ...fetched.tables, ...expectedTables])]
      if (tables.length > 0) {
        whitelist = mergeWhitelist(ctx.sessionId, tables, expectedTables.length > 0)
      } else {
        issues.push({
          code: "W_SQL_WHITELIST_UNAVAILABLE",
          message: "表白名单不可用（资产清单读取失败且未交接 publishedTables/expectedTables），跳过 SQL 表引用一致性校验",
          severity: "warning",
        })
      }
    } else if (inherited.length > 0) {
      // 子 agent 首次自检时补入父 agent 的发布版表，避免把源表误判为白名单外。
      whitelist = mergeWhitelist(ctx.sessionId, inherited, whitelist.strict)
    }
    let evidenceNotified = false
    const checkedTargets: string[] = []
    for (const file of args.files) {
      if (isPlanArtifactPath(file.path)) {
        // plans/*.json 由 harness 生成：只校验存在性与 JSON 结构，不做代码头/SQL 检查。
        const target = file.path.replace(/\\/g, "/").replace(/^\.\//, "")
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
        try {
          const parsed = JSON.parse(content) as unknown
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            issues.push({ code: "E_FILE_JSON_INVALID", message: `计划报告必须是 JSON 对象：${target}`, severity: "error" })
          }
        } catch {
          issues.push({ code: "E_FILE_JSON_INVALID", message: `计划报告不是合法 JSON：${target}`, severity: "error" })
        }
        continue
      }
      let target: string
      try {
        target = assertWritable(file.path)
      } catch (error) {
        // 历史计划可能登记了不可写路径：作为 issue 返回，让 review 回退修复，而不是整次自检失败。
        issues.push({
          code: "E_CODE_PATH",
          message: error instanceof Error ? error.message : String(error),
          severity: "error",
        })
        continue
      }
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
    const verification = await verifyCodeSyntax({ workspace: ctx.workspace, files: checkedTargets })
    const testEvidence = inspectProjectTests(ctx.workspace, checkedTargets)
    issues.push(...verification.issues)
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
    return {
      ok: !issues.some((issue) => issue.severity === "error"),
      issues,
      verificationStatus: verification.status,
      verificationChecks: verification.checks,
      // 当前 code-check 不执行项目测试；不得把语法/编译通过表述为测试通过。
      testStatus: testEvidence.status,
      testEvidence,
    }
  },
}
