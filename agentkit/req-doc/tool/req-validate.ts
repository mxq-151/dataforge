/**
 * S4：结构审查 + 可选只读图校验。输出 review-report.md / review.json，给出阻断与提示清单。
 *
 * 结构检查完全基于清单重算（不信任已落盘文档），因此清单更新后重跑即可发现漂移。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import fs from "node:fs"
import { writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { insertArtifact, insertRunEvent } from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { validateGraph } from "../../shared/lib/ontology"
import { modelSummary } from "../lib/assets-load"
import { loadFromRun, modelBlockerList } from "../lib/access"
import { buildDocView } from "../lib/model"
import { domainDocPath } from "../lib/constants"
import { deliveryMapPath, readRun, reviewsDir } from "../lib/run"
import { lintDocBody } from "../lib/doc-lint"
import { summarizeFindings, type Finding } from "../lib/findings"

const def = tool({
  description:
    "S4：结构审查（重算本体模型视图，检查文档/交付映射缺失、指标计算契约、数据缺口）+ 文档级确定性 lint（编号定义/§小节与章节命名引用/第 9 章计数/编号复用/产出双声明/可落地指标交付归属/除零语义覆盖），可选只读图校验。写出 review-report.md 与 review.json（全量明细落盘）。返回体已聚合：errors 逐条、warnings 按 code 合并计数+样例，完整清单读 reviewJsonPath。",
  args: {
    runId: z.string().min(1).describe("onto-retrieve 返回的 runId"),
    checkGraph: z.boolean().optional().describe("额外调用 /ontology/v2/graph/validate 做建议性校验（不阻断）"),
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

      const findings: Finding[] = []
      for (const issue of model.issues) {
        findings.push({
          code: issue.code,
          severity: issue.severity === "blocking" ? "error" : "warning",
          domain: "*",
          message: issue.message,
          affects: issue.assetIds,
        })
      }

      const view = buildDocView(model, state.doc?.dir ?? "待定")
      for (const gap of view.gaps) {
        findings.push({
          code: gap.code,
          severity: gap.blocking ? "error" : "warning",
          domain: "*",
          message: gap.question,
          affects: gap.affects,
        })
      }
      const docState = state.doc
      if (!docState) {
        findings.push({
          code: "E_DOC_NOT_RENDERED",
          severity: "error",
          domain: "*",
          message: "本次 run 还没有渲染产物，finalize 会被拒绝",
        })
      } else {
        if (!fs.existsSync(docState.docPath)) {
          findings.push({
            code: "E_DOC_MISSING",
            severity: "error",
            domain: "*",
            message: `文档不存在：${docState.docPath}`,
          })
        } else {
          // 文档级确定性 lint（2026-11-27）：本体清单只约束素材接地，叙事自洽
          // （编号/交叉引用/计数/产出归属）此前零工具校验，全部压在 reviewer 的
          // LLM 阅读上。这里用纯规则机械捕获高频硬伤，findings 与装载侧合并输出。
          try {
            const docBody = fs.readFileSync(docState.docPath, "utf-8")
            for (const lint of lintDocBody(docBody)) {
              findings.push({
                code: lint.code,
                severity: lint.severity,
                domain: "doc",
                message: lint.message,
                affects: lint.anchors,
              })
            }
          } catch (lintError) {
            findings.push({
              code: "E_DOC_LINT_FAILED",
              severity: "warning",
              domain: "doc",
              message: `文档级 lint 执行失败（不阻断）：${lintError instanceof Error ? lintError.message : String(lintError)}`,
            })
          }
        }
        if (!fs.existsSync(deliveryMapPath(root, state.runId, docState.dir))) {
          findings.push({
            code: "E_DELIVERY_MAP_MISSING",
            severity: "error",
            domain: "*",
            message: `交付映射不存在：${docState.deliveryPath}`,
          })
        }
      }

      let graph: Record<string, unknown> = { checked: false }
      if (args.checkGraph) {
        // stored 模式要求 entityIds / entityTypes / domainCode 至少一个选择器：用清单实体类型去重集。
        const entityTypes = [...new Set(["SourceEntity", "SourceField", "Metric"])]
        const graphResult = await validateGraph({
          entityTypes,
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
              domain: "*",
              message: String(violation.message ?? violation.description ?? JSON.stringify(violation)),
            })
          }
          graph = {
            checked: true,
            selector: { entityTypes },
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
      const reviewPayload = {
        at: new Date().toISOString(),
        model: modelSummary(model),
        pass: blocking.length === 0,
        blocking: blocking.length,
        warnings: warnings.length,
        findings,
        graph,
      }
      writeJsonAtomic(reviewJsonPath, reviewPayload)
      writeTextAtomic(reportPath, renderReview(state.runId, model.modelVersion, blocking, warnings, graph))
      // runstore v2：审查明细按轮追加（版本自动递增，根治 round1 被 round2 冲掉）+ verdict 里程碑
      try {
        const reviewArtifact = insertArtifact(root, {
          runId: state.runId,
          producer: "doc-reviewer",
          kind: "review",
          name: "review.json",
          content: JSON.stringify(reviewPayload, null, 2),
        })
        insertRunEvent(root, {
          runId: state.runId,
          kit: "req-doc",
          type: "review.verdict",
          actor: "doc-reviewer",
          level: blocking.length === 0 ? "info" : "warn",
          detail: {
            round: reviewArtifact?.version ?? null,
            pass: blocking.length === 0,
            blocking: blocking.length,
            warnings: warnings.length,
          },
        })
      } catch (error) {
        console.warn(`[req-doc] review 产物入库失败：${error instanceof Error ? error.message : String(error)}`)
      }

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
  modelVersion: number,
  blocking: Finding[],
  warnings: Finding[],
  graph: Record<string, unknown>,
): string {
  const lines = [
    "# 需求文档审查报告",
    "",
    `- run：${runId}`,
    `- 状态修订：${modelVersion}`,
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
