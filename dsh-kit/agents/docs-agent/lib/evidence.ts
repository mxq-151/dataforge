/**
 * docs 审查/设计证据的纯机械校验。
 *
 * 模型 finalize 参数只是“结论声明”；是否真的执行过 validate/infer、校验的是
 * 哪一稿、哪个模型，必须以子 agent guard facts、工具回执和磁盘重算为准。
 */
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { validateDocument, type DocIssue } from "../tools/validate"
import { canonicalArtifactPath } from "./delivery-artifact"
import { loadVerifiedRequirementModel } from "../../../shared/requirement-model/store"

export { canonicalArtifactPath } from "./delivery-artifact"

export interface ReviewEvidence {
  gate: "docs.req" | "docs.design"
  docHash: string
  requirementModelPath?: string
  requirementModelHash?: string
  validationHash: string
  validationOk: boolean
  errorCount: number
  reviewedAt: string
  inference: { tool: string; ok: boolean; count: number } | null
  issueCount: number
}

export interface DesignEvidence {
  docHash: string
  modelPath: string
  modelHash: string
  validationId: string
  modelSpecValidation: { available: boolean; passed: boolean; state?: string | null }
  referencedAssetValidation: { available: boolean; passed: boolean | null; state?: string | null; scope: "referenced-assets" }
  localValidation: { passed: boolean }
  validatedAt: string
}

export function normalizeHash(value: unknown): string {
  return typeof value === "string" ? value.replace(/^sha256:/, "") : ""
}

export function fileHash(workspace: string, relativePath: string): string | null {
  try {
    const root = path.resolve(workspace)
    const absolute = path.resolve(root, relativePath)
    const relative = path.relative(root, absolute)
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null
    return createHash("sha256").update(fs.readFileSync(absolute)).digest("hex")
  } catch {
    return null
  }
}

export function issueErrors(issues: unknown): DocIssue[] {
  if (!Array.isArray(issues)) return []
  return issues.filter(
    (item): item is DocIssue => Boolean(item) && typeof item === "object" &&
      (item as { severity?: unknown }).severity === "error",
  )
}

export interface ReviewObservationFacts {
  validateOk?: unknown
  validatedDocHash?: unknown
  validateErrorCount?: unknown
  inferenceOk?: unknown
  inferenceTool?: unknown
  inferenceCount?: unknown
  lastReadDocHash?: unknown
}

/** 从 reviewer 子会话 facts 构造证据；缺少任一必需执行记录返回问题。 */
export function buildReviewEvidence(input: {
  gate: "docs.req" | "docs.design"
  outcome: Record<string, unknown>
  facts: ReviewObservationFacts
  now?: string
}): { evidence: ReviewEvidence | null; problems: string[] } {
  const { outcome, facts, gate } = input
  const problems: string[] = []
  const docHash = normalizeHash(outcome.docHash)
  const validatedDocHash = normalizeHash(facts.validatedDocHash)
  if (!docHash) problems.push("docHash:missing")
  if (facts.validateOk !== true) problems.push("docs-validate:not-passed-or-not-executed")
  if (!validatedDocHash) problems.push("validationHash:missing")
  if (validatedDocHash && docHash && validatedDocHash !== docHash) problems.push("docHash:validate-mismatch")
  const readHash = normalizeHash(facts.lastReadDocHash)
  if (readHash && docHash && readHash !== docHash) problems.push("docHash:stale-read")
  if (facts.inferenceOk !== true) problems.push("ontology-infer:missing-or-failed")
  const mechanicalErrors = Number(facts.validateErrorCount ?? issueErrors(outcome.issues).length)
  if (!Number.isFinite(mechanicalErrors) || mechanicalErrors < 0) problems.push("validationErrorCount:invalid")
  else if (mechanicalErrors > 0 && outcome.passed === true) problems.push("docs-validate:errors-present")
  const requirementModelHash = typeof facts.requirementModelHash === "string" ? facts.requirementModelHash : undefined
  const inferenceCount = Number(facts.inferenceCount ?? 0)
  if (!Number.isFinite(inferenceCount) || inferenceCount <= 0) problems.push("ontology-infer:no-inferences")
  const errors = issueErrors(outcome.issues)
  if (outcome.passed === true && errors.length > 0) problems.push("passed:true-with-error-issues")
  if (problems.length > 0) return { evidence: null, problems: [...new Set(problems)] }
  return {
    evidence: {
      gate,
      docHash,
      ...(typeof facts.requirementModelPath === "string" ? { requirementModelPath: facts.requirementModelPath } : {}),
      ...(requirementModelHash ? { requirementModelHash } : {}),
      validationHash: validatedDocHash,
      validationOk: true,
      errorCount: errors.length,
      reviewedAt: input.now ?? new Date().toISOString(),
      inference: {
        tool: String(facts.inferenceTool ?? "docs-ontology-infer"),
        ok: true,
        count: inferenceCount,
      },
      issueCount: Array.isArray(outcome.issues) ? outcome.issues.length : 0,
    },
    problems: [],
  }
}

