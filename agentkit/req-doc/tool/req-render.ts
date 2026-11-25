/**
 * S2：把主题域渲染为 `requirement-docs/{domain}/{domain}_开发需求.md` 底稿，并产出交付映射。
 *
 * 本工具只出「骨架底稿」（9 章结构 + 与快照零漂移的表格），业务叙事由 doc-writer 在底稿上补全；
 * 弱域默认拒绝（E_WEAK_DOMAIN），必须显式 allowWeak；
 * 快照门禁非 ok 时默认拒绝（E_DATASET_UNGATED），必须显式 allowUngated，且文档头会保留提示；
 * 重复渲染不静默覆盖：有旧文件时先归档到 outputs/history，再逐章报告变更。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import fs from "node:fs"
import { nowIso, readText, writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { datasetSummary } from "../../shared/lib/dataset"
import { datasetBlockers, domainDirs, domainOf, loadFromRun } from "../lib/access"
import { buildDeliveryMap } from "../lib/delivery"
import { buildDomainView } from "../lib/model"
import { renderDomainDoc, splitChapters } from "../lib/render"
import { domainDocPath } from "../lib/constants"
import { deliveryMapPath, outputsDir, readRun, updateRun } from "../lib/run"

const def = tool({
  description:
    "S2：按本体快照渲染某个主题域的 9 章需求文档底稿与交付映射（delivery-map.json），供 doc-writer 在底稿上补全业务内容。弱域/未门禁快照需显式放行；重复渲染会报告逐章变更并保留历史归档。",
  args: {
    runId: z.string().min(1).describe("req-dataset 返回的 runId"),
    domainCode: z.string().min(1).describe("主题域码"),
    dryRun: z.boolean().optional().describe("只预览章节与缺口，不写盘"),
    allowWeak: z.boolean().optional().describe("允许渲染 weak 域（文档会标注域归属待确认）"),
    allowUngated: z.boolean().optional().describe("允许在 manifest 门禁非 ok 时渲染（文档头会保留未验证提示）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset
      if (!dataset.usable) {
        return toolFail("E_DATASET_UNUSABLE", `快照 ${dataset.snapshotId} 未通过完整性断言`, {
          blockers: datasetBlockers(dataset),
        })
      }
      if (dataset.status !== "ok" && args.allowUngated !== true) {
        return toolFail(
          "E_DATASET_UNGATED",
          `快照门禁状态为 ${dataset.status}（integrity=${dataset.integrity}, gating=${dataset.gating}）；请先补齐 manifest 或显式 allowUngated=true，产物必须保留未验证提示。`,
          { issues: dataset.issues },
        )
      }
      const domain = domainOf(dataset, args.domainCode)
      if (!domain) {
        return toolFail("E_DOMAIN_NOT_FOUND", `主题域 ${args.domainCode} 不在快照 ${dataset.snapshotId} 中`)
      }
      if (domain.weak && args.allowWeak !== true) {
        return toolFail(
          "E_WEAK_DOMAIN",
          `主题域 ${domain.name}（${domain.code}）在生成期标记为 weak：${domain.weakReasons.join("；") || "未给出原因"}。需显式 allowWeak=true 才能出文档。`,
        )
      }

      const dirName = domainDirs(dataset).get(domain.code) ?? domain.code
      const view = buildDomainView(dataset, domain, dirName)
      const generatedAt = nowIso()
      const doc = renderDomainDoc(view, dataset, { generatedAt })
      const chapters = splitChapters(doc)
      const delivery = buildDeliveryMap(view, dataset)

      if (args.dryRun) {
        return toolOk({
          dryRun: true,
          runId: state.runId,
          domain: { code: view.code, name: view.name, dirName },
          chapters: [...chapters.entries()].map(([id, text]) => ({ id, bytes: Buffer.byteLength(text, "utf8") })),
          gaps: view.gaps,
          warnings: dataset.issues.filter((issue) => issue.severity === "warning"),
        })
      }

      const docPath = domainDocPath(root, dirName)
      const deliveryPath = deliveryMapPath(root, state.runId, dirName)
      const existing = readText(docPath)
      let changedChapters: number[] = [...chapters.keys()]
      let archivedPath: string | null = null
      if (existing) {
        const before = splitChapters(existing)
        changedChapters = [...chapters.keys()].filter((id) => (before.get(id) ?? "").trim() !== (chapters.get(id) ?? "").trim())
        if (changedChapters.length === 0) {
          // 内容一致：只补交付映射与 run 状态，不重写文档。
          writeJsonAtomic(deliveryPath, delivery)
          updateRun(root, state.runId, (next) => {
            const previous = next.domains[dirName]
            next.domains[dirName] = {
              name: view.name,
              dir: dirName,
              docPath,
              deliveryPath,
              renderedAt: previous?.renderedAt ?? generatedAt,
              revision: previous?.revision ?? 1,
              warnings: view.gaps.map((gap) => gap.code),
            }
          })
          return toolOk({
            runId: state.runId,
            unchanged: true,
            docPath,
            deliveryPath,
            dirName,
            gaps: view.gaps.length,
            blockingGaps: view.gaps.filter((gap) => gap.blocking).length,
          })
        }
        const historyDir = path.join(outputsDir(root, state.runId), "history", dirName)
        fs.mkdirSync(historyDir, { recursive: true })
        archivedPath = path.join(historyDir, `${generatedAt.replace(/[:.]/g, "-")}.md`)
        writeTextAtomic(archivedPath, existing)
      }

      fs.mkdirSync(path.dirname(docPath), { recursive: true })
      writeTextAtomic(docPath, doc)
      writeJsonAtomic(deliveryPath, delivery)

      const revision = updateRun(root, state.runId, (next) => {
        const previous = next.domains[dirName]
        next.domains[dirName] = {
          name: view.name,
          dir: dirName,
          docPath,
          deliveryPath,
          renderedAt: generatedAt,
          revision: (previous?.revision ?? 0) + 1,
          warnings: view.gaps.map((gap) => gap.code),
        }
      }).domains[dirName].revision

      return toolOk({
        runId: state.runId,
        docPath,
        deliveryPath,
        dirName,
        revision,
        changedChapters,
        archivedPath,
        bytes: Buffer.byteLength(doc, "utf8"),
        gaps: view.gaps,
        dataset: {
          snapshotId: dataset.snapshotId,
          instanceVersion: dataset.instanceVersion,
          status: dataset.status,
          releaseVersion: dataset.releaseVersion ?? null,
        },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-render", def)
