/**
 * docs-agent 的状态机（编排器）。
 *
 * 与旧的线性流程不同，文档写作/审查/设计/设计审查由子 agent 完成，
 * 编排器只负责派发与审查闸门：
 *
 *   intake → writing → req-review ──passed──▶ designing → design-review ──passed──▶ finalize
 *               ▲          │ failed               ▲            │ failed
 *               └──────────┘ (≤1 次)              └────────────┘ (≤1 次)
 * 二次失败 → blocked（DSH turn 控制读取阶段并终止）。
 */
import fs from "node:fs"
import type { GuardConfig, ParsedToolResult } from "../../shared/tools/state-guard"
import { beginRepair, createReviewBudget, recordFailedReview, type ReviewBudget } from "../../shared/lib/review-budget"
import { budgetCycleKeyOf } from "../../shared/lib/run-identity"
import { assertDocumentPath } from "./tools/write"
import { verifyDeliveryEvidence, type DesignEvidence, type ReviewEvidence } from "./lib/evidence"

function nonEmptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0
}

function gateFor(stage: "req-review" | "design-review"): "docs.req" | "docs.design" {
  return stage === "req-review" ? "docs.req" : "docs.design"
}

function budgetFor(stage: "req-review" | "design-review", facts: Record<string, unknown>): ReviewBudget {
  const gate = gateFor(stage)
  const existing = (facts.reviewBudgets as Record<string, ReviewBudget> | undefined)?.[gate]
  if (existing) return existing
  const objectiveKey = typeof facts.objectiveKey === "string" ? facts.objectiveKey : undefined
  const docPath = String(facts.docPath ?? facts.artifactPath ?? "doc")
  const cycle = objectiveKey
    ? budgetCycleKeyOf({ objectiveKey, gate, docPath })
    : String(facts.budgetCycleKey ?? `${gate}:${docPath}`)
  return createReviewBudget({
    gate,
    budgetCycleKey: cycle,
    verdictScopeHash: String(facts.docHash ?? ""),
  })
}

function reviewOutcome(
  stage: "req-review" | "design-review",
  retryFact: "reqReviewAttempts" | "designReviewAttempts",
  repairStage: "writing" | "designing",
): (input: unknown, current: string, result: ParsedToolResult, facts: Record<string, unknown>) => string {
  return (_input, current, result, facts) => {
    if (current !== stage) return current
    const passed = result.passed === true && result.ok !== false
    const gate = gateFor(stage)
    const budgets = { ...((facts.reviewBudgets as Record<string, ReviewBudget> | undefined) ?? {}) }
    let budget = budgetFor(stage, facts)
    const scopeHash = String(result.docHash ?? facts.docHash ?? "")
    if (passed) {
      budgets[gate] = { ...budget, verdictScopeHash: scopeHash, lastVerdictHash: scopeHash || budget.lastVerdictHash }
      facts.reviewBudgets = budgets
      return stage === "req-review" ? "designing" : "finalize"
    }
    // 完整审查失败才记一轮；同一 verdict hash 幂等，重复 dispatch 不多计。
    budget = recordFailedReview(budget, scopeHash || `attempt:${Number(facts[retryFact] ?? 0)}`)
    if (budget.repairsStarted >= budget.limit + budget.recoveryRetryUsed) {
      budgets[gate] = budget
      facts.reviewBudgets = budgets
      return "blocked"
    }
    budget = beginRepair(budget)
    budgets[gate] = budget
    facts.reviewBudgets = budgets
    // 兼容旧展示字段；权威消耗以 reviewBudgets 为准。
    facts[retryFact] = budget.failedReviews
    return repairStage
  }
}

