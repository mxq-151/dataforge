/**
 * docs-write：把完整 Markdown 文档写入工作区白名单路径。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { writeTextFile } from "../../shared/lib/util"

export function normalizeDocumentPath(target: string): string {
  return target.replace(/\\/g, "/").replace(/^\.\//, "")
}

/** 需求/设计文档读写共用的路径白名单。 */
export function assertDocumentPath(target: string): string {
  const normalized = normalizeDocumentPath(target)
  const allowed = /^(docs|requirement-docs)\/[^/]+\/[^/]+_开发需求\.md$/.test(normalized)
  if (!allowed) {
    throw Object.assign(new Error(`文档路径不合法：${target}`), { code: "E_DOC_PATH" })
  }
  return normalized
}

export const writeTool: ToolDefinition<{ path: string; content: string }, Record<string, unknown>> = {
  name: "docs-write",
  description:
    "把完整 Markdown 文档写入工作区。只允许 docs/{domain}/{domain}_开发需求.md 或 requirement-docs/{domain}/{domain}_开发需求.md。",
  inputSchema: z.object({ path: z.string().min(1), content: z.string().min(1) }),
  outputSchema: z.any(),
  fatalCodes: ["E_DOC_PATH"],
  execute(args, ctx) {
    const normalized = assertDocumentPath(args.path)
    const written = writeTextFile(ctx.workspace, normalized, args.content)
    return { artifactPath: written.path, docHash: written.hash, bytes: written.bytes }
  },
}
