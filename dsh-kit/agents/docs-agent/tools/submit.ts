/**
 * docs-submit：把文档提交为 G4 需求（可选）。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { createRequirement } from "../../../shared/lib/backend"
import { readTextFile } from "../../../shared/lib/util"

export const submitTool: ToolDefinition<{ title: string; documentPath: string }, Record<string, unknown>> = {
  name: "docs-submit",
  description: "把文档提交为 G4 需求（可选）；只做中继，签核由用户在平台完成。",
  inputSchema: z.object({ title: z.string().min(1), documentPath: z.string().min(1) }),
  outputSchema: z.any(),
  retry: 1,
  async execute(args, ctx) {
    const document = readTextFile(ctx.workspace, args.documentPath)
    const result = await createRequirement({ title: args.title, document, source: "docs-agent" })
    if (result.status !== "ok" || !result.data) {
      throw new Error(`创建需求失败：${result.status === "ok" ? "空响应" : result.message}`)
    }
    return { requirementId: result.data.id, status: result.data.status ?? "draft" }
  },
}
