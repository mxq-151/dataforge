/**
 * S0：装载本体发布快照并创建（或复用）需求文档 run。
 *
 * 只读：不调用 commit / 建快照 / 发布 / 审批。快照来源、完整性、manifest 门禁都会原样返回，
 * 任何一项不达标都直接失败，不生成空数据集糊弄下游。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { toolFail, toolOk, toolError } from "../../shared/lib/http"
import { datasetSummary } from "../../shared/lib/dataset"
import { writeJsonAtomic } from "../../shared/lib/io"
import { createRun, evidenceDir } from "../lib/run"
import { datasetBlockers, datasetWarnings, loadForTool } from "../lib/access"
import { domainDirs } from "../lib/access"

const def = tool({
  description:
    "S0：按 projectKey 装载本体发布快照（显式 snapshotId 优先，否则取最新 succeeded generation），做快照完整性/manifest 门禁断言并创建 req-doc run。只读，不写回本体。",
  args: {
    projectKey: z.string().min(1).describe("后端项目标识；读方必须显式给出，不使用默认项目"),
    snapshotId: z.string().optional().describe("显式数据版本；给出后不再按最新 generation 猜测"),
    generationId: z.string().optional().describe("显式生成批次，用于取 manifest 门禁信息"),
    businessName: z.string().optional().describe("业务名称，仅作为元数据与文档标题，不参与目录命名"),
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

      if (!dataset.usable) {
        return toolFail(
          "E_DATASET_UNUSABLE",
          `快照 ${dataset.snapshotId} 未通过完整性断言，按 unknown 处理，不能用于生成需求文档。`,
          { blockers: datasetBlockers(dataset), integrity: dataset.integrity, gating: dataset.gating },
        )
      }

      const businessName = args.businessName?.trim() || dataset.domains[0]?.name || "待定"
      const state = createRun(root, { projectKey: args.projectKey, businessName, dataset })
      const evidencePath = path.join(evidenceDir(root, state.runId), "dataset.json")
      writeJsonAtomic(evidencePath, {
        at: new Date().toISOString(),
        projectKey: args.projectKey,
        dataset: datasetSummary(dataset),
      })

      const dirs = domainDirs(dataset)
      return toolOk({
        runId: state.runId,
        businessName,
        evidencePath,
        dataset: datasetSummary(dataset),
        domains: dataset.domains.map((domain) => ({
          code: domain.code,
          name: domain.name,
          dirName: dirs.get(domain.code),
          tableCount: domain.tableIds.length,
          weak: domain.weak,
          hasDomainEntity: domain.hasDomainEntity,
        })),
        warnings: datasetWarnings(dataset),
        next: "派发 doc-writer 完成各域文档写作（内部会 req-domain 取上下文、req-render 出底稿），doc-reviewer 审查通过后 req-finalize。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-dataset", def)