/** 从 designer 的工具观察构造模型证据；modelPath/hash 必须来自实际校验工具。 */
export function buildDesignEvidence(input: {
  outcome: Record<string, unknown>
  facts: Record<string, unknown>
  now?: string
}): { evidence: DesignEvidence | null; problems: string[] } {
  const { outcome, facts } = input
  const problems: string[] = []
  const modelHash = normalizeHash(facts.designCheckHash)
  const modelPath = typeof facts.designModelPath === "string" ? facts.designModelPath : ""
  if (facts.designCheckPassed !== true) problems.push("docs-design-validate:not-passed")
  if (!modelHash) problems.push("designCheckHash:missing")
  if (!modelPath) problems.push("designModelPath:missing")
  if (normalizeHash(outcome.designModelHash) !== modelHash) problems.push("designModelHash:mismatch")
  const spec = facts.modelSpecValidation as Record<string, unknown> | undefined
  if (spec?.available !== true || spec.passed !== true) problems.push("modelSpecValidation:not-passed")
  if (normalizeHash(spec?.modelHash) !== modelHash) problems.push("modelSpecValidation:model-hash-mismatch")
  if (typeof spec?.validationId !== "string" || !spec.validationId) problems.push("modelSpecValidation:validation-id-missing")
  if (typeof facts.designValidationId === "string" && spec?.validationId !== facts.designValidationId) {
    problems.push("modelSpecValidation:receipt-mismatch")
  }
  const local = facts.localValidation as Record<string, unknown> | undefined
  if (local && local.passed !== true) problems.push("localValidation:not-passed")
  if (problems.length > 0) return { evidence: null, problems: [...new Set(problems)] }
  const referenced = (facts.referencedAssetValidation ?? {}) as Record<string, unknown>
  return {
    evidence: {
      docHash: normalizeHash(outcome.docHash),
      modelPath,
      modelHash,
      validationId: String(facts.designValidationId ?? `${modelHash}:${input.now ?? ""}`),
      modelSpecValidation: {
        available: true,
        passed: true,
        ...(typeof spec?.state === "string" ? { state: spec.state } : {}),
      },
      referencedAssetValidation: {
        available: referenced.available === true,
        passed: typeof referenced.passed === "boolean" ? referenced.passed : null,
        scope: "referenced-assets",
        ...(typeof referenced.state === "string" ? { state: referenced.state } : {}),
      },
      localValidation: { passed: true },
      validatedAt: input.now ?? new Date().toISOString(),
    },
    problems: [],
  }
}

