/**
 * S5：汇总 handoff.json v2（交付映射查看器与 dw-dev 的统一入口）。
 *
 * 只做指针聚合与存在性校验，不重写文档；未渲染的域默认阻断，可用 allowPartial 显式放行并带回提示。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import { nowIso, writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { upsertRunMeta } from "../../shared/lib/procs"
import { datasetSummary } from "../../shared/lib/dataset"
import { buildHandoff, uniqueHandoffDomains, type HandoffDomainInput } from "../lib/delivery"
import { handoffPath } from "../lib/constants"
import { domainDirs, loadFromRun } from "../lib/access"
import { readRun, updateRun } from "../lib/run"

const def = tool({
  description:
    "S5：把所有已渲染主题域汇总为 handoff.json v2（绝对 docPath/deliveryPath），供前端交付映射查看器与 dw-dev 读取。存在性校验失败会阻断。",
  args: {
    runId: z.string().min(1).describe("req-dataset 返回的 runId"),
    allowPartial: z.boolean().optional().describe("允许只汇总已渲染域（未渲染域会在 warnings 中列出）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset
      if (!dataset.usable) return toolFail("E_DATASET_UNUSABLE", `快照 ${dataset.snapshotId} 未通过完整性断言`)

      const dirs = domainDirs(dataset)
      const missing: string[] = []
      const broken: string[] = []
      const domains: HandoffDomainInput[] = []

      for (const domain of dataset.domains) {
        const dirName = dirs.get(domain.code) ?? domain.code
        const rendered = state.domains[dirName]
        if (!rendered) {
          missing.push(domain.code)
          continue
        }
        if (!fs.existsSync(rendered.docPath)) broken.push(`${dirName}: docPath ${rendered.docPath}`)
        if (!fs.existsSync(rendered.deliveryPath)) broken.push(`${dirName}: deliveryPath ${rendered.deliveryPath}`)
        const missingTableIds = domain.tableIds.filter((id) => !dataset.entities.some((entity) => entity.entityId === id))
        domains.push({
          name: rendered.name,
          code: domain.code,
          dir: `requirement-docs/${dirName}`,
          docPath: rendered.docPath,
          deliveryPath: rendered.deliveryPath,
          tableCount: domain.tableIds.length - missingTableIds.length,
          metricCount: dataset.entities.filter(
            (entity) => entity.entityType === "Metric" && (entity.domainCode ?? "") === domain.code,
          ).length,
          weak: domain.weak,
        })
      }

      if (broken.length > 0) {
        return toolFail("E_DELIVERY_MISSING", "已登记产物不存在，先重跑 req-render 再 finalize", { broken })
      }
      if (missing.length > 0 && args.allowPartial !== true) {
        return toolFail(
          "E_DOMAIN_NOT_RENDERED",
          `以下主题域尚未渲染：${missing.join("、")}；请先 req-render，或显式 allowPartial=true 只交付已渲染域`,
          { missing },
        )
      }

      const finalizedAt = nowIso()
      const finalizedDomains = uniqueHandoffDomains(domains)
      const handoff = buildHandoff({
        runId: state.runId,
        projectKey: state.projectKey,
        businessName: state.businessName,
        domains: finalizedDomains,
        dataset,
        finalizedAt,
      })
      const target = handoffPath(root)
      writeJsonAtomic(target, handoff)
      updateRun(root, state.runId, (next) => {
        next.finalizedAt = finalizedAt
        next.handoffPath = target
      })
      upsertRunMeta(root, state.runId, "req-doc", {
        projectKey: state.projectKey,
        snapshotId: dataset.snapshotId,
        instanceVersion: dataset.instanceVersion,
        status: missing.length === 0 ? "completed" : "partial",
        handoffPath: target,
      })

      const warnings = [
        ...dataset.issues.filter((issue) => issue.severity === "warning").map((issue) => `${issue.code}: ${issue.message}`),
        ...(missing.length > 0 ? [`E_PARTIAL_HANDOFF: 未交付域 ${missing.join("、")}`] : []),
      ]
      return toolOk({
        runId: state.runId,
        handoffPath: target,
        domainCount: finalizedDomains.length,
        domains: finalizedDomains,
        missing,
        dataset: datasetSummary(dataset),
        warnings,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-finalize", def, { collectUsage: true })
