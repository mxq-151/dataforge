/**
 * code-load-doc：读取开发需求文档并计算 sha256（交接指纹校验）。
 *
 * 每次 run 的强制首步：同时重置 run 级表白名单与文档指标编码缓存（按 run 隔离），
 * 并从文档提取第 5 章指标编码列表供 code-plan 对齐（metricCodes 随结果返回）。
 */
import { z } from "zod"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { readTextFile, sha256 } from "../../../shared/lib/util"
import { latestDistinctVersion } from "../../../shared/lib/doc-history"
import { resetWhitelist } from "../lib/whitelist"
import {
  diffMetricRequirements,
  extractDocMetricCodes,
  extractDocMetricStatuses,
  resetDocMetrics,
  setDocMetricState,
} from "../lib/doc-metrics"
import { resetJoinEvidence } from "../lib/ontology-evidence"
import { parseDocLedger, ledgerSummary } from "../lib/doc-ledger"
import { inferWorkloadFromText } from "../lib/processing-mode"

export const loadDocTool: ToolDefinition<
  { docPath: string; expectedDocHash?: string; domain?: string },
  Record<string, unknown>
> = {
  name: "code-load-doc",
  description:
    "读取开发需求文档并计算 sha256，提取指标编码列表。若传入 expectedDocHash 且不一致，直接终止 run（交接指纹校验）。",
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
  fatalCodes: ["DOC_HASH_MISMATCH"],
  execute(args, ctx) {
    resetWhitelist(ctx.sessionId)
    resetDocMetrics(ctx.sessionId)
    resetJoinEvidence(ctx.sessionId)
    const content = readTextFile(ctx.workspace, args.docPath)
    const hash = sha256(content)
    if (args.expectedDocHash && args.expectedDocHash !== hash) {
      throw Object.assign(new Error(`文档指纹不一致：期望 ${args.expectedDocHash}，实际 ${hash}`), {
        code: "DOC_HASH_MISMATCH",
      })
    }
    const domain =
      args.domain?.trim() ||
      /(?:docs|requirement-docs)\/([^/]+)\//.exec(args.docPath.replace(/\\/g, "/"))?.[1] ||
      "default"
    const metricCodes = extractDocMetricCodes(content)
    const statuses = extractDocMetricStatuses(content)
    // 与上一历史文档对比：只把新增/调整指标纳入本轮编码范围；
    // 没有历史版本时视为首次实现（全部 added）。
    let previousContent = ""
    let previousDocHash: string | undefined
    try {
      const previous = latestDistinctVersion({
        workspace: ctx.workspace, docPath: args.docPath, hash, baseline: "delivered",
      })
      if (previous) {
        previousContent = previous.content
        previousDocHash = previous.hash
      }
    } catch {
      previousContent = ""
    }
    const metricChanges = diffMetricRequirements(previousContent, content)
    setDocMetricState(ctx.sessionId, {
      active: new Set(metricCodes),
      deleted: statuses.deleted,
      adjusted: statuses.adjusted,
      changes: metricChanges,
    })
    const ledger = parseDocLedger(content, hash, {
      previousContent,
      previousDocHash,
      metricChanges,
    })
    const workloadInference = inferWorkloadFromText(content)
    return {
      docPath: args.docPath,
      docHash: hash,
      domain,
      content,
      metricCodes,
      deletedMetricCodes: [...statuses.deleted],
      adjustedMetricCodes: [...statuses.adjusted],
      metricChanges,
      incremental: Boolean(previousContent),
      previousDocHash,
      workloadInference,
      requirementIds: ledger.requirements.map((item) => item.id),
      ledger: ledgerSummary(ledger),
    }
  },
}
