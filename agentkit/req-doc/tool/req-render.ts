/**
 * S2：把本体模型渲染为 `requirement-docs/{dirName}/{dirName}_开发需求.md` 底稿并产出交付映射。
 *
 * 本工具只出「骨架底稿」（9 章结构 + 与清单零漂移的表格），业务叙事由 doc-writer 在底稿上补全；
 * 装载有阻断问题时默认拒绝（E_MODEL_UNUSABLE，不可放行）；warning 级告警/截断不拦截——
 * 文档头强制保留未完整提示、告警以 gap 进入第 9 章（旧 allowUngated 已删）。
 * 重复渲染不静默覆盖：有旧文件时先归档到 outputs/history，再逐章报告变更。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import fs from "node:fs"
import { nowIso, readText, writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { insertArtifact } from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { modelSummary } from "../lib/assets-load"
import { loadFromRun, modelBlockerList, modelWarningList } from "../lib/access"
import { buildDeliveryMap } from "../lib/delivery"
import { buildDocView } from "../lib/model"
import { renderDocDoc, splitChapters } from "../lib/render"
import { domainDocPath } from "../lib/constants"
import { deliveryMapPath, outputsDir, readRun, updateRun, type DocRunState } from "../lib/run"

const def = tool({
  description:
    "S2：按本体模型渲染本次 run 的 9 章需求文档底稿（单文档）与交付映射（delivery-map.json），供 doc-writer 在底稿上补全业务内容。装载有告警/截断时不拦截，但文档头与第 9 章会保留未完整提示；重复渲染会报告逐章变更并保留历史归档。",
  args: {
    runId: z.string().min(1).describe("onto-retrieve 返回的 runId"),
    dryRun: z.boolean().optional().describe("只预览章节与缺口，不写盘"),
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
        return toolFail("E_MODEL_UNUSABLE", `模型清单 modelVersion=${model.modelVersion} 未通过装载断言`, {
          blockers,
        })
      }
      const warnings = modelWarningList(model)

      const dirName = state.doc?.dir ?? dirNameOf(state.businessName)
      const view = buildDocView(model, dirName)
      const generatedAt = nowIso()
      const doc = renderDocDoc(view, model, { generatedAt })
      const chapters = splitChapters(doc)
      const delivery = buildDeliveryMap(view, modelSummary(model))

      if (args.dryRun) {
        return toolOk({
          dryRun: true,
          runId: state.runId,
          dirName,
          chapters: [...chapters.entries()].map(([id, text]) => ({ id, bytes: Buffer.byteLength(text, "utf8") })),
          gaps: view.gaps,
          warnings,
        })
      }

      const docPath = domainDocPath(root, dirName)
      const deliveryPath = deliveryMapPath(root, state.runId, dirName)
      /** runstore v2：交付映射产物登记（失败只告警；不变更工具返回） */
      const recordDeliveryMap = (): void => {
        try {
          insertArtifact(root, {
            runId: state.runId,
            producer: "req-render",
            kind: "delivery-map",
            name: deliveryPath,
            content: JSON.stringify(delivery, null, 2),
          })
        } catch (error) {
          console.warn(`[req-doc] delivery-map 产物入库失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const existing = readText(docPath)
      let changedChapters: number[] = [...chapters.keys()]
      let archivedPath: string | null = null
      if (existing) {
        const before = splitChapters(existing)
        changedChapters = [...chapters.keys()].filter((id) => (before.get(id) ?? "").trim() !== (chapters.get(id) ?? "").trim())
        if (changedChapters.length === 0) {
          // 内容一致：只补交付映射与 run 状态，不重写文档。
          writeJsonAtomic(deliveryPath, delivery)
          recordDeliveryMap()
          updateRun(root, state.runId, (next) => {
            next.doc = mergeDocState(next.doc, { dirName, docPath, deliveryPath, view, generatedAt })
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
        const archivedBodyText = archivedBody(existing, { archivedAt: generatedAt, runId: state.runId })
        writeTextAtomic(archivedPath, archivedBodyText)
        // runstore v2：历史归档版本链（按 docPath 全局计版本，头注信息进结构化列不再依赖正文）
        try {
          insertArtifact(root, {
            runId: state.runId,
            producer: "req-render",
            kind: "doc-version",
            name: docPath,
            content: archivedBodyText,
          })
        } catch (error) {
          console.warn(`[req-doc] doc-version 归档入库失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      fs.mkdirSync(path.dirname(docPath), { recursive: true })
      writeTextAtomic(docPath, doc)
      writeJsonAtomic(deliveryPath, delivery)
      recordDeliveryMap()

      const revision = updateRun(root, state.runId, (next) => {
        const previous = next.doc
        next.doc = {
          name: dirName,
          dir: dirName,
          docPath,
          deliveryPath,
          renderedAt: generatedAt,
          revision: (previous?.revision ?? 0) + 1,
          warnings: view.gaps.map((gap) => gap.code),
        }
      }).doc?.revision

      return toolOk({
        runId: state.runId,
        docPath,
        deliveryPath,
        dirName,
        revision: revision ?? 1,
        changedChapters,
        archivedPath,
        bytes: Buffer.byteLength(doc, "utf8"),
        gaps: view.gaps,
        model: {
          modelVersion: model.modelVersion,
          tables: model.tables.length,
          metrics: model.metrics.length,
          truncated: model.truncated,
        },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

function dirNameOf(businessName: string): string {
  const cleaned = String(businessName ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
  return (cleaned || "待定").slice(0, 40)
}

/**
 * 历史留档头注：被覆盖的旧版不一定是已定稿版本——可能是审查未通过、口径过时或
 * 关键词范围不同的中间稿（req-20261127-060540-agub 教训：裸拷贝留档被翻出时无法
 * 判断能否当交付依据）。头注写明来源 run 与归档原因，正文原样保留。
 */
function archivedBody(existing: string, meta: { archivedAt: string; runId: string }): string {
  const note = [
    `> [历史归档] 本文件是 req-render 覆盖写入前留存的旧版底稿（来源 run：${meta.runId}，归档时间：${meta.archivedAt}）。`,
    `> 该版本不一定是已定稿版本——可能未通过审查、口径过时或装载范围不同，不得作为交付或推送依据；最新成稿以 requirement-docs 下的现行文档为准。`,
    "",
  ].join("\n")
  return `${note}${existing}`
}

function mergeDocState(
  previous: DocRunState | undefined,
  input: { dirName: string; docPath: string; deliveryPath: string; view: { gaps: Array<{ code: string }> }; generatedAt: string },
): DocRunState {
  return {
    name: input.dirName,
    dir: input.dirName,
    docPath: input.docPath,
    deliveryPath: input.deliveryPath,
    renderedAt: previous?.renderedAt ?? input.generatedAt,
    revision: previous?.revision ?? 1,
    warnings: input.view.gaps.map((gap) => gap.code),
  }
}

export default instrumentTool("req-doc", "req-render", def)
