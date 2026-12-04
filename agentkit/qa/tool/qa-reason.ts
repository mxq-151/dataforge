/**
 * S3 语义补全（qa-reason）。
 *
 * 一次批量调用后端推理（integration：class-hierarchy / value-resolution /
 * relation-path / constraint-closure），预算 ≤2 次。推理只作候选与约束来源：
 * 每条进答案的结论必须带非空 basis；basis 缺失只留证据、不进答案。
 * 推理不可用时按清单事实降级，并在 run.warnings 声明。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { inferOntology, type ReasoningIntent, type ReasoningResultVO } from "../../shared/lib/ontology"
import { QA_ERROR, VERSION_EXPIRED_MESSAGE, isVersionGone } from "../lib/errors"
import { addWarnings, patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"
import type { SemanticFact } from "../lib/types"

const INTENTS = ["class-hierarchy", "value-resolution", "relation-path", "constraint-closure"] as const
const MAX_FACTS = 40
const MAX_EVIDENCE_ROWS = 50

function seedsFor(intent: ReasoningIntent, args: { entityCodes?: string[]; values?: string[] }): string[] {
  if (intent === "value-resolution") return args.values ?? []
  if (intent === "class-hierarchy") return args.entityCodes ?? []
  if (intent === "relation-path") return args.entityCodes ?? []
  return args.entityCodes ?? []
}

const def = tool({
  description:
    "S3 语义补全：按 run 固定版本调用后端推理（class-hierarchy=实体→承载表、value-resolution=维度字面值→枚举、"
    + "relation-path=关系路径、constraint-closure=域/枚举闭合），预算最多 2 次。每条结论带 rule/basis/confidence；"
    + "basis 为空只留证据不进答案。推理不可用或未配置 intent 时降级为清单事实，并在答案声明。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    entityCodes: z.array(z.string().min(1)).max(50).optional().describe("实体 code（class-hierarchy/relation-path 种子）"),
    values: z.array(z.string().min(1)).max(50).optional().describe("待解析的维度字面值（value-resolution 种子）"),
    relations: z.array(z.string().min(1)).max(20).optional().describe("关系白名单（本地名）；缺省按 intent 用后端默认集合"),
    intents: z
      .array(z.enum(INTENTS))
      .max(2)
      .optional()
      .describe("显式指定推理意图（最多 2 个）；缺省按 values→value-resolution、entityCodes→class-hierarchy 自动选择"),
    depth: z.number().int().min(1).max(2).optional().describe("跳数，默认 1"),
    limit: z.number().int().min(1).max(200).optional().describe("返回条数上限，默认 50"),
    minConfidence: z.number().min(0).max(1).optional().describe("最低置信度，默认 0"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)

      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-reason")
      if (!cost.ok) {
        return toolFail(QA_ERROR.BUDGET_EXCEEDED, "本次问数的工具调用预算已用尽，请汇总已完成结论或拆解问题。", {
          exceeded: cost.exceeded,
        })
      }

      const auto: ReasoningIntent[] = []
      if (args.values?.length) auto.push("value-resolution")
      if (args.entityCodes?.length) auto.push("class-hierarchy")
      if (args.relations?.length) auto.push("relation-path")
      const desired = (args.intents?.length ? [...args.intents] : auto) as ReasoningIntent[]
      if (desired.length === 0) {
        return toolFail(QA_ERROR.INVALID_REQUEST, "没有可执行的推理意图：请提供 values/entityCodes/relations/intents。", {
          expected: ["entityCodes", "values", "relations", "intents"],
        })
      }

      const warnings: string[] = []
      const facts: SemanticFact[] = []
      const insufficientBasis: Array<{ subject: string; predicate: string; object: string; rule: string }> = []
      const evidencePaths: string[] = []
      const perIntent: Array<{ intent: string; inferences: number; truncated: boolean; unknownSeeds: string[]; unsupported: string[] }> = []
      let degraded = false
      let executed = 0

      for (const intent of desired) {
        if (executed >= 2) {
          warnings.push("推理预算上限为 2 次，后续 intent 未执行。")
          break
        }
        const spend = spendRunBudget(root, args.runId, { reasoning: 1 }, `reasoning:${intent}`)
        if (!spend.ok) {
          warnings.push("推理预算已用尽（上限 2 次），后续 intent 未执行。")
          break
        }
        const seeds = seedsFor(intent, args)
        const relations = args.relations ?? []
        if (seeds.length > 50 || relations.length > 20) {
          return toolFail(
            QA_ERROR.REASONING_TOO_LARGE,
            "推理种子或关系白名单超过后端上限（seeds≤50、relations≤20），请缩小范围后重试。",
            { seeds: seeds.length, relations: relations.length },
          )
        }
        executed += 1

        const result = await inferOntology({
          publishVersion: state.publishVersion,
          intent,
          seeds,
          relations: relations.length > 0 ? relations : undefined,
          depth: args.depth ?? 1,
          limit: args.limit ?? 50,
          minConfidence: args.minConfidence ?? 0,
        })

        if (result.status !== "ok") {
          if (isVersionGone(result.code)) {
            return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
          }
          if (result.code === "E_REASONING_TOO_MANY_SEEDS" || result.code === "E_REASONING_TOO_MANY_RELATIONS") {
            return toolFail(QA_ERROR.REASONING_TOO_LARGE, `推理请求超过后端上限：${result.message}`)
          }
          if (result.status === "not_implemented" || result.code === "E_REASONING_UNSUPPORTED") {
            degraded = true
            warnings.push(`推理引擎未配置或不支持 ${intent}：本次按清单事实继续，答案需声明语义校验不可用。`)
            continue
          }
          degraded = true
          warnings.push(`${intent} 推理不可用：${result.message}；本次按清单事实继续，答案需声明降级。`)
          continue
        }

        const data: ReasoningResultVO = result.data
        for (const inference of data.inferences ?? []) {
          if (!inference.basis || inference.basis.length === 0) {
            insufficientBasis.push({
              subject: inference.subject,
              predicate: inference.predicate,
              object: inference.object,
              rule: inference.rule,
            })
            continue
          }
          facts.push({
            subject: inference.subject,
            predicate: inference.predicate,
            object: inference.object,
            subjectType: inference.subjectType ?? null,
            objectType: inference.objectType ?? null,
            confidence: inference.confidence,
            origin: inference.origin,
            rule: inference.rule,
            basis: inference.basis,
            explanation: inference.explanation,
          })
        }
        if (data.truncated) warnings.push(`${intent} 推理结果被截断（上限 ${args.limit ?? 50}）。`)
        if (data.unsupported?.length) warnings.push(`${intent} 后端不支持的关系/意图：${data.unsupported.join("、")}`)
        if (data.unknownSeeds?.length) warnings.push(`${intent} 未在发布版中找到的种子：${data.unknownSeeds.join("、")}`)
        perIntent.push({
          intent,
          inferences: data.inferences?.length ?? 0,
          truncated: data.truncated,
          unknownSeeds: data.unknownSeeds ?? [],
          unsupported: data.unsupported ?? [],
        })

        try {
          const path = recordEvidence(
            root,
            args.runId,
            `reasoning-${intent}.json`,
            {
              at: new Date().toISOString(),
              intent,
              seeds,
              relations,
              depth: args.depth ?? 1,
              limit: args.limit ?? 50,
              minConfidence: args.minConfidence ?? 0,
              publishVersion: state.publishVersion,
              scannedTriples: data.scannedTriples,
              truncated: data.truncated,
              unsupported: data.unsupported,
              unknownSeeds: data.unknownSeeds,
              inferences: (data.inferences ?? []).slice(0, MAX_EVIDENCE_ROWS),
            },
            "qa-reason",
          )
          evidencePaths.push(path)
        } catch (error) {
          warnings.push(`推理证据落盘失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      if (insufficientBasis.length > 0) {
        warnings.push(`有 ${insufficientBasis.length} 条推理缺 basis，只留证据、不进入答案。`)
      }

      const merged = new Map<string, SemanticFact>()
      for (const fact of [...state.facts, ...facts]) {
        merged.set(`${fact.subject}|${fact.predicate}|${fact.object}|${fact.rule}`, fact)
      }
      patchRun(root, args.runId, (current) =>
        addWarnings({ ...current, stage: "S3", facts: [...merged.values()] }, warnings),
      )

      if (degraded) {
        warnings.push("本次推理有降级：答案需声明语义校验不完整；已成功的清单事实仍一并返回。")
      }

      return toolOk(
        {
          runId: args.runId,
          degraded,
          facts: facts
            .sort((left, right) => right.confidence - left.confidence || left.subject.localeCompare(right.subject))
            .slice(0, MAX_FACTS),
          counts: { facts: facts.length, insufficientBasis: insufficientBasis.length },
          insufficientBasis,
          perIntent,
          evidencePaths,
          warnings,
          next: degraded
            ? "qa-plan（按清单事实生成查询计划；答案中声明语义校验不可用）"
            : "qa-plan（指标契约 + 语义结论 + query/targets → QueryPlan）",
          note: "推理只是候选与约束来源：不得改写指标契约；冲突时以 payload/relations 为准。",
        },
        { maxBytes: 32 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-reason", def)
