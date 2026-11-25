/**
 * G3 产物之一：按交付契约生成 ODS / DM 建表 DDL。
 *
 * 只从已落盘的契约读，不重新投影本体：契约冻结后任何 DDL 变化都必须先重开契约，
 * 否则会出现「契约与 DDL 各说一套」。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { contractPath, ddlDir } from "../lib/constants"
import type { DeliveryContract } from "../lib/contract"
import { buildDdl, ddlFileName, renderDdlFile } from "../lib/ddl"
import { evidenceDir, getRun, isFrozen, setStage, updateRun } from "../lib/state"

const def = tool({
  description:
    "G3/DDL：按已落盘的交付契约生成 ODS 来源表镜像与 DM 交付表建表语句，写入 ddl/{domain}/。不改契约。",
  args: {
    runId: z.string().min(1).describe("dw-dataset 返回的 runId"),
    dryRun: z.boolean().optional().describe("只预览 DDL，不落盘"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (isFrozen(run)) {
        return toolFail(
          "E_CONTRACT_FROZEN",
          `run ${run.runId} 的 G3 已通过，契约与产物已冻结；如需重建请先 dw-reopen --approver <name> --reason "..."`,
        )
      }
      const target = run.artifacts.contractPath ?? contractPath(root, run.dirName)
      const contract = readJson<DeliveryContract>(target)
      if (!contract) {
        return toolFail("E_CONTRACT_MISSING", `契约不存在或无法解析：${target}；请先运行 dw-contract`)
      }

      const build = buildDdl(contract)
      const files = build.tables.map((table, index) => {
        const name = `${String(index + 1).padStart(2, "0")}_${ddlFileName(table)}`
        return {
          table,
          path: path.join(ddlDir(root, run.dirName), name),
          content: renderDdlFile(table, contract),
        }
      })

      if (args.dryRun === true) {
        return toolOk({
          dryRun: true,
          runId: run.runId,
          files: files.map((file) => ({ path: file.path, table: file.table.fqn, kind: file.table.kind })),
          ddl: files.map((file) => file.content),
          warnings: build.warnings,
        })
      }

      for (const file of files) {
        fs.mkdirSync(path.dirname(file.path), { recursive: true })
        writeTextAtomic(file.path, file.content)
      }
      const ddlPaths = files.map((file) => file.path)
      updateRun(root, run.runId, (next) => {
        next.artifacts.ddlPaths = ddlPaths
      })
      setStage(root, run.runId, "G3", "pending", "DDL 已重建，需重新运行 dw-check")
      writeJsonAtomic(path.join(evidenceDir(root, run.runId), "ddl.json"), {
        at: nowIso(),
        runId: run.runId,
        contractPath: target,
        files: files.map((file) => ({ path: file.path, table: file.table.fqn, kind: file.table.kind, columns: file.table.columns.length })),
        warnings: build.warnings,
      })

      return toolOk({
        runId: run.runId,
        ddlPaths,
        tables: build.tables.map((table) => ({
          kind: table.kind,
          fqn: table.fqn,
          columns: table.columns.length,
          partitionColumns: table.partitionColumns,
        })),
        warnings: build.warnings,
        next: "dw-spec",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-ddl", def)
