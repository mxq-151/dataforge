/**
 * dw_ddl_check：DDL 与契约逐列比对（设计文档 3.1D / 3.4C / 5.3）。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { contractPath, DDL_DIR } from "../lib/constants"
import { loadContract } from "../lib/contract"
import { lintDdlFile, listDdlFiles, parseDdlPath } from "../lib/ddl"
import { writeJsonReport } from "../lib/artifacts"
import { fail, findingSummary, ok, resolveRoot, verdictOf } from "../lib/toolkit"

export default tool({
  description:
    "DDL 校验：方言结构解析 + 契约逐列/类型/注释/分区/引擎结构比对；结果写 `<runRoot>/dw-dev/reports/ddl_report.json`。",
  args: {
    runId: z.string().optional(),
    contractPath: z.string().optional(),
    ddlPath: z.string().optional(),
    write: z.boolean().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = args.runId ?? ""
      const contractFile = args.contractPath ?? (runId ? contractPath(root, runId) : "")
      const { contract, findings: readFindings } = loadContract(root, runId)
      if (!contract) return ok({ action: "ddl_check", passed: false, findings: findingSummary(readFindings) })

      const target = args.ddlPath ?? DDL_DIR
      const absolute = target.startsWith(root) ? target : `${root}/${target.replace(/^\//, "")}`
      const files = fs.existsSync(absolute) && fs.statSync(absolute).isFile()
        ? [target.replace(`${root}/`, "")]
        : listDdlFiles(root).filter((file) => file.startsWith(target))

      const reports = files.map((file) => {
        const info = parseDdlPath(file)
        const lint = lintDdlFile(root, file, contract)
        return {
          file,
          engine: info?.engine ?? null,
          passed: lint.every((finding) => finding.level !== "blocker"),
          issues: findingSummary(lint, 20),
          findings: lint,
        }
      })
      const all = reports.flatMap((report) => report.findings)
      const reportsFile = args.write !== false && runId
        ? writeJsonReport(root, runId, "ddl_report.json", {
            generatedAt: new Date().toISOString(),
            reports: reports.map(({ findings: _findings, ...rest }) => rest),
          })
        : null
      return ok({
        action: "ddl_check",
        checked: reports.length,
        passed: reports.filter((report) => report.passed).length,
        verdict: verdictOf(all),
        reportPath: reportsFile,
        failures: reports.filter((report) => !report.passed),
      })
    } catch (error) {
      return fail(error)
    }
  },
})
