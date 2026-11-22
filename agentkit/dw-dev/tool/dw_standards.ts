/**
 * dw_standards：按 standards_subset 返回规范文本（设计文档 R18/R21）。
 * 规范固化在 lib/standards.ts，随工具分发，不依赖工作区 standards/。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { allStandardsText, STANDARD_IDS, standardsText } from "../lib/standards"
import { fail, ok } from "../lib/toolkit"

export default tool({
  description:
    "返回规范文本：传入 subset（如 [\"02_code_header_spec\",\"04_naming_spec\"]）按固定顺序拼接；" +
    "不传则返回全部 7 份。未知 id 会显式报出，避免静默漏注入。",
  args: {
    subset: z.array(z.string()).optional(),
  },
  async execute(args) {
    try {
      if (!args.subset || args.subset.length === 0) {
        return ok({ action: "standards", ids: STANDARD_IDS, text: allStandardsText() })
      }
      const { text, unknown } = standardsText(args.subset)
      return ok({ action: "standards", ids: args.subset, unknown, text })
    } catch (error) {
      return fail(error)
    }
  },
})
