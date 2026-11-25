/**
 * S2：把指标计算契约编排成只读 SQL 草案。
 *
 * 本工具不执行 SQL、不连任何引擎；结果与 caveats 原样返回，并落 evidence 供报告引用。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { nowIso, writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { loadFromRun } from "../lib/access"
import { composeSql } from "../lib/compose"
import { addDraft, evidenceDir, getRun } from "../lib/state"

const def = tool({
  description:
    "S2：按指标计算契约编排只读 SQL 草案（agg/ratio 可自动生成，derived/expr 只给缺口）。不执行查询，结果需回平台运行。",
  args: {
    runId: z.string().min(1).describe("ana-dataset 返回的 runId"),
    metricCodes: z.array(z.string()).min(1).describe("指标编码/名称列表"),
    dimensions: z.array(z.string()).optional().describe("要带的维度（需本体登记了物理列）"),
    timeField: z.string().optional().describe("覆盖时间字段（默认取指标登记值）"),
    timeWindowStart: z.string().optional().describe("起始时间，yyyy-MM-dd[ HH:mm[:ss]]"),
    timeWindowEnd: z.string().optional().describe("结束时间（开区间），格式同上"),
    filter: z.string().optional().describe("附加 WHERE 条件（原样拼入，请确保只读）"),
    limit: z.number().int().min(1).max(1000).optional().describe("LIMIT，默认 200"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(run)
      if (!loaded.ok) return loaded.failure

      const composed = composeSql(loaded.dataset, {
        metricCodes: args.metricCodes,
        dimensions: args.dimensions,
        timeField: args.timeField,
        timeWindow: { start: args.timeWindowStart, end: args.timeWindowEnd },
        filter: args.filter,
        limit: args.limit,
      })
      if (composed.metrics.length === 0) {
        return toolFail("E_METRIC_NOT_FOUND", `没有任何指标被解析：${args.metricCodes.join("、")}`, {
          caveats: composed.caveats,
        })
      }

      const id = `draft-${run.drafts.length + 1}`
      const evidencePath = path.join(evidenceDir(root, run.runId), `${id}.json`)
      const record = {
        id,
        at: nowIso(),
        request: {
          metricCodes: args.metricCodes,
          dimensions: args.dimensions ?? [],
          timeField: args.timeField ?? null,
          timeWindow: { start: args.timeWindowStart ?? null, end: args.timeWindowEnd ?? null },
          filter: args.filter ?? null,
          limit: args.limit ?? 200,
        },
        sql: composed.sql ?? null,
        perMetric: composed.perMetric,
        assumptions: composed.assumptions,
        caveats: composed.caveats,
      }
      writeJsonAtomic(evidencePath, record)
      addDraft(root, run.runId, {
        id,
        at: record.at,
        metricCodes: composed.metrics.map((metric) => metric.code),
        sql: composed.sql ?? undefined,
        assumptions: composed.assumptions,
        caveats: composed.caveats,
        evidencePath,
      })

      return toolOk({
        runId: run.runId,
        draftId: id,
        evidencePath,
        executed: false,
        sql: composed.sql ?? null,
        perMetric: composed.perMetric,
        assumptions: composed.assumptions,
        caveats: composed.caveats,
        metrics: composed.metrics.map((metric) => ({
          code: metric.code,
          name: metric.name,
          caliber: metric.caliber,
          unit: metric.unit,
          timeField: metric.timeField,
          sourceFields: metric.sourceFields.map((field) => field.display),
        })),
        next: "ana-report",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-compose-sql", def)
