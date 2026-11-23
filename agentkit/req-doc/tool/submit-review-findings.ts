/**
 * 收集 C 类审查结论 → run 目录下的 review.json；可选把累积结论渲染为 docs/{业务}_审查报告.md。
 * C 类结论必须带证据（evidence 引用原文片段），无证据的结论在 schema 层即被拒。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { recordChildResult } from "../lib/child-results"
import { refreshRunState } from "../lib/run-state"
import {
  appendRunEvent,
  nowIso,
  readJson,
  reviewReportRunPath,
  ruleOf,
  updateJson,
  workPath,
  writeTextAtomic,
} from "../lib/constants"
import { ReviewFindingSchema, flattenIssues } from "../lib/schema"

type ReviewFile = {
  businessName: string
  findings: any[]
  updatedAt: string
  /** 提交结论的 reviewer 子会话 id，复审时用它作为 task_id 续跑同一会话。 */
  reviewerSessionId?: string
}

const CATEGORY_LABEL: Record<string, string> = {
  "self-consistency": "自洽",
  measurability: "可度量",
  "data-feasibility": "可落数",
  attribution: "分摊合理",
}

function cellSafe(value: unknown): string {
  return String(value ?? "").replace(/\|/g, "｜").replace(/[\r\n]+/g, " ").trim()
}

