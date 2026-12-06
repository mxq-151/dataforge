/**
 * docs-read：读取当前需求/设计文档正文，供修复与语义审查使用。
 * 路径限制与 docs-write 完全一致，不能借读取越出文档白名单。
 *
 * 正文可能很长，工具层按字符分页：默认一次返回全文，超长时给出 nextOffset，
 * 让模型续读而不是用相同参数反复重试。工具结果也不再走 8KB 通用收窄
 * （否则正文会被裁成 200 字符，审查子 agent 只能空转）。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { readTextFile, sha256, clamp } from "../../../shared/lib/util"
import { diffDocuments, ensureDocBaseline, latestDistinctVersion } from "../../../shared/lib/doc-history"
import { assertDocumentPath } from "./write"

const DEFAULT_READ_CHARS = 40_000
const MAX_READ_CHARS = 60_000
const RESULT_BYTES = 512 * 1024

function outlineOf(content: string): string[] {
  return content.match(/^#{1,3} .+$/gm)?.slice(0, 60) ?? []
}

export const readTool: ToolDefinition<
  { path: string; force?: boolean; offset?: number; limit?: number },
  Record<string, unknown>
> = {
  name: "docs-read",
  description:
    "读取指定开发需求/设计文档的 Markdown 正文与 sha256，用于修复或审查最新稿。默认一次返回全文（最多 40000 字符）；文档更长时返回 nextOffset，续读传 offset，不要用相同参数反复读取。若内容自上次读取后未变化，只返回章节大纲与 unchanged=true；确需重读全文时传 force=true。",
  inputSchema: z.object({
    path: z.string().min(1),
    force: z.boolean().optional().describe("内容未变化时仍强制返回正文"),
    offset: z.number().int().min(0).optional().describe("从第几个字符开始返回；续读时传上次返回的 nextOffset"),
    limit: z.number().int().min(500).max(MAX_READ_CHARS).optional().describe("本次最多返回的字符数，默认 40000"),
  }),
  outputSchema: z.any(),
  maxResultBytes: RESULT_BYTES,
  maxResultChars: MAX_READ_CHARS + 6_000,
  execute(args, ctx) {
    const path = assertDocumentPath(args.path)
    const content = readTextFile(ctx.workspace, path)
    const docHash = sha256(content)
    const totalChars = content.length
    const lastRead = ctx.guardFacts?.lastReadDocHash
    const offset = clamp(args.offset, 0, 0, totalChars)
    const limit = clamp(args.limit, DEFAULT_READ_CHARS, 500, MAX_READ_CHARS)
    // 与最近一版历史快照对比：让智能体知道当前稿相对上一版改了什么。
    let history: { version: number; changes: ReturnType<typeof diffDocuments> } | null = null
    try {
      ensureDocBaseline({ workspace: ctx.workspace, docPath: path, content })
      const previous = latestDistinctVersion({ workspace: ctx.workspace, docPath: path, hash: docHash })
      if (previous) {
        history = { version: previous.version, changes: diffDocuments(previous.content, content, { docPath: path }) }
      }
    } catch {
      history = null
    }
    // 只在从头读取且内容未变化时走大纲短路；带 offset 的续读必须返回正文。
    const unchanged = !args.force && offset === 0 && typeof lastRead === "string" && lastRead === docHash
    if (unchanged) {
      return {
        artifactPath: path,
        docHash,
        bytes: Buffer.byteLength(content),
        totalChars,
        unchanged: true,
        outline: outlineOf(content),
        ...(history ? { history } : {}),
        note: "内容自上次读取后未变化；本次仅返回章节大纲。如需正文请传 force=true，或传 offset 从指定位置续读。",
      }
    }
    const nextOffset = Math.min(offset + limit, totalChars)
    const finished = nextOffset >= totalChars
    return {
      artifactPath: path,
      docHash,
      bytes: Buffer.byteLength(content),
      totalChars,
      offset,
      nextOffset,
      finished,
      content: content.slice(offset, nextOffset),
      ...(offset === 0 ? { outline: outlineOf(content) } : {}),
      ...(history ? { history } : {}),
      ...(args.force ? { refetched: true } : {}),
      ...(finished
        ? {}
        : { note: `正文共 ${totalChars} 字符，本次返回 ${offset}–${nextOffset}；续读请传 offset=${nextOffset}，不要用相同参数重复读取。` }),
    }
  },
}
