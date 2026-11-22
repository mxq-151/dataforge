/**
 * dw_docs：设计文档渲染与 G7 文档校验（设计文档 3.4A / G7）。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { nowIso } from "../../shared/lib/io"
import { contractPath, metricsPath, reqSpecPath } from "../lib/constants"
import { loadContract, readMetricsFile, readReqSpec } from "../lib/contract"
import {
  buildDocs,
  contractColumnCoverage,
  currentSourceShas,
  freshnessFindings,
  matrixGaps,
  readJsonReport,
  readLintReports,
  readRenderManifest,
  renderDocsForRun,
  writeDocsReport,
} from "../lib/docs"
import { expectedCoverage } from "../lib/artifacts"
import { checkDependencies } from "../lib/deps"
import type { LintReport } from "../lib/schema"
import { fail, findingSummary, ok, resolveRoot, verdictOf } from "../lib/toolkit"

export default tool({
  description:
    "设计文档：render 生成 design-docs/00~05 并同步章节索引 docs_chapters.json（G3 后立即渲染一版供 G3.5 评审）；" +
    "check 做 G7 校验（追溯矩阵无断链、字段 100% 在契约、代码头报告 100%、DDL/DQC/scheduling 覆盖）。缺项显式写缺失，不编造。",
  args: {
    action: z.enum(["render", "check"]),
    runId: z.string(),
    contractPath: z.string().optional(),
    metricsPath: z.string().optional(),
    reqSpecPath: z.string().optional(),
    write: z.boolean().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = args.runId

      if (args.action === "render") {
        const rendered = renderDocsForRun(root, runId, { write: args.write !== false })
        if (!rendered.chapters && rendered.findings.length > 0) {
          return ok({ action: "render", passed: false, findings: findingSummary(rendered.findings) })
        }
        return ok({
          action: "render",
          written: rendered.written,
          files: Object.keys(rendered.files),
          findings: findingSummary(rendered.findings),
          manifest: rendered.manifest,
          chapters: rendered.chapters?.chapters.map((chapter) => ({
            key: chapter.key,
            status: chapter.status,
            approvalSource: chapter.approvalSource,
            autoAttempts: chapter.autoReview?.attempts ?? 0,
            escalated: Boolean(chapter.autoReview?.escalatedAt),
            anchor: chapter.anchor,
            contentSha: chapter.contentSha,
            approvedAt: chapter.approvedAt,
            stale: chapter.stale?.summary ?? [],
          })),
        })
      }

      const { contract, findings: contractFindings } = loadContract(root, runId)
      if (!contract) return ok({ action: args.action, passed: false, findings: findingSummary(contractFindings) })
      const metricsRead = readMetricsFile(args.metricsPath ?? metricsPath(root, runId))
      const reqRead = readReqSpec(args.reqSpecPath ?? reqSpecPath(root, runId))
      const lintReports = readLintReports(root, runId)
      const testReport = readJsonReport<Record<string, unknown>>(root, runId, "test_report.json")
      const ddlReport = readJsonReport<{ reports?: Array<{ file: string; passed: boolean; issues?: unknown[] }> }>(root, runId, "ddl_report.json")
      const input = {
        root,
        runId,
        contract,
        metrics: metricsRead.metrics,
        reqSpec: reqRead.reqSpec,
        lintReports,
        testReport,
        ddlReports: ddlReport?.reports ?? [],
      }
      const { files, findings } = buildDocs(input)
      void contractPath

      // G7 检查
      const coverage = contractColumnCoverage(contract, Object.values(files).join("\n"))
      const artifacts = expectedCoverage(root, contract)
      const matrix = files["00_需求追溯矩阵.md"] ?? ""
      const brokenRows = matrixGaps(matrix)
      const lintPassed = lintReports.length > 0 && lintReports.every((report: LintReport) => report.passed)
      const findingsAll = [...findings, ...freshnessFindings(root, runId, readRenderManifest(root, runId))]
      if (coverage.missing.length > 0) {
        findingsAll.push({
          level: "blocker",
          code: "G01_GATE_EXPECTED",
          rule: "文档字段覆盖",
          msg: `文档缺少 ${coverage.missing.length} 个契约字段（如 ${coverage.missing.slice(0, 3).join(",")}）`,
        })
      }
      if (!lintPassed) {
        findingsAll.push({
          level: "blocker",
          code: "G01_GATE_EXPECTED",
          rule: "代码头报告",
          msg: lintReports.length === 0 ? "没有 lint_report.json" : "存在未通过的代码头 lint",
        })
      }
      if (brokenRows.length > 0) {
        findingsAll.push({
          level: "blocker",
          code: "G01_GATE_EXPECTED",
          rule: "追溯矩阵断链",
          msg: `追溯矩阵存在 ${brokenRows.length} 行缺项`,
        })
      }
      if (!artifacts.ok) {
        findingsAll.push({
          level: "blocker",
          code: "G01_GATE_EXPECTED",
          rule: "产物覆盖",
          msg: `缺少 ${artifacts.missing.length} 个期望产物（如 ${artifacts.missing.slice(0, 3).map((item) => item.path).join(",")}）`,
        })
      }
      const dag = checkDependencies(root)
      const dagBlockers = dag.findings.filter((finding) => finding.level === "blocker")
      if (dagBlockers.length > 0) {
        findingsAll.push({
          level: "blocker",
          code: "G01_GATE_EXPECTED",
          rule: "调度/依赖一致",
          msg: `每任务 scheduling 与 @依赖 未对齐：${dagBlockers.length} 项（如 ${dagBlockers[0].msg}）`,
        })
      }
      const passed = findingsAll.every((finding) => finding.level !== "blocker")
      const report = writeDocsReport(root, runId, {
        passed,
        findings: findingsAll,
        coverageMissing: coverage.missing,
        missingArtifacts: artifacts.missing,
        sourceShas: currentSourceShas(root, runId),
        checkedAt: nowIso(),
      })
      return ok({
        action: "check",
        passed,
        verdict: verdictOf(findingsAll),
        coverageMissing: coverage.missing.length,
        missingArtifacts: artifacts.missing,
        lintPassed,
        findings: findingSummary(findingsAll, 40),
        report,
      })
    } catch (error) {
      return fail(error)
    }
  },
})
