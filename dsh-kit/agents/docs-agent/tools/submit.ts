/**
 * docs-submit：把文档提交为 G4 需求（可选）。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { createRequirement } from "../../../shared/lib/backend"
import { loadStateRecord } from "../../../shared/tools/state-guard"
import { docsGuard } from "../state"
import { verifySubmitArtifact } from "../lib/submit-guard"
import { summarizeAgainstHistory } from "../../../shared/lib/doc-history"
import { buildRequirementSubmission } from "../../../../theia-ext/src/common/requirement-submission/requirement-proposals"

export const submitTool: ToolDefinition<{ title: string; documentPath: string }, Record<string, unknown>> = {
  name: "docs-submit",
  description: "把文档提交为 G4 需求（可选）；只做中继，签核由用户在平台完成。",
  inputSchema: z.object({ title: z.string().min(1), documentPath: z.string().min(1) }),
  outputSchema: z.any(),
  retry: 1,
  async execute(args, ctx) {
    const facts = loadStateRecord(ctx.sessionId, docsGuard).facts
    const verified = verifySubmitArtifact({
      workspace: ctx.workspace,
      requestedPath: args.documentPath,
      finalized: facts.finalizedArtifact as never,
    })
    if (!verified.ok) return verified
    const prepared = buildRequirementSubmission({
      title: args.title,
      document: verified.content,
      source: "req-doc@dsh",
      docHash: verified.docHash,
      requireCleaning: true,
    })
    if (!prepared.ok) {
      return { ok: false, code: prepared.code, message: prepared.message, errors: prepared.errors, warnings: prepared.warnings }
    }
    const result = await createRequirement(prepared.payload)
    if (result.status !== "ok" || !result.data) {
      return {
        ok: false,
        code: "E_REQUIREMENT_CREATE",
        message: `创建需求失败：${result.status === "ok" ? "空响应" : result.message}`,
      }
    }
    try {
      summarizeAgainstHistory({
        workspace: ctx.workspace,
        docPath: args.documentPath,
        content: verified.content,
        recordCurrent: true,
        delivered: true,
        runId: ctx.sessionId,
      })
    } catch {
      // 推送成功后历史标记失败不回滚远端需求；下次 finalize 会补记。
    }
    return {
      ok: true,
      requirementId: result.data.id,
      status: result.data.status ?? "draft",
      docHash: verified.docHash,
      approvalStatus: Array.isArray(result.data.artifactApprovals) && result.data.artifactApprovals.length > 0
        ? "approval-pending"
        : result.data.status ?? "submitted",
      ...(prepared.warnings.length > 0 ? { warnings: prepared.warnings } : {}),
      note: "需求与提案已受理；审批状态以平台返回为准，不代表已签核或发布。",
    }
  },
}
