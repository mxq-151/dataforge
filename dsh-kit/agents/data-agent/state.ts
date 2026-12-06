/**
 * data-agent 的状态机（阶段表唯一事实源）。
 */
import type { GuardConfig } from "../../shared/tools/state-guard"

export const dataGuard: GuardConfig = {
  agentId: "data-agent",
  initial: "interpret",
  finalStage: "execute",
  finalizeTool: "data-finalize",
  labels: {
    interpret: "解析问题",
    "resolve-context": "解析术语与语义上下文",
    "plan-sql": "确认目标表并规划 SQL",
    validate: "静态校验只读 SQL",
    execute: "执行查询",
  },
  notes: {
    validate: "data-validate-sql 返回 E_SQL_INVALID 时状态不推进：按 errors 修正 SQL 后重新校验；未通过校验调用 data-run-sql 会被状态闸拒绝。",
    "resolve-context": "术语歧义（candidates 非空）时按候选继续或在最终答案里说明缺口；语义上下文 warnings 必须带进答案。",
  },
  allowed: {
    interpret: ["data-resolve-term"],
    "resolve-context": ["data-resolve-term", "data-semantic-context", "data-query-targets"],
    // SQL 规划完成后直接在 plan-sql 发起校验；成功后由 advance 进入 validate。
    "plan-sql": ["data-semantic-context", "data-query-targets", "data-validate-sql"],
    // 校验成功落在 validate；此时才允许执行，成功后进入 execute。
    validate: ["data-validate-sql", "data-run-sql"],
    // 执行失败/重试仍留在 execute；finalize 由 finalizeStages 自动授权。
    execute: ["data-run-sql"],
  },
  advance: {
    "data-resolve-term": "resolve-context",
    "data-semantic-context": "plan-sql",
    "data-query-targets": "plan-sql",
    "data-validate-sql": "validate",
    "data-run-sql": "execute",
  },
  finalizeStages: ["execute"],
}
