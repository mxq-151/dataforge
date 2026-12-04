/**
 * S2：需求条目与本体资产对齐 / 语义校验。
 *
 * 数据来源（全部只读、按 run 固定发布版）：
 * - N1 semantic/context：指标口径、实体、join、枚举；
 * - R6 business-schema：关系与 join 状态；
 * - R11 reasoning/infer：constraint-closure / relation-path / value-resolution / metric-lineage；
 * - R12 graph/query：按 assetId 核对引用是否存在于图投影。
 *
 * 任一路不可用时显式降级（返回 warnings），不伪造「已校验」。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { nowIso } from "../../shared/lib/io"
import { insertArtifact } from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import {
  getBusinessSchemaRelease,
  queryGraph,
  semanticContext,
  type ReasoningInferenceVO,
  type SemanticContextVO,
} from "../../shared/lib/ontology"
import { loadFromRun } from "../lib/access"
import { alignSection, specContextFromModel, type ExternalFinding, type AlignSection } from "../lib/align"
import { readRun } from "../lib/run"
import { inferForRun, seedsFromModel } from "../lib/reasoning"
import { readSpec } from "../lib/spec-io"
import { emptySpec, type ReqSpec } from "../lib/spec"

const SECTION = z.enum(["metric", "cleaning", "quality", "freshness", "delivery", "acceptance"])

function stubSpec(): ReqSpec {
  return emptySpec({
    specId: "REQ-local-align",
    requirement: { title: "", businessName: "", domainCodes: [], userRequirement: "", requestedBy: "user", createdAt: nowIso() },
    binding: {
      publishVersionRef: "run",
      contentHash: "",
      schemaRelease: "unknown",
      assetCount: 0,
      retrieval: { status: "PINNED", terms: [], counts: {}, relaxed: false },
    },
  })
}

function collectAssetRefs(items: Array<Record<string, unknown>>): string[] {
  const refs = new Set<string>()
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      if (/^(table|metric|field|cleaning|quality|task|dimension|delivery|question):/.test(value)) refs.add(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (value && typeof value === "object") {
      for (const nested of Object.values(value as Record<string, unknown>)) visit(nested)
    }
  }
  for (const item of items) visit(item)
  return [...refs]
}

/** 用 semantic/context 的实体枚举补 enumIndex（键含 entityCode / 物理表名）。 */
function enumIndexOf(semantic: SemanticContextVO | null): Record<string, string[]> {
  const index: Record<string, string[]> = {}
  for (const entity of semantic?.entities ?? []) {
    const labels = (entity.enumIndividuals ?? [])
      .map((item) => (typeof item.label === "string" ? item.label : typeof item.code === "string" ? item.code : ""))
      .filter(Boolean)
    if (labels.length === 0) continue
    if (entity.entityCode) index[entity.entityCode] = labels
    for (const table of entity.physical?.tables ?? []) index[table] = labels
  }
  return index
}

function joinFactsOf(semantic: SemanticContextVO | null): Array<{ fromTable?: string; toTable?: string; status: string }> {
  const facts: Array<{ fromTable?: string; toTable?: string; status: string }> = []
  for (const relation of semantic?.relations ?? []) {
    facts.push({ fromTable: relation.join?.fromTable, toTable: relation.join?.toTable, status: relation.join?.status ?? "UNKNOWN" })
  }
  return facts
}

async function graphFindings(
  publishVersion: number,
  refs: string[],
): Promise<{ findings: ExternalFinding[]; meta: Record<string, unknown> }> {
  if (refs.length === 0) return { findings: [], meta: { checked: false, note: "无可核对资产引用" } }
  const values = refs.slice(0, 50).map((ref) => `<${ref}>`).join(" ")
  const query = `SELECT ?s WHERE { VALUES ?s { ${values} } ?s ?p ?o }`
  const response = await queryGraph({ query, publishVersion, limit: 200 })
  if (response.status !== "ok") {
    return {
      findings: [],
      meta: { checked: false, status: response.status, code: response.code, note: "graph/query 不可用，引用闭合未核对" },
    }
  }
  const rows = Array.isArray((response.data as { rows?: unknown[] })?.rows) ? (response.data as { rows: unknown[] }).rows : []
  const found = new Set<string>()
  for (const row of rows) {
    const record = row as Record<string, unknown>
    const value = record.s ?? record.S ?? Object.values(record)[0]
    if (typeof value === "string") found.add(value.replace(/^<|>$/g, ""))
  }
  const findings: ExternalFinding[] = refs
    .filter((ref) => !found.has(ref))
    .map((ref) => ({ code: "E_DANGLING_REFERENCE", message: `资产 ${ref} 在图投影中不存在（悬空引用）`, refs: [ref] }))
  return { findings, meta: { checked: true, requested: refs.length, matched: found.size, dangling: findings.length } }
}

