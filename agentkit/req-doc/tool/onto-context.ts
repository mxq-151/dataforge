/**
 * S1：取本次 run 的写作上下文（库表/指标/业务域/业务实体/业务关系/血缘/术语/清洗/任务 + gaps）。
 * 只读清单装载，证据落到 run 的 evidence 目录。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { writeJsonAtomic } from "../../shared/lib/io"
import { insertArtifact } from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { modelSummary } from "../lib/assets-load"
import { modelBlockerList, modelWarningList, loadFromRun } from "../lib/access"
import { buildDocView, summarizeDocView, type DocView } from "../lib/model"
import { evidenceDir, readRun } from "../lib/run"

const def = tool({
  description:
    "S1：读取本次 run 的本体写作上下文（单文档）。默认返回精简清单（表/指标/维度/场景/业务实体与关系/血缘/目标/质量/交付/验收名单 + counts/gaps/blockingGaps，不含字段明细）；detail:'full' 返回整份视图（含表字段/PK/FK、指标口径，大清单会被收窄成截断提示，此时读 evidencePath）。同时返回 run 元数据：doc.docPath/deliveryPath/revision/renderedAt（尚未渲染时为 null）——需要 docPath 或状态修订时从这里取，不必读 run.json。只读，不生成文档。",
  args: {
    runId: z.string().min(1).describe("onto-retrieve 返回的 runId"),
    detail: z
      .enum(["summary", "full"])
      .optional()
      .describe("summary=精简清单（默认）；full=整份视图（含字段明细/指标口径，大清单可能被收窄）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const model = loaded.model
      const blockers = modelBlockerList(model)
      if (blockers.length > 0) {
        return toolFail("E_MODEL_UNUSABLE", "本次 run 固定的本体清单未通过装载断言", {
          blockers,
        })
      }
      const view: DocView = buildDocView(model, state.doc?.dir ?? safeDirName(state.businessName))
      const evidencePath = path.join(evidenceDir(root, state.runId), "context.json")
      const evidencePayload = {
        at: new Date().toISOString(),
        model: modelSummary(model),
        view,
      }
      writeJsonAtomic(evidencePath, evidencePayload)
      try {
        insertArtifact(root, {
          runId: state.runId,
          producer: "onto-context",
          kind: "context-view",
          name: "context.json",
          content: JSON.stringify(evidencePayload, null, 2),
        })
      } catch (error) {
        console.warn(`[req-doc] context-view 产物入库失败：${error instanceof Error ? error.message : String(error)}`)
      }

      const full = args.detail === "full"
      return toolOk(
        {
          runId: state.runId,
          evidencePath,
          detail: full ? "full" : "summary",
          note: full
            ? undefined
            : "精简返回：表字段/指标口径/任务拓扑不在内；表与指标清单最多列 30 条（tablesTotal/metricsTotal 为总数）。明细来源：骨架底稿（req-render 产物已含全部表格）、evidencePath（完整 JSON）、onto-graph-check 抽查；确需整份视图传 detail:'full'。",
          model: {
            contentHash: model.contentHash ?? null,
            publishedAt: model.publishedAt ?? null,
            scope: model.filters.scope ?? "catalog",
            truncated: model.truncated,
          },
          // 检索口径（S0 落盘、重载回挂）：写手需要知道「这些资源为什么被选中」，
          // 审查员需要按命中/降级状态判断是否要转述缺口。完整证据在 evidencePath。
          retrieval: model.retrieval
            ? {
                status: model.retrieval.status,
                mode: model.retrieval.mode,
                terms: model.retrieval.terms,
                counts: model.retrieval.counts,
                gaps: model.retrieval.gaps,
                next: model.retrieval.next,
                relaxed: model.retrieval.relaxed,
                stale: model.retrieval.stale,
                truncated: model.retrieval.truncated,
                // 只给 5 条：摘要档要留在 8KB 收窄线内，完整证据在 evidencePath。
                top: model.retrieval.items.slice(0, 5).map((item) => ({
                  kind: item.kind,
                  assetId: item.assetId,
                  name: item.name,
                  score: item.score,
                })),
              }
            : null,
          doc: state.doc
            ? {
                dir: state.doc.dir,
                docPath: state.doc.docPath,
                deliveryPath: state.doc.deliveryPath,
                revision: state.doc.revision,
                renderedAt: state.doc.renderedAt,
              }
            : null,
          view: full ? view : summarizeDocView(view),
          counts: {
            tables: view.tables.length,
            fields: view.tables.reduce((sum, table) => sum + table.fields.length, 0),
            metrics: view.metrics.length,
            dimensions: view.dimensions.length,
            goals: view.goals.length,
            scenes: view.scenes.length,
            domains: view.domains.length,
            businessEntities: view.businessEntities.length,
            businessRelations: view.businessRelations.length,
            lineageEdges: view.lineageEdges.length,
            terms: view.terms.length,
            cleaningRules: view.cleaningRules.length,
            qualityRules: view.qualityRules.length,
            deliveryObjects: view.deliveryObjects.length,
            acceptanceItems: view.acceptanceItems.length,
            tasks: view.tasks.length,
            ontologyQuestions: view.questions.filter((item) => item.source === "ontology").length,
            derivedGaps: view.gaps.length,
            blockingGaps: view.gaps.filter((gap) => gap.blocking).length,
          },
          warnings: modelWarningList(model),
        },
        full ? { maxBytes: 24 * 1024 } : undefined,
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

function safeDirName(name: string): string {
  const cleaned = String(name ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
  return (cleaned || "待定").slice(0, 40)
}

export default instrumentTool("req-doc", "onto-context", def)
