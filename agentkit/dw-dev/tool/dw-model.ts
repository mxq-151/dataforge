/** G2 设计：绑定 → 分层/粒度/表/列/任务/血缘（结构字段确定性生成）。 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import type { AlignContext } from "../lib/align"
import { applyModel } from "../lib/contract"
import { DW_ERROR } from "../lib/errors"
import { buildModel } from "../lib/model"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"

const def = tool({
  description:
    "G2 设计：由 sourceBindings + metricBindings 确定性推导 ODS/DWD/DWS/ADS/DQC 表、列、任务与血缘；"
    + "指标落点、主键、分区、生命周期全部由规则生成。返回 model 计数、openDesignChoices、warnings、blockers。",
  args: {
    runId: z.string().min(1),
    layerPlan: z.array(z.string()).optional().describe("可选人工分层建议；本版本按绑定自动分层"),
    targetEngine: z.enum(["spark", "pyspark", "starrocks", "hive", "mysql"]).optional(),
    namingPolicy: z.string().optional().describe("可选命名策略；默认按设计文档命名规则"),
    grainDecisions: z.record(z.string(), z.string()).optional().describe("可选：reqRef → 粒度覆盖（day/hour/...）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contract) return toolFail(DW_ERROR.INVALID_REQUEST, "run 缺少契约骨架")
      const contract = run.contract
      if (!contract.metricBindings.length && !contract.cleaningBindings.length) {
        return toolFail(DW_ERROR.CONTRACT_COVERAGE_GAP, "尚未完成 dw-align：contract 没有绑定")
      }

      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const decisions = args.grainDecisions ?? {}
      const decidedContract = Object.keys(decisions).length
        ? {
            ...contract,
            metricBindings: contract.metricBindings.map((binding) =>
              decisions[binding.reqRef] ? { ...binding, grain: decisions[binding.reqRef] } : binding,
            ),
          }
        : contract
      const result = buildModel(decidedContract, (run.context ?? {}) as unknown as AlignContext, {
        domain,
        targetEngine: args.targetEngine ?? contract.scope.targetEngine,
        targetDatabase: contract.scope.targetDatabase,
      })
      const nextContract = {
        ...applyModel(decidedContract, result.model),
        status: "draft" as const,
        trace: { ...contract.trace, generatedAt: new Date().toISOString() },
      }
      const blockers = result.issues.filter((issue) => issue.severity === "blocker")
      const warnings = result.issues.filter((issue) => issue.severity === "warning")
      patchRun(root, args.runId, (state) => {
        const next = setStage({ ...state, contract: nextContract, model: result.model }, "G2", blockers.length ? "failed" : "passed")
        return {
          ...next,
          blockers: [...new Set([...state.blockers, ...blockers.map((issue) => issue.message)])],
          warnings: [...new Set([...state.warnings, ...warnings.map((issue) => issue.message)])],
        }
      })
      const evidencePath = recordEvidence(root, args.runId, "model.json", {
        model: result.model,
        issues: result.issues,
      }, "dw-model")

      return toolOk(
        {
          runId: args.runId,
          counts: {
            targetTables: result.model.targetTables.length,
            proposed: result.model.targetTables.filter((table) => table.status === "proposed").length,
            tasks: result.model.tasks.length,
            lineage: result.model.lineage.length,
            deliveryObjects: result.model.deliveryObjects.length,
          },
          openDesignChoices: [],
          warnings: warnings.map((issue) => issue.message),
          blockers: blockers.map((issue) => ({ code: issue.code, message: issue.message, ref: issue.ref })),
          evidencePath,
          next: "dw-contract（冻结契约）",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-model", def)
