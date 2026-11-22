/**
 * 审查上下文（只读，reviewer 专用）。
 *
 * 首轮把 9 章结构化内容一次给出（替代 9 次 read，省 8 个模型轮次）；
 * 复审只给 open 条目涉及的章节 + 已有结论状态，避免全量重读与重复报已修问题。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  CHAPTERS,
  CHAPTER_IDS,
  readJson,
  secPath,
  workPath,
  type SectionState,
} from "../lib/constants"

type Finding = {
  id: string
  severity: "blocker" | "major" | "minor"
  status: "open" | "fixed" | "accepted"
  chapter: number
  metric?: string
  claim: string
  evidence: string
  suggestion: string
}

type ReviewFile = { businessName?: string; findings?: Finding[]; updatedAt?: string }

export default tool({
  description:
    "审查上下文：首轮返回 9 章结构化内容与统计；复审只返回 open 条目涉及的章节、open 结论原字段与 fixed id 清单。用它替代逐个 read .work/sec*.json。",
  args: {
    mode: z.enum(["first", "recheck"]).optional().describe("first=全量（默认）；recheck=只给 open 涉及的章节"),
    chapters: z.array(z.number().int().min(1).max(9)).optional().describe("只取指定章节，优先级高于 mode"),
  },
  async execute(args, context) {
    const root = context.directory
    const mode = args.mode ?? "first"
    const review = readJson<ReviewFile>(workPath(root, "review.json"))
    const findings = review?.findings ?? []
    const open = findings.filter((item) => item.status === "open")

    const sections = new Map<number, any>()
    for (const id of CHAPTER_IDS) {
      const state = readJson<SectionState>(secPath(root, id))
      if (state?.payload !== undefined) sections.set(id, state.payload)
    }

    const targets =
      args.chapters && args.chapters.length > 0
        ? [...new Set(args.chapters)]
        : mode === "recheck"
          ? [...new Set(open.map((item) => item.chapter))].sort((a, b) => a - b)
          : [...sections.keys()]

    const chapters = targets
      .filter((id) => sections.has(id))
      .map((id) => ({
        chapter: id,
        title: CHAPTERS.find((chapter) => chapter.id === id)?.title ?? "",
        payload: sections.get(id),
      }))

    const missing = CHAPTER_IDS.filter((id) => !sections.has(id))
    const metrics = Array.isArray(sections.get(3)) ? (sections.get(3) as any[]).length : 0

    return JSON.stringify({
      ok: true,
      businessName: review?.businessName ?? null,
      mode,
      stats: {
        chaptersPresent: [...sections.keys()],
        missing,
        metricCount: metrics,
        findings: {
          total: findings.length,
          open: {
            blocker: open.filter((item) => item.severity === "blocker").length,
            major: open.filter((item) => item.severity === "major").length,
            minor: open.filter((item) => item.severity === "minor").length,
          },
          fixed: findings.filter((item) => item.status === "fixed").map((item) => item.id),
        },
      },
      open: open.map((item) => ({
        id: item.id,
        severity: item.severity,
        chapter: item.chapter,
        metric: item.metric ?? null,
        claim: item.claim,
        evidence: item.evidence,
        suggestion: item.suggestion,
      })),
      chapters,
      note:
        mode === "recheck"
          ? "复审只覆盖 open 条目涉及的章节；不要重读其它章节，也不要新开同类问题。"
          : "全量审查：9 章内容已在 chapters 中，不要再次 read .work/sec*.json。",
    })
  },
})
