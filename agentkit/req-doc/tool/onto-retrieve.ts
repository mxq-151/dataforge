/**
 * S0：按用户需求检索本体资源（表/指标/清洗规则）并创建（或复用）需求文档 run。
 *
 * 2026-11-28 v2 检索：`POST /ontology/v2/retrieval/search` 按需求召回已发布资产，
 * 再按 assetId 读详情；检索不可用时回退到 `/publish/current + /assets` 全量清单。
 * 只读，不写回本体；任何截断/缺失都进 issues 显式返回，命中/未命中状态必须如实转述。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { toolFail, toolOk, toolError } from "../../shared/lib/http"
import { modelSummary, type RetrievalRunSummary } from "../lib/assets-load"
import { writeJsonAtomic } from "../../shared/lib/io"
import { insertArtifact } from "../../shared/lib/runstore"
import { createRun, evidenceDir } from "../lib/run"
import { safeDomainDirName } from "../lib/constants"
import { loadForTool, modelBlockerList, modelWarningList } from "../lib/access"

/** 工具返回用的检索摘要：证据保留、条数收窄，避免撞 8KB 返回上限。 */
function retrievalBrief(retrieval: RetrievalRunSummary | undefined): Record<string, unknown> | null {
  if (!retrieval) return null
  return {
    status: retrieval.status,
    mode: retrieval.mode,
    terms: retrieval.terms,
    counts: retrieval.counts,
    matched: retrieval.items.slice(0, 10).map((item) => ({
      kind: item.kind,
      assetId: item.assetId,
      name: item.name,
      score: item.score,
    })),
    gaps: retrieval.gaps,
    next: retrieval.next,
    relaxed: retrieval.relaxed,
    stale: retrieval.stale,
    truncated: retrieval.truncated,
  }
}

