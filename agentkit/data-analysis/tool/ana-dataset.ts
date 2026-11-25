/**
 * S0：锁定数据版本并创建分析 run。
 *
 * 只读快照；门禁 unknown 直接拒绝，partial 允许但把未验证范围带进报告。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { datasetSummary } from "../../shared/lib/dataset"
import { datasetBlockers, datasetWarnings, loadForTool, unverifiedScope } from "../lib/access"
import { createRun, datasetSummaryOf, evidenceDir, runDir } from "../lib/state"

const def = tool({
  description:
    "S0：装载本体发布快照并创建数据分析 run（只读）。返回主题域、指标数量与数据版本；不执行任何查询。",
  args: {
    projectKey: z.string().min(1).describe("项目 key"),
    question: z.string().min(1).describe("分析问题原文"),
    snapshotId: z.string().optional().describe("显式快照；默认最新 succeeded generation"),
    generationId: z.string().optional().describe("显式 generation（用于取 manifest 门禁）"),
    analysisType: z
      .enum(["trend", "compare", "attribution", "integrity", "reconcile", "profile"])
      .optional()
      .describe("分析类型；不确定时省略"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const loaded = await loadForTool(args.projectKey, {
        snapshotId: args.snapshotId,
        generationId: args.generationId,
      })
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset
      if (dataset.integrity !== "ok") {
        return toolFail("E_DATASET_UNUSABLE", `快照 ${dataset.snapshotId} 未通过完整性断言`, {
          blockers: datasetBlockers(dataset),
        })
      }
      if (dataset.status === "unknown") {
        return toolFail("E_DATASET_UNGATED", `快照 ${dataset.snapshotId} 门禁状态 unknown，结论不可采信`, {
          blockers: datasetBlockers(dataset),
          warnings: datasetWarnings(dataset),
        })
      }

      const run = createRun(root, {
        projectKey: args.projectKey,
        question: args.question,
        analysisType: args.analysisType,
        dataset,
      })
      const evidencePath = path.join(evidenceDir(root, run.runId), "dataset.json")
      writeJsonAtomic(evidencePath, {
        at: new Date().toISOString(),
        runId: run.runId,
        question: args.question,
        dataset: datasetSummary(dataset),
        unverifiedScope: unverifiedScope(dataset),
        warnings: datasetWarnings(dataset),
      })

      const metricCount = dataset.entities.filter((entity) => entity.entityType === "Metric").length
      return toolOk({
        runId: run.runId,
        directory: runDir(root, run.runId),
        evidencePath,
        dataset: datasetSummaryOf(run),
        unverifiedScope: unverifiedScope(dataset),
        domains: dataset.domains.map((domain) => ({
          code: domain.code,
          name: domain.name,
          db: domain.db ?? null,
          weak: domain.weak,
          tableCount: domain.tableIds.length,
        })),
        counts: { metrics: metricCount, entities: dataset.entities.length },
        warnings: datasetWarnings(dataset),
        next: "ana-search / ana-metric",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-dataset", def)
