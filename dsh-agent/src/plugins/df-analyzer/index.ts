/** df-analyzer 插件壳：AnalyzerService + analyzer_metrics/report/fork（00 §9、§10）。 */
import { compareReports, computeMetrics, defaultEventLogPath, forkPlan, readEventsFile, type AnalyzerMetrics } from "../../core/analyzer/metrics"
import { defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import { EventLog } from "../../sdk/event-log"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionEventLog } from "../../runtime/session-runtime"

export const name = "df-analyzer"
export const inject = ["tools", "vds"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const log = sessionEventLog(config)
  const analyzer = { metrics: (range?: { from?: string; to?: string }) => computeMetrics(log, range) }
  if (typeof ctx.provide === "function") ctx.provide("analyzer", analyzer)
  else (ctx as Record<string, unknown>).analyzer = analyzer

  registerTools(ctx, [
    defineTool<{ from?: string; to?: string }>({
      name: "analyzer_metrics",
      description: "指标集（00 §9.2）：版本/patch/本体写入/人工干预/事件分布（时间范围可选）",
      parameters: objSchema({ from: str, to: str }, []),
      concurrencySafe: true,
      execute: (args) => ok(computeMetrics(log, args)),
    }),
    defineTool<{ runId?: string; from?: string; to?: string }>({
      name: "analyzer_report",
      description: "分析报告：指标 + 原始事件流（run 维度摘要）",
      parameters: objSchema({ runId: str, from: str, to: str }, []),
      concurrencySafe: true,
      execute: (args) => {
        const metrics = computeMetrics(log, args)
        const events = log.read().filter((e) => (args.runId ? JSON.stringify(e).includes(args.runId) : true))
        return ok({ metrics, eventCount: events.length, events: events.slice(-50) })
      },
    }),
    defineTool<{ baseRunId: string; beforeFrom?: string; beforeTo?: string; afterFrom?: string; afterTo?: string; replacements?: Record<string, unknown> }>({
      name: "analyzer_fork",
      description: "回放实验（00 §9.3）：基于 dsh 原生会话重放生成 fork 计划 + A/B 指标对比",
      parameters: objSchema({ baseRunId: str, beforeFrom: str, beforeTo: str, afterFrom: str, afterTo: str, replacements: { type: "object" } }, ["baseRunId"]),
      execute: (args) => {
        const before: AnalyzerMetrics = computeMetrics(log, { from: args.beforeFrom, to: args.beforeTo })
        const after: AnalyzerMetrics = computeMetrics(log, { from: args.afterFrom, to: args.afterTo })
        return ok({ plan: forkPlan(args.baseRunId, args.replacements), comparison: compareReports(before, after) })
      },
    }),
  ], { requiresMode: "local-only" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

export { readEventsFile, defaultEventLogPath }

const plugin: DshPlugin = { name, inject, apply }
export default plugin
