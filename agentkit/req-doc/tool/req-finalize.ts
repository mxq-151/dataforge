/**
 * S6：生成 handoff v3（SQLite 产物，dw-dev 唯一入口）。
 *
 * 门禁（设计 3.10 / 4.9 / 5.8）：
 * - spec/doc 必须存在且哈希可复算；哈希漂移即使 force 也阻断；
 * - req-validate 的 error 级问题默认阻断，force=true 可放行并写入 residualIssues；
 * - blocking OpenQuestion 永不被 force 豁免；
 * - coverage.blockingOpenQuestions>0 时 readiness.dwDev=blocked，不得 finalize。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import { nowIso } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { upsertRunMeta } from "../../shared/lib/procs"
import {
  getLatestArtifact,
  insertArtifact,
  insertExchange,
  insertRunEvent,
  readArtifactContent,
  registerDeliverable,
  upsertRun,
} from "../../shared/lib/runstore"
import { loadFromRun, modelBlockerList } from "../lib/access"
import { computeDocHash, computeSpecHash, type SpecIssue } from "../lib/spec"
import { buildHandoffV3, computeReadiness, type HandoffV3, type ProposalRecord } from "../lib/handoff"
import { readSpecArtifact, writeSpecArtifact } from "../lib/spec-io"
import { validateSpec } from "../lib/spec-validate"
import { specContextFromModel } from "../lib/align"
import { lintDocOutline } from "../lib/doc-outline"
import { readRun, updateRun } from "../lib/run"

const def = tool({
  description:
    "S6：生成 handoff v3 到 SQLite（kind=handoff，specHash/docHash/contentHash、覆盖度、readiness=ready/partial/blocked、proposals[] 状态快照）。spec/doc 缺失或哈希不可复算会阻断；req-validate 的 error 可用 force=true 放行并写入 residualIssues；阻断级待确认问题永不放行。",
  args: {
    runId: z.string().min(1).describe("当前 run"),
    allowPartial: z.boolean().optional().describe("readiness=partial 时允许交接（用户显式接受）"),
    force: z.boolean().optional().describe("强制定稿：放行校验 error，但记录 residualIssues；不豁免 blocking OpenQuestion"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const model = loaded.model
      const blockers = modelBlockerList(model)
      if (blockers.length > 0) return toolFail("E_MODEL_UNUSABLE", "本次 run 固定的本体清单未通过装载断言", { blockers })

      const doc = state.doc
      if (!doc) return toolFail("E_DOC_NOT_RENDERED", "本次 run 尚未渲染文档；请先 req-render 并完成写作")
      if (!fs.existsSync(doc.docPath)) return toolFail("E_DOC_MISSING", `文档不存在：${doc.docPath}`)
      const deliveryArtifact = getLatestArtifact(root, state.runId, "delivery-map", "delivery-map.json")
      if (!deliveryArtifact) {
        return toolFail("E_DELIVERY_MISSING", "交付映射产物不存在（SQLite kind=delivery-map）；请先 req-render")
      }

      const specRead = readSpecArtifact(root, state.runId)
      const spec = specRead?.spec
      if (!spec || !specRead) return toolFail("E_SPEC_MISSING", "缺少 spec 产物（SQLite kind=spec）；请先 req-spec-write")

      // 产品目标硬门禁：req-doc 必须产出清洗规则提案。装载侧没有 CleaningRule/CleaningVersion
      // 时，spec 至少要写入 1 条 status=proposed 的 C-*；该门禁不可用 force 绕过。
      const proposedCleaning = spec.cleaningRules.filter((rule) => rule.status === "proposed").length
      if (model.cleaningRules.length === 0 && proposedCleaning === 0) {
        return toolFail(
          "E_CLEANING_PROPOSAL_MISSING",
          "本体清单没有清洗规则（CleaningRule/CleaningVersion），且 spec 未提出任何拟新增清洗规则（C-*）；req-doc 必须产出至少 1 条 status=proposed 的清洗规则提案后才能定稿。请按 req-align({section:\"cleaning\"}) 返回的 expected 修正候选并用 req-spec-write 写入；该门禁不能 force 绕过。",
          { cleaningRuleTotal: 0, proposedCleaning: 0 },
        )
      }

      const document = fs.readFileSync(doc.docPath, "utf-8")
      // 固定大纲硬门禁：写手只能填内容，不得增删改小节标题；该门禁不可用 force 绕过。
      const outlineErrors = lintDocOutline(document).filter((finding) => finding.severity === "error")
      if (outlineErrors.length > 0) {
        return toolFail(
          "E_DOC_OUTLINE_DRIFT",
          `文档标题大纲与固定模板不一致（${outlineErrors.length} 处）：${outlineErrors[0].message}；请按 req-render 的固定小节标题恢复（不得新增/改名/改编号），该门禁不能 force 绕过。`,
          { findings: outlineErrors.slice(0, 20) },
        )
      }
      const docHash = computeDocHash(document)
      spec.status = "final"
      spec.trace.docPath = doc.docPath
      spec.trace.deliveryMapPath = null
      const specHash = computeSpecHash(spec)
      const recordedSpecHash = spec.trace.specHash ?? state.spec?.specHash
      if (recordedSpecHash && recordedSpecHash !== specHash) {
        return toolFail("E_SPEC_HASH_DRIFT", `specHash 与 spec 产物内容不一致：记录 ${recordedSpecHash}，重算 ${specHash}`, {
          specArtifactId: specRead.artifactId,
        })
      }
      const recordedDocHash = spec.trace.docHash ?? doc.docHash
      if (recordedDocHash && recordedDocHash !== docHash) {
        return toolFail("E_DOC_HASH_DRIFT", `docHash 与文档内容不一致：记录 ${recordedDocHash}，重算 ${docHash}`, {
          docPath: doc.docPath,
        })
      }

      const validation = validateSpec(spec, specContextFromModel(model))
      const errors = validation.issues.filter((issue) => issue.severity === "error")
      const warnings = validation.issues.filter((issue) => issue.severity === "warning")
      const forced = args.force === true
      if (errors.length > 0 && !forced) {
        return toolFail(
          "E_SPEC_VALIDATION_BLOCKED",
          `spec 校验存在 ${errors.length} 条 error：${errors[0].message}；修复后重试，或显式 force=true（会写入 residualIssues）`,
          { errors: errors.map(describeIssue) },
        )
      }

      const readiness = computeReadiness(spec, {
        forced,
        extraWarnings: warnings.map((issue) => `${issue.code}: ${issue.message}`),
      })
      if (readiness.dwDev === "blocked") {
        return toolFail(
          "E_HANDOFF_BLOCKED",
          `存在阻断项，不能生成可交接 handoff：${readiness.blockers.join("、")}；blocking OpenQuestion 不能被 force 豁免`,
          { blockers: readiness.blockers },
        )
      }
      if (readiness.dwDev === "partial" && args.allowPartial !== true && !forced) {
        return toolFail(
          "E_READINESS_PARTIAL",
          `readiness=partial（存在 warning/unverified）：${readiness.warnings.slice(0, 3).join("；")}；需用户显式 allowPartial=true 才能交接`,
          { warnings: readiness.warnings },
        )
      }

      let previousProposals: ProposalRecord[] = []
      let previousHandoff: HandoffV3 | null = null
      const previousArtifact = getLatestArtifact(root, state.runId, "handoff", "handoff.json")
      if (previousArtifact) {
        const raw = readArtifactContent(root, previousArtifact)
        if (raw) {
          try {
            previousHandoff = JSON.parse(raw) as HandoffV3
            previousProposals = Array.isArray(previousHandoff.proposals) ? previousHandoff.proposals : []
          } catch {
            previousHandoff = null
          }
        }
      }
      const finalizedAt = nowIso()
      const residual = forced ? [...errors, ...warnings].map(describeIssue) : []
      const residualIssues = forced && residual.length === 0 ? ["forced: 用户显式强制定稿（无遗留校验项）"] : residual

      // 先落最终版 spec，再构造 handoff：handoff 的 specArtifactId 必须指向 final 版本。
      spec.trace.specHash = specHash
      spec.trace.docHash = docHash
      spec.trace.docPath = doc.docPath
      spec.trace.deliveryMapPath = null
      spec.trace.generatedAt = finalizedAt
      const specRef = writeSpecArtifact(root, state.runId, spec, "req-finalize")
      if (!specRef) {
        return toolFail("E_RUNSTORE_UNAVAILABLE", "spec 写入 SQLite 失败；本次未定稿")
      }

      const handoff = buildHandoffV3({
        spec,
        runId: state.runId,
        specArtifactId: specRef.artifactId,
        specArtifactVersion: specRef.version,
        specHash,
        docPath: doc.docPath,
        docHash,
        deliveryArtifactId: deliveryArtifact.id,
        deliveryArtifactVersion: deliveryArtifact.version,
        forced,
        residualIssues,
        previousProposals,
        extraWarnings: readiness.warnings,
        createdAt: finalizedAt,
      })

      // handoff 只增不改：旧包以 handoff-history 产物留档并标记 superseded。
      if (previousHandoff && previousHandoff.handoffId && previousHandoff.handoffId !== handoff.handoffId) {
        insertArtifact(root, {
          runId: state.runId,
          producer: "req-finalize",
          kind: "handoff-history",
          name: `${previousHandoff.handoffId}.json`,
          content: JSON.stringify({ ...previousHandoff, status: "superseded" }, null, 2),
        })
      }

      const handoffArtifact = insertArtifact(root, {
        runId: state.runId,
        producer: "req-finalize",
        kind: "handoff",
        name: "handoff.json",
        content: JSON.stringify(handoff, null, 2),
      })
      if (!handoffArtifact) {
        return toolFail("E_RUNSTORE_UNAVAILABLE", "handoff 写入 SQLite 失败；本次未定稿")
      }

      try {
        insertExchange(root, {
          runId: state.runId,
          kind: "handoff",
          fromAgent: "doc-orchestrator",
          toAgent: "dw-dev",
          summary: `${state.businessName}：${spec.requirement.title}（spec v${spec.specVersion}，readiness=${handoff.readiness.dwDev}）`,
          payload: handoff as unknown as Record<string, unknown>,
          refs: [`spec:${specRef.artifactId}`, doc.docPath, `delivery-map:${deliveryArtifact.id}`],
        })
        const deliverable = registerDeliverable(root, {
          runId: state.runId,
          kit: "req-doc",
          fsPath: doc.docPath,
          kind: "requirement-doc",
          title: spec.requirement.title,
          dirName: doc.dir,
        })
        insertRunEvent(root, {
          runId: state.runId,
          kit: "req-doc",
          type: "run.finalized",
          actor: "req-finalize",
          detail: {
            handoffArtifactId: handoffArtifact.id,
            handoffArtifactVersion: handoffArtifact.version,
            handoffId: handoff.handoffId,
            specHash,
            docHash,
            readiness: handoff.readiness.dwDev,
            forced,
            deliverableHash: deliverable?.contentHash ?? null,
          },
        })
        upsertRun(root, {
          runId: state.runId,
          kit: "req-doc",
          businessName: state.businessName,
          modelVersion: model.publishVersion,
          status: "completed",
          statusReason: forced ? "finalize-forced" : "finalize",
        })
      } catch (error) {
        console.warn(`[req-doc] runstore finalize 写入失败：${error instanceof Error ? error.message : String(error)}`)
      }
      updateRun(root, state.runId, (next) => {
        next.finalizedAt = finalizedAt
        next.handoffArtifactId = handoffArtifact.id
        next.handoff = {
          artifactId: handoffArtifact.id,
          version: handoffArtifact.version,
          handoffId: handoff.handoffId,
          createdAt: finalizedAt,
          specHash,
          docHash,
          readiness: handoff.readiness.dwDev,
        }
        next.doc = next.doc ? { ...next.doc, docHash, specHash } : next.doc
      })
      upsertRunMeta(root, state.runId, "req-doc", {
        businessName: state.businessName,
        status: "completed",
      })

      return toolOk({
        runId: state.runId,
        handoffArtifactId: handoffArtifact.id,
        handoffArtifactVersion: handoffArtifact.version,
        handoffId: handoff.handoffId,
        specArtifactId: specRef.artifactId,
        specArtifactVersion: specRef.version,
        deliveryArtifactId: deliveryArtifact.id,
        deliveryArtifactVersion: deliveryArtifact.version,
        docPath: doc.docPath,
        specHash,
        docHash,
        coverage: handoff.coverage,
        readiness: handoff.readiness,
        proposals: handoff.proposals,
        forced,
        residualIssues: handoff.residualIssues,
        warnings: handoff.readiness.warnings,
        next: "handoff v3 已写入 SQLite（kind=handoff）；需求文档可由用户在平台手动推送（或显式要求 req-push）。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

function describeIssue(issue: SpecIssue): string {
  return `${issue.code}${issue.ref ? `（${issue.ref}）` : ""}: ${issue.message}`
}

export default instrumentTool("req-doc", "req-finalize", def, { collectUsage: true })
