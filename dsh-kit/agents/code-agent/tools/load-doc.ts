/**
 * code-load-doc：严格读取已验证需求模型及当前 Markdown 投影。
 *
 * 模型缺失/stale/invalid、文档不可读或交接 hash 不符都直接失败；不会建立
 * 空 ledger，也不会返回可被状态机解释为“零工作”的成功结果。
 */
import { z } from "zod"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { toolFail } from "../../../shared/lib/http"
import { resetWhitelist } from "../lib/whitelist"
import { resetDocMetrics, setDocMetricState } from "../lib/requirement-metric-state"
import { resetJoinEvidence } from "../lib/ontology-evidence"
import {
  ledgerSummary,
  metricChangesFromLedger,
  readVerifiedDocLedger,
} from "../lib/doc-ledger"
import { inferWorkloadFromText } from "../lib/processing-mode"

export const loadDocTool: ToolDefinition<
  { docPath: string; expectedDocHash?: string; domain?: string },
  Record<string, unknown>
> = {
  name: "code-load-doc",
  description:
    "读取当前需求文档并强制验证同目录结构化需求模型及 documentHash；返回模型派生的指标编码、完整台账和增量状态。缺失/stale/invalid 时阻断，不从 Markdown 隐式重建。",
  inputSchema: z.object({
    docPath: z.string().min(1),
    expectedDocHash: z.string().optional(),
    domain: z.string().optional(),
  }),
  outputSchema: successObjectSchema({
    docPath: z.string().min(1),
    docHash: z.string().min(1),
    domain: z.string().min(1),
    content: z.string(),
    metricCodes: z.array(z.string()),
    deletedMetricCodes: z.array(z.string()),
    adjustedMetricCodes: z.array(z.string()),
  }),
  // 文档正文 + 需求台账会超过通用 8KB 信封；整体放宽，避免 metricChanges/ledger 被裁成 5 项。
  maxResultBytes: 512 * 1024,
  maxResultChars: 200_000,
  fatalCodes: ["DOC_HASH_MISMATCH", "E_DOC_HASH_MISMATCH", "E_REQUIREMENT_MODEL_REQUIRED", "E_REQUIREMENT_MODEL_STALE", "E_REQUIREMENT_MODEL_INVALID"],
  execute(args, ctx): Record<string, unknown> {
    resetWhitelist(ctx.sessionId)
    resetDocMetrics(ctx.sessionId)
    resetJoinEvidence(ctx.sessionId)
    const designModelPath = typeof ctx.guardFacts?.designModelPath === "string"
      ? ctx.guardFacts.designModelPath
      : undefined
    const designModelHash = typeof ctx.guardFacts?.designModelHash === "string"
      ? ctx.guardFacts.designModelHash
      : typeof ctx.guardFacts?.designModelContentHash === "string"
        ? ctx.guardFacts.designModelContentHash
        : undefined
    const verified = readVerifiedDocLedger(ctx.workspace, args.docPath, args.expectedDocHash, {
      designModelPath,
      designModelHash,
    })
    if (!verified.ledger || !verified.document || !verified.model || verified.code) {
      const code = verified.code ?? "E_REQUIREMENT_MODEL_INVALID"
      const failure = toolFail(code, verified.message ?? "需求模型校验失败，禁止建立空台账或零工作", {
        issues: verified.issues,
        modelPath: verified.modelPath,
        docPath: args.docPath,
        repair: "请回到 docs-agent 使用结构化需求模型工具修复/重建并重新投影、审查；不得仅修改 Markdown 托管章节。",
        ...(verified.documentHash ? { actualDocHash: verified.documentHash } : {}),
        ...(code === "E_DOC_HASH_MISMATCH" ? {
          code: "DOC_HASH_MISMATCH",
          requirementModelCode: code,
          actualDocHash: verified.documentHash,
        } : {}),
      })
      if (code === "E_DOC_HASH_MISMATCH") {
        throw Object.assign(new Error(verified.message ?? "文档指纹不一致"), {
          code: "DOC_HASH_MISMATCH",
          output: failure,
          issues: verified.issues,
        })
      }
      // 工具运行时允许统一失败信封（string）；ToolDefinition 的既有输出泛型只描述成功对象。
      return failure as never
    }

    const { ledger, model, document, documentHash = "" } = verified
    const ledgerChanges = metricChangesFromLedger(ledger)
    const metricChanges = {
      ...ledgerChanges,
      deleted: ledgerChanges.deleted ?? [],
      adjusted: ledgerChanges.adjusted ?? [],
    }
    const activeMetricCodes = model.indicators
      .map((item) => item.code.trim().toUpperCase())
      .filter((code) => !metricChanges.deleted?.includes(code))
    setDocMetricState(ctx.sessionId, {
      active: new Set(activeMetricCodes),
      deleted: new Set(metricChanges.deleted),
      adjusted: new Set(metricChanges.adjusted),
      changes: metricChanges,
    })
    const domain =
      args.domain?.trim() ||
      /(?:docs|requirement-docs)\/([^/]+)\//.exec(args.docPath.replace(/\\/g, "/"))?.[1] ||
      "default"
    return {
      docPath: args.docPath,
      docHash: documentHash,
      domain,
      content: document,
      modelPath: verified.modelPath,
      metricCodes: activeMetricCodes,
      deletedMetricCodes: metricChanges.deleted ?? [],
      adjustedMetricCodes: metricChanges.adjusted ?? [],
      metricChanges,
      incremental: Boolean(ledger.previousDocHash),
      previousDocHash: ledger.previousDocHash,
      workloadInference: inferWorkloadFromText(document),
      requirementIds: ledger.requirements.map((item) => item.id),
      acceptanceIds: model.acceptanceItems.map((item) => item.code),
      deliveryIds: model.deliveryObjects.map((item) => item.code),
      openQuestions: model.openQuestions,
      ledger: ledgerSummary(ledger),
    }
  },
}
