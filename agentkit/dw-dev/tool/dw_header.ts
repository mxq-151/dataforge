/**
 * dw_header：代码头强校验（设计文档 3.2 / 第 6 章）。
 * 单文件 check 与全量 check_all（写 `<runRoot>/dw-dev/reports/lint_report.json`）。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { contractPath } from "../lib/constants"
import { loadContract } from "../lib/contract"
import { lintFile } from "../lib/header"
import { listCodeFiles } from "../lib/deps"
import { listDdlFiles } from "../lib/ddl"
import { parseDdlPath } from "../lib/ddl"
import { writeLintReport, summarizeReports } from "../lib/artifacts"
import { fail, ok, requireArg, resolveRoot } from "../lib/toolkit"

export default tool({
  description:
    "代码头 lint：check 单文件 / check_all 全量（code+ddl）。校验块位置、必填键、@引擎/@依赖/@程序参数/" +
    "@数据源/@指标编码/@产出表、全文 $[；全量结果写 `<runRoot>/dw-dev/reports/lint_report.json`。",
  args: {
    action: z.enum(["check", "check_all"]),
    runId: z.string().optional(),
    file: z.string().optional(),
    contractPath: z.string().optional(),
    headerOnly: z.boolean().optional(),
    includeDdl: z.boolean().optional(),
    write: z.boolean().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = args.runId ?? ""
      const contractFile = args.contractPath ?? (runId ? contractPath(root, runId) : "")
      const contract = contractFile && fs.existsSync(contractFile) ? loadContract(root, runId).contract : null

      if (args.action === "check") {
        const file = requireArg(args.file, "file")
        const relative = file.replace(/\\/g, "/")
        const ddlEngine = relative.startsWith("ddl/") ? parseDdlPath(relative)?.engine : undefined
        const report = lintFile({ root, file, contract, ddlEngine, headerOnly: args.headerOnly })
        if (args.write && runId) writeLintReport(root, runId, [report])
        return ok({ action: "check", report })
      }

      const files = [...listCodeFiles(root)]
      if (args.includeDdl !== false) files.push(...listDdlFiles(root))
      const reports = files.map((file) => {
        const ddlEngine = file.startsWith("ddl/") ? parseDdlPath(file)?.engine : undefined
        return lintFile({ root, file, contract, ddlEngine, headerOnly: args.headerOnly })
      })
      const written = args.write !== false && runId ? writeLintReport(root, runId, reports) : null
      const failures = summarizeReports(reports)
      return ok({
        action: "check_all",
        checked: reports.length,
        passed: reports.filter((report) => report.passed).length,
        failed: reports.length - reports.filter((report) => report.passed).length,
        verdict: reports.every((report) => report.passed) ? "pass" : "fail",
        reportPath: written,
        failures,
      })
    } catch (error) {
      return fail(error)
    }
  },
})