const def = tool({
  description:
    "S0：按用户需求检索本体资源（库表/字段/指标/维度/业务目标/可分析场景/业务实体与业务关系/血缘边/清洗与质量规则/交付对象/验收项/业务域/术语）并创建 req-doc run。建 run 时自动固定当前发布版，后续所有工具沿用同一版本（不接受也不返回版本号）。优先用 v2 统一检索按需求召回已发布资产（可传 requirement 原文；keywords 可显式给业务词/英文词根），检索不可用时自动回退全量清单；只读，不写回本体。命中/未命中与截断会在 retrieval/warnings 中显式返回。",
  args: {
    businessName: z
      .string()
      .optional()
      .describe(
        "业务名称，仅作为元数据与文档标题/目录名；缺省时若本次清单只有一个业务域则取其名称（如「客户域」），否则用「待定」",
      ),
    requirement: z
      .string()
      .optional()
      .describe(
        "用户需求原文（推荐必带）：用于本体统一检索，召回与需求相关的表/指标/清洗规则。不要压缩改写；不需要先翻译成英文表名。调用方已做意图分析时必须同时传 keywords",
      ),
    keywords: z
      .array(z.string())
      .optional()
      .describe(
        "意图分析产出的检索词（最多 8 个）：中文业务实词、同义扩展词、指标名均可；给定时优先于从 requirement 抽取。禁止英文表名词根猜测",
      ),
    keyword: z
      .string()
      .optional()
      .describe(
        "旧路径表关键词过滤（本地匹配：表名子串、大小写不敏感、空格/逗号分隔多词 OR）；仅在未传 requirement/keywords 时生效",
      ),
    cluster: z.string().optional().describe("集群过滤（旧路径生效；检索模式下不参与召回）"),
    database: z.string().optional().describe("数据库过滤（旧路径生效；检索模式下不参与召回）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const filters = { keyword: args.keyword, cluster: args.cluster, database: args.database }
      // 建 run：不传 publishVersion，由装载层解析一次当前成功发布版并固化到 run 状态。
      const loaded = await loadForTool({
        query: args.requirement,
        keywords: args.keywords,
        ...filters,
      })
      if (!loaded.ok) return loaded.failure
      const model = loaded.model

      const blockers = modelBlockerList(model)
      if (blockers.length > 0) {
        return toolFail("E_MODEL_UNUSABLE", "本体资源范围未通过装载断言，不能用于生成需求文档。", {
          blockers,
          issues: model.issues,
          retrieval: retrievalBrief(model.retrieval),
        })
      }

      // 业务名缺省推断：清单恰好只有一个业务域时取其名称，避免「域=客户域、目录=待定」的割裂；
      // 多域/无域/用户显式指定时不猜测，维持原行为。
      const explicitName = args.businessName?.trim()
      const soleDomain = model.domains.length === 1 ? model.domains[0] : undefined
      const pickText = (value: unknown): string => {
        const text = typeof value === "string" ? value.trim() : ""
        return text === "" ? "" : text
      }
      const soleDomainName = pickText(soleDomain?.name) || pickText(soleDomain?.domainCode)
      const businessName = explicitName || soleDomainName || "待定"
      const dirName = safeDomainDirName(businessName)
      // S0 的非阻断告警与检索摘要随 run 持久化：后续 onto-context/req-render/req-finalize
      // 按 assetIds 重载时不会丢「为什么选这些资源 / 哪些缺口必须转述」。
      const scopeIssues = model.issues.filter((issue) => issue.severity === "warning")
      const state = createRun(root, {
        businessName,
        model: {
          publishVersion: model.publishVersion,
          filters: model.filters,
          summary: modelSummary(model),
          scopeIssues,
          retrieval: model.retrieval,
        },
      })
      const evidencePath = path.join(evidenceDir(root, state.runId), "model.json")
      const evidencePayload = {
        at: new Date().toISOString(),
        model: modelSummary(model),
      }
      writeJsonAtomic(evidencePath, evidencePayload)
      try {
        insertArtifact(root, {
          runId: state.runId,
          producer: "onto-retrieve",
          kind: "model-evidence",
          name: "model.json",
          content: JSON.stringify(evidencePayload, null, 2),
        })
      } catch (error) {
        console.warn(`[req-doc] model-evidence 产物入库失败：${error instanceof Error ? error.message : String(error)}`)
      }

      return toolOk({
        runId: state.runId,
        businessName,
        dirName,
        evidencePath,
        scope: model.filters.scope ?? "catalog",
        // 已装载的全部表（2026-11-27）：retrieval.items 只是前 50 条证据摘要，字段传导/关系
        // 扩展带出的表（行为事实表）常被 field 条目挤出摘要——转述范围以这份名单为准，
        // 不要因 items 里没有某张表就断言「没找到」。
        loadedTables: model.tables.map((table) => table.display),
        model: {
          // 发布版号不上行：run 内部已钉定，LLM 不需要也不允许拿到版本号。
          contentHash: model.contentHash ?? null,
          publishedAt: model.publishedAt ?? null,
          tables: model.tables.length,
          tableTotal: model.tableTotal,
          metrics: model.metrics.length,
          metricTotal: model.metricTotal,
          cleaningRules: model.cleaningRules.length,
          cleaningRuleTotal: model.cleaningRuleTotal,
          tasks: model.tasks.length,
          tasksTotal: model.tasksTotal,
          goals: model.businessGoals.items.length,
          scenes: model.analyticScenes.items.length,
          businessEntities: model.businessEntities.items.length,
          businessRelations: model.businessRelations.items.length,
          lineageEdges: model.lineageEdges.items.length,
          dimensions: model.dimensions.items.length,
          qualityRules: model.qualityRules.items.length,
          acceptanceItems: model.acceptanceItems.items.length,
          deliveryObjects: model.deliveryObjects.items.length,
          openQuestions: model.openQuestions.items.length,
          domains: model.domains.length,
          terms: model.terms.length,
          truncated: model.truncated,
        },
        retrieval: retrievalBrief(model.retrieval),
        databases: [...new Set(model.tables.map((table) => table.db).filter(Boolean))],
        domainCodes: model.domains.map((domain) => domain.domainCode ?? domain.id ?? "").filter(Boolean),
        warnings: modelWarningList(model),
        next: "派发 doc-writer 完成文档写作（内部会 onto-context 取上下文、req-render 出底稿），doc-reviewer 审查通过后 req-finalize；推送交接默认不主动谈论，用户问起时再说明。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "onto-retrieve", def)
