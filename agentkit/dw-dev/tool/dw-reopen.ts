/**
 * 人工重开：G3 通过后契约会被冻结，唯一合法解冻通道是带审批人与原因的 reopen。
 *
 * reopen 把 G3 置回 pending；契约本身保留，重新运行 dw-contract 时才覆盖。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getRun, reopenRun } from "../lib/state"

const def = tool({
  description: "人工重开已冻结的契约（必须提供审批人与原因）。重开后 G3 回到 pending，需重新 dw-check。",
  args: {
    runId: z.string().min(1).describe("dw-dataset 返回的 runId"),
    approver: z.string().min(1).describe("审批人"),
    reason: z.string().min(1).describe("重开原因"),
  },
  async execute(args, context) {
    try {
      const run = getRun(context.directory, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (run.stages.G3.status !== "passed") {
        return toolFail("E_NOT_FROZEN", `run ${run.runId} 的 G3 未通过，无需重开（status=${run.stages.G3.status}）`)
      }
      const updated = reopenRun(context.directory, args.runId, args.approver.trim(), args.reason.trim())
      return toolOk({
        runId: args.runId,
        approver: args.approver,
        reason: args.reason,
        stages: updated?.stages,
        reopen: updated?.reopen,
        next: "修正后重跑 dw-contract → dw-ddl → dw-spec → dw-check",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-reopen", def)
