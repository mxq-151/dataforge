/**
 * G3 产物之二：指标查询草案 + 6 章数仓设计说明书。
 *
 * 设计文档与 ETL 草案都从同一份契约渲染；无法确定的部分保留 caveats，
 * 不生成 INSERT / 调度变量 / 虚构的落库方式。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { codeDir, contractPath, designDocPath } from "../lib/constants"
import type { DeliveryContract } from "../lib/contract"
import { buildDdl } from "../lib/ddl"
import { buildSpecs, renderDesignDoc, renderEtlFile } from "../lib/spec"
import { evidenceDir, getRun, isFrozen, setStage, updateRun } from "../lib/state"

const def = tool({
  description:
    "G3/ETL：生成指标查询草案（code/{domain}/etl.sql）与 6 章数仓设计说明书（design-docs/{domain}/），保持与契约一致。",
  args: {
    runId: z.string().min(1).describe("dw-dataset 返回的 runId"),
    dryRun: z.boolean().optional().describe("只预览，不落盘"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (isFrozen(run)) {
        return toolFail(
          "E_CONTRACT_FROZEN",
          `run ${run.runId} 的 G3 已通过，产物已冻结；如需重建请先 dw-reopen --approver <name> --reason "..."`,
        )
      }
      const target = run.artifacts.contractPath ?? contractPath(root, run.dirName)
      const contract = readJson<DeliveryContract>(target)
      if (!contract) {
        return toolFail("E_CONTRACT_MISSING", `契约不存在或无法解析：${target}；请先运行 dw-contract`)
      }

      const ddl = buildDdl(contract)
      const specs = buildSpecs(contract)
      const etlPath = path.join(codeDir(root, run.dirName), "etl.sql")
      const docPath = designDocPath(root, run.dirName)
      const etlText = renderEtlFile(contract, specs.specs)
      const docText = renderDesignDoc(contract, { specs: specs.specs, ddl })

      if (args.dryRun === true) {
        return toolOk({
          dryRun: true,
          runId: run.runId,
          etlPath,
          designDocPath: docPath,
          specs: specs.specs.map((spec) => ({
            code: spec.code,
            kind: spec.kind,
            target: spec.target,
            column: spec.column,
            sqlGenerated: Boolean(spec.sql),
            caveats: spec.caveats,
          })),
          warnings: specs.warnings,
        })
      }

      fs.mkdirSync(path.dirname(etlPath), { recursive: true })
      fs.mkdirSync(path.dirname(docPath), { recursive: true })
      writeTextAtomic(etlPath, etlText)
      writeTextAtomic(docPath, docText)
      updateRun(root, run.runId, (next) => {
        next.artifacts.etlPath = etlPath
        next.artifacts.designDocPath = docPath
      })
      setStage(root, run.runId, "G3", "pending", "ETL 草案与设计文档已重建，需重新运行 dw-check")
      writeJsonAtomic(path.join(evidenceDir(root, run.runId), "spec.json"), {
        at: nowIso(),
        runId: run.runId,
        contractPath: target,
        etlPath,
        designDocPath: docPath,
        manualCount: specs.manualCount,
        specs: specs.specs.map((spec) => ({
          code: spec.code,
          kind: spec.kind,
          target: spec.target,
          sqlGenerated: Boolean(spec.sql),
          caveats: spec.caveats,
        })),
        warnings: specs.warnings,
      })

      return toolOk({
        runId: run.runId,
        etlPath,
        designDocPath: docPath,
        counts: {
          metrics: specs.specs.length,
          sqlGenerated: specs.specs.filter((spec) => spec.sql).length,
          manual: specs.manualCount,
        },
        specs: specs.specs.map((spec) => ({
          code: spec.code,
          kind: spec.kind,
          target: spec.target,
          sqlGenerated: Boolean(spec.sql),
          caveats: spec.caveats,
        })),
        warnings: specs.warnings,
        next: "dw-check",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-spec", def)
