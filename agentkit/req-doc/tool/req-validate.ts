/**
 * S4：结构审查 + 可选只读图校验。审查明细只入库（review / review-report 产物）。
 *
 * 结构检查完全基于清单重算（不信任已落盘文档），因此清单更新后重跑即可发现漂移。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import fs from "node:fs"
import { getLatestArtifact, insertArtifact, insertRunEvent, readArtifactContent } from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { validateGraph } from "../../shared/lib/ontology"
import { modelSummary } from "../lib/assets-load"
import { loadFromRun, modelBlockerList } from "../lib/access"
import { buildDocView } from "../lib/model"
import { readRun } from "../lib/run"
import { lintDocBody } from "../lib/doc-lint"
import { lintDocOutline } from "../lib/doc-outline"
import { lintSpecDoc } from "../lib/spec-doc-lint"
import { computeDocHash, computeSpecHash } from "../lib/spec"
import { readSpec } from "../lib/spec-io"
import { validateSpec } from "../lib/spec-validate"
import { specContextFromModel } from "../lib/align"
import { summarizeFindings, type Finding } from "../lib/findings"
import { inferForRun, inferenceQuestion, seedsFromModel, summarizeReasoning } from "../lib/reasoning"
import {
  PINNED_VERSION_EXPIRED,
  VERSION_EXPIRED_MESSAGE,
  isVersionGone,
  sanitizeVersionText,
} from "../lib/version"

const def = tool({
  description:
    "S4：结构审查（重算本体模型视图，检查文档/交付映射产物缺失、指标计算契约、数据缺口）+ 文档级确定性 lint（编号定义/§小节与章节命名引用/第 9 章阻断计数/编号复用/产出双声明/分组计数一致性）+ spec 指纹漂移（文档头与交付映射的 specVersion/specHash 落后于 spec），可选只读图校验与后端推理闭合校验（checkReasoning，建议性、按 run 固定发布版执行）。审查明细写 SQLite（kind=review / review-report）；返回体已聚合：errors 逐条、warnings 按 code 合并计数+样例，完整清单用 req-artifact 读取。",
  args: {
    runId: z.string().min(1).describe("onto-retrieve 返回的 runId"),
    checkGraph: z.boolean().optional().describe("额外调用 /ontology/v2/graph/validate 做建议性校验（不阻断）"),
    checkReasoning: z
      .boolean()
      .optional()
      .describe("额外调用后端推理引擎做 constraint-closure 校验（建议性，不阻断；按 run 固定发布版执行）"),
    strict: z.boolean().optional().describe("true 时把 spec 校验 warning 提升为 error（默认 false）"),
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
            for (const outline of lintDocOutline(docBody)) {
              findings.push({
                code: outline.code,
                severity: outline.severity,
                domain: "doc",
                message: outline.message,
                affects: outline.anchors,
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
        if (!getLatestArtifact(root, state.runId, "delivery-map", "delivery-map.json")) {
          findings.push({
            code: "E_DELIVERY_MAP_MISSING",
            severity: "error",
            domain: "*",
            message: "交付映射产物不存在（SQLite kind=delivery-map）；请先 req-render",
          })
        }
      }

      // spec 校验 + spec↔文档漂移（v4 起 spec 是唯一事实源）
      const spec = readSpec(root, state.runId)
      if (!spec) {
        findings.push({
          code: "E_SPEC_MISSING",
          severity: "error",
          domain: "spec",
          message: "缺少 spec 产物（SQLite kind=spec）；请先 req-spec-write 再渲染文档",
        })
      } else {
        const validation = validateSpec(spec, specContextFromModel(model))
        for (const issue of validation.issues) {
          findings.push({
            code: issue.code,
            severity: issue.severity === "error" || args.strict === true ? "error" : "warning",
            domain: "spec",
            message: issue.message,
            affects: issue.ref ? [issue.ref] : undefined,
          })
        }
        const storedSpecHash = spec.trace.specHash
        const actualSpecHash = computeSpecHash(spec)
        if (storedSpecHash && storedSpecHash !== actualSpecHash) {
          findings.push({
            code: "E_SPEC_HASH_DRIFT",
            severity: "error",
            domain: "spec",
            message: `specHash 与 spec 产物内容不一致：记录 ${storedSpecHash}，重算 ${actualSpecHash}`,
          })
        }
        // 交付映射同样是 spec 的投影：spec 升版后漏同步会留下旧 spec 块
        // （req-20261203-123655 round2：spec v9 而 delivery-map 仍是 v8）。
        const deliveryArtifact = getLatestArtifact(root, state.runId, "delivery-map", "delivery-map.json")
        if (deliveryArtifact) {
          try {
            const raw = readArtifactContent(root, deliveryArtifact)
            const map = raw
              ? (JSON.parse(raw) as { spec?: { specVersion?: number; specHash?: string | null } })
              : null
            if (
              map?.spec
              && (map.spec.specVersion !== spec.specVersion || (map.spec.specHash ?? null) !== actualSpecHash)
            ) {
              findings.push({
                code: "E_SPEC_HASH_DRIFT",
                severity: "error",
                domain: "delivery",
                message: `交付映射的 spec 指纹过期：delivery-map 记 specVersion=${map.spec.specVersion} specHash=${map.spec.specHash ?? "null"}，spec 实际 specVersion=${spec.specVersion} specHash=${actualSpecHash}；请调用 req-render({ scope: "header" }) 同步`,
              })
            }
          } catch {
            // 非法 JSON 已由 E_DELIVERY_MAP_* 类 finding 覆盖，这里不重复报
          }
        }
        if (docState && fs.existsSync(docState.docPath)) {
          const body = fs.readFileSync(docState.docPath, "utf-8")
          for (const drift of lintSpecDoc(body, spec)) {
            findings.push({
              code: drift.code,
              severity: drift.severity,
              domain: "doc",
              message: drift.message,
              affects: drift.anchors,
            })
          }
          const docHash = computeDocHash(body)
          const recordedDocHash = spec.trace.docHash ?? docState.docHash
          if (recordedDocHash && recordedDocHash !== docHash) {
            findings.push({
              code: "E_DOC_HASH_DRIFT",
              severity: "error",
              domain: "doc",
              message: `docHash 与文档内容不一致：记录 ${recordedDocHash}，重算 ${docHash}；文档被修改后需重新 req-render 或重新计算哈希`,
            })
          }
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
            // 图校验接口只读平台当前发布头，无法按本 run 固定发布版执行：结果仅作建议性参考，
            // 不作为本 run 的数据口径依据（文档与结构审查仍按固定版本装载）。
            note: "图校验使用平台当前发布头，仅作建议性参考；本 run 的文档口径以固定发布版的资产清单为准。",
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

      // 推理校验（建议性）：只做 constraint-closure，按 run 固定发布版执行；
      // 推导由后端存储的推理引擎完成，这里只把结论转成 warning findings。
      let reasoning: Record<string, unknown> = { checked: false }
      if (args.checkReasoning) {
        const seedInfo = seedsFromModel(model)
        if (seedInfo.seeds.length === 0) {
          reasoning = { checked: false, note: "本次装载没有可校验资产，跳过推理校验" }
        } else {
          const call = await inferForRun({
            publishVersion: model.publishVersion,
            intent: "constraint-closure",
            seeds: seedInfo.seeds,
            limit: 100,
            minConfidence: 0.9,
          })
          if (!call.ok) {
            if (call.code === "E_PUBLISH_VERSION_NOT_FOUND" || isVersionGone(call.code)) {
              return toolFail(PINNED_VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
            }
            findings.push({
              code: "E_REASONING_UNAVAILABLE",
              severity: "warning",
              domain: "*",
              message: `推理校验不可用（${call.code}）：${sanitizeVersionText(call.message)}；本次审查仅覆盖清单结构与文档 lint`,
            })
            reasoning = { checked: false, code: call.code }
          } else {
            const reasoningSummary = summarizeReasoning(call.result)
            for (const item of call.result.inferences) {
              findings.push({
                code:
                  item.rule === "RDFS_RANGE"
                    ? "W_REASONING_RANGE"
                    : item.rule === "DANGLING_REFERENCE"
                      ? "W_REASONING_DANGLING"
                      : "W_REASONING_FINDING",
                severity: "warning",
                domain: "*",
                message: inferenceQuestion(item),
                affects: item.basis,
              })
            }
            reasoning = {
              checked: true,
              counts: reasoningSummary,
              truncated: call.result.truncated,
              unknownSeeds: call.result.unknownSeeds,
              unsupported: call.result.unsupported,
              seedCoverage: `${seedInfo.seeds.length}/${seedInfo.total}`,
              note: "推理校验为建议性：按本 run 固定发布版执行，结果不阻断 finalize。",
            }
          }
        }
      }

      const blocking = findings.filter((item) => item.severity === "error")
      const warnings = findings.filter((item) => item.severity === "warning")
      const summary = summarizeFindings(findings)
      const reviewPayload = {
        at: new Date().toISOString(),
        model: modelSummary(model),
        pass: blocking.length === 0,
        blocking: blocking.length,
        warnings: warnings.length,
        findings,
        graph,
        reasoning,
      }
      // 审查明细只入 SQLite：review（JSON）与 review-report（markdown）各一版，按轮递增。
      const reviewArtifact = insertArtifact(root, {
        runId: state.runId,
        producer: "doc-reviewer",
        kind: "review",
        name: "review.json",
        content: JSON.stringify(reviewPayload, null, 2),
      })
      const reportArtifact = insertArtifact(root, {
        runId: state.runId,
        producer: "doc-reviewer",
        kind: "review-report",
        name: "review-report.md",
        content: renderReview(state.runId, blocking, warnings, graph, reasoning),
      })
      if (!reviewArtifact || !reportArtifact) {
        return toolFail("E_RUNSTORE_UNAVAILABLE", "审查产物写入 SQLite 失败；本次审查结果未入库")
      }
      try {
        insertRunEvent(root, {
          runId: state.runId,
          kit: "req-doc",
          type: "review.verdict",
          actor: "doc-reviewer",
          level: blocking.length === 0 ? "info" : "warn",
          detail: {
            round: reviewArtifact.version,
            pass: blocking.length === 0,
            blocking: blocking.length,
            warnings: warnings.length,
          },
        })
      } catch (error) {
        console.warn(`[req-doc] review 事件写入失败：${error instanceof Error ? error.message : String(error)}`)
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
        reviewArtifactId: reviewArtifact.id,
        reviewArtifactVersion: reviewArtifact.version,
        reviewReportArtifactId: reportArtifact.id,
        reviewReportArtifactVersion: reportArtifact.version,
        graph,
        reasoning,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-validate", def, { collectUsage: true })

function renderReview(
  runId: string,
  blocking: Finding[],
  warnings: Finding[],
  graph: Record<string, unknown>,
  reasoning: Record<string, unknown>,
): string {
  const lines = [
    "# 需求文档审查报告",
    "",
    `- run：${runId}`,
    // 版本号不落审查报告（会被 reviewer LLM 读取）；只声明版本已固定。
    "- 数据口径：本次运行固定使用创建 run 时的发布版（不随平台新发布切换）",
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
  lines.push("", "## 推理校验（建议性）", "", "```json", JSON.stringify(reasoning, null, 2), "```", "")
  return lines.join("\n")
}
