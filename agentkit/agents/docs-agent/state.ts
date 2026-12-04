/**
 * docs-agent 的状态机（编排器）。
 *
 * 与旧的线性流程不同，文档写作/审查/设计/设计审查由子 agent 完成，
 * 编排器只负责派发与审查闸门：
 *
 *   intake → writing → req-review ──passed──▶ designing → design-review ──passed──▶ finalize
 *               ▲          │ failed               ▲            │ failed
 *               └──────────┘ (≤1 次)              └────────────┘ (≤1 次)
 * 二次失败 → blocked（runner 依据 facts.reviewBlocked 终止）。
 */
import type { GuardConfig, ParsedToolResult } from "../shared/state-guard"

const REVIEW_RETRY_LIMIT = 1

function nonEmptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0
}

function reviewOutcome(
  stage: "req-review" | "design-review",
  retryFact: "reqReviewAttempts" | "designReviewAttempts",
  repairStage: "writing" | "designing",
): (input: unknown, current: string, result: ParsedToolResult, facts: Record<string, unknown>) => string {
  return (_input, current, result, facts) => {
    if (current !== stage) return current
    const attempts = Number(facts[retryFact] ?? 0)
    const passed = result.passed === true && result.ok !== false
    if (passed) {
      return stage === "req-review" ? "designing" : "finalize"
    }
    // 首次失败回修复阶段；修复后第二次审查仍失败则硬阻断，不允许无限重试。
    return attempts <= REVIEW_RETRY_LIMIT ? repairStage : "blocked"
  }
}

/** 审查结论里可供父 agent finalize 复用的计数与规则摘要。 */
function reviewFacts(result: Record<string, unknown>): Record<string, unknown> {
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
  if (Array.isArray(result.issues)) patch.lastReviewIssues = result.issues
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
    finalize: "两次审查均通过后，调用 docs-finalize 提交最终结构化结果（含文档路径/hash/规则摘要）。",
  },
  allowed: {
    intake: ["docs-dispatch"],
    writing: ["docs-dispatch"],
    "req-review": ["docs-dispatch", "docs-validate"],
    designing: ["docs-dispatch"],
    "design-review": ["docs-dispatch", "docs-validate"],
    finalize: ["docs-finalize", "docs-submit"],
  },
  observe: {
    "docs-dispatch": (result, input, facts) => {
      const agentId = (input as { agentId?: string })?.agentId
      if (agentId === "req-reviewer") {
        return {
          reqReviewAttempts: Number(facts.reqReviewAttempts ?? 0) + 1,
          ...reviewFacts(result),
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
        return { designReviewAttempts: Number(facts.designReviewAttempts ?? 0) + 1, ...reviewFacts(result) }
      }
      if (agentId === "req-writer") {
        return {
          artifactPath: result.artifactPath ?? facts.artifactPath,
          docHash: result.docHash ?? facts.docHash,
          domain: result.domain ?? facts.domain,
          requirementSummary: result.summary,
        }
      }
      if (agentId === "data-designer") {
        return {
          artifactPath: result.artifactPath ?? facts.artifactPath,
          docHash: result.docHash ?? facts.docHash,
          designSummary: result.designSummary,
          tables: result.tables ?? facts.tables,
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
  dispatchTargets: {
    intake: ["req-writer"],
    writing: ["req-writer"],
    "req-review": ["req-reviewer"],
    designing: ["data-designer"],
    "design-review": ["design-reviewer"],
  },
}
