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
import { diffDocuments, documentIdsOf, ensureDocBaseline } from "../../../shared/lib/doc-history"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import { modelPathForDocument, readRequirementModel, writeRequirementModel } from "../../../shared/requirement-model/store"
import { MODEL_BLOCK_START } from "../../../../theia-ext/src/common/requirement-model/projector"
import { sliceChapters } from "../../../../theia-ext/src/common/requirement-document"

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

/** 提取第 5 章指标编码：表格首列中形如 ORDER_DAILY_PAID_GMV 的稳定编码。 */
function metricCodesOf(document: string): Set<string> {
  const bounds = sectionBounds(document, 5)
  if (!bounds) return new Set()
  const codes = new Set<string>()
  for (const line of document.slice(bounds.start, bounds.end).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("|")) continue
    const first = trimmed.replace(/^\|/, "").split("|")[0]?.trim().replace(/`/g, "")
    if (first && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(first)) codes.add(first)
  }
  return codes
}

/** 已有指标编码只能复用/追加，禁止在重写或增量更新中删除、改名。 */
function missingMetricCodes(previous: string, next: string): string[] {
  const before = metricCodesOf(previous)
  if (before.size === 0) return []
  const after = metricCodesOf(next)
  return [...before].filter((code) => !after.has(code))
}

/** 所有 ID 类值（assetId、指标/清洗/质检等编码）一经定义也必须稳定。 */
function stabilityFailure(
  previous: string,
  next: string,
  docPath: string,
  section?: number,
): string | null {
  const missingMetrics = missingMetricCodes(previous, next)
  if (missingMetrics.length > 0) {
    return toolFail(
      "E_METRIC_CODE_IMMUTABLE",
      `指标编码是稳定主键，不得删除或改名：${missingMetrics.join("、")}；增量更新只能追加新指标`,
      { path: docPath, ...(section ? { section } : {}), missing: missingMetrics },
    )
  }
  const beforeMetrics = metricCodesOf(previous)
  const beforeIds = documentIdsOf(previous)
  const afterIds = documentIdsOf(next)
  const missingIds = [...beforeIds].filter((id) => !afterIds.has(id) && !beforeMetrics.has(id))
  if (missingIds.length > 0) {
    return toolFail(
      "E_DOC_ID_IMMUTABLE",
      `文档已有标识不得删除或改名：${missingIds.join("、")}；增量更新只能追加新标识`,
      { path: docPath, ...(section ? { section } : {}), missing: missingIds },
    )
  }
  return null
}

function ensureBaselineSafe(workspace: string, docPath: string, content: string): void {
  if (!content.trim()) return
  try {
    ensureDocBaseline({ workspace, docPath, content })
  } catch {
    // 历史快照失败不阻断文档写入；本轮仍返回内存中的 diff。
  }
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
  outputSchema: successObjectSchema({
    artifactPath: z.string().min(1),
    docHash: z.string().min(1),
    bytes: z.number().optional(),
    mode: z.enum(["full", "section"]),
    section: z.number().optional(),
    changes: z.unknown().optional(),
    designCheckRequired: z.boolean().optional(),
  }),
  fatalCodes: ["E_DOC_PATH"],
  execute(args, ctx) {
    const normalized = assertDocumentPath(args.path)
    let requirementModel: ReturnType<typeof readRequirementModel> = null
    try {
      requirementModel = readRequirementModel(ctx.workspace, normalized)
    } catch {
      // 损坏模型由 finalize/submit 的严格读取阻断；此处不把它当成“无模型”放行托管章节。
      requirementModel = null
    }
    const hasRequirementModel = requirementModel !== null || fs.existsSync(path.resolve(ctx.workspace, modelPathForDocument(normalized)))
    const rebindModel = (): boolean => {
      if (!requirementModel) return false
      try {
        writeRequirementModel(ctx.workspace, normalized, {
          ...requirementModel,
          documentHash: "0".repeat(64),
        })
        return true
      } catch {
        return false
      }
    }
    if (hasRequirementModel) {
      if (args.section === 5 || args.section === 6 || args.section === 7) {
        return toolFail(
          "E_REQUIREMENT_MODEL_MANAGED_CHAPTER",
          `第 ${args.section} 章由结构化需求模型投影，禁止通过 docs-write 直接改写；请使用 docs-requirement-model upsert/rebuild。`,
          { path: normalized, section: args.section },
        )
      }
      if (args.section === undefined && fs.existsSync(path.resolve(ctx.workspace, normalized))) {
        const previous = readTextFile(ctx.workspace, normalized)
        const before = sliceChapters(previous)
        const after = sliceChapters(args.content)
        const changed = [5, 6, 7].filter((no) => (before.get(no) ?? "") !== (after.get(no) ?? ""))
        if (changed.length > 0) {
          return toolFail(
            "E_REQUIREMENT_MODEL_MANAGED_CHAPTER",
            `整篇重写不得直接改变第 ${changed.join("/")} 章托管内容；请保留这些章节原文，并通过 docs-requirement-model 修改条目。`,
            { path: normalized, chapters: changed },
          )
        }
      }
      if (args.section === 9 && args.content.includes(MODEL_BLOCK_START)) {
        return toolFail(
          "E_REQUIREMENT_MODEL_MANAGED_CHAPTER",
          "第 9 章验收/交付标记区由需求模型维护；docs-write 只能修改标记区之外的交付计划叙述。",
          { path: normalized, section: 9 },
        )
      }
    }
    const designHint = {
      designCheckRequired: true,
      designCheckWasValid: ctx.guardFacts?.designCheckPassed === true,
      note: "设计内容已变化：旧的设计校验失效，提交前必须重新调用 docs-design-validate。",
    }
    if (args.section === undefined) {
      // 整篇重写最容易改名/删码：先与旧稿对比，已有 ID 必须原样保留。
      let previous = ""
      try {
        previous = readTextFile(ctx.workspace, normalized)
      } catch {
        previous = ""
      }
      const failure = stabilityFailure(previous, args.content, normalized)
      if (failure) return failure
      ensureBaselineSafe(ctx.workspace, normalized, previous)
      const written = writeTextFile(ctx.workspace, normalized, args.content)
      const rebindRequired = rebindModel()
      const changes = diffDocuments(previous, args.content, { docPath: normalized })
      return {
        artifactPath: written.path,
        docHash: written.hash,
        bytes: written.bytes,
        mode: "full",
        changes,
        ...(rebindRequired ? { requirementModelRebindRequired: true } : {}),
        ...designHint,
      }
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
    const failure = stabilityFailure(existing, merged, normalized, args.section)
    if (failure) return failure
    ensureBaselineSafe(ctx.workspace, normalized, existing)
    const written = writeTextFile(ctx.workspace, normalized, merged)
    const rebindRequired = rebindModel()
    const changes = diffDocuments(existing, merged, { docPath: normalized })
    return {
      artifactPath: written.path,
      docHash: written.hash,
      bytes: written.bytes,
      mode: "section",
      section: args.section,
      changes,
      ...(rebindRequired ? { requirementModelRebindRequired: true } : {}),
      ...(args.section === 8
        ? designHint
        : { designCheckRequired: false, note: "本次修改不影响设计模型，设计校验结论保持有效。" }),
    }
  },
}
