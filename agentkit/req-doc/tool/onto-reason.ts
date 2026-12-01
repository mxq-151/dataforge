/**
 * R：调用后端推理引擎（只读）。
 *
 * 定位：给写手/审查员提供「关系路径、影响面、指标血缘、约束闭合」四类推理结论。
 * 推理本身由后端存储自带的引擎完成（TDB2→Jena RDFS/OWL，GraphDB→其 ruleset），
 * 本工具只负责按 run 固定发布版调用、分级、落证据，不实现任何闭包/推导。
 *
 * 结果纪律：推理只是候选，不得改写骨架事实表；高置信进「推理补充（待确认）」，
 * 中置信进第 9 章，低置信只留证据文件。返回体不含发布版号。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { writeJsonAtomic } from "../../shared/lib/io"
import { insertArtifact } from "../../shared/lib/runstore"
import { evidenceDir, readRun } from "../lib/run"
import {
  gradeInference,
  inferForRun,
  summarizeReasoning,
  type InferenceGrade,
} from "../lib/reasoning"
import { PINNED_VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE, isVersionGone, sanitizeVersionText } from "../lib/version"

const MAX_RETURNED = 20

const def = tool({
  description:
    "R：调用后端本体推理引擎（只读）核对关系路径/影响面/指标血缘/约束闭合。必须带 runId，按该 run 固定的发布版执行；"
    + "结果只是候选：高置信可写入「推理补充（待确认）」并标注规则与依据，中置信进第 9 章，低置信只留证据文件；"
    + "禁止用推理改写骨架表格或冒充既有事实。不返回发布版号。",
  args: {
    runId: z.string().min(1).describe("onto-retrieve 返回的 runId（版本、证据目录都从这里取）"),
    intent: z
      .enum(["relation-path", "impact-analysis", "metric-lineage", "constraint-closure"])
      .describe("relation-path=关系路径；impact-analysis=影响面；metric-lineage=指标血缘；constraint-closure=闭合/range 校验"),
    seedAssetIds: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe("种子资产 id（与 onto-context 里的 id 一致）；缺省取 run 在 S0 钉定的范围"),
    relations: z
      .array(z.string().min(1))
      .max(20)
      .optional()
      .describe("关系白名单（本地名，如 fromField/usesCleaning）；缺省按 intent 使用后端默认集合"),
    depth: z.number().int().min(1).max(2).optional().describe("跳数（默认 1，最大 2）"),
    limit: z.number().int().positive().max(200).optional().describe("返回条数上限（默认 50）"),
    minConfidence: z.number().min(0).max(1).optional().describe("最低置信度（默认 0.6）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const publishVersion = state.model.publishVersion
      if (typeof publishVersion !== "number") {
        return toolFail(PINNED_VERSION_EXPIRED, "该 run 没有记录固定的发布版，无法保证推理与文档使用同一批数据资源。请新建一次运行。")
      }

      const filters = (state.model.filters ?? {}) as { assetIds?: string[] }
      const seeds = (args.seedAssetIds?.length ? args.seedAssetIds : filters.assetIds ?? [])
        .map((id) => id.trim())
        .filter(Boolean)
      if (seeds.length === 0 && args.intent !== "constraint-closure") {
        return toolFail(
          "E_REASONING_NO_SEEDS",
          "没有可用的种子资产：请传 seedAssetIds（如某张表/某个指标的 assetId），或确认本次 run 的装载范围。",
          { expected: ["seedAssetIds"] },
        )
      }

      const call = await inferForRun({
        publishVersion,
        intent: args.intent,
        seeds,
        relations: args.relations,
        depth: args.depth ?? 1,
        limit: args.limit ?? 50,
        minConfidence: args.minConfidence ?? 0.6,
      })
      if (!call.ok) {
        if (call.code === "E_PUBLISH_VERSION_NOT_FOUND" || isVersionGone(call.code)) {
          return toolFail(PINNED_VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
        }
        if (call.code === "E_REASONING_UNSUPPORTED") {
          return toolFail(
            "E_REASONING_UNSUPPORTED",
            "后端未配置推理引擎（或当前存储未提供推理能力）：本次不产出推理结论，按清单事实继续写作。",
            { retryable: false },
          )
        }
        if (call.code === "E_PUBLISH_PROJECTING" || call.code === "E_PUBLISH_VERSION_GRAPH_EVICTED") {
          return toolFail(
            "E_REASONING_UNAVAILABLE",
            "本次运行固定发布版的图投影暂不可读（构建中或已被保留策略淘汰），推理不可用；文档数据仍按资产清单读取。",
            { retryable: true },
          )
        }
        if (call.code === "E_REASONING_UNAVAILABLE") {
          return toolFail(
            "E_REASONING_UNAVAILABLE",
            `推理接口暂不可用：${sanitizeVersionText(call.message)}；本次不产出推理结论，按清单事实继续写作。`,
            { retryable: call.retryable },
          )
        }
        if (call.code === "E_REASONING_TOO_LARGE") {
          return toolFail(
            "E_REASONING_TOO_LARGE",
            "推理图规模超出后端上限，本次不产出推理结论；可缩小种子范围或改用更具体的资产。",
            { retryable: false },
          )
        }
        return toolFail(call.code, sanitizeVersionText(call.message), { retryable: call.retryable })
      }

      const result = call.result
      const summary = summarizeReasoning(result)
      const evidencePath = path.join(evidenceDir(root, state.runId), `reasoning-${args.intent}.json`)
      const evidencePayload = {
        at: new Date().toISOString(),
        intent: args.intent,
        seeds,
        relations: args.relations ?? [],
        depth: args.depth ?? 1,
        limit: args.limit ?? 50,
        minConfidence: args.minConfidence ?? 0.6,
        result: {
          inferences: result.inferences,
          truncated: result.truncated,
          unsupported: result.unsupported,
          unknownSeeds: result.unknownSeeds,
          scannedTriples: result.scannedTriples,
        },
      }
      writeJsonAtomic(evidencePath, evidencePayload)
      try {
        insertArtifact(root, {
          runId: state.runId,
          producer: "onto-reason",
          kind: "reasoning-evidence",
          name: `reasoning-${args.intent}.json`,
          content: JSON.stringify(evidencePayload, null, 2),
        })
      } catch (error) {
        console.warn(`[req-doc] reasoning 产物入库失败：${error instanceof Error ? error.message : String(error)}`)
      }

      const gradeOrder: Record<InferenceGrade, number> = { high: 0, medium: 1, low: 2 }
      const sorted = [...result.inferences].sort(
        (a, b) =>
          gradeOrder[gradeInference(a)] - gradeOrder[gradeInference(b)] ||
          b.confidence - a.confidence ||
          a.subject.localeCompare(b.subject),
      )
      const gaps: string[] = []
      if (result.truncated) gaps.push(`推理结果已截断（上限 ${args.limit ?? 50}），只保留高置信前若干条`)
      if (result.unsupported.length > 0) gaps.push(`后端不支持的关系/意图：${result.unsupported.join("、")}`)
      if (result.unknownSeeds.length > 0) gaps.push(`发布版内未找到的种子：${result.unknownSeeds.join("、")}`)
      if (summary.grades.low > 0) gaps.push(`低置信 ${summary.grades.low} 条只落证据文件，不进文档`)

      return toolOk({
        runId: state.runId,
        intent: args.intent,
        cached: call.cached,
        counts: summary,
        truncated: result.truncated,
        unsupported: result.unsupported,
        unknownSeeds: result.unknownSeeds,
        evidencePath,
        inferences: sorted.slice(0, MAX_RETURNED).map((item) => ({
          subject: item.subject,
          predicate: item.predicate,
          object: item.object,
          subjectType: item.subjectType ?? null,
          objectType: item.objectType ?? null,
          confidence: item.confidence,
          origin: item.origin,
          rule: item.rule,
          basis: item.basis,
          explanation: item.explanation,
          grade: gradeInference(item),
        })),
        gaps,
        note:
          "推理结论只是候选：high 可写入「推理补充（待确认）」并标注 rule/basis；medium 进第 9 章；low 不引用。"
          + "禁止改写骨架事实表，冲突时以 payload/relations 为准。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "onto-reason", def)
