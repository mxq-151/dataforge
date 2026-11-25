/**
 * S5：提案签核与回写。list 看 pending；decide 把用户明确给出的决定写入签核记录；
 * apply 把 accept 的提案提交进本体图（唯一写图通道，后端做 SHACL + R-* 校验）。
 *
 * 铁律：decision 必须显式传参、必须来自用户确认——agent 不得自审自批。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { applyApproval, decideApproval, listApprovals } from "../../shared/lib/ontology"

const def = tool({
  description:
    "S5：管理需求提案的签核与回写。action=list 查 pending 提案；action=decide 需显式传 decision（accept/reject/override，必须来自用户确认）；action=apply 把 accept 的提案提交进本体图，成功后用户需发布新快照才能被读面看到。",
  args: {
    action: z.enum(["list", "decide", "apply"]),
    approvalId: z.number().int().optional().describe("decide/apply 必填（list 可省）"),
    decision: z.enum(["accept", "reject", "override"]).optional().describe("decide 必填，无默认值"),
    note: z.string().optional().describe("签核备注（可选）"),
  },
  async execute(args) {
    try {
      if (args.action === "list") {
        const pending = await listApprovals({ kind: "proposal", decision: "pending", limit: 50 })
        if (pending.status !== "ok") {
          return toolFail(pending.code, `查询签核记录失败：${pending.message}`, { status: pending.status })
        }
        const records = (pending.data ?? []).map((item) => ({
          approvalId: item.id,
          subjectKey: item.subjectKey,
          projectKey: item.projectKey,
          createdAt: item.createdAt,
          note: item.note,
        }))
        return toolOk({ action: "list", pendingCount: records.length, pending: records })
      }

      if (args.action === "decide") {
        if (!args.approvalId || !args.decision) {
          return toolFail(
            "E_DECISION_REQUIRED",
            "decide 需要 approvalId 与 decision，decision 无默认值（必须来自用户明确确认）",
            { expected: "approvalId: number; decision: 'accept' | 'reject' | 'override'" },
          )
        }
        const result = await decideApproval(args.approvalId, args.decision, { note: args.note })
        if (result.status !== "ok" || !result.data) {
          return toolFail(result.code, `签核失败：${result.message}`, { status: result.status })
        }
        return toolOk({
          action: "decide",
          approvalId: result.data.id,
          decision: result.data.decision,
          subjectKey: result.data.subjectKey,
          next:
            result.data.decision === "accept"
              ? "已签核 accept，可以 apply 回写本体：req-approval({action:'apply', approvalId})"
              : undefined,
        })
      }

      // apply
      if (!args.approvalId) {
        return toolFail("E_APPROVAL_ID_REQUIRED", "apply 需要 approvalId", {
          expected: "先 list 找 pending 提案，或用 decide 之后的 approvalId",
        })
      }
      const outcome = await applyApproval(args.approvalId)
      if (outcome.status !== "ok" || !outcome.data) {
        return toolFail(outcome.code, `回写失败：${outcome.message}`, { status: outcome.status })
      }
      const data = outcome.data
      if (!data.applied) {
        return toolFail("E_APPLY_REJECTED", "提案未写入本体（校验拒绝或状态不允许），violations 原样返回", {
          approvalId: data.approvalId,
          decision: data.decision,
          violations: data.violations,
          entities: data.entities,
        })
      }
      return toolOk({
        action: "apply",
        approvalId: data.approvalId,
        decision: data.decision,
        entities: data.entities,
        violations: data.violations,
        next:
          "实体已进图且为 confirmed。读面只认快照：请用户在知识库本体面板点「发布快照」，然后重跑 S0（钉新快照）→ S1 → S2 重渲文档（第 1/2/3 章会出现真实目标/场景/指标）→ S3 复审。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-approval", def)
