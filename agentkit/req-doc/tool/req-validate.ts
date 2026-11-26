/**
 * S4：结构审查 + 只读图校验。输出 review-report.md / review.json，给出阻断与提示清单。
 *
 * 结构检查完全基于快照重算（不信任已落盘文档），因此改快照后重跑即可发现漂移。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import fs from "node:fs"
import { writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { validateGraph } from "../../shared/lib/ontology"
import { datasetSummary } from "../../shared/lib/dataset"
import { datasetBlockers, domainDirs, loadFromRun } from "../lib/access"
import { buildDomainView } from "../lib/model"
import { domainDocPath } from "../lib/constants"
import { deliveryMapPath, readRun, reviewsDir } from "../lib/run"
import { summarizeFindings, type Finding } from "../lib/findings"

const def = tool({
  description:
    "S4：结构审查（重算本体视图，检查文档/交付映射缺失、指标计算契约、域缺口、阻断问题），可选调用只读图校验补充建议性违规。写出 review-report.md 与 review.json（全量明细落盘）。返回体已聚合：errors 逐条、warnings 按 code 合并计数+样例，完整清单读 reviewJsonPath。",
  args: {
    runId: z.string().min(1).describe("req-dataset 返回的 runId"),
    domainCode: z.string().optional().describe("只审查单个主题域；缺省审查全部域"),
    checkGraph: z.boolean().optional().describe("额外调用 /ontology/v1/graph/validate 做建议性校验（不阻断）"),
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

      const findings: Finding[] = []
      for (const issue of dataset.issues) {
        findings.push({
          code: issue.code,
          severity: issue.severity === "blocking" ? "error" : "warning",
          domain: "*",
          message: issue.message,
          affects: issue.entityIds,
        })
      }

      const dirs = domainDirs(dataset)
      const targets = args.domainCode
        ? dataset.domains.filter((domain) => domain.code === args.domainCode)
        : dataset.domains
      if (args.domainCode && targets.length === 0) {
        return toolFail("E_DOMAIN_NOT_FOUND", `主题域 ${args.domainCode} 不在快照 ${dataset.snapshotId} 中`)
      }

      for (const domain of targets) {
        const dirName = dirs.get(domain.code) ?? domain.code
        const view = buildDomainView(dataset, domain, dirName)
        for (const gap of view.gaps) {
          findings.push({
            code: gap.code,
            severity: gap.blocking ? "error" : "warning",
            domain: domain.code,
            message: gap.question,
            affects: gap.affects,
          })
        }
        for (const question of view.questions.filter((item) => item.blocking)) {
          findings.push({
            code: "E_BLOCKING_QUESTION",
            severity: "error",
            domain: domain.code,
            message: question.question,
            affects: question.affects,
          })
        }
        const rendered = state.domains[dirName]
        if (!rendered) {
          findings.push({
            code: "E_DOMAIN_NOT_RENDERED",
            severity: "error",
            domain: domain.code,
            message: `主题域 ${domain.name} 还没有渲染产物，finalize 会被拒绝`,
          })
          continue
        }
        if (!fs.existsSync(domainDocPath(root, dirName))) {
          findings.push({
            code: "E_DOC_MISSING",
            severity: "error",
            domain: domain.code,
            message: `文档不存在：${domainDocPath(root, dirName)}`,
          })
        }
        if (!fs.existsSync(deliveryMapPath(root, state.runId, dirName))) {
          findings.push({
            code: "E_DELIVERY_MAP_MISSING",
            severity: "error",
            domain: domain.code,
            message: `交付映射不存在：${deliveryMapPath(root, state.runId, dirName)}`,
          })
        }
      }

      let graph: Record<string, unknown> = { checked: false }
      if (args.checkGraph) {
        // 后端 stored 模式要求 entityIds / entityTypes / domainCode 至少一个选择器：
        // 指定域时用 domainCode；审查全部域时改用快照里的实体类型去重集，避免 E_INVALID_REQUEST。
        const entityTypes = args.domainCode
          ? undefined
          : [...new Set(dataset.entities.map((entity) => entity.entityType))].filter(Boolean)
        const graphResult = await validateGraph({
          projectKey: state.projectKey,
          domainCode: args.domainCode,
          entityTypes: entityTypes?.length ? entityTypes : undefined,
          includeShared: true,
        })
        if (graphResult.status === "ok") {
          const payload = graphResult.data
          const violations = [
            ...(payload.violations ?? []),
            ...(payload.ruleViolations ?? []),
          ]
          for (const violation of violations) {
            findings.push({
              code: "E_GRAPH_VIOLATION",
              severity: "warning",
              domain: args.domainCode ?? "*",
              message: String(violation.message ?? violation.description ?? JSON.stringify(violation)),
            })
          }
          graph = {
            checked: true,
            selector: args.domainCode ? { domainCode: args.domainCode } : { entityTypes },
            resultState: payload.resultState ?? "unknown",
            violations: violations.length,
            requirements: payload.requirements ?? [],
            notCovered: payload.notCovered ?? [],
          }
        } else {
          findings.push({
            code: "E_GRAPH_UNAVAILABLE",
            severity: "warning",
            domain: "*",
            message: `只读图校验不可用（${graphResult.code}）：${graphResult.message}；本次审查仅覆盖结构检查`,
          })
          graph = { checked: false, status: graphResult.status, code: graphResult.code }
        }
      }

      const blocking = findings.filter((item) => item.severity === "error")
      const warnings = findings.filter((item) => item.severity === "warning")
      const summary = summarizeFindings(findings)
      const reportDir = reviewsDir(root, state.runId)
      const reportPath = path.join(reportDir, "review-report.md")
      const reviewJsonPath = path.join(reportDir, "review.json")
      writeJsonAtomic(reviewJsonPath, {
        at: new Date().toISOString(),
        dataset: datasetSummary(dataset),
        pass: blocking.length === 0,
        blocking: blocking.length,
        warnings: warnings.length,
        findings,
        graph,
      })
      writeTextAtomic(reportPath, renderReview(state.runId, dataset.snapshotId, blocking, warnings, graph))

      return toolOk({
        runId: state.runId,
        pass: blocking.length === 0,
        blocking: blocking.length,
        warnings: warnings.length,
        errors: summary.errors,
        errorTotal: summary.errorTotal,
        warningGroups: summary.warningGroups,
        warningsTotal: summary.warningsTotal,
        reportPath,
        reviewJsonPath,
        graph,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-validate", def)

function renderReview(
  runId: string,
  snapshotId: string,
  blocking: Finding[],
  warnings: Finding[],
  graph: Record<string, unknown>,
): string {
  const lines = [
    "# 需求文档审查报告",
    "",
    `- run：${runId}`,
    `- 快照：${snapshotId}`,
    `- 结论：${blocking.length === 0 ? "通过（仍有提示项时请阅读下方）" : "不通过"}`,
    `- 阻断 ${blocking.length} 项，提示 ${warnings.length} 项`,
    "",
  ]
  lines.push("## 阻断项", "")
  if (blocking.length === 0) lines.push("无。")
  for (const finding of blocking) lines.push(`- [${finding.code}]（${finding.domain}）${finding.message}`)
  lines.push("", "## 提示项", "")
  if (warnings.length === 0) lines.push("无。")
  for (const finding of warnings) lines.push(`- [${finding.code}]（${finding.domain}）${finding.message}`)
  lines.push("", "## 只读图校验", "", "```json", JSON.stringify(graph, null, 2), "```", "")
  return lines.join("\n")
}
