/**
 * code-load-doc：读取开发需求文档并计算 sha256（交接指纹校验）。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { readTextFile, sha256 } from "../../shared/lib/util"

export const loadDocTool: ToolDefinition<
  { docPath: string; expectedDocHash?: string; domain?: string },
  Record<string, unknown>
> = {
  name: "code-load-doc",
  description:
    "读取开发需求文档并计算 sha256。若传入 expectedDocHash 且不一致，直接终止 run（交接指纹校验）。",
  inputSchema: z.object({
    docPath: z.string().min(1),
    expectedDocHash: z.string().optional(),
    domain: z.string().optional(),
  }),
  outputSchema: z.any(),
  fatalCodes: ["DOC_HASH_MISMATCH"],
  execute(args, ctx) {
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
    return { docPath: args.docPath, docHash: hash, domain, content }
  },
}
