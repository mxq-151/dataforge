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
import { toolOk } from "../lib/result"

type Finding = {
  id: string
  severity: "blocker" | "major" | "minor"
  status: "open" | "fixed" | "accepted"
  chapter: number
  metric?: string
  claim: string
  evidence: string
  suggestion: string
  refs?: string[]
}

type ReviewFile = { businessName?: string; findings?: Finding[]; updatedAt?: string }

/** 只读摘要：给 C5 用，避免 reviewer 重新查目录或读整份 inventory。 */
function summarizeInventory(inventory: any) {
  if (!inventory) return null
  const pick = (items: any[], mapper: (item: any) => unknown, limit = 10) =>
    (Array.isArray(items) ? items : []).slice(0, limit).map(mapper)
  return {
    status: inventory.status ?? null,
    source: inventory.source ?? null,
    queriedAt: inventory.queriedAt ?? null,
    stats: inventory.stats ?? null,
    tables: pick(inventory.tables, (table) => ({
      id: table.id,
      ref: table.ref,
      name: table.name,
      comment: table.comment ?? null,
      topic: table.topic ?? null,
      owner: table.owner ?? null,
      detailStatus: table.detailStatus ?? null,
    })),
    indicators: pick(inventory.indicators, (indicator) => ({
      id: indicator.id ?? null,
      name: indicator.name,
      code: indicator.code ?? null,
      tableRef: indicator.tableRef ?? null,
      source: indicator.source ?? null,
    })),
    quality: pick(inventory.quality, (item) => ({
      tableRef: item.tableRef,
      status: item.status,
      ruleCount: item.ruleCount ?? 0,
      problemRuleCount: item.problemRuleCount ?? 0,
      errorCount: item.errorCount ?? 0,
    })),
    evidence: pick(inventory.evidence, (item) => ({
      kind: item.kind,
      ref: item.ref,
      name: item.name,
      reason: item.reason ?? null,
    }), 12),
    gaps: (Array.isArray(inventory.gaps) ? inventory.gaps : []).slice(0, 5),
  }
}

export default tool({
  description:
    "审查上下文：首轮返回 9 章结构化内容与统计；复审只返回 open 条目涉及的章节、open 结论原字段与 fixed id 清单。用它替代逐个 read run 目录下的 sec*.json。",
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
    const goalSelection = readJson<any>(workPath(root, "goal-selection.json"))
    const dataInventory = readJson<any>(workPath(root, "data-inventory.json"))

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

    return toolOk({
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
        refs: Array.isArray(item.refs) ? item.refs : [],
      })),
      goalSelection: goalSelection ?? null,
      ...(mode === "first" ? { dataInventorySummary: summarizeInventory(dataInventory) } : {}),
      chapters,
      note:
        mode === "recheck"
          ? "复审只覆盖 open 条目涉及的章节；不要重读其它章节，也不要新开同类问题。"
          : "全量审查：9 章内容与 goalSelection/dataInventorySummary 已在返回中，不要再次 read run 目录下的 sec*.json 或重查资产目录。",
    })
  },
})
