/**
 * docs-read：读取当前需求/设计文档正文，供修复与语义审查使用。
 * 路径限制与 docs-write 完全一致，不能借读取越出文档白名单。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { readTextFile, sha256 } from "../../../shared/lib/util"
import { assertDocumentPath } from "./write"

function outlineOf(content: string): string[] {
  return content.match(/^#{1,3} .+$/gm)?.slice(0, 60) ?? []
}

export const readTool: ToolDefinition<{ path: string; force?: boolean }, Record<string, unknown>> = {
  name: "docs-read",
  description:
    "读取指定开发需求/设计文档的完整 Markdown 正文与 sha256，用于修复或审查最新稿。若内容自上次读取后未变化，只返回章节大纲与 unchanged=true；确需重读全文时传 force=true。",
  inputSchema: z.object({
    path: z.string().min(1),
    force: z.boolean().optional().describe("内容未变化时仍强制返回全文"),
  }),
  outputSchema: z.any(),
  execute(args, ctx) {
    const path = assertDocumentPath(args.path)
    const content = readTextFile(ctx.workspace, path)
    const docHash = sha256(content)
    const lastRead = ctx.guardFacts?.lastReadDocHash
    if (!args.force && typeof lastRead === "string" && lastRead === docHash) {
      return {
        artifactPath: path,
        docHash,
        bytes: Buffer.byteLength(content),
        unchanged: true,
        outline: outlineOf(content),
        note: "内容自上次读取后未变化；如需全文请传 force=true。",
      }
    }
    return {
      artifactPath: path,
      docHash,
      content,
      bytes: Buffer.byteLength(content),
      ...(args.force ? { refetched: true } : {}),
    }
  },
}
