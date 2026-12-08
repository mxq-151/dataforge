/** docs-submit 的定稿绑定校验：只能推送最后一次成功定稿的同一份正文。 */
import { createHash } from "node:crypto"
import { validateDocument } from "../tools/validate"
import { canonicalArtifactPath, readArtifact } from "./delivery-artifact"
import { loadVerifiedRequirementModel } from "../../../shared/requirement-model/store"
import {
  verifyDeliveryEvidence,
  type DesignEvidence,
  type ReviewEvidence,
} from "./evidence"

export interface FinalizedArtifact {
  artifactPath: string
  docHash: string
  finalizedAt: string
  reviewEvidence?: { req?: ReviewEvidence; design?: ReviewEvidence } | null
  designEvidence?: DesignEvidence | null
}

export function verifySubmitArtifact(input: {
  workspace: string
  requestedPath: string
  finalized: FinalizedArtifact | undefined
}): { ok: true; content: string; docHash: string } | { ok: false; code: string; message: string } {
  const { workspace, requestedPath, finalized } = input
  if (!finalized) {
    return { ok: false, code: "E_SUBMIT_NOT_FINALIZED", message: "文档尚未通过 docs-finalize，禁止推送" }
  }
  const normalize = (value: string): string => value.replace(/^sha256:/, "")
  if (canonicalArtifactPath(requestedPath) !== canonicalArtifactPath(finalized.artifactPath)) {
    return {
      ok: false,
      code: "E_SUBMIT_PATH_MISMATCH",
      message: `只能提交最后一次定稿的文档：${finalized.artifactPath}`,
    }
  }
  const artifact = readArtifact(workspace, requestedPath)
  if (!artifact.ok) return artifact
  const content = artifact.content
  const docHash = createHash("sha256").update(content).digest("hex")
  if (docHash !== normalize(finalized.docHash)) {
    return {
      ok: false,
      code: "E_SUBMIT_DOC_CHANGED",
      message: "文档在 finalize 后已发生变化，请重新完成审查与定稿后再提交",
    }
  }
  // 先返回可操作的模型缺失/失效错误，再校验文档结构和可能引用旧模型 hash 的审查证据。
  const requirementModel = loadVerifiedRequirementModel({
    workspace,
    docPath: requestedPath,
    expectedDocHash: docHash,
  })
  if (!requirementModel.ok || !requirementModel.model) {
    return {
      ok: false,
      code: requirementModel.code ?? "E_REQUIREMENT_MODEL_INVALID",
      message: requirementModel.message ?? "结构化需求模型校验失败，禁止提交",
    }
  }
  const validation = validateDocument(content)
  if (!validation.ok) {
    return {
      ok: false,
      code: "E_SUBMIT_VALIDATION_FAILED",
      message: `待提交文档结构校验失败：${validation.issues.filter((issue) => issue.severity === "error").slice(0, 5).map((issue) => issue.message).join("；")}`,
    }
  }
  const reqEvidence = finalized.reviewEvidence?.req
  const designReviewEvidence = finalized.reviewEvidence?.design
  if (!reqEvidence || !designReviewEvidence || !finalized.designEvidence) {
    return { ok: false, code: "E_SUBMIT_EVIDENCE_MISSING", message: "定稿缺少审查或设计证据，不能提交" }
  }
  const evidenceProblems = verifyDeliveryEvidence({
    workspace,
    docPath: requestedPath,
    docHash,
    reviewEvidence: { req: reqEvidence, design: designReviewEvidence },
    designEvidence: finalized.designEvidence,
  })
  if (evidenceProblems.length > 0) {
    return {
      ok: false,
      code: "E_SUBMIT_EVIDENCE_STALE",
      message: `定稿后的审查/模型证据已失效：${[...new Set(evidenceProblems)].join("；")}`,
    }
  }
  return { ok: true, content, docHash }
}
