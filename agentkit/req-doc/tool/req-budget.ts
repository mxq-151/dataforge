/**
 * req-doc 预算查询/记账（建议性）。
 *
 * 与 diag/analysis 的硬失败不同：本工具永远返回 ok=true，
 * 只把 `over` 与剩余额度告诉编排器；是否收敛由编排器决定。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { budgetApprove, budgetPause } from "../../shared/lib/budget"
import { budgetNote, budgetPath, initBudget, spendAdvisory } from "../lib/budget"
import { updateJson } from "../lib/constants"
import { toolOk } from "../lib/result"

export default tool({
  description:
    "req-doc 建议性预算：init/peek/spend/pause/approve。维度 calls/tokens，超限只提示不阻断；"
    + "不要用它替代 S0.5 数据摸底，也不要在 over=true 时停止写作。",
  args: {
    action: z.enum(["peek", "spend", "pause", "approve"]),
    calls: z.number().int().min(0).optional().describe("本次消耗的调用次数"),
    tokens: z.number().int().min(0).optional().describe("本次估算消耗的 token 数"),
    reason: z.string().max(200).optional().describe("pause 的原因"),
  },
  async execute(args, context) {
    const root = context.directory
    initBudget(root)

    if (args.action === "peek") {
      return toolOk({ action: "peek", budget: budgetNote(root), file: budgetPath(root) })
    }

    if (args.action === "spend") {
      const result = spendAdvisory(root, { calls: args.calls, tokens: args.tokens }, "req-budget")
      return toolOk({
        action: "spend",
        over: result.over,
        budget: budgetNote(root),
        note: result.over
          ? "已超过建议性上限：收敛后续查询与派发，但不要停止写作，也不要把文档判死。"
          : "未超过建议性上限。",
      })
    }

    if (args.action === "pause") {
      const state = updateJson(budgetPath(root), (current) => budgetPause(current ?? initBudget(root), args.reason ?? "manual pause"))
      return toolOk({ action: "pause", budget: budgetNote(root), paused: state.value?.paused === true })
    }

    const state = updateJson(budgetPath(root), (current) => budgetApprove(current ?? initBudget(root)))
    return toolOk({ action: "approve", budget: budgetNote(root), paused: state.value?.paused === true })
  },
})
