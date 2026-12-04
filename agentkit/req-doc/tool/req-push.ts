/**
 * S7：需求上报 / 直推提案（用户显式确认后才可调用）。
 *
 * 通道封闭（设计 3.11）：
 * - metrics[]（status=proposed）→ metric 通道 {"metrics":[...]}；
 * - cleaningRules[] → cleaning 通道 {"cleaningVersions":[...]}；
 * - qualityRules[] + openQuestions[] → governance 通道。
 * 推送回执写入 SQLite（kind=push-receipt），并按 3.10.1 回填 handoff.proposals[] 状态。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import { nowIso, readText } from "../../shared/lib/io"
import {
  getLatestArtifact,
  insertArtifact,
  insertRunEvent,
  readArtifactContent,
} from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { createRequirement } from "../../shared/lib/ontology"
import { readRun } from "../lib/run"
import { KIT_VERSION } from "../lib/constants"
import { computeDocHash, computeSpecHash, type ReqSpec } from "../lib/spec"
import { readSpec } from "../lib/spec-io"
import type { HandoffV3, ProposalStatus } from "../lib/handoff"
import { advanceProposal } from "../lib/handoff"

type PushOutcome = {
  written?: string[]
  rejected?: string[]
  findings?: Array<{ code?: string; message?: string; channel?: string }>
  approvalIds?: number[]
  [key: string]: unknown
}

function buildProposalPayload(spec: ReqSpec): Record<string, unknown> {
  const metrics = spec.metrics
    .filter((metric) => metric.status === "proposed")
    .map((metric) => ({
      docRef: metric.id,
      proposedId: metric.proposedId,
      code: metric.code,
      name: metric.name,
      caliber: metric.caliber,
      computation: metric.computation,
      source: metric.source,
      timeBinding: metric.timeBinding,
      unit: metric.unit,
      additivity: metric.additivity,
      refresh: metric.refresh,
      sourceOfTruth: `req-doc@${KIT_VERSION}`,
    }))

  const groups = new Map<string, { sourceTable: string; rulesetCode: string; cleaningVersion: string; rules: unknown[] }>()
  for (const rule of spec.cleaningRules) {
    if (rule.status !== "proposed") continue
    const params = rule.params as Record<string, unknown>
    const rulesetCode = typeof params.rulesetCode === "string" ? params.rulesetCode : rule.ruleCode
    const cleaningVersion = typeof params.cleaningVersion === "string" ? params.cleaningVersion : "v1"
    const key = `${rule.target.table}|${rulesetCode}|${cleaningVersion}`
    const group = groups.get(key) ?? {
      sourceTable: rule.target.table,
      rulesetCode,
      cleaningVersion,
      rules: [],
    }
    group.rules.push({
      docRef: rule.id,
      proposedId: rule.proposedId,
      ruleCode: rule.ruleCode,
      phase: rule.phase,
      action: rule.action,
      target: rule.target,
      scope: rule.scope,
      params: rule.params,
      idempotency: rule.idempotency,
      materialization: rule.materialization,
    })
    groups.set(key, group)
  }

  return {
    ...(metrics.length > 0 ? { metric: { metrics } } : {}),
    ...(groups.size > 0 ? { cleaning: { cleaningVersions: [...groups.values()] } } : {}),
    ...(spec.qualityRules.length > 0 || spec.openQuestions.length > 0
      ? {
          governance: {
            qualityRules: spec.qualityRules.map((rule) => ({
              docRef: rule.id,
              proposedId: rule.proposedId,
              ruleType: rule.ruleType,
              targets: rule.targets,
              severity: rule.severity,
              expression: rule.expression,
              threshold: rule.threshold,
              remediation: rule.remediation,
              trigger: rule.trigger,
              sourceOfTruth: `req-doc@${KIT_VERSION}`,
            })),
            openQuestions: spec.openQuestions.map((item) => ({
              docRef: item.id,
              proposedId: item.proposedId,
              question: item.question,
              category: item.category,
              blocking: item.blocking,
              affects: item.affects,
              status: item.status ?? "open",
              sourceOfTruth: `req-doc@${KIT_VERSION}`,
            })),
          },
        }
      : {}),
  }
}

function statusFromOutcome(proposalKind: string, outcome: PushOutcome | undefined): ProposalStatus | "rejected" {
  if (!outcome) return "pushed"
  const rejected = Array.isArray(outcome.rejected) ? outcome.rejected : []
  if (rejected.includes(proposalKind)) return "rejected"
  if (Array.isArray(outcome.approvalIds) && outcome.approvalIds.length > 0) return "approval-pending"
  const findings = Array.isArray(outcome.findings) ? outcome.findings : []
  if (findings.some((finding) => String(finding.channel ?? "") === proposalKind && /error/i.test(String(finding.code ?? "")))) {
    return "rejected"
  }
  const written = Array.isArray(outcome.written) ? outcome.written : []
  if (written.length > 0 && !written.includes(proposalKind)) return "pushed"
  return "pushed"
}

const def = tool({
  description:
    "S7：把需求文档与直推提案上报到 POST /ontology/v2/requirements（用户显式确认后才可调用）。confirm 必须为 true；pushMode=document 只推文档，document+proposals（默认）同时推 metric/cleaning/governance 三通道提案。回执写 SQLite（kind=push-receipt），并按通道结果回填 handoff.proposals[] 状态（not-pushed→pushed→approval-pending→published，只前进）。",
  args: {
    runId: z.string().min(1).describe("当前 run"),
    confirm: z.boolean().describe("必须为 true：推送是用户动作"),
    projectName: z.string().min(1).describe("业务主键之一（幂等覆盖）"),
    docName: z.string().min(1).describe("需求文档名（幂等覆盖）"),
    docVersion: z.string().min(1).describe("文档版本（幂等覆盖）"),
    pushMode: z.enum(["document", "document+proposals"]).optional().describe("默认 document+proposals"),
  },
  async execute(args, context) {
    try {
      if (args.confirm !== true) {
        return toolFail("E_PUSH_CONFIRM_REQUIRED", "推送是用户动作：必须先获得用户明确确认（confirm=true）")
      }
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (!state.doc?.docPath || !fs.existsSync(state.doc.docPath)) {
        return toolFail("E_DOC_MISSING", "本次 run 还没有可推送的文档；请先 req-render 并完成写作")
      }
      const spec = readSpec(root, state.runId)
      if (!spec) return toolFail("E_SPEC_MISSING", "缺少 spec 产物（SQLite kind=spec）；请先 req-spec-write")

      const document = readText(state.doc.docPath)
      if (!document?.trim()) return toolFail("E_DOC_MISSING", "需求文档为空，拒绝推送")
      const mode = args.pushMode ?? "document+proposals"
      const proposals = mode === "document+proposals" ? buildProposalPayload(spec) : undefined

      const response = await createRequirement({
        title: args.docName,
        document,
        proposals,
        source: `req-doc@${KIT_VERSION}`,
        projectName: args.projectName,
        docName: args.docName,
        docVersion: args.docVersion,
        docHash: computeDocHash(document),
        specHash: computeSpecHash(spec),
      })
      if (response.status !== "ok") {
        return toolFail("E_WRITE_DENIED", `需求上报被拒绝（${response.code}）：${response.message}`)
      }
      const requirement = response.data as unknown as Record<string, unknown>
      const requirementId = Number(requirement.id ?? requirement.requirementId ?? 0) || null
      const directOutcome = (requirement.directOutcome ?? null) as PushOutcome | null
      const approvalIds = Array.isArray(requirement.artifactApprovals) ? (requirement.artifactApprovals as number[]) : []

      // 回填 handoff.proposals[]（SQLite 产物；追加一版 handoff）
      const warnings: string[] = []
      let updatedHandoff: HandoffV3 | null = null
      let handoffArtifactId: number | null = null
      const handoffArtifact = getLatestArtifact(root, state.runId, "handoff", "handoff.json")
      const handoffRaw = handoffArtifact ? readArtifactContent(root, handoffArtifact) : null
      if (handoffRaw) {
        try {
          updatedHandoff = JSON.parse(handoffRaw) as HandoffV3
          const outcome = directOutcome ?? undefined
          for (const proposal of updatedHandoff.proposals) {
            if (mode === "document") break
            const event = statusFromOutcome(proposal.kind, outcome)
            if (event === "rejected") {
              warnings.push(`${proposal.reqRef} 推送被拒，保持 ${proposal.status}`)
              continue
            }
            proposal.status = advanceProposal(proposal.status, event)
            if (event === "approval-pending" || approvalIds.length > 0) {
              proposal.approvalIds = [...new Set([...(proposal.approvalIds ?? []), ...approvalIds])]
            }
            proposal.updatedAt = nowIso()
          }
          const written = insertArtifact(root, {
            runId: state.runId,
            producer: "req-push",
            kind: "handoff",
            name: "handoff.json",
            content: JSON.stringify(updatedHandoff, null, 2),
          })
          handoffArtifactId = written?.id ?? null
          if (!written) warnings.push("handoff 回填写入 SQLite 失败（推送结果已记录，proposals[] 未持久化）")
        } catch (error) {
          warnings.push(`handoff 回填失败（不阻断推送结果）：${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        warnings.push("未找到 handoff 产物：推送结果已记录，但 proposals[] 状态未回填；请重新 finalize")
      }

      const receipt = {
        at: nowIso(),
        runId: state.runId,
        requirementId,
        status: requirement.status ?? null,
        pushMode: mode,
        source: `req-doc@${KIT_VERSION}`,
        directOutcome,
        artifactApprovals: approvalIds,
        findings: directOutcome?.findings ?? [],
        warnings,
      }
      let receiptArtifactId: number | null = null
      try {
        const receiptArtifact = insertArtifact(root, {
          runId: state.runId,
          producer: "req-push",
          kind: "push-receipt",
          name: "push-receipt.json",
          content: JSON.stringify(receipt, null, 2),
        })
        receiptArtifactId = receiptArtifact?.id ?? null
        insertRunEvent(root, {
          runId: state.runId,
          kit: "req-doc",
          type: "requirement.pushed",
          actor: "req-push",
          level: warnings.length > 0 ? "warn" : "info",
          detail: { requirementId, pushMode: mode, warnings: warnings.length },
        })
      } catch (error) {
        warnings.push(`push 回执入库失败：${error instanceof Error ? error.message : String(error)}`)
      }

      return toolOk({
        requirementId,
        status: String(requirement.status ?? "draft"),
        directOutcome,
        handoffArtifactId,
        pushReceiptArtifactId: receiptArtifactId,
        proposals: updatedHandoff?.proposals ?? null,
        warnings,
        next: "推送结果回执已写入 SQLite；生成进度与审批产物请在平台需求页查看，agent 不代为轮询。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-push", def)
