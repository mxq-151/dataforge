/**
 * code-agent 编排器的状态机（阶段表唯一事实源）。
 *
 * 编排器不再亲自写代码，流程：
 *   intake → planning → coding → app-design → review → finalize
 * - intake：code-load-doc（文档指纹 + 指标提取）；
 * - planning：code-context（资产清单）+ code-plan（计划登记与白名单/指标校验）；
 * - coding：dispatch sql-developer 写 sqls/<layer>/；
 * - app-design：dispatch job-developer 写 spark-app/flink-app/python；
 * - review：编排器全局闸门——code-check（静态一致性）+ code-plan-validate（执行计划）；
 *   不通过按缺陷位置回退（sqls/ → coding，其他 → app-design，≤1 次，二次 blocked）；
 * - finalize：汇总子 agent 文件清单与 check 结论提交。
 */
import type { GuardConfig, ParsedToolResult } from "../shared/state-guard"

const REVIEW_RETRY_LIMIT = 1

interface CheckIssueLike {
  code: string
  message: string
  severity?: string
}

/** 从 check/plan-validate 的 issues 判断回退目标：sqls/ 缺陷回 coding，其余回 app-design。 */
function fallbackStage(result: ParsedToolResult, facts: Record<string, unknown>): string {
  const issues = Array.isArray(result.issues) ? (result.issues as CheckIssueLike[]) : []
  const hasSqlIssue = issues.some((issue) => issue.message.includes("sqls/"))
  if (hasSqlIssue) return "coding"
  return facts.jobStarted ? "app-design" : "coding"
}

export const codeGuard: GuardConfig = {
  agentId: "code-agent",
  initial: "intake",
  finalStage: "finalize",
  finalizeTool: "code-finalize",
  labels: {
    intake: "读取需求文档并校验指纹",
    planning: "读取表字段并登记编码计划",
    coding: "数仓 SQL 开发（sql-developer）",
    "app-design": "作业程序开发（job-developer）",
    review: "编排器一致性闸门（code-check + 执行计划）",
    finalize: "提交最终结果",
    blocked: "闸门连续未通过，已阻断",
  },
  notes: {
    planning: "先 code-context 读取发布版资产，再 code-plan 登记计划（tables/metrics/steps）——白名单与指标校验失败（ok=false）状态不推进，按提示修正计划。",
    coding: "调用 code-dispatch({agentId:'sql-developer', instruction}) 实现计划中的 SQL 脚本；instruction 写清 plan 与文件范围。",
    "app-design": "调用 code-dispatch({agentId:'job-developer', instruction}) 实现 Spark/Flink/Python 作业与 PlanReport harness。",
    review: "编排器闸门：code-check({files: facts.files}) + code-plan-validate（若生成了 plans/plan-report.json）。ok=true → finalize；不通过 → 按缺陷位置回退（≤1 次），二次失败 blocked。",
    finalize: "汇总 facts.files 与 lastCheck，调用 code-finalize 提交 docPath/docHash/domain/plan/files/check/written。",
  },
  allowed: {
    intake: ["code-load-doc"],
    planning: ["code-context", "code-plan"],
    coding: ["code-dispatch"],
    "app-design": ["code-dispatch"],
    review: ["code-check", "code-plan-validate"],
    finalize: ["code-finalize"],
    blocked: [],
  },
  observe: {
    "code-load-doc": (result) => ({
      docPath: result.docPath,
      docHash: result.docHash,
      domain: result.domain,
      metricCodes: Array.isArray(result.metricCodes) ? result.metricCodes : [],
    }),
    "code-plan": (result) => ({
      plan: { tables: result.tables, metrics: result.metrics, steps: result.steps },
    }),
    "code-dispatch": (result, input, facts) => {
      const agentId = (input as { agentId?: string })?.agentId
      const files = Array.isArray(result.files) ? result.files : []
      const patch: Record<string, unknown> = { ...(agentId === "job-developer" ? { jobStarted: true } : {}) }
      if (agentId === "sql-developer") patch.sqlFiles = files
      if (agentId === "job-developer") patch.jobFiles = files
      patch.files = [...((facts.sqlFiles as unknown[]) ?? []), ...((facts.jobFiles as unknown[]) ?? [])]
      return patch
    },
    "code-check": (result, _input, facts) => ({
      lastCheck: result,
      reviewAttempts: Number(facts.reviewAttempts ?? 0) + 1,
    }),
    "code-plan-validate": (result, _input, facts) => ({
      lastPlanIssues: Array.isArray(result.issues) ? result.issues : [],
      reviewAttempts: Number(facts.reviewAttempts ?? 0) + 1,
    }),
  },
  advance: {
    "code-load-doc": "planning",
    "code-plan": "coding",
    "code-dispatch": (input, current, _result, _facts) => {
      const agentId = (input as { agentId?: string })?.agentId
      if (current === "coding" && agentId === "sql-developer") return "app-design"
      if (current === "app-design" && agentId === "job-developer") return "review"
      return current
    },
    "code-check": (_input, current, result, facts) => {
      if (current !== "review") return current
      if (result.ok !== false) return "finalize"
      const attempts = Number(facts.reviewAttempts ?? 0)
      return attempts <= REVIEW_RETRY_LIMIT ? fallbackStage(result, facts) : "blocked"
    },
    "code-plan-validate": (_input, current, result, facts) => {
      if (current !== "review") return current
      if (result.ok !== false) return "finalize"
      const attempts = Number(facts.reviewAttempts ?? 0)
      return attempts <= REVIEW_RETRY_LIMIT ? fallbackStage(result, facts) : "blocked"
    },
  },
  finalizeStages: ["finalize"],
  blockedStages: ["blocked"],
  dispatchTargets: {
    coding: ["sql-developer"],
    "app-design": ["job-developer"],
  },
}
