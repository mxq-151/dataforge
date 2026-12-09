/**
 * onto-agent 的状态机（阶段表唯一事实源）。
 *
 * 流程：
 *   load-existing → entities.plan → entities.units
 *                 → attributes.plan → attributes.units
 *                 → relations.plan → relations.units → check
 * check 失败按 issue 归属回到对应 .plan 修复，最多 CHECK_RETRY_LIMIT 次；
 * 超过后进入 blocked，不再请求 LLM。
 */
import type { GuardConfig, ParsedToolResult } from "../../shared/tools/state-guard"
import { CHECK_RETRY_LIMIT, loadOntoSession, modelHashOf } from "./lib/model-store"
import { beginRepair, createReviewBudget, recordFailedReview, type ReviewBudget } from "../../shared/lib/review-budget"

type PlanStage = "entities.plan" | "attributes.plan" | "relations.plan"

function nextPlanAfter(stage: string): string {
  if (stage === "entities") return "attributes.plan"
  if (stage === "attributes") return "relations.plan"
  return "check"
}

function issueList(result: ParsedToolResult): Array<Record<string, unknown>> {
  return Array.isArray(result.issues)
    ? (result.issues.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>)
    : []
}

/**
 * 把自检问题映射回最早的修复阶段。
 *
 * 优先使用工具给出的 ownerStage；旧问题没有该字段时按 path 判断。
 * 多个阶段同时有问题时取最早阶段，避免只修关系而留下实体错误。
 */
function issuePlanStage(result: ParsedToolResult): PlanStage {
  const issues = issueList(result)
  const owners = issues.map((issue) => String(issue.ownerStage ?? ""))
  if (owners.includes("entities.units")) return "entities.plan"
  if (owners.includes("attributes.units")) return "attributes.plan"
  if (owners.includes("relations.units")) return "relations.plan"

  const paths = issues.map((issue) => String(issue.path ?? ""))
  if (paths.some((path) => /^\/entities\/\d+(\/|$)/.test(path) && !path.includes("/attributes"))) {
    return "entities.plan"
  }
  if (paths.some((path) => path.includes("/attributes"))) return "attributes.plan"
  return "relations.plan"
}