/** 审查结论里可供父 agent finalize 复用的计数与规则摘要。 */
function reviewFacts(result: Record<string, unknown>, gate: "docs.req" | "docs.design"): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const key of ["chapterCount", "metricCount", "cleaningRuleCount", "qaRuleCount"]) {
    if (result[key] !== undefined) patch[key] = result[key]
  }
  // 两类审查共用 schema，设计审查通常不回传规则数组（zod 默认 []）；
  // 空数组不能覆盖需求审查已经记录的规则摘要。
  for (const key of ["metrics", "cleaningRules", "qaRules"]) {
    if (Array.isArray(result[key]) && result[key].length > 0) patch[key] = result[key]
  }
  if (typeof result.passed === "boolean") patch.lastReviewPassed = result.passed
  if (typeof result.summary === "string") patch.lastReviewSummary = result.summary
  if (result.artifactPath !== undefined) patch.artifactPath = result.artifactPath
  if (result.docHash !== undefined) patch.docHash = result.docHash
  if (Array.isArray(result.issues)) {
    const fallbackOwner = gate === "docs.req" ? "writing" : "designing"
    patch.lastReviewIssues = result.issues.map((item) => {
      if (!item || typeof item !== "object") return item
      const issue = item as Record<string, unknown>
      return {
        ...issue,
        gate: typeof issue.gate === "string" && issue.gate ? issue.gate : gate,
        ownerStage: typeof issue.ownerStage === "string" && issue.ownerStage ? issue.ownerStage : fallbackOwner,
      }
    })
  }
  return patch
}

