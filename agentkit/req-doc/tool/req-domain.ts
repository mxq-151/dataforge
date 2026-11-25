/**
 * S1：取单个主题域的渲染上下文（表/字段/指标/维度/交付对象/质量/验收/问题/缺口）。
 * 只读快照，证据落到 run 的 evidence 目录。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { datasetSummary } from "../../shared/lib/dataset"
import { datasetBlockers, datasetWarnings, domainDirs, domainOf, loadFromRun } from "../lib/access"
import { buildDomainView } from "../lib/model"
import { evidenceDir, readRun } from "../lib/run"

import { datasetSummary } from "../../shared/lib/dataset"
import { writeJsonAtomic } from "../../shared/lib/io"
import { createRun, evidenceDir } from "../lib/run"
import { datasetBlockers, datasetWarnings, loadForTool } from "../lib/access"
import { domainDirs } from "../lib/access"
import { summarizeDomainView } from "../lib/model"

const def = tool({
  description:
    "S1：读取某个主题域的本体上下文。默认返回精简清单（实体名单 + counts/gaps/blockingGaps，不含字段明细）；detail:'full' 返回整份视图（大域超过 8KB 会被收窄成截断提示，此时读 evidencePath）。只读，不生成文档。",
  args: {
    runId: z.string().min(1).describe("req-dataset 返回的 runId"),
    domainCode: z.string().min(1).describe("主题域码（来自 req-dataset 的 domains[].code）"),
    detail: z
      .enum(["summary", "full"])
      .optional()
      .describe("summary=精简清单（默认）；full=整份视图（含表字段/指标口径，大域可能被收窄）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset
      if (!dataset.usable) {
        return toolFail("E_DATASET_UNUSABLE", `快照 ${dataset.snapshotId} 未通过完整性断言`, {
          blockers: datasetBlockers(dataset),
        })
      }
      const domain = domainOf(dataset, args.domainCode)
      if (!domain) {
        return toolFail("E_DOMAIN_NOT_FOUND", `主题域 ${args.domainCode} 不在快照 ${dataset.snapshotId} 中`, {
          domains: dataset.domains.map((item) => item.code),
        })
      }
      const dirName = domainDirs(dataset).get(domain.code) ?? domain.code
      const view = buildDomainView(dataset, domain, dirName)
      const evidencePath = path.join(evidenceDir(root, state.runId), `domain-${dirName}.json`)
      writeJsonAtomic(evidencePath, {
        at: new Date().toISOString(),
        dataset: datasetSummary(dataset),
        domain: view,
      })

      const full = args.detail === "full"
      return toolOk(
        {
          runId: state.runId,
          evidencePath,
          detail: full ? "full" : "summary",
          note: full
            ? undefined
            : "精简返回：表字段/指标口径/关系明细不在内；表与指标清单最多列 30 条（tablesTotal/metricsTotal 为总数）。明细来源：骨架底稿（req-render 产物已含全部表格）、evidencePath（完整 JSON）、req-query 抽查；确需整份视图传 detail:'full'。",
          dataset: {
            snapshotId: dataset.snapshotId,
            instanceVersion: dataset.instanceVersion,
            releaseVersion: dataset.releaseVersion ?? null,
            status: dataset.status,
            integrity: dataset.integrity,
            gating: dataset.gating,
            resolvedBy: dataset.resolvedBy,
          },
          domain: full ? view : summarizeDomainView(view),
          counts: {
            tables: view.tables.length,
            fields: view.tables.reduce((sum, table) => sum + table.fields.length, 0),
            metrics: view.metrics.length,
            dimensions: view.dimensions.length,
            deliveryObjects: view.deliveryObjects.length,
            qualityRules: view.qualityRules.length,
            acceptance: view.acceptance.length,
            openQuestions: view.questions.length,
            derivedGaps: view.gaps.length,
            blockingGaps: view.gaps.filter((gap) => gap.blocking).length,
          },
          warnings: datasetWarnings(dataset),
        },
        full ? { maxBytes: 24 * 1024 } : undefined,
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-domain", def)
