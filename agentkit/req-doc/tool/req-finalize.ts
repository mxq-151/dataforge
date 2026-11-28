/**
 * S5：汇总 handoff.json v2（交付映射查看器与 dw-dev 的统一入口）。
 *
 * 只做指针聚合与存在性校验，不重写文档；未渲染的文档默认阻断，可用 allowPartial 显式放行并带回提示。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import { nowIso, writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { upsertRunMeta } from "../../shared/lib/procs"
import { insertExchange, insertRunEvent, registerDeliverable, upsertRun } from "../../shared/lib/runstore"
import { modelSummary } from "../lib/assets-load"
import { buildHandoff, type HandoffDomainInput } from "../lib/delivery"
import { handoffPath } from "../lib/constants"
import { loadFromRun, modelBlockerList } from "../lib/access"
import { lintDocBody } from "../lib/doc-lint"
import { readRun, updateRun } from "../lib/run"

const def = tool({
  description:
    "S5：把已渲染的需求文档汇总为 handoff.json v2（绝对 docPath/deliveryPath），供前端交付映射查看器与 dw-dev 读取。存在性校验失败会阻断；文档级 lint 存在 error 级 finding（计数不符/小节引用落空）时默认拒绝 finalize，可显式 force=true 放行并在 warnings 标注。",
  args: {
    runId: z.string().min(1).describe("req-model 返回的 runId"),
    allowPartial: z.boolean().optional().describe("允许在文档未渲染时汇总（会在 warnings 中列出）"),
    force: z.boolean().optional().describe("文档级 lint 存在 error 级 finding 时强制 finalize（默认拒绝；force 放行并在 warnings 标注 E_DOC_LINT_FORCED）"),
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
        return toolFail("E_MODEL_UNUSABLE", `模型清单 modelVersion=${model.modelVersion} 未通过装载断言`)
      }

      const doc = state.doc
      if (!doc) {
        if (args.allowPartial !== true) {
          return toolFail("E_DOC_NOT_RENDERED", "本次 run 尚未渲染文档；请先 req-render，或显式 allowPartial=true", {
            missing: ["doc"],
          })
        }
        return toolOk({
          runId: state.runId,
          handoffPath: null,
          docCount: 0,
          warnings: ["E_PARTIAL_HANDOFF: 文档尚未渲染"],
          model: modelSummary(model),
        })
      }
      const broken: string[] = []
      if (!fs.existsSync(doc.docPath)) broken.push(`doc: docPath ${doc.docPath}`)
      if (!fs.existsSync(doc.deliveryPath)) broken.push(`doc: deliveryPath ${doc.deliveryPath}`)
      if (broken.length > 0) {
        return toolFail("E_DELIVERY_MISSING", "已登记产物不存在，先重跑 req-render 再 finalize", { broken })
      }

      // 文档级 lint 门禁（2026-11-27）：审查未通过时编排器纪律上不 finalize，但工具层此前不设防——
      // 「强制定稿」可以带硬伤文档流入后端生成提案。这里对正文重跑 lint：error 级 finding 默认拒绝，
      // 显式 force=true 放行并在 warnings 标注（最终 handoff 可追溯）。
      let lintErrors: string[] = []
      let lintWarnings: string[] = []
      try {
        const docBody = fs.readFileSync(doc.docPath, "utf-8")
        const lintFindings = lintDocBody(docBody)
        lintErrors = lintFindings
          .filter((finding) => finding.severity === "error")
          .map((finding) => `${finding.code}: ${finding.message}`)
        lintWarnings = lintFindings
          .filter((finding) => finding.severity === "warning")
          .map((finding) => `${finding.code}: ${finding.message}`)
      } catch {
        // lint 执行失败不阻断 finalize（与 req-validate 的容错口径一致）
      }
      const forced = args.force === true
      if (lintErrors.length > 0 && !forced) {
        return toolFail(
          "E_DOC_LINT_BLOCKED",
          `文档级 lint 存在 ${lintErrors.length} 条 error：${lintErrors[0]}；先修复后重试，或显式 force=true 强制 finalize（handoff warnings 会标注）`,
          { lintErrors, lintWarnings },
        )
      }

      const finalizedAt = nowIso()
      const handoffDoc: HandoffDomainInput = {
        name: doc.name,
        code: "doc",
        dir: doc.dir,
        docPath: doc.docPath,
        deliveryPath: doc.deliveryPath,
        tableCount: model.tables.length,
        metricCount: model.metrics.length,
        weak: false,
      }
      const handoff = buildHandoff({
        runId: state.runId,
        businessName: state.businessName,
        doc: handoffDoc,
        model: modelSummary(model),
        finalizedAt,
      })
      const target = handoffPath(root)
      writeJsonAtomic(target, handoff)
      // runstore v2：handoff 交接包入账（exchanges，追加式保留全部 finalize 历史）+ 交付登记
      try {
        insertExchange(root, {
          runId: state.runId,
          kind: "handoff",
          fromAgent: "doc-orchestrator",
          toAgent: "dw-dev",
          summary: `${state.businessName}：${doc.name}（modelVersion=${model.modelVersion}，tables=${model.tables.length}，metrics=${model.metrics.length}）`,
          payload: handoff,
          refs: [doc.docPath, doc.deliveryPath],
        })
        const deliverable = registerDeliverable(root, {
          runId: state.runId,
          kit: "req-doc",
          fsPath: doc.docPath,
          kind: "requirement-doc",
          title: doc.name,
          dirName: doc.dir,
        })
        insertRunEvent(root, {
          runId: state.runId,
          kit: "req-doc",
          type: "run.finalized",
          actor: "req-finalize",
          detail: {
            handoffPath: target,
            docPath: doc.docPath,
            deliverableHash: deliverable?.contentHash ?? null,
            forced,
            lintErrors: lintErrors.length,
          },
        })
        upsertRun(root, { runId: state.runId, kit: "req-doc", businessName: state.businessName, modelVersion: model.modelVersion, status: "completed", statusReason: forced ? "finalize-forced" : "finalize" })
      } catch (error) {
        console.warn(`[req-doc] runstore finalize 写入失败：${error instanceof Error ? error.message : String(error)}`)
      }
      updateRun(root, state.runId, (next) => {
        next.finalizedAt = finalizedAt
        next.handoffPath = target
      })
      upsertRunMeta(root, state.runId, "req-doc", {
        businessName: state.businessName,
        modelVersion: model.modelVersion,
        status: "completed",
        handoffPath: target,
      })

      const warnings = [
        ...model.issues.filter((issue) => issue.severity === "warning").map((issue) => `${issue.code}: ${issue.message}`),
        ...lintWarnings.map((message) => `doc-lint ${message}`),
      ]
      if (lintErrors.length > 0 && forced) {
        warnings.push(`E_DOC_LINT_FORCED: 强制 finalize，文档级 lint 仍有 ${lintErrors.length} 条 error 未修复（${lintErrors.map((item) => item.split(":")[0]).join("、")}）`)
      }
      return toolOk({
        runId: state.runId,
        handoffPath: target,
        docPath: doc.docPath,
        deliveryPath: doc.deliveryPath,
        docCount: 1,
        model: modelSummary(model),
        warnings,
        next: "编排完成后把 docPath 与标题告知用户：需求文档由用户手动推送到后端（平台需求页或 POST /ontology/v2/requirements），推送后可用 req-requirement({ requirementId }) 查询状态与产物。agent 不代为推送。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-finalize", def, { collectUsage: true })