export const docsGuard: GuardConfig = {
  agentId: "docs-agent",
  initial: "intake",
  finalStage: "finalize",
  finalizeTool: "docs-finalize",
  labels: {
    intake: "读取需求输入",
    writing: "需求文档编写（req-writer）",
    "req-review": "需求文档审查（req-reviewer）",
    designing: "数据设计（data-designer）",
    "design-review": "设计审查（design-reviewer）",
    finalize: "提交最终文档",
    blocked: "审查未通过，已阻断",
  },
  notes: {
    writing: "调用 docs-dispatch({agentId:'req-writer', instruction}) 编写需求文档；成功后进入 req-review。",
    "req-review":
      "调用 docs-dispatch({agentId:'req-reviewer'}) 审查。passed=true → designing；passed=false → 回 writing 修复（最多一次）；二次失败将阻断。",
    designing: "调用 docs-dispatch({agentId:'data-designer'}) 完善第 8 章数据设计；成功后进入 design-review。",
    "design-review":
      "调用 docs-dispatch({agentId:'design-reviewer'}) 审查。passed=true → finalize；passed=false → 回 designing 修复（最多一次）；二次失败将阻断。",
    finalize: "两次审查均通过后，调用 docs-finalize 提交最终结构化结果；定稿后由用户或宿主显式提交需求，不允许在 finalize 阶段抢先推送旧稿。",
  },
  allowed: {
    intake: ["docs-dispatch"],
    writing: ["docs-dispatch"],
    "req-review": ["docs-dispatch", "docs-validate"],
    designing: ["docs-dispatch"],
    "design-review": ["docs-dispatch", "docs-validate"],
    finalize: ["docs-finalize"],
    // done 后只允许显式推送最后一次定稿；submit 内部仍校验 finalizedArtifact。
    done: ["docs-submit"],
  },
  observe: {
    "docs-dispatch": (result, input, facts) => {
      const agentId = (input as { agentId?: string })?.agentId
      if (agentId === "req-reviewer") {
        return {
          ...reviewFacts(result, "docs.req"),
          ...(result.reviewEvidence ? { reviewEvidence: { ...((facts.reviewEvidence as object) ?? {}), req: result.reviewEvidence } } : {}),
          // 需求审查通过后，审查摘要就是最终文档的规则摘要来源。
          ...(result.passed === true
            ? {
                metrics: nonEmptyArray(result.metrics) ? result.metrics : (facts.metrics ?? []),
                cleaningRules: nonEmptyArray(result.cleaningRules)
                  ? result.cleaningRules
                  : (facts.cleaningRules ?? []),
                qaRules: nonEmptyArray(result.qaRules) ? result.qaRules : (facts.qaRules ?? []),
              }
            : {}),
        }
      }
      if (agentId === "design-reviewer") {
        return {
          ...reviewFacts(result, "docs.design"),
          designReviewPassed: result.passed === true && result.ok !== false,
          ...(result.reviewEvidence ? { reviewEvidence: { ...((facts.reviewEvidence as object) ?? {}), design: result.reviewEvidence } } : {}),
          // 设计审查复核最终全文后同步刷新需求证据，避免 req 证据停留在设计前版本。
          ...(result.reqReviewEvidence
            ? {
                reqReviewEvidence: result.reqReviewEvidence,
                reviewEvidence: {
                  ...((facts.reviewEvidence as object) ?? {}),
                  req: result.reqReviewEvidence,
                  ...(result.reviewEvidence ? { design: result.reviewEvidence } : {}),
                },
              }
            : {}),
        }
      }
      if (agentId === "req-writer") {
        return {
          artifactPath: result.artifactPath ?? facts.artifactPath,
          docHash: result.docHash ?? facts.docHash,
          domain: result.domain ?? facts.domain,
          requirementSummary: result.summary,
          ...(result.requirementModelPath ? { requirementModelPath: result.requirementModelPath } : {}),
          ...(result.requirementModelHash ? { requirementModelHash: result.requirementModelHash } : {}),
        }
      }
      if (agentId === "data-designer") {
        return {
          artifactPath: result.artifactPath ?? facts.artifactPath,
          docHash: result.docHash ?? facts.docHash,
          designSummary: result.designSummary,
          tables: result.tables ?? facts.tables,
          // 服务端设计校验结果：finalize 必须带着它一起提交。
          designValidated: result.designValidated === true,
          designModelHash: result.designModelHash,
          ...(result.designEvidence
            ? {
                designEvidence: result.designEvidence,
                designModelPath: (result.designEvidence as DesignEvidence).modelPath,
                modelSpecValidation: (result.designEvidence as DesignEvidence).modelSpecValidation,
              }
            : {}),
          // 数仓设计产出的 DDL 清单（ddls/<engine>/），随 facts 传递并进 finalize 输出。
          ...(Array.isArray(result.ddls) && result.ddls.length > 0 ? { ddls: result.ddls } : {}),
        }
      }
      return undefined
    },
  },
  advance: {
    "docs-dispatch": (input, current, result, facts) => {
      const agentId = (input as { agentId?: string })?.agentId
      if (agentId === "req-writer") return current === "intake" || current === "writing" ? "req-review" : current
      if (agentId === "req-reviewer") {
        return reviewOutcome("req-review", "reqReviewAttempts", "writing")(input, current, result, facts)
      }
      if (agentId === "data-designer") return "design-review"
      if (agentId === "design-reviewer") {
        return reviewOutcome("design-review", "designReviewAttempts", "designing")(input, current, result, facts)
      }
      return current
    },
    // 兼容直接调用 docs-validate 的场景：不推进，仅作为审查辅助。
    "docs-validate": (_input, current) => current,
  },
  finalizeStages: ["finalize"],
  blockedStages: ["blocked"],
  requireFacts: {
    "designing": ["docHash"],
    "design-review": ["docHash"],
    finalize: (facts, context) => {
      const missing = [
        ...(facts.lastReviewPassed === true ? [] : ["lastReviewPassed:missing"]),
        ...(facts.designReviewPassed === true ? [] : ["designReviewPassed:missing-or-failed"]),
        ...(facts.designValidated === true ? [] : ["designValidated:missing"]),
        ...(typeof facts.designModelHash === "string" && facts.designModelHash
          ? []
          : ["designModelHash:missing"]),
      ]
      const docPath = String(facts.docPath ?? facts.artifactPath ?? "")
      const reviewEvidence = facts.reviewEvidence as { req?: ReviewEvidence; design?: ReviewEvidence } | undefined
      if (context.workspace && docPath) {
        missing.push(...verifyDeliveryEvidence({
          workspace: context.workspace,
          docPath,
          docHash: String(facts.docHash ?? ""),
          reviewEvidence,
          legacyReqEvidence: facts.reqReviewEvidence as ReviewEvidence | undefined,
          designEvidence: facts.designEvidence as DesignEvidence | undefined,
        }))
      } else {
        if (!reviewEvidence?.req && !facts.reqReviewEvidence) missing.push("reviewEvidence.req:missing")
        if (!reviewEvidence?.design) missing.push("reviewEvidence.design:missing")
        if (!facts.designEvidence) missing.push("designEvidence:missing")
      }
      return missing.length === 0 ? true : [...new Set(missing)]
    },
  },
  finalizeHashFacts: ["docHash", "designModelHash"],
  recoverFinalize: (facts, missing) => {
    if (!missing.some((key) => key.endsWith(":stale") || key.endsWith(":unreadable"))) return null
    const docStale = missing.some((key) => key.includes("docHash") || key.includes("docs.req") || key.includes("docs.design"))
    return {
      stage: docStale ? "req-review" : "designing",
      clear: [
        "lastReviewPassed", "designReviewPassed", "lastReviewSummary",
        "reviewEvidence", "reqReviewEvidence", "designEvidence", "designValidated",
        ...(docStale ? [] : ["designModelHash", "designModelPath"]),
      ],
      patch: {
        stale: true,
        staleReasons: [
          docStale
            ? "finalize 前文档或审查证据已变化，旧审查结论失效，必须重新审查当前文档"
            : "finalize 前设计模型或校验回执已变化，必须重新校验并审查当前模型",
        ],
      },
    }
  },
  reviewGates: ["docs.req", "docs.design"],
  reviewBudget: {
    gates: ["docs.req", "docs.design"],
    cycleKey: (gate, facts, objectiveKey) => {
      const docPath = String(facts.docPath ?? facts.artifactPath ?? "doc")
      return objectiveKey
        ? budgetCycleKeyOf({ objectiveKey, gate, docPath })
        : String(facts.budgetCycleKey ?? `${gate}:${docPath}`)
    },
    verdictScopeHash: (facts) => String(facts.docHash ?? ""),
  },
  recoveryStage: (facts, knownStages, context) => {
    const docPath = facts.docPath ?? facts.artifactPath
    if (typeof docPath === "string" && context.workspace) {
      try {
        const normalized = assertDocumentPath(docPath)
        const content = fs.readFileSync(`${context.workspace.replace(/\/$/, "")}/${normalized}`, "utf8")
        if (/^##\s*8\./m.test(content) && !/^##\s*[1-7]\./m.test(content) && knownStages.has("designing")) {
          return "designing"
        }
      } catch {
        // 文件不可读时回退写作阶段，由后续 hash/requireFacts 阻止放行。
      }
    }
    return knownStages.has("writing") ? "writing" : null
  },
  invalidates: {
    "docs-dispatch": (result, input) => {
      const agentId = (input as { agentId?: string })?.agentId
      if (agentId === "req-writer" || agentId === "data-designer") {
        // 写操作使对应阶段的旧审查结论失效；需求重写还必须使旧设计模型失效。
        return agentId === "req-writer"
          ? [
              "lastReviewPassed", "lastReviewIssues", "lastReviewSummary", "designReviewPassed",
              "designValidated", "designModelHash", "designEvidence", "designModelPath",
              "reviewEvidence", "reqReviewEvidence",
            ]
          : [
              "lastReviewPassed", "lastReviewIssues", "lastReviewSummary", "designReviewPassed",
              "reviewEvidence",
            ]
      }
      return []
    },
  },
  dispatchTargets: {
    intake: ["req-writer"],
    writing: ["req-writer"],
    "req-review": ["req-reviewer"],
    designing: ["data-designer"],
    "design-review": ["design-reviewer"],
  },
}
