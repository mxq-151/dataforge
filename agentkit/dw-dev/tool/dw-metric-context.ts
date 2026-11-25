/**
 * 开发前置的口径上下文：metric entityId 或 (db, code) → 口径 + 引用清洗版本 + materializes 交付物。
 *
 * 依据 agent 对接计划 §3.2（dw-dev 行）：生成 DDL/任务前拿到清洗版本 specDigest，
 * 替代「从需求文档二次推断」；口径版本变更时提示重新确认。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { answerContext, loadInstances, type MetricAnswerContextVO } from "../../shared/lib/ontology"
import { getRun } from "../lib/state"

const METRIC_FIELDS = [
  "code",
  "name",
  "caliber",
  "unit",
  "refresh",
  "sourceTable",
  "additivity",
  "fields",
  "timeBinding",
  "caliberVersion",
  "caliberEffectiveFrom",
] as const

function pick(payload: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (payload[key] !== undefined && payload[key] !== null) out[key] = payload[key]
  }
  return out
}

function strOf(payload: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return null
}

const def = tool({
  description:
    "G2 前置：按 metric entityId（或 db+code）取指标口径与引用清洗版本（specDigest；v1.5 另含 phaseMode/targetEngines），并列出 materializes 该指标的交付对象。生成 DDL/ETL 前必须调用；answerability/gaps 原样转述，禁止用需求文档二次推断口径。",
  args: {
    runId: z.string().optional().describe("dw-dataset 返回的 runId（用它的 projectKey）"),
    projectKey: z.string().optional().describe("项目 key；给了 runId 时可省略"),
    entityId: z.string().optional().describe("指标实体 ID（metric:{db}/{code}）"),
    db: z.string().optional().describe("库名；与 code 一起用于拼 entityId"),
    code: z.string().optional().describe("指标编码；与 db 一起用于拼 entityId"),
  },
  async execute(args, context) {
    try {
      const projectKey = args.projectKey ?? (args.runId ? getRun(context.directory, args.runId)?.projectKey : undefined)
      if (!projectKey) return toolFail("E_INVALID_REQUEST", "缺少 projectKey（或 runId）")
      const entityId = args.entityId ?? (args.db && args.code ? `metric:${args.db}/${args.code}` : undefined)
      if (!entityId) return toolFail("E_INVALID_REQUEST", "需要 entityId，或同时给 db + code", { expected: ["entityId", "或 db+code"] })

      const result = await answerContext("metric", { projectKey, entityId })
      if (result.status === "not_found") {
        return toolOk({
          projectKey,
          entityId,
          available: false,
          treatAs: "gap",
          code: result.code,
          message: result.message,
          note: "本体 confirmed 图中没有该指标：作为缺口转述给用户并停止生成，不要按需求文档猜口径。",
        })
      }
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, { retryable: result.retryable })
      }
      const vo = result.data as MetricAnswerContextVO
      const payload = (vo.payload ?? {}) as Record<string, unknown>
      const caliberVersion = typeof payload.caliberVersion === "string" ? payload.caliberVersion : null

      // 交付对象（materializes → 该指标）：一次分页 load，失败只降级不阻断。
      const deliveries: Array<{ entityId: string; code: string | null; name: string | null }> = []
      let deliveriesTruncated = false
      let deliveriesNote: string | null = null
      const loaded = await loadInstances({ projectKey, entityTypes: ["DeliveryObject"], limit: 200 })
      if (loaded.status === "ok") {
        deliveriesTruncated = loaded.data.truncated
        const wanted = new Set(
          loaded.data.relations
            .filter((edge) => edge.relation === "materializes" && edge.to === vo.entityId)
            .map((edge) => edge.from),
        )
        for (const entity of loaded.data.entities) {
          if (!wanted.has(entity.entityId)) continue
          const item = (entity.payload ?? {}) as Record<string, unknown>
          deliveries.push({
            entityId: entity.entityId,
            code: strOf(item, ["code", "name", "table"]),
            name: strOf(item, ["name"]),
          })
        }
        if (deliveriesTruncated) deliveriesNote = "交付对象超过一页（limit=200），列表可能不完整；需要全量请缩小范围分页拉取。"
      } else {
        deliveriesNote = `交付对象查询失败（${loaded.code}）：${loaded.message}；生成物需标注「交付物清单未验证」。`
      }

      const unanswerable = vo.answerability.filter((item) => !item.answerable).map((item) => item.analysis)
      return toolOk(
        {
          projectKey,
          entityId: vo.entityId,
          entityType: vo.entityType,
          available: true,
          metric: pick(payload, METRIC_FIELDS),
          cleaningVersions: vo.cleaningVersions.map((version) => ({
            entityId: version.entityId,
            ...pick((version.payload ?? {}) as Record<string, unknown>, [
              "code",
              "sourceTable",
              "specDigest",
              "effectiveFrom",
              "effectiveTo",
              "version",
              // v1.5：相位编排与引擎绑定（targetEngines 是 bindsEngine 的 payload 镜像，冲突以关系为准）
              "phaseMode",
              "targetEngines",
            ]),
          })),
          deliveries,
          deliveriesNote,
          sourceTableEntityId: vo.sourceTableEntityId ?? null,
          answerability: vo.answerability,
          gaps: vo.gaps,
          caliberNote: caliberVersion
            ? `口径版本 ${caliberVersion}（生效 ${String(payload.caliberEffectiveFrom ?? "未知")}）：若与需求文档/契约不一致，先向用户确认再生成。`
            : "指标无 caliberVersion：口径可能未冻结，生成前先向用户确认。",
          next: unanswerable.length > 0
            ? "以下分析类型不可答，生成物不得承诺对应能力：" + unanswerable.join("/")
            : "生成 DDL/ETL 时引用清洗版本 specDigest，不要从需求文档二次推断口径。",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-metric-context", def)
