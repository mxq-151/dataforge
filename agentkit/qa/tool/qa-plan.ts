/**
 * S4 查询计划（qa-plan，确定性代码）。
 *
 * 输入：qa-resolve 锁定的指标契约 + qa-reason 的语义结论 + query/targets 权限表。
 * 输出：可执行的 QueryPlan（事实表、指标列、RESOLVED join、时间窗、过滤、分组、LIMIT）。
 * 表选择与 join 全部走发布资产，不接受模型直接给的表名（除显式 factTable 校验外）。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { queryTargets, semanticContext } from "../../shared/lib/ontology"
import type { SemanticEntityVO, SemanticRelationVO } from "../../shared/lib/ontology"
import { QA_ERROR, VERSION_EXPIRED_MESSAGE, isVersionGone } from "../lib/errors"
import { buildQueryPlan, type PlanFilterInput } from "../lib/plan"
import { addWarnings, patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"

const filterValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()]))])

const def = tool({
  description:
    "S4 生成查询计划：读取 run 已锁定的指标契约与 query/targets 权限表，做确定性计划——事实表取指标 sourceTables 与 permitted 表交集，"
    + "join 只允许 RESOLVED 且无推理冲突的边，时间过滤优先 timeBinding，过滤值必须来自 value-resolution 或用户原文，"
    + "一律 LIMIT（默认 200）。返回 QueryPlan（含 columnRefs）供 qa-sql 生成 SQL；join 无法闭合/枚举未命中会返回明确错误码。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    metricAssetId: z.string().optional().describe("可选：覆盖 run 已锁定的指标 assetId"),
    factTable: z.string().optional().describe("可选：显式指定事实表（必须在指标 sourceTables 且 permitted）"),
    filters: z
      .array(z.object({ field: z.string().min(1), op: z.string().optional(), value: filterValue, valueBasis: z.string().optional() }))
      .max(20)
      .optional()
      .describe("过滤条件；valueBasis=value-resolution 表示该值已由推理校验"),
    timeRange: z
      .object({ from: z.string().min(1), to: z.string().min(1), field: z.string().optional() })
      .optional()
      .describe("时间窗 YYYY-MM-DD；指标登记了时间字段但未给窗口会返回 E_QA_TIME_WINDOW_MISSING"),
    groupBy: z.array(z.string().min(1)).max(10).optional().describe("分组字段（实体属性/维度编码/table.column）"),
    orderBy: z
      .array(z.object({ field: z.string().min(1), direction: z.enum(["asc", "desc"]).optional() }))
      .max(10)
      .optional()
      .describe("排序；field 只能是分组项或指标编码"),
    limit: z.number().int().min(1).max(1000).optional().describe("行数上限，默认 200"),
    requireTime: z.boolean().optional().describe("默认 true：指标有 eventTimeField 时必须提供时间窗"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)

      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-plan")
      if (!cost.ok) {
        return toolFail(QA_ERROR.BUDGET_EXCEEDED, "本次问数的工具调用预算已用尽，请汇总已完成结论或拆解问题。", {
          exceeded: cost.exceeded,
        })
      }

      const metricAssetId = args.metricAssetId ?? state.metricAssetId
      if (!metricAssetId) {
        return toolFail(QA_ERROR.METRIC_UNDEFINED, "run 内还没有锁定指标，请先调用 qa-resolve。", {
          expected: ["metricAssetId"],
        })
      }
      const contract = state.metricContracts[metricAssetId]
      if (!contract) {
        return toolFail(QA_ERROR.METRIC_UNDEFINED, `run 内没有指标契约 ${metricAssetId}，请先调用 qa-resolve 锁定。`, {
          expected: ["metricAssetId"],
        })
      }

      const targetsResult = await queryTargets({ publishVersion: state.publishVersion })
      if (targetsResult.status !== "ok") {
        if (isVersionGone(targetsResult.code)) {
          return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
        }
        return toolFail(QA_ERROR.UPSTREAM, `读取 query/targets 失败：${targetsResult.message}`, {
          retryable: targetsResult.retryable,
        })
      }

      const warnings: string[] = []
      let contextValue: { entities: SemanticEntityVO[]; relations: SemanticRelationVO[] } | null = null
      const contextResult = await semanticContext({
        publishVersion: state.publishVersion,
        include: ["entity", "relation"],
        limit: 200,
      })
      if (contextResult.status === "ok") {
        contextValue = { entities: contextResult.data.entities, relations: contextResult.data.relations }
        warnings.push(...(contextResult.data.warnings ?? []))
      } else if (isVersionGone(contextResult.code)) {
        return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
      } else {
        warnings.push(`语义上下文不可用（${contextResult.message}）：只按指标承载表做单表计划。`)
      }

      const outcome = buildQueryPlan({
        metric: contract,
        targets: targetsResult.data,
        context: contextValue,
        facts: state.facts ?? [],
        factTable: args.factTable,
        filters: (args.filters ?? []) as PlanFilterInput[],
        timeRange: args.timeRange ?? null,
        groupBy: args.groupBy ?? [],
        orderBy: args.orderBy ?? [],
        limit: args.limit,
        requireTime: args.requireTime,
      })
      if (!outcome.ok) {
        return toolFail(outcome.code, outcome.message, outcome.detail as Record<string, unknown> | undefined)
      }

      patchRun(root, args.runId, (current) =>
        addWarnings({ ...current, stage: "S4", plan: outcome.plan }, [...warnings, ...outcome.warnings]),
      )

      let evidencePath: string | null = null
      try {
        evidencePath = recordEvidence(
          root,
          args.runId,
          "plan.json",
          { at: new Date().toISOString(), publishVersion: state.publishVersion, plan: outcome.plan },
          "qa-plan",
        )
      } catch (error) {
        warnings.push(`计划证据落盘失败：${error instanceof Error ? error.message : String(error)}`)
      }

      return toolOk(
        {
          runId: args.runId,
          plan: outcome.plan,
          warnings: [...warnings, ...outcome.warnings],
          evidencePath,
          targets: {
            datasourceId: outcome.plan.datasourceId,
            factTable: outcome.plan.factTable,
            permittedTables: targetsResult.data.targets.reduce(
              (sum, target) => sum + (target.tables ?? []).filter((table) => table.permitted).length,
              0,
            ),
          },
          next: "qa-sql（按 QueryPlan 生成参数化只读 SQL）",
        },
        { maxBytes: 32 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-plan", def)
