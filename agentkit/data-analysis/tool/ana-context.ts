/** 读方上下文：一次拿到指标的口径/维度/清洗/任务与「能不能答」判定；缺口必须转述。 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { answerContext, type MetricAnswerContextVO } from "../../shared/lib/ontology"
import { getRun } from "../lib/state"

const METRIC_FIELDS = [
  "code",
  "name",
  "caliber",
  "unit",
  "refresh",
  "sourceTable",
  "additivity",
  "direction",
  "baseline",
  "timeBinding",
  "caliberVersion",
  "caliberEffectiveFrom",
] as const

function metricDigest(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of METRIC_FIELDS) {
    if (payload[key] !== undefined && payload[key] !== null) out[key] = payload[key]
  }
  return out
}

const GAP_NOTE =
  "本体 confirmed 图中没有该实体（或未 confirmed）：按对接契约 §2.4 视为缺口而非错误。把这条信息原样转述给用户，禁止用本地推断补口径。"

const def = tool({
  description:
    "S1.5：取单个指标的读方上下文（口径、时间语义、维度层级/值映射、清洗版本、读写任务、每类分析的可回答性 answerability 与缺口 gaps）。趋势/同比/归因/下钻/值过滤/异常类问题在给结论前必须调用；answerable=false 时拒绝给结论并转述 reason。",
  args: {
    runId: z.string().optional().describe("ana-dataset 返回的 runId（用它的 projectKey）"),
    projectKey: z.string().optional().describe("项目 key；给了 runId 时可省略"),
    entityId: z.string().min(1).describe("指标实体 ID（如 metric:{db}/{code}，ana-metric 结果里有）"),
  },
  async execute(args, context) {
    try {
      const projectKey = args.projectKey ?? (args.runId ? getRun(context.directory, args.runId)?.projectKey : undefined)
      if (!projectKey) return toolFail("E_INVALID_REQUEST", "缺少 projectKey（或 runId）")
      const result = await answerContext("metric", { projectKey, entityId: args.entityId })
      if (result.status === "not_found") {
        return toolOk({
          projectKey,
          entityId: args.entityId,
          available: false,
          treatAs: "gap",
          code: result.code,
          message: result.message,
          note: GAP_NOTE,
        })
      }
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, { retryable: result.retryable })
      }
      const vo = result.data as MetricAnswerContextVO
      const payload = (vo.payload ?? {}) as Record<string, unknown>
      const unanswerable = vo.answerability.filter((item) => !item.answerable).map((item) => item.analysis)
      return toolOk(
        {
          projectKey,
          entityId: vo.entityId,
          entityType: vo.entityType,
          available: true,
          metric: metricDigest(payload),
          dimensions: vo.dimensions,
          cleaningVersions: vo.cleaningVersions,
          tasks: vo.tasks.map((task) => task.entityId),
          sourceTableEntityId: vo.sourceTableEntityId ?? null,
          answerability: vo.answerability,
          unanswerable,
          gaps: vo.gaps,
          next:
            unanswerable.length > 0
              ? "以下分析类型不可答，必须告知用户缺什么（answerability[].reason），不得给结论：" + unanswerable.join("/")
              : "全部分析类型可答；gaps 仍需原样转述",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-context", def)
