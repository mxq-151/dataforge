// @ts-nocheck
/** finalize 的 hash、服务端契约与 done 落库。 */
import {
  assertStageReady,
  loadStateRecord,
  markFinalized,
  replaceStageState,
  assertKnownStage,
} from "../../../shared/tools/state-guard"
import {
  loadServerContract,
  validateOutput,
} from "../../../shared/lib/server-contract"
import { readTextFile } from "../../../shared/lib/util"
import { summarizeAgainstHistory } from "../../../shared/lib/doc-history"

function normalizeHash(value) {
  return typeof value === "string" && value.startsWith("sha256:") ? value.slice(7) : value
}

export async function validateFinalize({ spec, sessionId, workspace, input, publishVersion }) {
  const state = loadStateRecord(sessionId, spec.guard).state
  const facts = loadStateRecord(sessionId, spec.guard).facts
  const missing = assertStageReady(spec.guard, state, facts, true, workspace, { sessionId })
  for (const key of spec.guard.finalizeHashFacts ?? []) {
    if (typeof input[key] !== "string" || typeof facts[key] !== "string") continue
    if (normalizeHash(input[key]) !== normalizeHash(facts[key])) missing.push(`${key}:output-mismatch`)
  }
  if (missing.length > 0) {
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
  // 调用方已处于当前 run 的 httpRequestScope；缓存键也包含 host/user/project。
  const contract = await loadServerContract(publishVersion).catch(() => ({
    vocabulary: {}, entityClasses: [], relations: [], warnings: ["服务端契约读取失败"],
  }))
  const contractIssues = validateOutput("docs-agent", input, contract)
  if (contractIssues.length > 0) {
    return {
      ok: false,
      code: "E_OUTPUT_CONTRACT",
      message: `输出不符合服务端契约：${contractIssues.slice(0, 8).join("；")}`,
    }
  }
  markFinalized(sessionId, spec.guard)
  // 相对上一历史版本生成变更摘要：既给智能体复盘，也作为用户可见的交付信息。
  let changes = null
  try {
    const docPath =
      (typeof input.artifactPath === "string" ? input.artifactPath : undefined) ??
      (typeof facts.artifactPath === "string" ? facts.artifactPath : undefined) ??
      (typeof facts.docPath === "string" ? facts.docPath : undefined)
    if (docPath) {
      const content = readTextFile(workspace, docPath)
      changes = summarizeAgainstHistory({ workspace, docPath, content, recordCurrent: true }).changes
    }
  } catch {
    changes = null
  }
  return { ok: true, output: changes ? { ...input, changes } : input, state: "done" }
}
