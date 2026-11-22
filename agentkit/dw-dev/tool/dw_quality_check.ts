/**
 * dw_quality_check：DQC 样例规则执行（设计文档 3.6 / 5.3）。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { procsRoot } from "../../shared/lib/procs"
import { contractPath } from "../lib/constants"
import { loadContract } from "../lib/contract"
import { checkQuality, defaultSampleDir } from "../lib/quality"
import { writeJsonReport } from "../lib/artifacts"
import { fail, findingSummary, ok, resolveRoot, verdictOf } from "../lib/toolkit"

export default tool({
  description:
    "DQC 样例校验：按契约 quality_rules 执行 pk_unique/row_count_fluctuation/null_rate/value_range；" +
    "reconcile 样例模式跳过。无样例返回 unverified（G6 不通过，仅 --force 放行）。",
  args: {
    runId: z.string().optional(),
    contractPath: z.string().optional(),
    sampleDir: z.string().optional(),
    write: z.boolean().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = args.runId ?? ""
      const contractFile = args.contractPath ?? (runId ? contractPath(root, runId) : "")
      const { contract, findings: readFindings } = loadContract(root, runId)
      if (!contract) return ok({ action: "quality_check", passed: false, findings: findingSummary(readFindings) })
      void contractFile
      const sampleDir = args.sampleDir ?? (runId ? defaultSampleDir(root, runId) : `${procsRoot(root)}/runs/sample`)
      const { results, findings } = checkQuality(contract, sampleDir)
      const reportPath = args.write !== false && runId
        ? writeJsonReport(root, runId, "quality_report.json", { generatedAt: new Date().toISOString(), results })
        : null
      return ok({
        action: "quality_check",
        verdict: verdictOf(findings),
        passed: findings.every((finding) => finding.level !== "blocker"),
        unverified: findings.filter((finding) => finding.code === "Q02_QUALITY_SAMPLE").length,
        results,
        reportPath,
        findings: findingSummary(findings, 30),
      })
    } catch (error) {
      return fail(error)
    }
  },
})
