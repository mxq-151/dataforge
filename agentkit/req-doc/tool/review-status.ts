/**
 * 审查状态摘要（编排器专用，只读）。
 *
 * 为什么单开工具：review.json 实测 29KB，编排器 `read` 一次后会在后续每一轮
 * 重发这份上下文（26 轮 × ~5K token）。这里只回计数与 open 条目的 id/一句话，
 * 让编排器能判断「还差几条、卡谁、能不能收口」，而不必吃全文。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { readJson, workPath } from "../lib/constants"

type Finding = {
  id: string
  severity: "blocker" | "major" | "minor"
  chapter: number
  metric?: string
  claim: string
  status: "open" | "fixed" | "accepted"
}

type ReviewFile = {
  businessName?: string
  findings?: Finding[]
  updatedAt?: string
}

const clip = (value: unknown, max = 40): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export default tool({
  description:
    "审查状态摘要：返回 blocker/major/minor 计数、open 条目的 id 与一句话、fixed 数量、是否可收口。编排器判断下一步时用它，不要读 run 目录下的 review.json 全文。",
  args: {
    limit: z.number().int().min(1).max(20).optional().describe("最多返回多少条 open 明细，默认 8"),
  },
  async execute(args, context) {
    const file = readJson<ReviewFile>(workPath(context.directory, "review.json"))
    const limit = args.limit ?? 8
    const findings = file?.findings ?? []

    if (findings.length === 0) {
      return JSON.stringify({
        ok: true,
        empty: true,
        businessName: file?.businessName ?? null,
        updatedAt: file?.updatedAt ?? null,
        counts: { total: 0, open: { blocker: 0, major: 0, minor: 0 }, fixed: 0, accepted: 0 },
        open: [],
        readyForFinalize: true,
        message: "尚无审查结论（首轮审查未提交，或本次是新建文档）。",
      })
    }

    const open = findings.filter((item) => item.status === "open")
    const counts = {
      total: findings.length,
      open: {
        blocker: open.filter((item) => item.severity === "blocker").length,
        major: open.filter((item) => item.severity === "major").length,
        minor: open.filter((item) => item.severity === "minor").length,
      },
      fixed: findings.filter((item) => item.status === "fixed").length,
      accepted: findings.filter((item) => item.status === "accepted").length,
    }

    const order = { blocker: 0, major: 1, minor: 2 } as const
    const items = [...open]
      .sort((a, b) => order[a.severity] - order[b.severity] || String(a.id).localeCompare(String(b.id)))
      .slice(0, limit)
      .map((item) => ({
        id: item.id,
        severity: item.severity,
        chapter: item.chapter,
        metric: item.metric ?? null,
        claim: clip(item.claim),
      }))

    return JSON.stringify({
      ok: true,
      empty: false,
      businessName: file?.businessName ?? null,
      updatedAt: file?.updatedAt ?? null,
      counts,
      open: items,
      truncated: open.length > items.length,
      readyForFinalize: counts.open.blocker === 0,
      message:
        counts.open.blocker > 0
          ? `还有 ${counts.open.blocker} 条 blocker 未关闭，不能收口。`
          : open.length > 0
            ? `无 blocker，剩余 ${open.length} 条 major/minor。`
            : "审查结论已全部关闭。",
    })
  },
})
