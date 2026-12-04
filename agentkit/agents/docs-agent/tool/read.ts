/**
 * docs-read：读取当前需求/设计文档正文，供修复与语义审查使用。
 * 路径限制与 docs-write 完全一致，不能借读取越出文档白名单。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { readTextFile, sha256 } from "../../shared/lib/util"
import { assertDocumentPath } from "./write"

export const readTool: ToolDefinition<{ path: string }, Record<string, unknown>> = {
  name: "docs-read",
  description: "读取指定开发需求/设计文档的完整 Markdown 正文与 sha256，用于修复或审查最新稿。",
  inputSchema: z.object({ path: z.string().min(1) }),
  outputSchema: z.any(),
  execute(args, ctx) {
    const path = assertDocumentPath(args.path)
    const content = readTextFile(ctx.workspace, path)
    return { artifactPath: path, docHash: sha256(content), content, bytes: Buffer.byteLength(content) }
  },
}