export function verifyReviewEvidence(input: {
  evidence: ReviewEvidence | undefined
  gate: "docs.req" | "docs.design"
  workspace: string
  docPath: string
  currentDocHash: string
}): string[] {
  const { evidence, gate, workspace, docPath, currentDocHash } = input
  if (!evidence || evidence.gate !== gate) return [`reviewEvidence.${gate}:missing`]
  const problems: string[] = []
  const actualHash = fileHash(workspace, docPath)
  if (!actualHash || normalizeHash(currentDocHash) !== actualHash) problems.push("docHash:stale")
  if (evidence.docHash !== actualHash || evidence.validationHash !== actualHash) problems.push(`${gate}:stale`)
  const requirementModel = loadVerifiedRequirementModel({
    workspace,
    docPath,
    expectedDocHash: actualHash ?? undefined,
  })
  if (!requirementModel.ok || !requirementModel.model) {
    problems.push(`${gate}:requirement-model-${requirementModel.code ?? "invalid"}`)
  } else if (evidence.requirementModelHash && evidence.requirementModelHash !== fileHash(workspace, requirementModel.modelPath)) {
    problems.push(`${gate}:requirement-model-stale`)
  }
  if (evidence.validationOk !== true || evidence.errorCount > 0) problems.push(`${gate}:validation-failed`)
  if (!evidence.inference || evidence.inference.ok !== true || evidence.inference.count <= 0) {
    problems.push(`${gate}:inference-missing`)
  }
  try {
    const document = fs.readFileSync(path.resolve(workspace, docPath), "utf8")
    const validation = validateDocument(document)
    if (!validation.ok) problems.push(`${gate}:current-document-invalid`)
  } catch {
    problems.push("docHash:unreadable")
  }
  return [...new Set(problems)]
}

export interface CapturedEvidenceResult {
  ok: boolean
  code?: string
  message?: string
  reviewEvidence?: ReviewEvidence
  reqReviewEvidence?: ReviewEvidence
  designEvidence?: DesignEvidence
}

/**
 * 正常派发与崩溃恢复共用的 child finalize 证据核验。
 * childFacts 来自子会话 guard，不能由父模型或 finalize 参数伪造。
 */
export function verifyCapturedDocsOutcome(input: {
  target: string
  outcome: Record<string, unknown>
  childFacts: Record<string, unknown>
  workspace: string
  parentFacts: Record<string, unknown>
}): CapturedEvidenceResult {
  const { target, outcome, childFacts, workspace, parentFacts } = input
  const parentPath = canonicalArtifactPath(parentFacts.docPath ?? parentFacts.artifactPath)
  const declaredPath = outcome.artifactPath === undefined || outcome.artifactPath === null
    ? ""
    : canonicalArtifactPath(outcome.artifactPath)
  if (String(outcome.artifactPath ?? "").trim() && !declaredPath) {
    return { ok: false, code: "E_RESULT_ARTIFACT_PATH_INVALID", message: "finalize 文档路径必须是工作区内的相对路径" }
  }
  // 父状态已经绑定 A 时，审查/设计结果不得改交 B，即使 B 的 hash 与内容都真实。
  if (parentPath && declaredPath && parentPath !== declaredPath) {
    return {
      ok: false,
      code: "E_RESULT_ARTIFACT_PATH_MISMATCH",
      message: `finalize 文档路径 ${declaredPath} 与父任务绑定 ${parentPath} 不一致`,
    }
  }
  const docPath = declaredPath || parentPath
  const outcomeHash = normalizeHash(outcome.docHash)
  if (outcomeHash) {
    if (!docPath) return { ok: false, code: "E_RESULT_ARTIFACT_PATH_MISSING", message: "无法定位 finalize 文档" }
    const actual = fileHash(workspace, docPath)
    if (!actual) return { ok: false, code: "E_RESULT_ARTIFACT_UNREADABLE", message: `文档不可读：${docPath}` }
    if (actual !== outcomeHash) {
      return { ok: false, code: "E_RESULT_ARTIFACT_STALE", message: `${docPath} 当前 hash 与子 agent finalize 不一致` }
    }
  } else if (["req-writer", "data-designer"].includes(target)) {
    return { ok: false, code: "E_RESULT_HASH_MISSING", message: `${target} finalize 缺少 docHash` }
  }

  if (target === "data-designer") {
    const built = buildDesignEvidence({ outcome, facts: childFacts })
    if (!built.evidence) {
      return { ok: false, code: "E_DESIGN_EVIDENCE_INVALID", message: built.problems.join("；") }
    }
    const problems = verifyDesignEvidence({
      evidence: built.evidence,
      workspace,
      currentDocHash: built.evidence.docHash,
    })
    if (problems.length > 0) return { ok: false, code: "E_DESIGN_MODEL_STALE", message: problems.join("；") }
    return { ok: true, designEvidence: built.evidence }
  }

  if (!["req-reviewer", "design-reviewer"].includes(target) || outcome.passed !== true) return { ok: true }
  const gate = target === "req-reviewer" ? "docs.req" : "docs.design"
  const built = buildReviewEvidence({ gate, outcome, facts: childFacts as ReviewObservationFacts })
  if (!built.evidence) {
    return { ok: false, code: "E_REVIEW_EVIDENCE_INVALID", message: built.problems.join("；") }
  }
  if (!docPath || !outcomeHash) {
    return { ok: false, code: "E_REVIEW_DOC_HASH_MISSING", message: "审查通过结论缺少 artifactPath/docHash" }
  }
  const problems = verifyReviewEvidence({
    evidence: built.evidence,
    gate,
    workspace,
    docPath,
    currentDocHash: outcomeHash,
  })
  if (problems.length > 0) return { ok: false, code: "E_REVIEW_EVIDENCE_STALE", message: problems.join("；") }
  const result: CapturedEvidenceResult = { ok: true, reviewEvidence: built.evidence }

  // 设计审查已经读取并机械校验最终全文，同时刷新需求侧证据，避免设计写入后
  // 仍引用设计前的旧 docHash，也不额外派发一整轮重复需求审查。
  if (target === "design-reviewer") {
    const req = buildReviewEvidence({ gate: "docs.req", outcome, facts: childFacts as ReviewObservationFacts })
    if (!req.evidence) {
      return { ok: false, code: "E_REQ_REVIEW_EVIDENCE_INVALID", message: req.problems.join("；") }
    }
    result.reqReviewEvidence = req.evidence
  }
  return result
}

