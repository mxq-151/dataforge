/**
 * code-load-doc：读取开发需求文档并计算 sha256（交接指纹校验）。
 *
 * 每次 run 的强制首步：同时重置 run 级表白名单与文档指标编码缓存（按 run 隔离），
 * 并从文档提取第 5 章指标编码列表供 code-plan 对齐（metricCodes 随结果返回）。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { readTextFile, sha256 } from "../../../shared/lib/util"
import { resetWhitelist } from "../lib/whitelist"
import { extractDocMetricCodes, resetDocMetrics, setDocMetrics } from "../lib/doc-metrics"
import { resetJoinEvidence } from "../lib/ontology-evidence"
import { parseDocLedger, ledgerSummary } from "../lib/doc-ledger"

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
  outputSchema: z.any(),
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
    const metricCodes = setDocMetrics(ctx.sessionId, extractDocMetricCodes(content))
    const ledger = parseDocLedger(content, hash)
    return {
      docPath: args.docPath,
      docHash: hash,
      domain,
      content,
      metricCodes: [...metricCodes],
      requirementIds: ledger.requirements.map((item) => item.id),
      ledger: ledgerSummary(ledger),
    }
  },
}
