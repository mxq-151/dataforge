/** 术语解析前置：把用户说法解析成 L1 业务术语（歧义列候选、未命中明确转述）。 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { resolveTerm } from "../../shared/lib/ontology"

const def = tool({
  description:
    "把用户的说法（如「华东」「净销售额」）解析成 L1 业务术语。status=TERM_AMBIGUOUS 时返回候选列表（必须让用户选，禁止自行挑一个）；TERM_UNRESOLVED 表示未命中（转述并建议补术语，禁止模糊匹配硬用）。检索/回答前先用它落键。",
  args: {
    query: z.string().min(1).describe("用户说法或术语关键词"),
    domainCode: z.string().optional().describe("限定主题域，可选"),
    locale: z.string().optional().describe("语言（默认 zh-CN），可选"),
  },
  async execute(args, context) {
    try {
      const result = await resolveTerm({ q: args.query, locale: args.locale, domainCode: args.domainCode })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, { retryable: result.retryable })
      }
      const vo = result.data
      const next =
        vo.status === "TERM_AMBIGUOUS"
          ? "把 candidates 列给用户选择，禁止自行挑一个后继续"
          : vo.status === "TERM_UNRESOLVED"
            ? "告知用户该说法未命中术语并建议补充术语；不得模糊匹配后硬用"
            : "已按术语落键：用 termCode / canonicalName 做后续检索或口径解析"
      return toolOk({
        query: args.query,
        status: vo.status,
        matchedBy: vo.matchedBy ?? null,
        term: vo.term ?? null,
        candidates: vo.candidates ?? [],
        next,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-term", def)
