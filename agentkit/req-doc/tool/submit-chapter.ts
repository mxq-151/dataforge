/**
 * 单章结构化提交（第 1/2/4–9 章）：R12 校验通过才写 run 目录下的 sec{N}.json。
 * 第 3 章必须走 submit-metrics-batch。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { recordChildResult, validateEvidenceRefs } from "../lib/child-results"
import { refreshRunState } from "../lib/run-state"
import {
  CHAPTER_IDS,
  nowIso,
  ruleOf,
  secPath,
  snapshotSection,
  updateJson,
  type ChapterId,
  type SectionState,
} from "../lib/constants"
import { CHAPTER_PAYLOAD_SCHEMAS, chapterFieldSpec, flattenIssues } from "../lib/schema"

export default tool({
  description:
    "提交单章结构化 JSON（仅 1/2/4~9 章）。按 schema.ts 校验该章字段，通过后写入 run 目录下的 sec{N}.json；失败不落盘并返回错误码。第 3 章请用 submit-metrics-batch。",
  args: {
    chapter: z.number().int().min(1).max(9).describe("章节编号 1~9，不能是 3"),
    payload: z.unknown().describe("该章节的结构化对象，字段见 schema.ts 对应 Chapter{n}Schema"),
    evidenceRefs: z
      .array(z.string().min(1))
      .describe("本次写作实际读取的证据文件路径（取 ContextPacket evidencePaths 中真实存在的绝对路径），不能为空"),
  },
  async execute(args, context) {
    const root = context.directory
    const chapter = args.chapter as number

    if (chapter === 3) {
      return JSON.stringify({
        ok: false,
        code: "E_ARG_CHAPTER3",
        message: "第 3 章必须通过 submit-metrics-batch 分批提交，不接受 submit-chapter。",
      })
    }
    if (!CHAPTER_IDS.includes(chapter as any)) {
      return JSON.stringify({ ok: false, code: "E_ARG_CHAPTER", message: `章节编号非法：${chapter}` })
    }

    const schema = CHAPTER_PAYLOAD_SCHEMAS[chapter as ChapterId]
    if (!schema) {
      return JSON.stringify({ ok: false, code: "E_ARG_CHAPTER", message: `第 ${chapter} 章没有对应 schema` })
    }

    const parsed = schema.safeParse(args.payload)
    if (!parsed.success) {
      const rule = ruleOf("R12")
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: rule.code,
        chapter,
        issues: flattenIssues(parsed.error),
        expected: chapterFieldSpec(chapter as ChapterId),
        message: `第 ${chapter} 章提交被拒绝，按 issues 与 expected 修正后重新调用 submit-chapter。`,
      })
    }

    const evidence = validateEvidenceRefs(root, args.evidenceRefs)
    if (!evidence.ok) {
      return JSON.stringify({
        ok: false,
        chapter,
        code: evidence.code,
        missing: evidence.missing,
        wrote: false,
        message: evidence.message,
      })
    }

    const file = secPath(root, chapter as ChapterId)
    let revision = 0
    let next: SectionState | null = null
    updateJson<SectionState>(file, (previous) => {
      revision = (previous?.revision ?? 0) + 1
      next = {
        chapter: chapter as ChapterId,
        payload: parsed.data,
        submittedAt: nowIso(),
        revision,
        writerSessionId: context.sessionID,
      }
      return next
    })
    if (next) snapshotSection(root, next)
    recordChildResult(root, context.agent || "chapter-writer", {
      status: "ok",
      summary: `第 ${chapter} 章已提交 revision=${revision}`,
      evidenceRefs: evidence.paths,
      artifacts: [file],
      gaps: [],
      sessionId: context.sessionID,
    })
    refreshRunState(root, {
      decision: {
        by: "chapter-writer",
        type: "chapter.submit",
        summary: `第 ${chapter} 章提交 revision=${revision}`,
        refs: [file],
      },
    })

    return JSON.stringify({
      ok: true,
      chapter,
      file,
      revision,
      sessionId: context.sessionID,
      message: `第 ${chapter} 章已写入中间态。`,
    })
  },
})
