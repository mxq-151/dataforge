/**
 * S1 候选召回（qa-retrieve）。
 *
 * 按 Metric / BusinessEntity / SourceEntity 分别走统一检索（≤3 次），
 * 只返回候选摘要与打分，不读全；零命中给出发布版内可分析的指标清单，
 * 候选并列/分差过小时标记歧义，要求编排器澄清而不是硬猜。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { searchResources, semanticContext } from "../../shared/lib/ontology"
import { QA_ERROR, VERSION_EXPIRED_MESSAGE, isVersionGone } from "../lib/errors"
import { patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"

const SEARCH_TYPES = ["Metric", "BusinessEntity", "SourceEntity"] as const
const AMBIGUITY_GAP = 0.1

type Candidate = {
  assetId: string
  entityType: string
  name: string | null
  score: number
  kind: string
}

function kindOf(entityType: string): string {
  if (entityType === "Metric") return "metric"
  if (entityType === "BusinessEntity") return "entity"
  if (entityType === "SourceEntity") return "table"
  return "other"
}

const def = tool({
  description:
    "S1 候选召回：把问题里的业务词按 Metric/BusinessEntity/SourceEntity 分别检索（最多 3 次），返回候选 assetId、名称、实体类型与 score，"
    + "并按 kind 分组。零命中时给出发布版内可分析的指标清单（E_QA_NO_CANDIDATE），不硬猜；"
    + "Top1/Top2 分差过小会标记 ambiguous，需先向用户澄清。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    keywords: z
      .array(z.string().min(1))
      .min(1)
      .max(8)
      .describe("从问题拆出的业务词（实体名/指标名/维度值），后端按空格 AND→OR 降级"),
    limit: z.number().int().min(1).max(50).optional().describe("单类型召回上限，默认 20"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)

      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-retrieve")
      if (!cost.ok) {
        return toolFail(QA_ERROR.BUDGET_EXCEEDED, "本次问数的工具调用预算已用尽，请汇总已完成结论或拆解问题。", {
          exceeded: cost.exceeded,
        })
      }

      const query = args.keywords.join(" ").trim()
      const limit = args.limit ?? 20
      const warnings: string[] = []
      const candidates: Candidate[] = []
      const relaxedTypes: string[] = []
      let retrievalCalls = 0

      for (const entityType of SEARCH_TYPES) {
        const spend = spendRunBudget(root, args.runId, { retrieval: 1 }, `retrieval:${entityType}`)
        if (!spend.ok) {
          warnings.push("检索预算已用尽（上限 3 次），后续类型未召回。")
          break
        }
        retrievalCalls += 1
        const result = await searchResources({
          publishVersion: state.publishVersion,
          query,
          entityType,
          limit,
        })
        if (result.status !== "ok") {
          if (isVersionGone(result.code)) {
            return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
          }
          warnings.push(`${entityType} 检索失败：${result.message}`)
          continue
        }
        if (result.data.relaxed) relaxedTypes.push(entityType)
        for (const hit of result.data.hits ?? []) {
          candidates.push({
            assetId: hit.assetId,
            entityType: hit.entityType,
            name: hit.name ?? null,
            score: hit.score,
            kind: kindOf(hit.entityType),
          })
        }
      }

      const sorted = [...candidates].sort((a, b) => b.score - a.score)
      const grouped: Record<string, Candidate[]> = {}
      for (const candidate of sorted) {
        const list = grouped[candidate.kind] ?? []
        list.push(candidate)
        grouped[candidate.kind] = list
      }

      const ambiguous = Object.entries(grouped)
        .filter(([, list]) => list.length >= 2 && list[0].score - list[1].score < AMBIGUITY_GAP)
        .map(([kind, list]) => ({
          kind,
          candidates: list.slice(0, 3).map((item) => ({ assetId: item.assetId, name: item.name, score: item.score })),
        }))

      if (sorted.length === 0) {
        let availableMetrics: Array<{ assetId: string; metricCode: string; name: string }> = []
        const context = await semanticContext({
          publishVersion: state.publishVersion,
          include: ["metric"],
          limit: 20,
        })
        if (context.status === "ok") {
          availableMetrics = context.data.metrics.map((metric) => ({
            assetId: metric.assetId,
            metricCode: metric.metricCode,
            name: metric.name,
          }))
        } else if (isVersionGone(context.code)) {
          return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
        }
        return toolFail(
          QA_ERROR.NO_CANDIDATE,
          "发布版内找不到与问题相关的指标/实体/表。请换一种业务说法，或从可分析清单里选择主题。",
          { query, availableMetrics, relaxed: relaxedTypes.length > 0 },
        )
      }

      let evidencePath: string | null = null
      try {
        let counterValue = 0
        patchRun(root, args.runId, (current) => {
          counterValue = (current.counters.retrieve ?? 0) + 1
          return { ...current, counters: { ...current.counters, retrieve: counterValue } }
        })
        evidencePath = recordEvidence(
          root,
          args.runId,
          `retrieve-${counterValue}.json`,
          {
            at: new Date().toISOString(),
            query,
            publishVersion: state.publishVersion,
            retrievalCalls,
            relaxed: relaxedTypes,
            candidates: sorted,
            ambiguous,
            warnings,
          },
          "qa-retrieve",
        )
      } catch (error) {
        warnings.push(`检索证据落盘失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (relaxedTypes.length > 0) {
        warnings.push(`检索在 ${relaxedTypes.join("、")} 上由 AND 降级为 OR（relaxed=true），答案必须声明。`)
      }

      return toolOk(
        {
          runId: args.runId,
          publishVersion: state.publishVersion,
          query,
          candidates: sorted.slice(0, 30),
          groups: grouped,
          ambiguous,
          relaxed: relaxedTypes.length > 0,
          relaxedTypes,
          retrievalCalls,
          evidencePath,
          warnings,
          next:
            sorted.length > 0
              ? "qa-resolve（用候选里的 metric assetId 锁定指标口径）"
              : "qa-scope / 换关键词重新检索",
        },
        { maxBytes: 24 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-retrieve", def)
