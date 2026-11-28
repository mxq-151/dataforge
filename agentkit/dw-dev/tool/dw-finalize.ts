/**
 * 收尾：在 G3 通过后登记交付指针，供下游与人工评审直接引用。
 *
 * 不重写任何产物，也不改契约；冻结状态由 dw-check 写下的 G3 决定。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import path from "node:path"
import { nowIso, writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { upsertRunMeta } from "../../shared/lib/procs"
import { procsDwDevRoot } from "../lib/constants"
import { getRun, isFrozen, updateRun } from "../lib/state"

const def = tool({
  description: "收尾：要求 G3 已通过（契约冻结）且产物齐全，写出 dw-dev/handoff.json 并标记 run 完成。",
  args: {
    runId: z.string().min(1).describe("dw-dataset 返回的 runId"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (!isFrozen(run)) {
        return toolFail(
          "E_GATE_NOT_PASSED",
          `run ${run.runId} 的 G3 未通过（status=${run.stages.G3.status}${run.reopen?.pending ? "，有待处理的重开申请" : ""}），不能收尾`,
          { findings: run.stages.G3.findings ?? [] },
        )
      }
      const missing: string[] = []
      const require = (file: string | undefined, label: string) => {
        if (!file || !fs.existsSync(file)) missing.push(`${label}: ${file ?? "(未生成)"}`)
      }
      require(run.artifacts.contractPath, "契约")
      require(run.artifacts.etlPath, "ETL 草案")
      require(run.artifacts.designDocPath, "设计文档")
      for (const file of run.artifacts.ddlPaths ?? []) require(file, "DDL")
      if (missing.length > 0) {
        return toolFail("E_ARTIFACT_MISSING", "已登记产物不存在，先重跑 dw-ddl / dw-spec / dw-check", { missing })
      }

      const finalizedAt = nowIso()
      const handoffPath = path.join(procsDwDevRoot(root), "handoff.json")
      writeJsonAtomic(handoffPath, {
        version: 1,
        kit: "dw-dev",
        runId: run.runId,
        projectKey: run.projectKey,
        domainCode: run.domainCode,
        domainName: run.domainName,
        dirName: run.dirName,
        publishVersion: run.source.publishVersion,
        generationId: run.source.generationId ?? null,
        contentHash: run.source.contentHash,
        releaseVersion: run.source.releaseVersion ?? null,
        artifacts: run.artifacts,
        contractFrozen: true,
        finalizedAt,
      })
      updateRun(root, run.runId, (next) => {
        next.finalizedAt = finalizedAt
      })
      upsertRunMeta(root, run.runId, "dw-dev", {
        projectKey: run.projectKey,
        domainCode: run.domainCode,
        dirName: run.dirName,
        publishVersion: run.source.publishVersion,
        contentHash: run.source.contentHash,
        status: "completed",
        handoffPath,
        finalizedAt,
      })

      return toolOk({
        runId: run.runId,
        handoffPath,
        finalizedAt,
        contractFrozen: true,
        artifacts: run.artifacts,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-finalize", def, { collectUsage: true })
