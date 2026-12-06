/**
 * docs-ontology-infer：在已发布本体上做只读推理，供需求/设计阶段核对
 * 关系路径、影响面、指标血缘与约束闭包。结论只作候选，不直接回写本体。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { inferOntology } from "../../../shared/lib/ontology"
import { publishVersionOf } from "../../../shared/lib/context"

const INTENTS = [
  "relation-path",
  "impact-analysis",
  "metric-lineage",
  "constraint-closure",
  "class-hierarchy",
  "value-resolution",
] as const

export const ontologyInferTool: ToolDefinition<
  {
    intent: (typeof INTENTS)[number]
    seeds: string[]
    relations?: string[]
    depth?: number
    limit?: number
    minConfidence?: number
  },
  Record<string, unknown>
> = {
  name: "docs-ontology-infer",
  description:
    "在已发布本体上做只读推理：关系路径、影响面、指标血缘、约束闭包、类层级、取值解析。seeds 必须使用发布版 assetId：metric-lineage 用 metric:/table:/字段 id，relation-path/impact-analysis 可用 bentity: 实体 id；结论是候选依据，不能直接回写本体。",
  inputSchema: z.object({
    intent: z.enum(INTENTS),
    seeds: z.array(z.string().min(1)).min(1).max(20).describe("推理种子 assetId，来自 docs-discover-context"),
    relations: z.array(z.string()).optional().describe("限定关系类型"),
    depth: z.number().int().min(1).max(4).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    minConfidence: z.number().min(0).max(1).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args, ctx) {
    let publishVersion: number
    try {
      publishVersion = publishVersionOf(ctx)
    } catch (error) {
      return {
        ok: false,
        code: "E_NO_PUBLISH_VERSION",
        message: error instanceof Error ? error.message : String(error),
        intent: args.intent,
        seeds: args.seeds,
        inferences: [],
      }
    }
    const result = await inferOntology({
      publishVersion,
      intent: args.intent,
      seeds: args.seeds,
      ...(args.relations?.length ? { relations: args.relations } : {}),
      ...(args.depth !== undefined ? { depth: args.depth } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      ...(args.minConfidence !== undefined ? { minConfidence: args.minConfidence } : {}),
    })
    if (result.status !== "ok") {
      return {
        ok: false,
        code: result.code,
        message: result.message,
        intent: args.intent,
        seeds: args.seeds,
        inferences: [],
      }
    }
    return {
      ok: true,
      intent: args.intent,
      seeds: args.seeds,
      inferences: result.data.inferences.slice(0, 30),
      truncated: result.data.truncated,
      unsupported: result.data.unsupported,
      unknownSeeds: result.data.unknownSeeds,
      scannedTriples: result.data.scannedTriples,
    }
  },
}
