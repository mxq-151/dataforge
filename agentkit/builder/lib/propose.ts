/**
 * 五域提案工具的共用工厂（P2，agent 对接计划 §3.2 builder 行）。
 *
 * agent 只是把需求文本递给服务端提案通道（POST /ingest/proposals/{domain}）：
 * LLM → 域校验器 → approval（pending）都在服务端完成。工具职责是**忠实转述**
 * outcome——skipped 的 skipReason、被拒项的具体 R-* 违规，都必须原样到用户面前。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { propose, type ProposalDomain } from "../../shared/lib/ontology"

export function proposeTool(domain: ProposalDomain, summary: string) {
  return tool({
    description:
      `${summary}。需求文本走服务端提案通道（LLM → 域校验器 → approval 待签核）。` +
      "被拒项在 items 里回显具体 R-* 违规，必须原样转述；skipped=true 表示提案没有发生（LLM 未启用/前置缺），必须转述 skipReason，不得假装提案成功。",
    args: {
      projectKey: z.string().min(1).describe("项目 key（提案归属）"),
      requirement: z.string().min(1).describe("业务需求/口径描述（用户的自然语言，不要替用户改写口径）"),
    },
    async execute(args) {
      try {
        const result = await propose(domain, args)
        if (result.status !== "ok") {
          return toolFail(result.code, result.message, { retryable: result.retryable })
        }
        const outcome = result.data
        const next = outcome.skipped
          ? "提案未发生：把 skipReason 原样转述给用户（常见：LLM 未启用、无已确认主题域、无可用表），不要假装提案成功"
          : outcome.rejected > 0
            ? "把 items 里的拒绝原因（含 R-* 违规）逐条原样转述；已写提案的 approval 等待人工签核"
            : "提案已全部写入 approval（待签核）：告知用户去平台签核，或由用户显式指示你用 bld-approval 决定"
        return toolOk({
          domain,
          projectKey: outcome.projectKey,
          skipped: outcome.skipped,
          skipReason: outcome.skipReason ?? null,
          written: outcome.written,
          rejected: outcome.rejected,
          items: outcome.items,
          next,
        })
      } catch (error) {
        return toolError(error)
      }
    },
  })
}