export const ontoGuard: GuardConfig = {
  agentId: "onto-agent",
  initial: "load-existing",
  finalStage: "check",
  finalizeTool: "onto-finalize",
  // check 也允许 finalize：旧恢复点或并行 check 尚未推进时，不应把已通过
  // 的模型卡死；requireFacts 仍要求真实 checkPassed + 匹配 modelHash。
  finalizeStages: ["submit", "check"],
  labels: {
    "load-existing": "加载已有本体与草稿",
    "entities.plan": "实体类阶段规划",
    "entities.units": "实体类阶段生成",
    "attributes.plan": "属性阶段规划",
    "attributes.units": "属性阶段生成",
    "relations.plan": "关系阶段规划",
    "relations.units": "关系阶段生成",
    check: "模型自检",
    submit: "自检通过，提交结果",
    blocked: "自检连续未通过，已阻断",
    done: "完成",
  },
  notes: {
    "load-existing":
      "先调用一次 onto-load-existing 读取已有本体与当前草稿；没有发布版时该工具会返回 warning 并自动进入 entities.plan，不要重复重试。仅在复用已有概念确有必要时调用检索/推理；intent=validate_only 且有草稿时可直接进入 check。",
    "entities.plan": "调用 onto-stage-plan({stage:'entities'})；返回 units 后逐个处理，不要自行划分。",
    "entities.units":
      "unit 循环：onto-stage-context → 生成实体类片段 → onto-merge-model。全部 unit 合并完后由代码进入 attributes.plan。",
    "attributes.plan": "调用 onto-stage-plan({stage:'attributes'})；属性阶段必须基于已合并的实体模型。",
    "attributes.units":
      "unit 循环：onto-stage-context → 生成属性/自然键/枚举片段 → onto-merge-model。全部合并后进入 relations.plan。",
    "relations.plan": "调用 onto-stage-plan({stage:'relations'})；关系阶段按外键连通分量分 unit。",
    "relations.units":
      "unit 循环：onto-stage-context → 生成关系片段 → onto-merge-model。全部合并后必须 onto-check-model。",
    check:
      "调用 onto-check-model。passed=true 后只需 finalize；若要记录覆盖告警的忽略原因，可先仅用 openQuestions 调用 merge-model，不得修改实体/关系。passed=false 时按 issues[].ownerStage 回到对应 .plan 修复，最多重试 2 次，超过后 blocked。",
    submit:
      "自检已通过。若需补充 openQuestions，只调用 onto-merge-model({fragment:{openQuestions:[...]}})；不得修改实体/关系。随后立即调用 onto-finalize（ok=true），不要输出模型正文。",
    blocked: "自检在允许的重试次数内仍未通过；停止修改并输出未解决 issues。",
  },
  allowed: {
    "load-existing": ["onto-load-existing", "onto-search-resources", "onto-infer"],
    "entities.plan": ["onto-stage-plan"],
    "entities.units": ["onto-stage-context", "onto-merge-model"],
    "attributes.plan": ["onto-stage-plan"],
    "attributes.units": ["onto-stage-context", "onto-merge-model"],
    "relations.plan": ["onto-stage-plan"],
    "relations.units": ["onto-stage-context", "onto-merge-model", "onto-check-model"],
    // 自检通过后进入 submit：建模写工具保持“可见但只能返回幂等提示”。
    // deepseek 可能在收到 check 结果前已并行发出下一个 merge/context 调用；
    // 若直接从可见性中移除，harness 会报 unknown tool 并污染运行日志。
    submit: ["onto-stage-plan", "onto-stage-context", "onto-merge-model", "onto-check-model"],
    "check": ["onto-check-model", "onto-stage-plan", "onto-stage-context", "onto-merge-model"],
    blocked: [],
  },
  observe: {
    "onto-load-existing": (result) => ({
      targetStage: typeof result.targetStage === "string" ? result.targetStage : undefined,
      modelHash: typeof result.modelHash === "string" ? result.modelHash : undefined,
      counts: result.counts,
      existing: result.available === undefined ? undefined : { available: result.available, warnings: result.warnings },
    }),
    "onto-merge-model": (result) => ({
      modelHash: typeof result.modelHash === "string" ? result.modelHash : undefined,
      counts: result.counts,
      unitIndex: result.unitIndex,
      ...(result.questionsAdded !== undefined ? { checkPassed: true } : {}),
    }),
    "onto-check-model": (result, _input, facts) => {
      // ok=检查已执行；passed 才是业务结论（见 tool 返回契约）。
      const passed = result.passed === true && result.ok !== false
      return {
        checkPassed: passed,
        checkAttempts: passed ? 0 : Number(facts.checkAttempts ?? 0) + 1,
        modelHash: typeof result.modelHash === "string" ? result.modelHash : facts.modelHash,
        lastCheckIssues: Array.isArray(result.issues)
          ? result.issues.slice(0, 50).map((issue) =>
              issue && typeof issue === "object" ? { gate: "onto.check", ...(issue as Record<string, unknown>) } : issue,
            )
          : [],
      }
    },
  },
  advance: {
    "onto-load-existing": (_input, _current, result, facts) => {
      if (result.ok === false) return "load-existing"
      if (result.skipToCheck === true) return "check"
      const target = String(result.targetStage ?? facts.targetStage ?? "entities")
      if (target === "attributes") return "attributes.plan"
      if (target === "relations") return "relations.plan"
      return "entities.plan"
    },
    // 检索/推理只提供上下文，不推进阶段。
    "onto-search-resources": (_input, current) => current,
    "onto-infer": (_input, current) => current,
    "onto-stage-plan": (input, current, result) => {
      if (result.noop === true) return current
      // 自检后修复只需要在既有计划上重报问题实体/关系；若模型已经补齐产物并
      // 再次自检，应允许从 check 进入对应阶段，而不是因 current 不是 .plan 卡死。
      const stage = String(result.stage ?? (input as { stage?: unknown })?.stage ?? "")
      const units = Array.isArray(result.units) ? result.units : []
      // 自检失败后的修复：允许按 issue.ownerStage 回到任意 .plan，
      // 不能用当前阶段名限制 repair 目标（否则会卡在 attributes.plan）。
      if (current === "check" || current === "blocked" || current === "submit") {
        if (stage === "entities") return "entities.units"
        if (stage === "attributes") return "attributes.units"
        if (stage === "relations") return "relations.units"
      }
      // 模型在 .units 阶段主动请求重规划：允许回到对应 .plan。
      if (current.endsWith(".units") && current.split(".")[0] === stage) {
        return units.length === 0 ? nextPlanAfter(stage) : `${stage}.units`
      }
      // 计划阶段必须与当前阶段一致，防止从 entities.plan 直接跳到 attributes。
      const expected = current.split(".")[0]
      if (expected && stage && expected !== stage) return current
      if (!current.endsWith(".plan")) return current
      return units.length === 0 ? nextPlanAfter(stage) : `${stage}.units`
    },
    "onto-merge-model": (_input, current, result, facts) => {
      if (result.noop === true) return current
      // 自检后的 openQuestions 补充不改变模型主体，继续留在 submit 等待 finalize。
      if (result.questionsAdded !== undefined) return "submit"
      if (result.stageComplete !== true) return current
      const completed = String(result.stage ?? "")
      // 每次 UI 调用只交付目标阶段；后续阶段由用户确认后基于完整模型继续。
      if (facts.targetStage === completed) return "check"
      return nextPlanAfter(completed)
    },
    "onto-check-model": (_input, current, result, facts) => {
      if (result.noop === true) return current
      if (result.passed === true && result.ok !== false) return "submit"
      const gate = "onto.check"
      const budgets = { ...((facts.reviewBudgets as Record<string, ReviewBudget> | undefined) ?? {}) }
      const cycle = String(facts.budgetCycleKey ?? facts.objectiveKey ?? `onto:${facts.modelHash ?? "model"}`)
      let budget =
        budgets[gate] ??
        createReviewBudget({ gate, budgetCycleKey: cycle, verdictScopeHash: String(result.modelHash ?? ""), limit: CHECK_RETRY_LIMIT })
      const verdictHash = String(result.modelHash ?? `attempt:${Number(facts.checkAttempts ?? 0)}`)
      budget = recordFailedReview(budget, verdictHash)
      const exhausted = budget.repairsStarted >= budget.limit + budget.recoveryRetryUsed
      if (!exhausted) budget = beginRepair(budget)
      budgets[gate] = budget
      facts.reviewBudgets = budgets
      if (Number(facts.checkAttempts ?? 0) > CHECK_RETRY_LIMIT || exhausted) return "blocked"
      return issuePlanStage(result)
    },
  },
  blockedStages: ["blocked"],
  requireFacts: {
    finalize: (facts, context) => {
      if (facts.checkPassed !== true || typeof facts.modelHash !== "string") return false
      if (!context.sessionId) return false
      const current = loadOntoSession(context.sessionId).model
      // 不接受 facts 自报 hash：必须与当前会话态模型重算一致。
      return modelHashOf(current) === facts.modelHash
    },
  },
  finalizeHashFacts: ["modelHash"],
  reviewGates: ["onto.check"],
  reviewBudget: {
    gates: ["onto.check"],
    cycleKey: (gate, facts, objectiveKey) => String(facts.budgetCycleKey ?? objectiveKey ?? `${gate}:${String(facts.modelHash ?? "model")}`),
    verdictScopeHash: (facts) => String(facts.modelHash ?? ""),
  },
  invalidates: {
    // 仅补充 openQuestions 不改变已自检的实体/关系，observe 会保留 checkPassed；
    // 其他模型写入仍使旧检查结果失效。
    "onto-merge-model": (result, input) => {
      // noop 没有修改模型（包括被拒绝的混合写入），不得清掉已通过的检查。
      if (result.noop === true) return []
      const fragment = (input as { fragment?: Record<string, unknown> } | null)?.fragment
      const keys = fragment && typeof fragment === "object" ? Object.keys(fragment) : []
      return keys.length > 0 && keys.every(key => key === "openQuestions" || key === "specVersion")
        ? []
        : ["checkPassed", "lastCheckIssues"]
    },
  },
}
