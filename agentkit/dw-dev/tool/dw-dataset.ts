/**
 * G1：锁定数据版本并创建 dw-dev run。
 *
 * 输入优先走 `--req requirement-docs/{domain}`（读 req-doc handoff v2 的域码与发布版），
 * 也可以显式给 projectKey + domainCode。只读发布版，不写本体。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { datasetSummary } from "../../shared/lib/dataset"
import { datasetBlockers, datasetWarnings, dirNameOf, loadForTool, resolveReq } from "../lib/access"
import { createRun, evidenceDir, setStage } from "../lib/state"

const def = tool({
  description:
    "G1：装载本体发布版并创建数仓开发 run。优先用 --req requirement-docs/{domain}（读 req-doc handoff v2），也可给 projectKey + domainCode。只读，不写本体。",
  args: {
    projectKey: z.string().optional().describe("项目 key；给了 req 时可省略（以 handoff 为准）"),
    req: z.string().optional().describe("主题域目录，例如 requirement-docs/销售渠道"),
    domainCode: z.string().optional().describe("不传 req 时必填：主题域码"),
    publishVersion: z.number().int().positive().optional().describe("显式钉定发布版；默认取 /publish/current 的当前发布版"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      let projectKey = args.projectKey?.trim() ?? ""
      let domainCode = args.domainCode?.trim() ?? ""
      let dirName: string | undefined
      let source: Record<string, string | undefined> = {}
      let publishVersion = args.publishVersion

      if (args.req) {
        const resolved = resolveReq(root, args.req)
        if (!resolved.ok) {
          return toolFail(resolved.code, resolved.message, resolved.available ? { available: resolved.available } : undefined)
        }
        projectKey = resolved.projectKey
        domainCode = resolved.domainCode
        dirName = resolved.dirName
        publishVersion = publishVersion ?? resolved.publishVersion
        source = {
          reqDir: resolved.reqDir,
          handoffPath: resolved.handoffPath,
          docPath: resolved.docPath,
          deliveryPath: resolved.deliveryPath,
          businessName: resolved.businessName,
        }
      }

      if (!projectKey) return toolFail("E_INVALID_REQUEST", "缺少 projectKey（或改用 --req requirement-docs/{domain}）")
      if (!domainCode) return toolFail("E_INVALID_REQUEST", "缺少 domainCode（或改用 --req requirement-docs/{domain}）")

      const loaded = await loadForTool(projectKey, { publishVersion })
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset

      if (dataset.integrity !== "ok") {
        return toolFail("E_DATASET_UNUSABLE", `发布版 v${dataset.publishVersion} 未通过完整性断言`, {
          blockers: datasetBlockers(dataset),
        })
      }
      if (dataset.status === "unknown") {
        return toolFail("E_DATASET_UNGATED", `发布版 v${dataset.publishVersion} 门禁状态 unknown，不能作为交付依据`, {
          blockers: datasetBlockers(dataset),
          warnings: datasetWarnings(dataset),
        })
      }
      const domain = dataset.domains.find((item) => item.code === domainCode)
      if (!domain) {
        return toolFail("E_DOMAIN_NOT_FOUND", `主题域 ${domainCode} 不在发布版 v${dataset.publishVersion} 中`, {
          domains: dataset.domains.map((item) => item.code),
        })
      }
      dirName = dirName ?? dirNameOf(dataset, domain.code)

      const run = createRun(root, {
        projectKey,
        domainCode: domain.code,
        domainName: domain.name,
        dirName,
        dataset,
        source: { ...source, publishVersion: dataset.publishVersion, generationId: dataset.generationId },
      })
      setStage(root, run.runId, "G1", "passed", `发布版 v${dataset.publishVersion} 装载成功`)
      const evidencePath = path.join(evidenceDir(root, run.runId), "dataset.json")
      writeJsonAtomic(evidencePath, {
        at: new Date().toISOString(),
        runId: run.runId,
        request: { req: args.req ?? null, projectKey, domainCode, publishVersion: dataset.publishVersion },
        source,
        dataset: datasetSummary(dataset),
        domain: {
          code: domain.code,
          name: domain.name,
          dirName,
          db: domain.db ?? null,
          weak: domain.weak,
          weakReasons: domain.weakReasons,
        },
      })

      return toolOk({
        runId: run.runId,
        projectKey,
        domain: { code: domain.code, name: domain.name, dirName, db: domain.db ?? null },
        source,
        evidencePath,
        dataset: {
          publishVersion: dataset.publishVersion,
          contentHash: dataset.contentHash,
          releaseVersion: dataset.releaseVersion ?? null,
          status: dataset.status,
          integrity: dataset.integrity,
          gating: dataset.gating,
          resolvedBy: dataset.resolvedBy,
        },
        counts: {
          tables: domain.tableIds.length,
          metrics: dataset.entities.filter((entity) => entity.entityType === "Metric" && entity.domainCode === domain.code).length,
          deliveryObjects: dataset.entities.filter(
            (entity) => entity.entityType === "DeliveryObject" && entity.domainCode === domain.code,
          ).length,
        },
        warnings: datasetWarnings(dataset),
        next: "dw-contract",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-dataset", def)
