/**
 * 字段级修订（编排器直调，不 spawn writer）。
 *
 * 只允许改已存在的标量字段，改完用该章 schema 复验；失败不落盘。
 * 语义变更（新增条目、重写口径）仍必须交回 writer。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  CHAPTER_IDS,
  nowIso,
  readJson,
  ruleOf,
  secPath,
  snapshotSection,
  updateJson,
  type ChapterId,
  type SectionState,
} from "../lib/constants"
import { applyPatchOps, type PatchOp } from "../lib/patch"
import { refreshRunState } from "../lib/run-state"
import { CHAPTER_PAYLOAD_SCHEMAS, chapterFieldSpec, flattenIssues } from "../lib/schema"

export default tool({
  description:
    "对已提交章节做字段级修订：ops 里写 path + value，只改已存在的标量字段，改完按该章 schema 复验；失败不写入。语义变更请交回 writer。",
  args: {
    chapter: z.number().int().min(1).max(9).describe("章节编号；第 3 章请交回 metrics-writer"),
    ops: z
      .array(
        z.object({
          path: z.string().min(1).describe("相对 payload 的路径，如 outputs[0].access / latestAvailableTime"),
          value: z.union([z.string(), z.number(), z.boolean(), z.null()]).describe("新值，只能是标量"),
        }),
      )
      .min(1)
      .max(5)
      .describe("一次最多 5 个字段，超出请交回 writer"),
  },
  async execute(args, context) {
    const root = context.directory
    const chapter = args.chapter as ChapterId

    if (chapter === 3) {
      return JSON.stringify({
        ok: false,
        code: "E_ARG_CHAPTER3",
        message:
          "第 3 章指标有跨批去重与口径约束，字段级补丁不适用；请交回 metrics-writer，修订已提交指标用 submit-metrics-batch({ mode: \"upsert\" })。",
      })
    }
    if (!CHAPTER_IDS.includes(chapter)) {
      return JSON.stringify({ ok: false, code: "E_ARG_CHAPTER", message: `章节编号非法：${args.chapter}` })
    }

    const file = secPath(root, chapter)
    const state = readJson<SectionState>(file)
    if (!state || state.payload === undefined) {
      return JSON.stringify({
        ok: false,
        code: "E_ARG_SECTION",
        message: `第 ${chapter} 章尚未提交，先派 writer 写完整章。`,
      })
    }

    const patched = applyPatchOps(state.payload, args.ops as PatchOp[])
    if (!patched.ok) {
      return JSON.stringify({
        ok: false,
        code: patched.code,
        path: patched.path,
        message: patched.message,
      })
    }

    const schema = CHAPTER_PAYLOAD_SCHEMAS[chapter]
    const parsed = schema.safeParse(patched.payload)
    if (!parsed.success) {
      const rule = ruleOf("R12")
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: rule.code,
        chapter,
        issues: flattenIssues(parsed.error),
        expected: chapterFieldSpec(chapter),
        wrote: false,
        message: "补丁会让该章不合法，未写入；改用 writer 修订，或修正 ops 后重试。",
      })
    }

    let revision = 0
    let next: SectionState | null = null
    updateJson<SectionState>(file, (previous) => {
      revision = (previous?.revision ?? 0) + 1
      next = {
        chapter,
        payload: parsed.data,
        submittedAt: nowIso(),
        revision,
        writerSessionId: previous?.writerSessionId,
        patchedAt: nowIso(),
      }
      return next
    })
    if (next) snapshotSection(root, next)
    refreshRunState(root, {
      decision: {
        by: "orchestrator",
        type: "chapter.patch",
        summary: `第 ${args.chapter} 章字段修订 revision=${(next as SectionState | null)?.revision ?? 0}`,
        refs: [secPath(root, args.chapter as ChapterId)],
      },
    })

    return JSON.stringify({
      ok: true,
      chapter,
      revision,
      changed: patched.changed,
      message:
        patched.changed.length > 0
          ? `第 ${chapter} 章已按 ${patched.changed.length} 处字段修订，revision=${revision}。`
          : `第 ${chapter} 章无需改动（值与现有内容一致），revision=${revision}。`,
    })
  },
})