const def = tool({
  description:
    "S2：把候选条目与本体资产对齐（指标口径原文/来源字段/单位/timeBinding/枚举，清洗 phase/action/目标字段，质检 ruleType/目标/补救，时效 refresh/分区/依赖任务），并调用 semantic/context、business-schema、reasoning/infer（constraint-closure/relation-path/value-resolution/metric-lineage）与 graph/query 做语义校验。返回每条目的 validation 与 pass/warn/block/unverified 计数；对齐与推理证据只入 SQLite（kind=alignment / reasoning-evidence），返回 artifact id。",
  args: {
    runId: z.string().min(1).describe("当前 run"),
    section: SECTION.describe("对齐的条目类型"),
    items: z.array(z.record(z.string(), z.unknown())).min(1).describe("候选条目（最小字段见设计 3.4–3.7）"),
    strict: z.boolean().optional().describe("true 时把推理/图校验的 warning 视为 block（默认 false）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const model = loaded.model
      const warnings: string[] = []
      const evidenceArtifactIds: number[] = []

      const spec = readSpec(root, state.runId) ?? stubSpec()
      const ctx = specContextFromModel(model)
      const metricCodes = args.items
        .map((item) => (typeof item.code === "string" ? item.code : ""))
        .filter(Boolean)

      // N1 semantic/context
      let semantic: SemanticContextVO | null = null
      try {
        const response = await semanticContext({
          publishVersion: model.publishVersion,
          metricCodes: metricCodes.length > 0 ? metricCodes : undefined,
          include: ["metric", "entity", "relation", "enum"],
          limit: 200,
        })
        if (response.status === "ok") {
          semantic = response.data
          warnings.push(...(semantic.warnings ?? []).map((item) => `semantic/context：${item}`))
        } else {
          warnings.push(`degraded: semantic-context（${response.code}：${response.message}）`)
        }
      } catch (error) {
        warnings.push(`degraded: semantic-context（${error instanceof Error ? error.message : String(error)}）`)
      }
      ctx.enumIndex = enumIndexOf(semantic)
      ctx.joins = joinFactsOf(semantic)

      // R6 business-schema（关系/join 状态）
      try {
        const response = await getBusinessSchemaRelease(model.publishVersion)
        if (response.status === "ok" && response.data?.schema?.relations) {
          for (const relation of response.data.schema.relations) {
            ctx.joins.push({
              fromTable: relation.join?.fromTable,
              toTable: relation.join?.toTable,
              status: relation.join?.status ?? "UNKNOWN",
            })
          }
        } else if (response.status !== "ok") {
          warnings.push(`degraded: business-schema（${response.code}）`)
        }
      } catch (error) {
        warnings.push(`degraded: business-schema（${error instanceof Error ? error.message : String(error)}）`)
      }

      // R11 reasoning/infer（批量，失败降级）
      const seeds = seedsFromModel(model)
      const reasoning: ReasoningInferenceVO[] = []
      const reasoningSummary: Array<Record<string, unknown>> = []
      const intents = ["constraint-closure", "relation-path", "value-resolution", "metric-lineage"] as const
      if (seeds.seeds.length > 0) {
        for (const intent of intents) {
          const call = await inferForRun({
            publishVersion: model.publishVersion,
            intent,
            seeds: seeds.seeds,
            limit: 100,
            minConfidence: 0.6,
          })
          if (!call.ok) {
            warnings.push(`degraded: reasoning/${intent}（${call.code}）`)
            reasoningSummary.push({ intent, ok: false, code: call.code })
            continue
          }
          reasoning.push(...call.result.inferences)
          const byRule: Record<string, number> = {}
          for (const item of call.result.inferences) byRule[item.rule] = (byRule[item.rule] ?? 0) + 1
          reasoningSummary.push({ intent, ok: true, total: call.result.inferences.length, rules: byRule, truncated: call.result.truncated })
          const reasoningArtifact = insertArtifact(root, {
            runId: state.runId,
            producer: "req-align",
            kind: "reasoning",
            name: `reasoning-${intent}.json`,
            content: JSON.stringify(
              {
                at: nowIso(),
                intent,
                inferences: call.result.inferences,
                truncated: call.result.truncated,
                unknownSeeds: call.result.unknownSeeds,
              },
              null,
              2,
            ),
          })
          if (reasoningArtifact) evidenceArtifactIds.push(reasoningArtifact.id)
        }
      }

      // R12 graph/query（引用闭合）
      const graph = await graphFindings(model.publishVersion, collectAssetRefs(args.items))
      if (!graph.meta.checked) warnings.push(`degraded: graph-query（${String(graph.meta.note ?? graph.meta.code ?? "不可用")}）`)

      const result = alignSection({
        section: args.section as AlignSection,
        items: args.items,
        spec,
        ctx,
        reasoning,
        graphFindings: graph.findings,
        strict: args.strict,
        // 证据引用指向 SQLite 产物（kind/name），不再暴露文件路径。
        evidencePath: "artifact:alignment",
      })
      const alignmentArtifact = insertArtifact(root, {
        runId: state.runId,
        producer: "req-align",
        kind: "alignment",
        name: "alignment.json",
        content: JSON.stringify(
          {
            at: nowIso(),
            section: args.section,
            items: result.items,
            issues: result.issues,
            summary: result.summary,
            ...(result.expected ? { expected: result.expected } : {}),
            reasoning: reasoningSummary,
            graph: graph.meta,
            warnings,
          },
          null,
          2,
        ),
      })
      if (alignmentArtifact) evidenceArtifactIds.push(alignmentArtifact.id)

      return toolOk({
        runId: state.runId,
        section: args.section,
        items: result.items,
        summary: result.summary,
        issues: result.issues,
        gaps: result.gaps,
        ...(result.expected ? { expected: result.expected } : {}),
        alignmentArtifactId: alignmentArtifact?.id ?? null,
        alignmentArtifactVersion: alignmentArtifact?.version ?? null,
        evidenceArtifactIds,
        reasoning: reasoningSummary,
        graph: graph.meta,
        warnings,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-align", def)
