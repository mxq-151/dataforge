/**
 * docs-write：把 Markdown 文档写入工作区白名单路径。
 *
 * 默认整篇写入；传 section 时只替换该章切片，避免修改一章也要重发全文
 * （模型输出即成本，整篇重写是文档类 agent 最大的输出开销来源）。
 */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { toolFail } from "../../../shared/lib/http"
import { readTextFile, writeTextFile } from "../../../shared/lib/util"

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

interface SectionBounds {
  start: number
  end: number
  heading: string
}

/** 定位 `## N.` 章的切片范围；子编号（## 8.1）不算新章。 */
export function sectionBounds(document: string, section: number): SectionBounds | null {
  const re = /^##\s*(\d+)\.(?!\d)\s*/gm
  const marks: Array<{ no: number; start: number }> = []
  for (const match of document.matchAll(re)) {
    marks.push({ no: Number(match[1]), start: match.index ?? 0 })
  }
  const index = marks.findIndex((mark) => mark.no === section)
  if (index < 0) return null
  const start = marks[index].start
  const end = index + 1 < marks.length ? marks[index + 1].start : document.length
  const lineEnd = document.indexOf("\n", start)
  const heading = lineEnd >= 0 ? document.slice(start, lineEnd) : document.slice(start)
  return { start, end, heading }
}

/** 用 section 正文替换文档中的对应章；正文可带 `## N.` 标题，也可只给章节内容。 */
export function replaceSection(document: string, section: number, content: string): string | null {
  const bounds = sectionBounds(document, section)
  if (!bounds) return null
  const body = content.trim()
  const hasHeading = /^##\s*\d+\./.test(body)
  const sectionText = hasHeading ? body : `${bounds.heading}\n\n${body}`
  return `${document.slice(0, bounds.start)}${sectionText}\n\n${document.slice(bounds.end)}`.replace(/\n{3,}/g, "\n\n")
}

export const writeTool: ToolDefinition<
  { path: string; content: string; section?: number },
  Record<string, unknown>
> = {
  name: "docs-write",
  description:
    "写入开发需求/设计文档。只允许 docs/{domain}/{domain}_开发需求.md 或 requirement-docs/{domain}/{domain}_开发需求.md。修改已有章节时传 section=章号，只提交该章正文（不要重发整篇），服务端按 `## N.` 切片替换；首次创建或整体重写时不传 section。",
  inputSchema: z.object({
    path: z.string().min(1),
    content: z.string().min(1),
    section: z
      .number()
      .int()
      .min(1)
      .max(9)
      .optional()
      .describe("要替换的章号（1-9）；只在修改单章时使用，正文不必包含章标题"),
  }),
  outputSchema: z.any(),
  fatalCodes: ["E_DOC_PATH"],
  execute(args, ctx) {
    const normalized = assertDocumentPath(args.path)
    const designHint = {
      designCheckRequired: true,
      designCheckWasValid: ctx.guardFacts?.designCheckPassed === true,
      note: "设计内容已变化：旧的设计校验失效，提交前必须重新调用 docs-design-validate。",
    }
    if (args.section === undefined) {
      const written = writeTextFile(ctx.workspace, normalized, args.content)
      return { artifactPath: written.path, docHash: written.hash, bytes: written.bytes, mode: "full", ...designHint }
    }
    const file = path.resolve(ctx.workspace, normalized)
    if (!fs.existsSync(file)) {
      return toolFail("E_DOC_MISSING", `文档不存在，无法按章替换：${normalized}；请先整篇写入`, {
        path: normalized,
        section: args.section,
      })
    }
    // 防止模型把整篇文档塞进 section 参数，导致其他章被覆盖。
    const chapterCount = [...args.content.matchAll(/^##\s*\d+\.(?!\d)/gm)].length
    if (chapterCount > 1) {
      return toolFail(
        "E_DOC_SECTION_CONTENT",
        "按章替换时 content 只能包含一个 `## N.` 章节；要整篇重写请去掉 section 参数",
        { path: normalized, section: args.section, chapterCount },
      )
    }
    const existing = readTextFile(ctx.workspace, normalized)
    const merged = replaceSection(existing, args.section, args.content)
    if (merged === null) {
      const present = [...existing.matchAll(/^##\s*(\d+)\.(?!\d)/gm)].map((match) => Number(match[1]))
      return toolFail("E_DOC_SECTION", `文档中没有第 ${args.section} 章，无法替换`, {
        path: normalized,
        section: args.section,
        sections: [...new Set(present)],
      })
    }
    const written = writeTextFile(ctx.workspace, normalized, merged)
    return {
      artifactPath: written.path,
      docHash: written.hash,
      bytes: written.bytes,
      mode: "section",
      section: args.section,
      ...(args.section === 8
        ? designHint
        : { designCheckRequired: false, note: "本次修改不影响设计模型，设计校验结论保持有效。" }),
    }
  },
}
