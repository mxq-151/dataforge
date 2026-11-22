/**
 * 中间产物保留：默认 dry-run，只输出将删清单；dryRun=false 才执行并写审计事件。
 * 清理条件：未被 review/events 引用，且超出 revision 窗口或预算流水窗口。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { applyRetention, planRetention } from "../lib/retention"
import { toolOk } from "../lib/result"

export default tool({
  description:
    "计算并执行 req-doc 中间产物保留：默认只输出将删清单（dry-run）；apply 时清理未引用的旧 revision、预算逐次流水，并生成 data-inventory 摘要。",
  args: {
    dryRun: z.boolean().optional().describe("默认 true，只输出计划；false 才删除并写 retention.cleanup 事件"),
    windowDays: z.number().int().min(1).max(365).optional().describe("保留窗口，默认 30 天"),
  },
  async execute(args, context) {
    const plan = planRetention(context.directory, { windowDays: args.windowDays })
    if (args.dryRun !== false) {
      return toolOk({
        dryRun: true,
        runId: plan.runId,
        windowDays: plan.windowDays,
        willDelete: plan.deletes,
        keptCount: plan.kept.length,
        refs: plan.refs,
        note: "dry-run 未改任何文件；确认后传 dryRun=false 执行。",
      })
    }
    const applied = applyRetention(context.directory, plan)
    return toolOk({
      dryRun: false,
      runId: applied.runId,
      deleted: applied.deletes,
      summaries: applied.summaries,
      keptCount: applied.kept.length,
      note: "已删除未引用且过期的中间产物；清理事件已追加到 events.ndjson。",
    })
  },
})