/** finalize/submit 共用的审查与设计文件证据组合；不推进状态、不写 facts。 */
export function verifyDeliveryEvidence(input: {
  workspace: string
  docPath: string
  docHash: string
  reviewEvidence?: { req?: ReviewEvidence; design?: ReviewEvidence } | null
  legacyReqEvidence?: ReviewEvidence
  designEvidence?: DesignEvidence
}): string[] {
  const { workspace, docPath, docHash, reviewEvidence, designEvidence } = input
  return [
    ...verifyReviewEvidence({
      evidence: reviewEvidence?.req ?? input.legacyReqEvidence,
      gate: "docs.req", workspace, docPath, currentDocHash: docHash,
    }),
    ...verifyReviewEvidence({
      evidence: reviewEvidence?.design,
      gate: "docs.design", workspace, docPath, currentDocHash: docHash,
    }),
    ...verifyDesignEvidence({ evidence: designEvidence, workspace, currentDocHash: docHash }),
  ]
}

export function verifyDesignEvidence(input: {
  evidence: DesignEvidence | undefined
  workspace: string
  currentDocHash: string
}): string[] {
  const { evidence, workspace, currentDocHash } = input
  if (!evidence) return ["designEvidence:missing"]
  const problems: string[] = []
  if (evidence.docHash && evidence.docHash !== normalizeHash(currentDocHash)) problems.push("designEvidence:doc-stale")
  const actual = fileHash(workspace, evidence.modelPath)
  if (!actual) problems.push("designModel:unreadable")
  else if (actual !== evidence.modelHash) problems.push("designModelHash:stale")
  if (evidence.modelSpecValidation.available !== true || evidence.modelSpecValidation.passed !== true) {
    problems.push("modelSpecValidation:not-passed")
  }
  if (evidence.localValidation.passed !== true) problems.push("localValidation:not-passed")
  return [...new Set(problems)]
}
