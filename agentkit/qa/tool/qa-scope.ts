/**
 * S0 钉版预检（qa-scope）。
 *
 * 一次 run 只解析一次 publishVersion：显式指定就只读该版本，缺省读当前成功发布版；
 * 校验 status=SUCCESS、projectionState=DONE、graphRetained=true，并读取推理能力、
 * 业务 Schema 头与 SHACL 基数摘要。版本不可用时按文档错误码终止，绝不静默换版。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import {
  getBusinessSchemaCardinality,
  getBusinessSchemaRelease,
  getPublishCurrent,
  getPublishVersion,
  getReasoningCapabilities,
} from "../../shared/lib/ontology"
import { budgetSummary } from "../lib/budget"
import { QA_ERROR, PROJECTING_MESSAGE, VERSION_EXPIRED_MESSAGE, isVersionGone } from "../lib/errors"
import { addWarnings, createRun, patchRun } from "../lib/run"

const READY_PROJECTIONS = new Set(["DONE", "READY"])

const def = tool({
  description:
    "S0 钉版预检：为本次问数创建 run，并固定一个发布版（publishVersion）。不传 publishVersion 时读取当前成功发布版；"
    + "显式传入时只读该版本，绝不改读当前版。会校验发布状态、图投影与版本保留，读取推理能力、业务 Schema 头与基数校验摘要。"
    + "返回 runId、publishVersion、schemaVersion、capabilities、warnings 与预算余量；后续工具一律只传 runId。",
  args: {
    question: z.string().min(1).describe("用户问题原文"),
    publishVersion: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("可选：显式钉定发布版；缺省按当前成功发布版解析"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const warnings: string[] = []

      let version
      if (args.publishVersion !== undefined) {
        const result = await getPublishVersion(args.publishVersion)
        if (result.status !== "ok") {
          if (result.status === "not_found" || isVersionGone(result.code)) {
            return toolFail(QA_ERROR.VERSION_EXPIRED, `${VERSION_EXPIRED_MESSAGE}（请求版本 ${args.publishVersion}）`, {
              requestedPublishVersion: args.publishVersion,
            })
          }
          return toolFail(QA_ERROR.UPSTREAM, `读取发布版失败：${result.message}`, { retryable: result.retryable })
        }
        version = result.data
      } else {
        const result = await getPublishCurrent()
        if (result.status !== "ok") {
          if (result.status === "not_found") {
            return toolFail(QA_ERROR.NO_PUBLISH, "当前没有可用的成功发布版，请先在平台完成一次发布。")
          }
          return toolFail(QA_ERROR.UPSTREAM, `读取当前发布版失败：${result.message}`, { retryable: result.retryable })
        }
        version = result.data
      }

      if (version.status && version.status !== "SUCCESS") {
        return toolFail(QA_ERROR.NO_PUBLISH, `发布版 ${version.publishVersion} 状态为 ${version.status}，不能用于问数。`, {
          publishVersion: version.publishVersion,
          status: version.status,
        })
      }
      if (version.graphRetained === false) {
        return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE, {
          publishVersion: version.publishVersion,
        })
      }
      const projection = (version.projectionState ?? "").toUpperCase()
      if (!READY_PROJECTIONS.has(projection)) {
        return toolFail(QA_ERROR.PROJECTING, PROJECTING_MESSAGE, {
          publishVersion: version.publishVersion,
          projectionState: version.projectionState ?? null,
        })
      }

      // 推理能力：不可用时降级（不阻断），但必须在答案声明。
      const capsResult = await getReasoningCapabilities()
      const capabilities = capsResult.status === "ok"
        ? {
            engine: capsResult.data.engine,
            intents: capsResult.data.intents,
            maxDepth: capsResult.data.maxDepth,
            maxLimit: capsResult.data.maxLimit,
            available: true,
          }
        : { intents: [] as string[], available: false }
      if (capsResult.status !== "ok") {
        warnings.push(`推理能力不可用：${capsResult.message}；本次只按清单事实回答，并在答案声明降级。`)
      }

      // 业务 Schema 头：列表/详情读取失败不阻断，但钉定版资产缺失视为版本过期。
      let schemaVersion: string | null = null
      const schemaResult = await getBusinessSchemaRelease(version.publishVersion)
      if (schemaResult.status === "ok") {
        schemaVersion = schemaResult.data.schemaVersion
        if (schemaResult.data.status !== "READY") {
          warnings.push(
            `业务 Schema ${schemaResult.data.schemaVersion} 状态为 ${schemaResult.data.status}：指标口径可读，实体/关系上下文可能不完整。`,
          )
        }
      } else if (schemaResult.status === "not_found" || isVersionGone(schemaResult.code)) {
        return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE, {
          publishVersion: version.publishVersion,
        })
      } else {
        warnings.push(`业务 Schema 头读取失败：${schemaResult.message}；本次不阻断。`)
      }

      let cardinality: { entityCount: number; relationCount: number; violationCount: number } | null = null
      if (schemaVersion) {
        const cardResult = await getBusinessSchemaCardinality(version.publishVersion)
        if (cardResult.status === "ok") {
          cardinality = {
            entityCount: cardResult.data.entityCount,
            relationCount: cardResult.data.relationCount,
            violationCount: cardResult.data.violationCount,
          }
          if (cardResult.data.violationCount > 0) {
            warnings.push(
              `SHACL 基数校验有 ${cardResult.data.violationCount} 条违规（不阻断问数，仅提示实体/关系建模可能不完整）。`,
            )
          }
        } else if (isVersionGone(cardResult.code)) {
          return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE, {
            publishVersion: version.publishVersion,
          })
        } else {
          warnings.push(`基数校验不可用：${cardResult.message}；本次不阻断。`)
        }
      }

      const run = createRun(root, {
        question: args.question,
        publishVersion: version.publishVersion,
        schemaVersion,
        capabilities,
        cardinality,
      })
      if (warnings.length > 0) {
        patchRun(root, run.runId, (state) => ({ ...addWarnings(state, warnings), stage: "S0" }))
      }

      return toolOk(
        {
          runId: run.runId,
          publishVersion: version.publishVersion,
          schemaVersion,
          capabilities,
          cardinality,
          warnings,
          budget: budgetSummary(run.budget),
          next: "qa-retrieve（用问题里的业务词召回候选指标/实体/表）",
          note:
            "本 run 已固定发布版：后续工具只传 runId，不再传版本号。版本不可用即终止，不静默切换。",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-scope", def)
