/**
 * docs-submit：把定稿需求文档写入新需求记录并提交 proposed 条目。
 * 只执行确定性记录工作流，不调用 LLM、不代审批、不直接物化资产。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import {
  openRequirementRecord,
  publishRequirementRecord,
  requirementRemovalImpact,
  saveRequirementDraft,
  submitRequirementProposals,
  validateRequirementRecord,
  type OntologyResult,
} from "../../../shared/lib/backend"
import { loadStateRecord } from "../../../shared/tools/state-guard"
import { docsGuard } from "../state"
import { verifySubmitArtifact } from "../lib/submit-guard"
import { loadVerifiedRequirementModel } from "../../../shared/requirement-model/store"
import { summarizeAgainstHistory } from "../../../shared/lib/doc-history"
import { canonicalRequirementFilePath } from "../../../../theia-ext/src/common/requirement-submission/requirement-file-path"
import { submitRequirementRecordWorkflow } from "../../../../theia-ext/src/common/requirement-submission/requirement-record-workflow"
import type {
  RequirementProposal,
  RequirementRecord,
  RequirementRecordSaveResult,
  RequirementValidation,
  RemovalImpact,
} from "../../../../theia-ext/src/common/requirement-submission/requirement-record-types"

export const submitTool: ToolDefinition<{ title: string; documentPath: string }, Record<string, unknown>> = {
  name: "docs-submit",
  description: "把定稿文档提交为需求记录并登记 proposed 提案；不代替用户审批，删除影响或校验错误需在平台处理。",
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
    const requirementModel = loadVerifiedRequirementModel({
      workspace: ctx.workspace,
      docPath: verified.documentPath,
      expectedDocHash: verified.docHash,
    })
    if (!requirementModel.ok) {
      return {
        ok: false,
        code: requirementModel.code ?? "E_REQUIREMENT_MODEL_INVALID",
        message: requirementModel.message,
        issues: requirementModel.issues,
      }
    }

    const filePath = canonicalRequirementFilePath(args.documentPath)
    if (!filePath) {
      return { ok: false, code: "E_DOC_PATH", message: "需求记录 filePath 必须是工作区内相对路径" }
    }

    const unwrap = <T>(result: OntologyResult<T>): T => {
      if (result.status !== "ok") {
        const error = new Error(result.message) as Error & { code?: string; status?: string }
        error.code = result.code
        error.status = result.status
        throw error
      }
      return result.data
    }

    const result = await submitRequirementRecordWorkflow({
      filePath,
      document: verified.content,
      requirementModel: requirementModel.model,
      gateway: {
        open: async (payload): Promise<RequirementRecordSaveResult> =>
          unwrap(await openRequirementRecord(payload)),
        saveDraft: async (payload): Promise<RequirementRecordSaveResult> =>
          unwrap(await saveRequirementDraft(payload)),
        validate: async (path): Promise<RequirementValidation> =>
          unwrap(await validateRequirementRecord(path)),
        removalImpact: async (path): Promise<RemovalImpact> =>
          unwrap(await requirementRemovalImpact(path)),
        publish: async (payload): Promise<RequirementRecord> =>
          unwrap(await publishRequirementRecord(payload)),
        submitProposals: async (path, version): Promise<RequirementProposal[]> =>
          unwrap(await submitRequirementProposals(path, version)) ?? [],
      },
      isConflict: error => (error as { status?: string; code?: string })?.status === "conflict"
        || (error as { code?: string })?.code === "E_HTTP_409",
    })

    if (!result.ok) {
      return {
        ok: false,
        code: result.needsAttention ? "E_REQUIREMENT_NEEDS_ATTENTION" : "E_REQUIREMENT_SUBMIT",
        message: result.message,
        filePath: result.filePath,
        ...(result.record ? { reqVersion: result.record.reqVersion, reqStatus: result.record.reqStatus } : {}),
        ...(result.validation ? { issues: result.validation.issues } : {}),
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
        ...(result.needsAttention ? { needsAttention: true } : {}),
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
        requirementModel: requirementModel.model,
      })
    } catch {
      // 远端提交成功后历史标记失败不回滚需求记录；下次 finalize 会补记。
    }
    return {
      ok: true,
      filePath: result.filePath,
      reqVersion: result.record?.reqVersion,
      reqStatus: result.record?.reqStatus,
      proposalCount: result.proposalCount ?? 0,
      docHash: verified.docHash,
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      note: "需求版本已上线，proposed 条目已登记为待审批提案；审批与物化结果以平台为准，不代表已经签核。",
    }
  },
}
