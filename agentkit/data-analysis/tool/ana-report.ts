/**
 * S3：把数据版本、指标口径、SQL 草案与（可选的）结论渲染成分析报告。
 *
 * 没有执行结果时报告会明确写「未形成数据结论」；不会用模型常识补趋势或数值。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import path from "node:path"
import { nowIso, writeTextAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { datasetWarnings, loadFromRun, unverifiedScope } from "../lib/access"
import { reportPath } from "../lib/constants"
import { resolveMetric } from "../lib/index"
import { renderReport } from "../lib/report"
import { getRun, updateRun } from "../lib/state"

const def = tool({
  description:
    "S3：生成分析报告（问题、数据版本、指标口径、SQL 草案、结论、缺口与假设）到 analysis/。不做任何查询执行。",
  args: {
    runId: z.string().min(1).describe("ana-dataset 返回的 runId"),
    analysisType: z
      .enum(["trend", "compare", "attribution", "integrity", "reconcile", "profile"])
      .optional()
      .describe("分析类型；省略时沿用 run 记录"),
    conclusions: z.array(z.string()).optional().describe("可复核的结论（仅口径/草案级）；不要写未执行查询的数值结论"),
    caveats: z.array(z.string()).optional().describe("额外缺口说明"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (run.drafts.length === 0) {
        return toolFail("E_NO_DRAFT", "还没有 SQL 草案；请先运行 ana-compose-sql")
      }
      const loaded = await loadFromRun(run)
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset

      const codes = [...new Set(run.drafts.flatMap((draft) => draft.metricCodes))]
      const metrics = codes
        .map((code) => resolveMetric(dataset, code).metric)
        .filter((metric): metric is NonNullable<typeof metric> => Boolean(metric))

      const target = reportPath(root, run.runId, run.question)
      const text = renderReport({
        runId: run.runId,
        question: run.question,
        analysisType: args.analysisType ?? run.analysisType,
        createdAt: nowIso(),
        dataset: {
          snapshotId: dataset.snapshotId,
          instanceVersion: dataset.instanceVersion,
          releaseVersion: dataset.releaseVersion,
          status: dataset.status,
          integrity: dataset.integrity,
          gating: dataset.gating,
          resolvedBy: dataset.resolvedBy,
          unverifiedScope: unverifiedScope(dataset),
          warnings: datasetWarnings(dataset),
        },
        metrics,
        drafts: run.drafts.map((draft) => ({
          metricCodes: draft.metricCodes,
          sql: draft.sql,
          assumptions: draft.assumptions,
          caveats: draft.caveats,
        })),
        conclusions: args.conclusions,
        extraCaveats: args.caveats,
      })
      fs.mkdirSync(path.dirname(target), { recursive: true })
      writeTextAtomic(target, text)
      updateRun(root, run.runId, (next) => {
        next.reportPath = target
        next.analysisType = args.analysisType ?? next.analysisType
      })

      return toolOk({
        runId: run.runId,
        reportPath: target,
        executed: false,
        metrics: metrics.map((metric) => metric.code),
        drafts: run.drafts.length,
        conclusions: args.conclusions?.length ?? 0,
        caveats: args.caveats ?? [],
        next: "ana-finalize",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-report", def)
