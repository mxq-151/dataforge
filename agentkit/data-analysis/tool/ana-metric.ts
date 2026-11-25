/** S1：按编码/名称解析指标口径（来源列、维度、计算契约、交付对象、场景/目标与缺口）。 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { loadFromRun } from "../lib/access"
import { resolveMetric } from "../lib/index"
import { getRun } from "../lib/state"

const def = tool({
  description:
    "S1：解析单个指标的口径与计算契约（来源列、维度、时间字段、交付对象、场景/目标、质量规则、待确认问题），并返回 caveats。",
  args: {
    runId: z.string().min(1).describe("ana-dataset 返回的 runId"),
    ref: z.string().min(1).describe("指标编码 / 名称 / 实体 ID"),
  },
  async execute(args, context) {
    try {
      const run = getRun(context.directory, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(run)
      if (!loaded.ok) return loaded.failure
      const resolved = resolveMetric(loaded.dataset, args.ref)
      if (!resolved.metric) {
        return toolFail("E_METRIC_NOT_FOUND", `未找到指标：${args.ref}`, { candidates: resolved.candidates })
      }
      return toolOk({ runId: run.runId, metric: resolved.metric })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-metric", def)
