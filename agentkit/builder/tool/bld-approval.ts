/**
 * 签核中继（builder 专用审批工具，agent 对接计划 §5 验收 1 的例外项）。
 *
 * 铁律：decision 只能来自用户明确的话（"接受/拒绝/改判 #id"）——本工具对 decision
 * **不带任何默认值**，缺参或含糊即拒绝；agent 不得对自己的提案做决定。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { applyApproval, decideApproval, listApprovals } from "../../shared/lib/ontology"

const def = tool({
  description:
    "查签核记录 / 记录人工决定 / 把已 accept 的提案生效进图。decide 的 decision 必须显式传入（无默认值），且只能来自用户的明确指示；agent 不得对自己的提案做决定。",
  args: {
    action: z.enum(["list", "decide", "apply"]).describe("list=查签核记录；decide=记录人工决定；apply=生效进图"),
    kind: z.string().optional().describe("list：按 kind 过滤（提案用 proposal）"),
    state: z.string().optional().describe("list：按 decision 过滤（pending/accept/reject/applied/...）"),
    limit: z.number().int().min(1).max(200).optional().describe("list：返回条数，默认 50"),
    approvalId: z.number().int().min(1).optional().describe("decide/apply：签核记录 id"),
    decision: z
      .enum(["accept", "reject", "override"])
      .optional()
      .describe("decide：accept/reject/override，必须显式给出（无默认值），只能来自用户明确指示"),
    note: z.string().optional().describe("decide：备注（谁批的、为什么）"),
  },
  async execute(args) {
    try {
      if (args.action === "list") {
        const result = await listApprovals({ kind: args.kind, decision: args.state, limit: args.limit })
        if (result.status !== "ok") {
          return toolFail(result.code, result.message, { retryable: result.retryable })
        }
        return toolOk({
          approvals: result.data,
          next: "pending 的记录待签核；用户明确说接受/拒绝/改判哪条后，才用 action=decide 中继其决定",
        })
      }
      if (args.action === "decide") {
        if (!args.approvalId) {
          return toolFail("E_INVALID_REQUEST", "decide 需要 approvalId", { expected: ["approvalId", "decision(accept/reject/override)"] })
        }
        if (!args.decision) {
          return toolFail(
            "E_INVALID_REQUEST",
            "decision 必须显式给出（accept/reject/override），不得默认——只能来自用户的明确指示",
            { expected: ["decision=accept|reject|override"] },
          )
        }
        const result = await decideApproval(args.approvalId, args.decision, { note: args.note })
        if (result.status !== "ok") {
          return toolFail(result.code, result.message, { retryable: result.retryable })
        }
        const record = result.data
        return toolOk({
          approval: record,
          next:
            record.decision === "accept"
              ? "已记录 accept；用户明确说生效时才用 action=apply（apply 是唯一写图通道）"
              : "已记录；如为 reject/override，把原因转述清楚，不要自动重试提案",
        })
      }
      // action === "apply"
      if (!args.approvalId) {
        return toolFail("E_INVALID_REQUEST", "apply 需要 approvalId", { expected: ["approvalId"] })
      }
      const result = await applyApproval(args.approvalId)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, { retryable: result.retryable })
      }
      const outcome = result.data
      return toolOk({
        approvalId: outcome.approvalId,
        applied: outcome.applied,
        entities: outcome.entities,
        violations: outcome.violations,
        next: outcome.applied
          ? "提案已生效进图；可用本体读工具（如 ana-context）验证 answer-context 可见"
          : "未生效：把 violations 逐条原样转述（apply 期 R-*/SHACL 违规），不要重试或绕过",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default def
