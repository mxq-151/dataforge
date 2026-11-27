/**
 * S0：装载本体生命周期清单（modelVersion 钉定）并创建（或复用）需求文档 run。
 *
 * 2026-11-26 改版：数据来源从「发布快照 + manifest 门禁」换成本体新读面——
 * /model/current 钉版本、/tables 读库表（逐表详情含字段/PK/FK）、/assets 读指标等
 * 资产、G2 读业务域/业务过程/术语。只读，不写回本体；任何截断/缺失都进 issues 显式返回。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { toolFail, toolOk, toolError } from "../../shared/lib/http"
import { modelSummary } from "../lib/model-load"
import { writeJsonAtomic } from "../../shared/lib/io"
import { insertArtifact } from "../../shared/lib/runstore"
import { createRun, evidenceDir } from "../lib/run"
import { safeDomainDirName } from "../lib/constants"
import { loadForTool, modelBlockerList, modelWarningList } from "../lib/access"

const def = tool({
  description:
    "S0：装载本体生命周期清单（modelVersion 钉定，库表/指标/业务域/业务过程/术语）并创建 req-doc run。只读，不写回本体。表/指标量大时可用 keyword/cluster/database 过滤缩小范围；被截断的部分会以 issues 显式提示。",
  args: {
    businessName: z
      .string()
      .optional()
      .describe(
        "业务名称，仅作为元数据与文档标题/目录名；缺省时若本次清单只有一个业务域则取其名称（如「客户域」），否则用「待定」",
      ),
    modelVersion: z.number().int().positive().optional().describe("显式钉定历史模型版本；缺省取 /model/current"),
    keyword: z
      .string()
      .optional()
      .describe(
        "表关键词过滤（本地匹配：表名子串、大小写不敏感、空格/逗号分隔多词 OR，如 customer household income）；清单摘要全量拉取，字段详情只拉命中表",
      ),
    cluster: z.string().optional().describe("集群过滤（缩小装载范围）"),
    database: z.string().optional().describe("数据库过滤（缩小装载范围）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const filters = { keyword: args.keyword, cluster: args.cluster, database: args.database }
      const loaded = await loadForTool({ modelVersion: args.modelVersion, ...filters })
      if (!loaded.ok) return loaded.failure
      const model = loaded.model

      const blockers = modelBlockerList(model)
      if (blockers.length > 0) {
        return toolFail("E_MODEL_UNUSABLE", "本体清单未通过装载断言，不能用于生成需求文档。", {
          blockers,
          issues: model.issues,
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
      const state = createRun(root, {
        businessName,
        model: {
          modelVersion: model.modelVersion,
          filters,
          summary: modelSummary(model),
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
          producer: "req-model",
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
        model: {
          modelVersion: model.modelVersion,
          manifestHash: model.manifestHash ?? null,
          publishedAt: model.publishedAt ?? null,
          tables: model.tables.length,
          tableTotal: model.tableTotal,
          metrics: model.metrics.length,
          metricTotal: model.metricTotal,
          cleaningRules: model.cleaningRules.length,
          cleaningRuleTotal: model.cleaningRuleTotal,
          tasks: model.tasks.length,
          taskTotal: model.taskTotal,
          domains: model.domains.length,
          processes: model.processes.length,
          terms: model.terms.length,
          truncated: model.truncated,
        },
        databases: [...new Set(model.tables.map((table) => table.db).filter(Boolean))],
        domainCodes: model.domains.map((domain) => domain.domainCode ?? domain.id ?? "").filter(Boolean),
        warnings: modelWarningList(model),
        next: "派发 doc-writer 完成文档写作（内部会 req-context 取上下文、req-render 出底稿），doc-reviewer 审查通过后 req-finalize；推送交接默认不主动谈论，用户问起时再说明。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-model", def)
