/**
 * code-plan-report：确定性生成 plans/plan-report.json。
 *
 * 旧方案要求模型手写 Python/Spark harness 再解析 logical plan，实际容易反复重写
 * build_plan_report.py。本工具直接扫描工作区 SQL 与代码内嵌 SQL，机械提取：
 * - tables：extractSqlTables 的表引用；
 * - joins：extractJoinKeyPairs 的 JOIN 键对；
 * - outputs：保留空数组（可选字段，不影响白名单/JOIN 校验）。
 *
 * 生成结果仍由 code-plan-validate 校验，不能绕过白名单/本体证据闸门。
 */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { readTextFile, writeTextFile } from "../../../shared/lib/util"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { extractSqlTables, normalizeTableName } from "../lib/whitelist"
import { extractEmbeddedSql, extractJoinKeyPairs } from "../lib/ontology-evidence"
import { isPlanArtifactPath, resolveCodePath } from "../../../shared/code-artifact/code-structure"

const CODE_EXT = /\.(sql|py|scala|java|kt)$/i
const SKIP_DIRS = new Set(["node_modules", ".git", ".llm-calls", "runs", "plans", "docs", "ddls", "resources"])

function listWorkspaceCode(workspace: string): string[] {
  const roots = ["sqls", "python", "spark-app", "flink-app"]
  const out: string[] = []
  const walk = (relative: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(workspace, relative), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const next = `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(next)
      } else if (CODE_EXT.test(entry.name)) {
        out.push(next)
      }
    }
  }
  for (const root of roots) walk(root)
  return out.sort()
}

function sqlChunksOf(file: string, content: string): string[] {
  if (/\.sql$/i.test(file)) return [content]
  return extractEmbeddedSql(content)
}

export const planReportTool: ToolDefinition<
  { files?: string[]; planPath?: string },
  Record<string, unknown>
> = {
  name: "code-plan-report",
  description:
    "确定性生成 plans/plan-report.json：扫描 sqls/、python/、spark-app/、flink-app/ 下的 SQL 与代码内嵌 SQL，提取表引用与 JOIN 键对。生成后必须调用 code-plan-validate 校验。优先使用本工具，不要手写 build_plan_report.py 或重复重写计划报告。",
  inputSchema: z.object({
    files: z.array(z.string()).optional().describe("限定扫描的代码文件；缺省扫描全部 sqls/python/spark-app/flink-app"),
    planPath: z.string().optional().describe("计划报告路径，缺省 plans/plan-report.json"),
  }),
  outputSchema: successObjectSchema({
    planPath: z.string().min(1),
    tables: z.array(z.string()),
    joins: z.array(z.unknown()),
    hash: z.string().min(1),
  }),
  execute(args, ctx) {
    const planPath = (args.planPath ?? "plans/plan-report.json").replace(/\\/g, "/").replace(/^\.\//, "")
    if (!isPlanArtifactPath(planPath)) {
      return toolFail("E_PLAN_FILE_PATH", `计划报告路径必须是 plans/*.json：${planPath}`, { planPath })
    }
    let files = args.files ?? []
    if (files.length === 0) files = listWorkspaceCode(ctx.workspace)
    files = [...new Set(files.map((file) => file.replace(/\\/g, "/").replace(/^\.\//, "")))]
    const invalid = files.filter((file) => !CODE_EXT.test(file) || resolveCodePath(file) === null)
    if (invalid.length > 0) {
      return toolFail("E_PLAN_REPORT_FILES", `计划报告只能扫描可写代码文件：${invalid.join("、")}`, { invalid })
    }
    const tables = new Set<string>()
    const joins = new Map<string, { leftTable: string; leftColumn: string; rightTable: string; rightColumn: string }>()
    const scanned: string[] = []
    for (const file of files) {
      let content: string
      try {
        content = readTextFile(ctx.workspace, file)
      } catch {
        continue
      }
      scanned.push(file)
      for (const chunk of sqlChunksOf(file, content)) {
        for (const table of extractSqlTables(chunk)) tables.add(normalizeTableName(table).short)
        for (const pair of extractJoinKeyPairs(chunk)) {
          const normalized = {
            leftTable: normalizeTableName(pair.tableA).short,
            leftColumn: pair.columnA,
            rightTable: normalizeTableName(pair.tableB).short,
            rightColumn: pair.columnB,
          }
          joins.set(
            `${normalized.leftTable}.${normalized.leftColumn}=${normalized.rightTable}.${normalized.rightColumn}`,
            normalized,
          )
        }
      }
    }
    if (tables.size === 0) {
      const planned = (ctx.guardFacts?.plan as { tables?: unknown } | undefined)?.tables
      if (Array.isArray(planned)) {
        for (const table of planned) tables.add(normalizeTableName(String(table)).short)
      }
    }
    if (tables.size === 0) {
      return toolFail("E_PLAN_REPORT_EMPTY", "未从工作区代码中提取到任何表引用；先完成 SQL/作业写入", {
        scanned,
      })
    }
    const report = {
      source: "code-plan-report",
      tables: [...tables].sort(),
      joins: [...joins.values()],
      outputs: [] as string[],
    }
    const written = writeTextFile(ctx.workspace, planPath, `${JSON.stringify(report, null, 2)}\n`)
    return toolOk({
      ok: true,
      planPath,
      tables: report.tables,
      joinCount: report.joins.length,
      joins: report.joins,
      scannedFiles: scanned,
      hash: written.hash,
      bytes: written.bytes,
    })
  },
}
