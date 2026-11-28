/** 收尾：报告存在才允许收尾，并写出 data-analysis/handoff.json 供下游引用。 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import { nowIso, writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { upsertRunMeta } from "../../shared/lib/procs"
import { handoffPath } from "../lib/constants"
import { datasetSummaryOf, getRun, updateRun } from "../lib/state"

const def = tool({
  description: "收尾：要求报告已生成（且未执行查询的事实被保留），写出 data-analysis/handoff.json 并标记 run 完成。",
  args: {
    runId: z.string().min(1).describe("ana-dataset 返回的 runId"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (!run.reportPath || !fs.existsSync(run.reportPath)) {
        return toolFail("E_REPORT_MISSING", "报告尚未生成或已被删除；请先运行 ana-report", {
          reportPath: run.reportPath ?? null,
        })
      }
      const finalizedAt = nowIso()
      const target = handoffPath(root)
      writeJsonAtomic(target, {
        version: 1,
        kit: "data-analysis",
        runId: run.runId,
        projectKey: run.projectKey,
        question: run.question,
        analysisType: run.analysisType ?? null,
        dataset: datasetSummaryOf(run),
        reportPath: run.reportPath,
        executed: false,
        drafts: run.drafts.map((draft) => ({ id: draft.id, metricCodes: draft.metricCodes, hasSql: Boolean(draft.sql) })),
        finalizedAt,
      })
      updateRun(root, run.runId, (next) => {
        next.finalizedAt = finalizedAt
      })
      upsertRunMeta(root, run.runId, "data-analysis", {
        projectKey: run.projectKey,
        question: run.question,
        publishVersion: run.dataset.publishVersion,
        contentHash: run.dataset.contentHash,
        status: "completed",
        reportPath: run.reportPath,
        finalizedAt,
      })
      return toolOk({
        runId: run.runId,
        handoffPath: target,
        reportPath: run.reportPath,
        executed: false,
        finalizedAt,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-finalize", def, { collectUsage: true })
