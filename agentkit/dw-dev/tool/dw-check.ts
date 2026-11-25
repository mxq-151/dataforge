/**
 * G3 门禁：校验 DDL / ETL / 设计文档与契约、数据集的一致性，并裁决契约能否冻结。
 *
 * `pass=true` 时把 `stages.G3.status` 写成 passed；guard 随即拒绝模型侧改写
 * `contracts/**.json`。图校验只是建议性提示，不参与阻断判定。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { renderTable } from "../../shared/lib/table"
import { validateGraph } from "../../shared/lib/ontology"
import type { GraphValidationVO } from "../../shared/lib/ontology"
import { contractPath } from "../lib/constants"
import type { DeliveryContract } from "../lib/contract"
import { loadFromRun } from "../lib/access"
import { runGate, type GraphCheck } from "../lib/gate"
import { getRun, reviewsDir, setStage, updateRun } from "../lib/state"

function violationText(raw: Record<string, unknown>): string {
  const code = String(raw.code ?? raw.rule ?? raw.ruleId ?? "").trim()
  const message = String(raw.message ?? raw.msg ?? raw.detail ?? "").trim()
  if (code || message) return [code, message].filter(Boolean).join(": ")
  return JSON.stringify(raw)
}

async function graphCheck(run: { projectKey: string; domainCode: string }): Promise<GraphCheck | undefined> {
  const result = await validateGraph({ projectKey: run.projectKey, domainCode: run.domainCode })
  if (result.status !== "ok") {
    return { status: "unavailable", message: `${result.code}: ${result.message}` }
  }
  const data = result.data as GraphValidationVO
  const violations = [...(data.violations ?? []), ...(data.ruleViolations ?? [])].map(violationText)
  return { status: "ok", violations }
}

const def = tool({
  description:
    "G3：校验契约 / DDL / ETL / 设计文档 / 数据集门禁并给出阻断项与提示。pass=true 时冻结契约（stages.G3=passed）。",
  args: {
    runId: z.string().min(1).describe("dw-dataset 返回的 runId"),
    checkGraph: z.boolean().optional().describe("额外调用后端 /graph/validate 做建议性校验"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const target = run.artifacts.contractPath ?? contractPath(root, run.dirName)
      const contract = readJson<DeliveryContract>(target)
      if (!contract) {
        return toolFail("E_CONTRACT_MISSING", `契约不存在或无法解析：${target}；请先运行 dw-contract`)
      }
      const loaded = await loadFromRun(root, run)
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset
      const graph = args.checkGraph === true ? await graphCheck(run) : undefined

      const result = runGate({ contract, dataset, artifacts: run.artifacts, graph })
      const at = nowIso()
      const reportPath = path.join(reviewsDir(root, run.runId), "review.json")
      const markdownPath = path.join(reviewsDir(root, run.runId), "review-report.md")
      const report = {
        at,
        runId: run.runId,
        projectKey: run.projectKey,
        domainCode: run.domainCode,
        snapshotId: dataset.snapshotId,
        instanceVersion: dataset.instanceVersion,
        datasetStatus: dataset.status,
        pass: result.pass,
        checks: result.checks,
        blockers: result.blockers,
        warnings: result.warnings,
        artifacts: run.artifacts,
        graph: graph ?? null,
      }
      writeJsonAtomic(reportPath, report)
      const table = (title: string, rows: string[]) =>
        rows.length === 0
          ? [`### ${title}`, "", "- 无。", ""]
          : [
              `### ${title}`,
              "",
              renderTable(["#", "内容"], rows.map((row, index) => [String(index + 1), row.replace(/\|/g, "/").replace(/\r?\n/g, " ")])),
              "",
            ]
      writeTextAtomic(
        markdownPath,
        [
          `# 数仓开发门禁报告（${run.domainCode}）`,
          "",
          `- runId：${run.runId}`,
          `- 快照：${dataset.snapshotId} / instanceVersion ${dataset.instanceVersion ?? "未知"}`,
          `- 数据集状态：${dataset.status}（完整性 ${dataset.integrity}，门禁 ${dataset.gating}）`,
          `- 裁决：${result.pass ? "通过（契约冻结）" : "阻断"}`,
          `- 时间：${at}`,
          "",
          ...table("阻断项", result.blockers),
          ...table("提示项", result.warnings),
          "",
        ].join("\n"),
      )
      updateRun(root, run.runId, (next) => {
        next.artifacts.reviewPath = reportPath
      })
      setStage(
        root,
        run.runId,
        "G3",
        result.pass ? "passed" : "failed",
        result.pass ? "门禁通过，契约冻结" : `${result.blockers.length} 个阻断项`,
        result.blockers,
      )

      return toolOk({
        runId: run.runId,
        pass: result.pass,
        checks: result.checks,
        blockers: result.blockers,
        warnings: result.warnings,
        reviewPath: reportPath,
        reportPath: markdownPath,
        contractFrozen: result.pass,
        next: result.pass ? "dw-finalize" : "修正阻断项后重跑 dw-check",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-check", def)
