// @ts-nocheck
/** finalize 的 hash、服务端契约与 done 落库。 */
import {
  assertStageReady,
  loadStateRecord,
  replaceStageState,
  assertKnownStage,
} from "../../../shared/tools/state-guard"
import {
  DOC_CONTRACT_GROUPS,
  contractValidationState,
  loadServerContract,
  validateOutput,
} from "../../../shared/lib/server-contract"
import {
  checkRequirementSummaryCompleteness,
  preflightRequirementModel,
  requirementMappingIssuesForTool,
} from "./requirement-preflight"
import { readTextFile, sha256 } from "../../../shared/lib/util"
import { summarizeAgainstHistory } from "../../../shared/lib/doc-history"
import { validateDocument } from "../tools/validate"
import { loadVerifiedRequirementModel } from "../../../shared/requirement-model/store"

function normalizeHash(value) {
  return typeof value === "string" && value.startsWith("sha256:") ? value.slice(7) : value
}

export async function validateFinalize({ spec, sessionId, workspace, input, publishVersion }) {
  const state = loadStateRecord(sessionId, spec.guard).state
  const facts = loadStateRecord(sessionId, spec.guard).facts
  const factDocPath =
    (typeof facts.artifactPath === "string" ? facts.artifactPath : undefined) ??
    (typeof facts.docPath === "string" ? facts.docPath : undefined)
  const missing = assertStageReady(spec.guard, state, facts, true, workspace, { sessionId })
  for (const key of spec.guard.finalizeHashFacts ?? []) {
    if (typeof input[key] !== "string" || typeof facts[key] !== "string") continue
    if (normalizeHash(input[key]) !== normalizeHash(facts[key])) missing.push(`${key}:output-mismatch`)
  }
  if (missing.length > 0) {
    // 审查证据会因模型缺失/stale 失效；优先返回可操作的模型错误，而不是笼统 E_STATE_FACTS。
    let factsDocUnchanged = false
    if (factDocPath) {
      try {
        const currentHash = sha256(readTextFile(workspace, factDocPath))
        factsDocUnchanged = !facts.docHash || normalizeHash(facts.docHash) === currentHash
      } catch {
        factsDocUnchanged = false
      }
    }
    if (factDocPath && factsDocUnchanged) {
      const modelGate = loadVerifiedRequirementModel({ workspace, docPath: factDocPath })
      if (!modelGate.ok) {
        return {
          ok: false,
          code: modelGate.code ?? "E_REQUIREMENT_MODEL_INVALID",
          message: modelGate.message ?? "结构化需求模型校验失败",
          issues: modelGate.issues,
          modelPath: modelGate.modelPath,
        }
      }
    }
    const policy = spec.guard.recoverFinalize
    const recovery = policy?.(facts, missing, { workspace, sessionId })
    if (recovery && assertKnownStage(spec.guard, recovery.stage).length === 0) {
      const nextFacts = { ...facts }
      for (const key of recovery.clear ?? []) delete nextFacts[key]
      Object.assign(nextFacts, recovery.patch ?? {})
      replaceStageState(sessionId, spec.guard, recovery.stage, nextFacts)
      return {
        ok: false,
        code: "E_FINALIZE_STALE",
        message: `finalize 证据已失效，已退回 ${recovery.stage}：${[...new Set(missing)].join(", ")}`,
        recoveryStage: recovery.stage,
      }
    }
    return { ok: false, code: "E_STATE_FACTS", message: `finalize 缺少有效产物/审查证据：${[...new Set(missing)].join(", ")}` }
  }
  if (
    typeof input.artifactPath === "string" && factDocPath &&
    input.artifactPath.replace(/^\.\//, "") !== factDocPath.replace(/^\.\//, "")
  ) {
    return {
      ok: false,
      code: "E_FINALIZE_PATH_MISMATCH",
      message: `finalize 路径必须与本轮审查证据一致：${factDocPath}；不得改交其他文档`,
    }
  }
  const docPath = factDocPath ??
    (typeof input.artifactPath === "string" ? input.artifactPath : undefined)
  if (!docPath) {
    return { ok: false, code: "E_STATE_FACTS", message: "docs-finalize 缺少 artifactPath" }
  }
  let document
  try {
    document = readTextFile(workspace, docPath)
  } catch {
    return { ok: false, code: "E_DOC_UNREADABLE", message: `无法读取待定稿文档：${docPath}` }
  }
  const actualDocHash = sha256(document)
  if (
    (typeof input.docHash === "string" && normalizeHash(input.docHash) !== actualDocHash) ||
    (typeof facts.docHash === "string" && normalizeHash(facts.docHash) !== actualDocHash)
  ) {
    return { ok: false, code: "E_FINALIZE_DOC_HASH_MISMATCH", message: "finalize 文档 hash 与当前文件或审查 facts 不一致" }
  }
  const requirementModel = loadVerifiedRequirementModel({
    workspace,
    docPath,
    expectedDocHash: actualDocHash,
  })
  if (!requirementModel.ok || !requirementModel.model) {
    return {
      ok: false,
      code: requirementModel.code ?? "E_REQUIREMENT_MODEL_INVALID",
      message: requirementModel.message ?? "结构化需求模型校验失败",
      issues: requirementModel.issues,
      modelPath: requirementModel.modelPath,
    }
  }

  const validation = validateDocument(document)
  if (!validation.ok) {
    return {
      ok: false,
      code: "E_DOC_VALIDATION_FAILED",
      message: `当前文档未通过机械校验：${validation.issues.filter((issue) => issue.severity === "error").slice(0, 8).map((issue) => issue.message).join("；")}`,
      issues: validation.issues,
    }
  }
  for (const key of ["chapterCount", "metricCount", "cleaningRuleCount", "qaRuleCount"] as const) {
    if (typeof input[key] === "number" && input[key] !== validation[key]) {
      return {
        ok: false,
        code: "E_DOC_COUNT_MISMATCH",
        message: `docs-finalize 的 ${key}=${input[key]} 与当前文档机械计数 ${validation[key]} 不一致；请使用校验结果重新提交`,
      }
    }
  }

  // 与 docs-submit 共用同一套模型条目映射/语义预检；不再从 Markdown 反解析 DTO。
  const requirementPreflight = preflightRequirementModel(requirementModel.model)
  if (!requirementPreflight.ok) {
    const mappingIssues = requirementMappingIssuesForTool(requirementPreflight.issues)
    return {
      ok: false,
      code: "E_REQUIREMENT_RECORD_PREFLIGHT",
      message: requirementPreflight.message ?? "需求条目无法映射为合法记录，已定稿前阻断",
      issues: mappingIssues,
      recordMapping: { status: "failed", issues: mappingIssues },
    }
  }

  const summaryProblems = checkRequirementSummaryCompleteness({
    declared: input,
    actual: requirementPreflight.summary,
    documentCodes: validation,
  })
  if (summaryProblems.length > 0) {
    return {
      ok: false,
      code: "E_REQUIREMENT_SUMMARY_INCOMPLETE",
      message: `finalize 规则摘要必须覆盖当前文档全部条目：${summaryProblems.slice(0, 8).join("；")}`,
      issues: summaryProblems.map((message) => ({
        code: "E_REQUIREMENT_SUMMARY_INCOMPLETE",
        severity: "error",
        message,
      })),
    }
  }

  // 调用方已处于当前 run 的 httpRequestScope；缓存键也包含 host/user/project。
  let contractReadFailed = false
  const contract = await loadServerContract(publishVersion).catch(() => {
    contractReadFailed = true
    return { vocabulary: {}, entityClasses: [], relations: [], warnings: ["服务端契约读取失败"] }
  })
  const contractValidation = contractValidationState(
    contract,
    DOC_CONTRACT_GROUPS["req-reviewer"],
    { readFailed: contractReadFailed, stage: "docs-finalize" },
  )
  // 枚举值以当前文档重建的完整摘要为准，而不是模型声明的 values。
  const authoritativeOutput = { ...input, ...requirementPreflight.summary }
  const contractIssues = validateOutput("docs-agent", authoritativeOutput, contract)
  if (contractIssues.length > 0) {
    return {
      ok: false,
      code: "E_OUTPUT_CONTRACT",
      message: `输出不符合服务端契约：${contractIssues.slice(0, 8).join("；")}`,
      issues: contractIssues.map((message) => ({ code: "E_OUTPUT_CONTRACT", severity: "error", message })),
      vocabulary: { ...contractValidation, status: "failed", issues: contractIssues },
    }
  }
  const vocabularyStatus = contractValidation.status === "available" && contractIssues.length === 0
    ? "passed"
    : contractValidation.status
  const finalizedAt = new Date().toISOString()
  facts.finalizedArtifact = {
    artifactPath: docPath,
    docHash: sha256(document),
    finalizedAt,
    validationHash: normalizeHash(input.docHash ?? facts.docHash),
    reviewEvidence: facts.reviewEvidence ?? null,
    designEvidence: facts.designEvidence ?? null,
    validationStatus: {
      mechanical: "passed",
      recordMapping: "passed",
      vocabulary: vocabularyStatus,
    },
  }
  // 先保存定稿证据再置 done，避免 markFinalized 从旧 facts 重写而丢失交付绑定。
  replaceStageState(sessionId, spec.guard, "done", facts)
  // 相对上一历史版本生成变更摘要：既给智能体复盘，也作为用户可见的交付信息。
  let changes = null
  try {
    changes = summarizeAgainstHistory({
      workspace,
      docPath,
      content: document,
      recordCurrent: true,
      delivered: true,
      ...(sessionId ? { runId: sessionId } : {}),
      requirementModel: requirementModel.model,
    }).changes
  } catch {
    changes = null
  }
  const output = {
    ...input,
    validated: true,
    chapterCount: validation.chapterCount,
    metricCount: validation.metricCount,
    cleaningRuleCount: validation.cleaningRuleCount,
    qaRuleCount: validation.qaRuleCount,
    docHash: input.docHash ?? facts.docHash,
    designEvidence: facts.designEvidence,
    reviewEvidence: facts.reviewEvidence,
    ...requirementPreflight.summary,
    validationStatus: {
      mechanical: "passed",
      recordMapping: "passed",
      vocabulary: vocabularyStatus,
    },
    ...(vocabularyStatus !== "passed" ? { contractWarnings: contractValidation.warnings } : {}),
    ...(changes ? { changes } : {}),
  }
  return { ok: true, output, state: "done" }
}
