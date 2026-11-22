/**
 * dw_scaffold：按契约生成确定性脚手架（设计文档 3.4B/C/F、R16）。
 *
 * 默认只预览；write=true 才落盘，且默认不覆盖已有文件（force 才覆盖）。
 * 模型只负责补业务逻辑，DDL/调度/依赖映射这类机械部分由本工具保证一致。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { procsRoot } from "../../shared/lib/procs"
import { contractPath } from "../lib/constants"
import { loadContract, codePathOf, ddlPathOf, dqcPathOf, schedulePathOf, tableShortName, targetEngines } from "../lib/contract"
import {
  buildCodeScaffold,
  buildDdl,
  buildDqcScaffold,
  buildDqcScheduling,
  buildPom,
  buildScheduling,
  EXTERNAL_TASKS_TEMPLATE,
  REQUIREMENTS_TEMPLATE,
} from "../lib/templates"
import type { ContractTable } from "../lib/schema"
import { fail, ok, resolveRoot } from "../lib/toolkit"

const ACTIONS = ["ddl", "code", "dqc", "schedule", "dqc_schedule", "pom", "requirements", "external_tasks", "all"] as const

function writeFile(root: string, target: string, content: string, force: boolean): { path: string; written: boolean } {
  const absolute = path.isAbsolute(target) ? target : path.join(root, target)
  if (fs.existsSync(absolute) && !force) return { path: target, written: false }
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  fs.writeFileSync(absolute, content, "utf8")
  return { path: target, written: true }
}

export default tool({
  description:
    "脚手架：按契约生成 DDL/代码骨架/DQC/调度/pom/requirements/external_tasks；默认预览，write=true 落盘，" +
    "已有文件默认不覆盖（force 覆盖）。",
  args: {
    action: z.enum(ACTIONS),
    runId: z.string().optional(),
    contractPath: z.string().optional(),
    table: z.string().optional(),
    engine: z.string().optional(),
    stack: z.string().optional(),
    project: z.string().optional(),
    moduleDir: z.string().optional(),
    write: z.boolean().optional(),
    force: z.boolean().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = args.runId ?? ""
      const { contract, findings } = loadContract(root, runId)
      if (!contract) return ok({ action: args.action, ok: false, findings })
      const project = args.project ?? "dw_project"
      const selected: ContractTable[] = args.table
        ? contract.tables.filter((table) => table.fqn === args.table)
        : contract.tables
      if (args.table && selected.length === 0) return ok({ action: args.action, ok: false, error: `契约中不存在 ${args.table}` })

      const outputs: Array<{ path: string; content: string }> = []

      const addTable = (table: ContractTable) => {
        const nonExternal = !table.external
        if (args.action === "ddl" || args.action === "all") {
          const engines = args.engine ? [args.engine] : targetEngines(table)
          for (const engine of engines) outputs.push({ path: ddlPathOf(table, engine), content: buildDdl(table, engine) })
        }
        if (nonExternal && (args.action === "code" || args.action === "all")) {
          outputs.push({ path: codePathOf(table), content: buildCodeScaffold(table, { project, stack: args.stack }) })
        }
        if (nonExternal && (args.action === "dqc" || args.action === "all")) {
          outputs.push({ path: dqcPathOf(table), content: buildDqcScaffold(table, project) })
        }
        if (nonExternal && (args.action === "schedule" || args.action === "all")) {
          outputs.push({ path: schedulePathOf(tableShortName(table)), content: buildScheduling(table, { project }) })
        }
        if (nonExternal && (args.action === "dqc_schedule" || args.action === "all")) {
          outputs.push({ path: schedulePathOf(`${tableShortName(table)}_dqc`), content: buildDqcScheduling(table, { project }) })
        }
        if ((args.action === "pom" || args.action === "all") && table.stack !== undefined && ["spark-jvm", "flink-jvm"].includes(table.stack)) {
          const module = args.moduleDir ?? path.dirname(codePathOf(table))
          outputs.push({ path: `${module}/pom.xml`, content: buildPom({ artifactId: `${table.layer}-${table.domain}` }) })
        }
      }

      if (args.action === "requirements") {
        outputs.push({ path: "code/pyspark/requirements.txt", content: REQUIREMENTS_TEMPLATE })
      } else if (args.action === "external_tasks") {
        outputs.push({ path: path.join(procsRoot(root), "dw-dev", "external_tasks.yaml"), content: EXTERNAL_TASKS_TEMPLATE })
      } else {
        for (const table of selected) addTable(table)
      }

      const results = outputs.map((item) => {
        if (!args.write) return { path: item.path, written: false, preview: item.content }
        return writeFile(root, item.path, item.content, Boolean(args.force))
      })
      return ok({
        action: args.action,
        count: results.length,
        written: results.filter((item) => item.written).length,
        files: results.map((item) => ({ path: item.path, written: item.written })),
        previews: args.write ? undefined : results.slice(0, 3),
      })
    } catch (error) {
      return fail(error)
    }
  },
})
