/**
 * dw_docs_review：G3.5 设计评审入口。
 *
 * auto：无人值守自动审查，确定性检查通过即自动批准章节（approver=auto，记录依据/检查/耗时）；
 * submit：把评审意见按章落成 finding（人可随时补意见、推翻自动结论）；
 * close：人工介入，记录解决方式（改契约 / 改渲染 / 不改并说明理由）并确认章节批准。
 * 自动流程不依赖 close；agent 不得自行把意见标为已解决。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  AUTO_REVIEW_MAX_ATTEMPTS,
  CLOSE_RESOLUTIONS,
  REVIEW_SEVERITIES,
  autoReviewChapters,
  closeReview,
  submitFindings,
} from "../lib/docs-review"
import { fail, ok, requireArg, resolveRoot } from "../lib/toolkit"

const AnchorSchema = z.object({
  tables: z.array(z.string()).default([]),
  fields: z.array(z.string()).default([]),
  metrics: z.array(z.string()).default([]),
})

export default tool({
  description:
    "设计评审（G3.5）：auto 运行确定性自动审查并通过即自动批准（无需人工确认）；" +
    "submit 按章提交评审意见；close 人工记录解决方式并确认/推翻章节结论。不写文档、不改契约。",
  args: {
    action: z.enum(["auto", "submit", "close"]),
    runId: z.string(),
    reviewer: z.string().optional().describe("submit：提出意见的人或子代理"),
    findings: z
      .array(
        z.object({
          doc: z.string(),
          chapter: z.string(),
          anchor: AnchorSchema.optional(),
          severity: z.enum(REVIEW_SEVERITIES),
          comment: z.string(),
        }),
      )
      .optional(),
    findingIds: z.array(z.string()).optional().describe("close：要关闭的 finding id"),
    chapters: z.array(z.string()).optional().describe("close/auto：章节 key；close 时表示人工批准，auto 时限定范围"),
    resolution: z.enum(CLOSE_RESOLUTIONS).optional().describe("close finding 时的解决方式"),
    note: z.string().optional().describe("改契约/改渲染的说明；no-change 时必须给理由"),
    confirmedBy: z.string().optional().describe("close 人工确认；关闭 finding 时必填"),
    maxAttempts: z.number().int().min(1).optional().describe(`auto：单章自动重审上限，默认 ${AUTO_REVIEW_MAX_ATTEMPTS}`),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = requireArg(args.runId, "runId")
      if (args.action === "auto") {
        const result = autoReviewChapters(root, runId, {
          maxAttempts: args.maxAttempts,
          chapters: args.chapters,
        })
        return ok({
          action: "auto",
          startedAt: result.startedAt,
          durationMs: result.durationMs,
          maxAttempts: result.maxAttempts,
          globalChecks: result.globalChecks,
          chapters: result.chapters,
          approved: result.approved,
          failed: result.failed,
          escalated: result.escalated,
          supersededFindings: result.supersededFindings,
          stoppedForHuman: result.stoppedForHuman,
          stopReason: result.stopReason,
        })
      }
      if (args.action === "submit") {
        const result = submitFindings(root, runId, {
          reviewer: args.reviewer,
          findings: (args.findings ?? []).map((finding) => ({
            doc: finding.doc,
            chapter: finding.chapter,
            anchor: finding.anchor,
            severity: finding.severity,
            comment: finding.comment,
          })),
        })
        return ok({ action: "submit", ...result })
      }

      const result = closeReview(root, runId, {
        confirmedBy: args.confirmedBy,
        findingIds: args.findingIds,
        chapters: args.chapters,
        resolution: args.resolution,
        note: args.note,
      })
      return ok({ action: "close", ...result })
    } catch (error) {
      return fail(error)
    }
  },
})
