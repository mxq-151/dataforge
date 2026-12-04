/**
 * S2：把本体模型渲染为 `requirement-docs/{dirName}/{dirName}_开发需求.md` 底稿并产出交付映射。
 *
 * 本工具只出「骨架底稿」（9 章结构 + 与清单零漂移的表格），业务叙事由 doc-writer 在底稿上补全；
 * 装载有阻断问题时默认拒绝（E_MODEL_UNUSABLE，不可放行）；warning 级告警/截断不拦截——
 * 文档头强制保留未完整提示、告警以 gap 进入第 9 章（旧 allowUngated 已删）。
 * 重复渲染不静默覆盖：有旧文件时先归档为 doc-version 产物，再逐章报告变更。
 *
 * 2026-12-03 起只写 SQLite：spec / delivery-map / 历史版本都只入 runstore，
 * 磁盘上只保留用户可见的需求文档 markdown。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { nowIso, readText, writeTextAtomic } from "../../shared/lib/io"
import { insertArtifact } from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { modelSummary } from "../lib/assets-load"
import { loadFromRun, modelBlockerList, modelWarningList } from "../lib/access"
import { buildDeliveryMap, buildDeliveryMapFromSpec } from "../lib/delivery"
import { buildDocView } from "../lib/model"
import { renderDocDoc, splitChapters } from "../lib/render"
import { renderSpecDoc, renderSpecHeader } from "../lib/spec-render"
import { computeSpecHash } from "../lib/spec"
import { readSpec, writeSpecArtifact } from "../lib/spec-io"
import { domainDocPath, safeDomainDirName } from "../lib/constants"
import { readRun, updateRun, type DocRunState } from "../lib/run"

const DELIVERY_MAP_NAME = "delivery-map.json"

const def = tool({
  description:
    "S2：渲染本次 run 的 9 章需求文档底稿（单文档），交付映射写 SQLite 产物（kind=delivery-map）。存在 spec 时按 spec 投影表格（保证逐行零漂移），否则回退旧的本体视图渲染；装载有告警/截断时不拦截，但文档头与第 9 章会保留未完整提示；重复渲染会报告逐章变更并以 doc-version 产物保留历史。scope=header：repair 后 spec 变更（版本/哈希）时只同步文档头与交付映射的 spec 块，不覆盖写手正文——写审循环收尾必调，避免 E_SPEC_HASH_DRIFT。",
  args: {
    runId: z.string().min(1).describe("onto-retrieve 返回的 runId"),
    dryRun: z.boolean().optional().describe("只预览章节与缺口，不写盘"),
    scope: z.enum(["full", "header"]).optional().describe("full=整篇重渲染（默认）；header=只同步文档头与交付映射的 spec 版本/哈希"),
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
      const warnings = modelWarningList(model)

      const dirName = state.doc?.dir ?? dirNameOf(state.businessName)
      const view = buildDocView(model, dirName)
      const generatedAt = nowIso()
      // spec 存在时必须由 spec 渲染：文档表格是事实源的投影，不用本体视图二次解释。
      const spec = readSpec(root, state.runId)
      const resolvedDirName = spec?.requirement?.businessName
        ? safeDomainDirName(spec.requirement.businessName)
        : dirName
      const docPath = domainDocPath(root, resolvedDirName)

      // ── scope=header：repair 轮改了 spec 后，只同步文档头 + 交付映射的 spec 块 ──
      // round2 E_SPEC_HASH_DRIFT 教训：spec 升版后文档头/delivery-map 仍是旧值，
      // 整篇重渲染又会覆盖叙事；这里做最小同步，正文一字不动。
      if (args.scope === "header") {
        if (!spec) return toolFail("E_SPEC_REQUIRED", "scope=header 需要 spec 已写入 SQLite")
        const existingDoc = readText(docPath)
        if (!existingDoc) {
          return toolFail("E_DOC_NOT_FOUND", `文档尚未渲染，请先用 scope=full 渲染：${docPath}`, { docPath })
        }
        spec.trace.docPath = docPath
        spec.trace.deliveryMapPath = null
        spec.trace.generatedAt = generatedAt
        spec.trace.docHash = null
        const specHash = computeSpecHash(spec)
        spec.trace.specHash = specHash
        const header = renderSpecHeader(spec, { specHash, generatedAt, domainName: resolvedDirName })
        const bodyStart = existingDoc.search(/^##\s+1\./m)
        if (bodyStart < 0) {
          return toolFail("E_DOC_STRUCTURE", "文档缺少「## 1.」章节标题，无法定位正文起点；请改用 scope=full 重渲染", { docPath })
        }
        const specView = buildDocView(model, resolvedDirName)
        const delivery = buildDeliveryMapFromSpec(spec, specView, modelSummary(model))

        if (args.dryRun) {
          return toolOk({
            runId: state.runId,
            dryRun: true,
            headerSynced: false,
            docPath,
            dirName: resolvedDirName,
            specVersion: spec.specVersion,
            specHash,
            note: "dryRun：已算出待同步的文档头与交付映射指纹，未写盘；实际同步请去掉 dryRun。",
          })
        }

        const updated = [...header, existingDoc.slice(bodyStart)].join("\n")
        const specRef = writeSpecArtifact(root, state.runId, spec, "req-render")
        const deliveryRef = recordDeliveryArtifact(root, state.runId, delivery)
        if (!specRef || !deliveryRef) {
          return toolFail("E_RUNSTORE_UNAVAILABLE", "spec/delivery-map 写入 SQLite 失败；本次未同步文档头")
        }
        writeTextAtomic(docPath, updated)
        updateRun(root, state.runId, (next) => {
          next.doc = mergeDocState(next.doc, {
            dirName: resolvedDirName,
            docPath,
            deliveryArtifactId: deliveryRef.artifactId,
            deliveryArtifactVersion: deliveryRef.version,
            view,
            generatedAt,
            specHash,
          })
          next.spec = {
            artifactId: specRef.artifactId,
            version: specRef.version,
            specId: spec.specId,
            specVersion: spec.specVersion,
            specHash,
            updatedAt: nowIso(),
          }
        })
        return toolOk({
          runId: state.runId,
          headerSynced: true,
          docPath,
          dirName: resolvedDirName,
          deliveryArtifactId: deliveryRef.artifactId,
          deliveryArtifactVersion: deliveryRef.version,
          specArtifactId: specRef.artifactId,
          specArtifactVersion: specRef.version,
          specVersion: spec.specVersion,
          specHash,
          note: "文档头与交付映射（SQLite）已同步到当前 spec 版本；正文未改动。",
        })
      }

      const specView = spec ? buildDocView(model, resolvedDirName) : view
      let specHash: string | undefined
      if (spec) {
        // 先写入会参与指纹的 trace 路径字段，再算 specHash，保证落盘后可直接复算。
        spec.trace.docPath = docPath
        spec.trace.deliveryMapPath = null
        spec.trace.generatedAt = generatedAt
        // 文档已重渲染，旧的 docHash 不再代表当前内容；由 finalize 重新计算。
        spec.trace.docHash = null
        // docHash 由 req-finalize 在叙事定稿后计算并写回；render 阶段写入会让
        // 写手的正常叙事编辑被误判成文档漂移。
        specHash = computeSpecHash(spec)
        spec.trace.specHash = specHash
      }
      const doc = spec
        ? renderSpecDoc(spec, { specHash, generatedAt, domainName: resolvedDirName })
        : renderDocDoc(view, model, { generatedAt })
      const chapters = splitChapters(doc)
      const delivery = spec
        ? buildDeliveryMapFromSpec(spec, specView, modelSummary(model))
        : buildDeliveryMap(view, modelSummary(model))

      if (args.dryRun) {
        return toolOk({
          dryRun: true,
          runId: state.runId,
          dirName: resolvedDirName,
          specDriven: Boolean(spec),
          chapters: [...chapters.entries()].map(([id, text]) => ({ id, bytes: Buffer.byteLength(text, "utf8") })),
          gaps: view.gaps,
          warnings,
        })
      }

      const existing = readText(docPath)
      let changedChapters: number[] = [...chapters.keys()]
      let archivedArtifactId: number | null = null
      if (existing) {
        const before = splitChapters(existing)
        changedChapters = [...chapters.keys()].filter((id) => (before.get(id) ?? "").trim() !== (chapters.get(id) ?? "").trim())
        if (changedChapters.length === 0) {
          // 内容一致：只补交付映射与 run 状态，不重写文档。
          const specRef = spec ? writeSpecArtifact(root, state.runId, spec, "req-render") : null
          const deliveryRef = recordDeliveryArtifact(root, state.runId, delivery)
          if (!deliveryRef || (spec && !specRef)) {
            return toolFail("E_RUNSTORE_UNAVAILABLE", "交付映射/spec 写入 SQLite 失败；本次未更新 run 状态")
          }
          updateRun(root, state.runId, (next) => {
            next.doc = mergeDocState(next.doc, {
              dirName: resolvedDirName,
              docPath,
              deliveryArtifactId: deliveryRef.artifactId,
              deliveryArtifactVersion: deliveryRef.version,
              view,
              generatedAt,
              specHash,
            })
            if (spec && specRef) {
              next.spec = {
                artifactId: specRef.artifactId,
                version: specRef.version,
                specId: spec.specId,
                specVersion: spec.specVersion,
                specHash: specHash ?? "",
                updatedAt: nowIso(),
              }
            }
          })
          return toolOk({
            runId: state.runId,
            unchanged: true,
            docPath,
            dirName: resolvedDirName,
            deliveryArtifactId: deliveryRef.artifactId,
            deliveryArtifactVersion: deliveryRef.version,
            specArtifactId: specRef?.artifactId ?? null,
            specArtifactVersion: specRef?.version ?? null,
            specDriven: Boolean(spec),
            gaps: view.gaps.length,
            blockingGaps: view.gaps.filter((gap) => gap.blocking).length,
          })
        }
        // 历史归档：只入 doc-version 产物，不再写 outputs/history/*.md。
        const archivedBodyText = archivedBody(existing, { archivedAt: generatedAt, runId: state.runId })
        const archived = insertArtifact(root, {
          runId: state.runId,
          producer: "req-render",
          kind: "doc-version",
          name: docPath,
          content: archivedBodyText,
        })
        archivedArtifactId = archived?.id ?? null
      }

      const specRef = spec ? writeSpecArtifact(root, state.runId, spec, "req-render") : null
      const deliveryRef = recordDeliveryArtifact(root, state.runId, delivery)
      if (!deliveryRef || (spec && !specRef)) {
        return toolFail("E_RUNSTORE_UNAVAILABLE", "spec/delivery-map 写入 SQLite 失败；本次未重写文档")
      }
      writeTextAtomic(docPath, doc)

      const revision = updateRun(root, state.runId, (next) => {
        const previous = next.doc
        next.doc = {
          name: resolvedDirName,
          dir: resolvedDirName,
          docPath,
          deliveryArtifactId: deliveryRef.artifactId,
          deliveryArtifactVersion: deliveryRef.version,
          renderedAt: generatedAt,
          revision: (previous?.revision ?? 0) + 1,
          warnings: view.gaps.map((gap) => gap.code),
          specHash,
        }
        if (spec && specRef) {
          next.spec = {
            artifactId: specRef.artifactId,
            version: specRef.version,
            specId: spec.specId,
            specVersion: spec.specVersion,
            specHash: specHash ?? "",
            updatedAt: nowIso(),
          }
        }
      }).doc?.revision

      return toolOk({
        runId: state.runId,
        docPath,
        dirName: resolvedDirName,
        deliveryArtifactId: deliveryRef.artifactId,
        deliveryArtifactVersion: deliveryRef.version,
        specArtifactId: specRef?.artifactId ?? null,
        specArtifactVersion: specRef?.version ?? null,
        specDriven: Boolean(spec),
        revision: revision ?? 1,
        changedChapters,
        archivedArtifactId,
        bytes: Buffer.byteLength(doc, "utf8"),
        gaps: view.gaps,
        model: {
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

/** 交付映射只入 SQLite；写失败时返回 null，由调用方转 E_RUNSTORE_UNAVAILABLE。 */
function recordDeliveryArtifact(
  root: string,
  runId: string,
  delivery: Record<string, unknown>,
): { artifactId: number; version: number } | null {
  const record = insertArtifact(root, {
    runId,
    producer: "req-render",
    kind: "delivery-map",
    name: DELIVERY_MAP_NAME,
    content: JSON.stringify(delivery, null, 2),
  })
  return record ? { artifactId: record.id, version: record.version } : null
}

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
  input: {
    dirName: string
    docPath: string
    deliveryArtifactId: number
    deliveryArtifactVersion: number
    view: { gaps: Array<{ code: string }> }
    generatedAt: string
    specHash?: string
  },
): DocRunState {
  return {
    name: input.dirName,
    dir: input.dirName,
    docPath: input.docPath,
    deliveryArtifactId: input.deliveryArtifactId,
    deliveryArtifactVersion: input.deliveryArtifactVersion,
    renderedAt: previous?.renderedAt ?? input.generatedAt,
    revision: previous?.revision ?? 1,
    warnings: input.view.gaps.map((gap) => gap.code),
    specHash: input.specHash,
  }
}

export default instrumentTool("req-doc", "req-render", def)