export default tool({
  description:
    "提交 C 类逻辑审查结论（自洽/可度量/可落数/分摊合理），必须带原文证据。结果累积到 run 目录下的 review.json；复审可用 updates 只提交状态变化；finalize=true 时额外在 run 的 reviews/ 下生成 review-report.md（不进入 requirement-docs/）。",
  args: {
    findings: z.array(z.unknown()).optional().describe("新增或整条覆盖的审查结论，字段见 ReviewFindingSchema"),
    updates: z
      .array(
        z.object({
          id: z.string().min(1).describe("沿用首轮已有条目的 id"),
          status: z.enum(["open", "fixed", "accepted"]).describe("复检后的状态"),
          evidence: z.string().optional().describe("复检证据（原文片段）；不填则保留原证据"),
        }),
      )
      .optional()
      .describe("增量更新已有结论的状态，不重发 claim/suggestion；复审优先用它"),
    finalize: z.boolean().optional().describe("true 则渲染审查报告文件"),
  },
  async execute(args, context) {
    const root = context.directory
    const contextInfo = readJson<{ businessName?: string; targetFile?: string }>(workPath(root, "context.json"))
    const businessName = contextInfo?.businessName
    if (!businessName) {
      return JSON.stringify({
        ok: false,
        code: "E_ARG_CONTEXT",
        message: "缺少 run 目录下的 context.json 或其中没有 businessName，请先调用 extract-context。",
      })
    }

    const rawFindings = args.findings ?? []
    const updates = args.updates ?? []
    if (rawFindings.length === 0 && updates.length === 0) {
      return JSON.stringify({
        ok: false,
        code: "E_ARG_EMPTY",
        message: "findings 与 updates 至少给一个：首轮传 findings，复审可用 updates 只提交状态变化。",
      })
    }

    const rejected: { index: number; issues: string[] }[] = []
    const incoming: any[] = []
    rawFindings.forEach((raw, index) => {
      const parsed = ReviewFindingSchema.safeParse(raw)
      if (!parsed.success) rejected.push({ index, issues: flattenIssues(parsed.error) })
      else incoming.push(parsed.data)
    })

    if (rejected.length) {
      return JSON.stringify({
        ok: false,
        rule: null,
        code: "E_REVIEW_SCHEMA",
        rejected,
        message: "存在不合格结论（多为缺少 evidence），修正后重提；本次未写入。",
      })
    }

    const file = workPath(root, "review.json")
    if (updates.length) {
      const previous = readJson<ReviewFile>(file)
      const known = new Set((previous?.findings ?? []).map((finding) => String(finding.id)))
      const unknown = updates.map((update) => update.id).filter((id) => !known.has(id))
      if (unknown.length) {
        return JSON.stringify({
          ok: false,
          code: "E_REVIEW_UPDATE_UNKNOWN",
          unknown,
          message: "updates 里的 id 不在现有结论中。首轮请用 findings 提交完整条目；复审只能更新已有 id。",
        })
      }
    }

    const result = updateJson<ReviewFile>(file, (previous) => {
      const byId = new Map<string, any>()
      for (const finding of previous?.findings ?? []) byId.set(finding.id, finding)
      for (const finding of incoming) byId.set(finding.id, finding)
      for (const update of updates) {
        const current = byId.get(update.id)
        if (!current) continue
        byId.set(update.id, {
          ...current,
          status: update.status,
          ...(update.evidence ? { evidence: update.evidence } : {}),
        })
      }
      const findings = [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      return { businessName, findings, updatedAt: nowIso(), reviewerSessionId: context.sessionID }
    })
    const report = result.value as ReviewFile
    const findings = report.findings

    const stats = {
      total: findings.length,
      blocker: findings.filter((item) => item.severity === "blocker" && item.status === "open").length,
      major: findings.filter((item) => item.severity === "major" && item.status === "open").length,
      minor: findings.filter((item) => item.severity === "minor" && item.status === "open").length,
    }

    let reportFile: string | null = null
    if (args.finalize) {
      const rule = ruleOf("R16")
      const lines = [
        `# ${businessName} 需求文档审查报告`,
        "",
        `生成时间：${report.updatedAt}`,
        `审查范围：C 类逻辑（自洽 / 可度量 / 可落数 / 分摊合理）`,
        `结论统计：blocker ${stats.blocker} / major ${stats.major} / minor ${stats.minor}`,
        "",
        "## 结论",
        "",
        findings.length === 0
          ? "未发现问题。"
          : stats.blocker > 0
            ? `存在 ${stats.blocker} 条 blocker 级问题，需修正后才能定稿（对应 ${rule.code}）。`
            : "无 blocker 级问题，major/minor 可按优先级处理。",
        "",
        "## 明细",
        "",
        "| ID | 类别 | 严重度 | 章节 | 指标 | 问题 | 证据 | 建议 | 状态 |",
        "|----|------|--------|------|------|------|------|------|------|",
        ...findings.map(
          (item) =>
            `| ${cellSafe(item.id)} | ${cellSafe(CATEGORY_LABEL[item.category] ?? item.category)} | ${cellSafe(item.severity)} | ${cellSafe(item.chapter)} | ${cellSafe(item.metric ?? "-")} | ${cellSafe(item.claim)} | ${cellSafe(item.evidence)} | ${cellSafe(item.suggestion)} | ${cellSafe(item.status)} |`,
        ),
      ]
      const reportPath = reviewReportRunPath(root)
      fs.mkdirSync(path.dirname(reportPath), { recursive: true })
      writeTextAtomic(reportPath, `${lines.join("\n")}\n`)
      reportFile = reportPath
    }

    const openBlockers = findings.filter((item) => item.severity === "blocker" && item.status === "open")
    recordChildResult(root, context.agent || "logic-reviewer", {
      status: openBlockers.length > 0 ? "partial" : "ok",
      summary: `审查完成：blocker ${stats.blocker} / major ${stats.major} / minor ${stats.minor}`,
      evidenceRefs: [...new Set(findings.flatMap((item) => (Array.isArray(item.refs) ? item.refs : [])))],
      artifacts: [file, ...(reportFile ? [reportFile] : [])],
      gaps: openBlockers.map((item) => `${item.id}:${item.claim}`),
      sessionId: context.sessionID,
    })
    appendRunEvent(root, {
      type: "review.submit",
      refs: [file, ...(reportFile ? [reportFile] : [])],
      detail: stats,
    })
    refreshRunState(root, {
      decision: {
        by: "logic-reviewer",
        type: "review.submit",
        summary: `审查更新：新增 ${incoming.length} / 更新 ${updates.length}，blocker ${stats.blocker}`,
        refs: [file, ...(reportFile ? [reportFile] : [])],
      },
    })

    return JSON.stringify({
      ok: true,
      file,
      reportFile,
      accepted: incoming.length,
      updated: updates.length,
      sessionId: context.sessionID,
      stats,
      message: reportFile ? "审查结论已累积，审查报告已生成。" : "审查结论已累积。",
    })
  },
})
