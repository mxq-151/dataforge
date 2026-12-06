/**
 * 统一审查/修复预算（设计 §5.7.4）。
 *
 * 预算是 objective + gate + budgetCycleKey 维度的不可跨 session 重置计数。
 * 文件 hash 变化只改变 verdictScopeHash，不改变 budgetCycleKey。
 */

export interface ReviewBudget {
  gate: string
  limit: number
  failedReviews: number
  repairsStarted: number
  recoveryRetryUsed: number
  budgetCycleKey: string
  verdictScopeHash: string
  lastVerdictHash: string | null
  reviewGeneration?: number
  lastAggregatedGeneration?: number
  supersedesCycleKey?: string
}

export const DEFAULT_REVIEW_LIMIT = 1

export function createReviewBudget(input: {
  gate: string
  budgetCycleKey: string
  verdictScopeHash?: string
  limit?: number
}): ReviewBudget {
  return {
    gate: input.gate,
    limit: input.limit ?? DEFAULT_REVIEW_LIMIT,
    failedReviews: 0,
    repairsStarted: 0,
    recoveryRetryUsed: 0,
    budgetCycleKey: input.budgetCycleKey,
    verdictScopeHash: input.verdictScopeHash ?? "",
    lastVerdictHash: null,
    reviewGeneration: 0,
  }
}

export function remainingRepairs(budget: ReviewBudget): number {
  return Math.max(0, budget.limit + budget.recoveryRetryUsed - budget.repairsStarted)
}

export function canEnterRepair(budget: ReviewBudget): boolean {
  return remainingRepairs(budget) > 0
}

/** 聚合失败时记一次完整审查；同一 generation/scopeHash 幂等。 */
export function recordFailedReview(budget: ReviewBudget, verdictHash: string): ReviewBudget {
  if (budget.lastVerdictHash === verdictHash) return budget
  return {
    ...budget,
    failedReviews: budget.failedReviews + 1,
    lastVerdictHash: verdictHash,
  }
}

/** 实际进入修复阶段时记账；reviewGeneration 防止同一 dispatch 重复返还。 */
export function beginRepair(budget: ReviewBudget, generation?: number): ReviewBudget {
  if (generation !== undefined && budget.lastAggregatedGeneration === generation) return budget
  return {
    ...budget,
    repairsStarted: budget.repairsStarted + 1,
    ...(generation !== undefined ? { lastAggregatedGeneration: generation } : {}),
  }
}

export function grantRecoveryRetry(budget: ReviewBudget): ReviewBudget {
  if (budget.recoveryRetryUsed >= 1) return budget
  return { ...budget, recoveryRetryUsed: 1 }
}

/** 跨 brief/run 汇总：同 gate+cycle 取最大消耗，不能取最新一份而漏掉旧 session。 */
export function mergeBudgets(
  groups: Array<Record<string, ReviewBudget> | undefined>,
): Record<string, ReviewBudget> {
  const merged: Record<string, ReviewBudget> = {}
  for (const group of groups) {
    if (!group) continue
    for (const [gate, candidate] of Object.entries(group)) {
      const key = `${gate}:${candidate.budgetCycleKey}`
      const current = merged[key]
      if (!current) {
        merged[key] = { ...candidate }
        continue
      }
      merged[key] = {
        ...current,
        failedReviews: Math.max(current.failedReviews, candidate.failedReviews),
        repairsStarted: Math.max(current.repairsStarted, candidate.repairsStarted),
        recoveryRetryUsed: Math.max(current.recoveryRetryUsed, candidate.recoveryRetryUsed),
        reviewGeneration: Math.max(current.reviewGeneration ?? 0, candidate.reviewGeneration ?? 0),
        verdictScopeHash: candidate.verdictScopeHash || current.verdictScopeHash,
        lastVerdictHash: candidate.lastVerdictHash ?? current.lastVerdictHash,
      }
    }
  }
  // 返回以 gate 为键的当前快照；同一 gate 出现多个 cycle（旧数据/范围调整）时
  // 取消耗最大的一份，绝不允许新 brief 的 0 覆盖旧 session 已用额度。
  const byGate: Record<string, ReviewBudget> = {}
  const consumption = (budget: ReviewBudget): number =>
    budget.repairsStarted * 10_000 + budget.failedReviews * 100 + budget.recoveryRetryUsed * 10 + (budget.reviewGeneration ?? 0)
  for (const budget of Object.values(merged)) {
    const current = byGate[budget.gate]
    if (!current || consumption(budget) >= consumption(current)) byGate[budget.gate] = budget
  }
  return byGate
}

export function parseBudgets(raw: unknown): Record<string, ReviewBudget> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out: Record<string, ReviewBudget> = {}
  for (const [gate, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue
    const item = value as Partial<ReviewBudget>
    if (typeof item.budgetCycleKey !== "string") continue
    out[gate] = {
      gate,
      limit: Number.isFinite(Number(item.limit)) ? Number(item.limit) : DEFAULT_REVIEW_LIMIT,
      failedReviews: Number(item.failedReviews ?? 0),
      repairsStarted: Number(item.repairsStarted ?? 0),
      recoveryRetryUsed: Number(item.recoveryRetryUsed ?? 0),
      budgetCycleKey: item.budgetCycleKey,
      verdictScopeHash: String(item.verdictScopeHash ?? ""),
      lastVerdictHash: item.lastVerdictHash ? String(item.lastVerdictHash) : null,
      reviewGeneration: Number(item.reviewGeneration ?? 0),
      lastAggregatedGeneration: item.lastAggregatedGeneration,
      supersedesCycleKey: item.supersedesCycleKey,
    }
  }
  return out
}

export function budgetsFromFacts(facts: Record<string, unknown>): Record<string, ReviewBudget> {
  return parseBudgets(facts.reviewBudgets)
}

export function budgetsToFacts(budgets: Record<string, ReviewBudget>): Record<string, unknown> {
  return { reviewBudgets: budgets }
}

/** 无法证明旧计数含义时按已耗尽处理，只能显式恢复重试。 */
export function exhaustedLegacyBudget(gate: string, budgetCycleKey: string): ReviewBudget {
  return createReviewBudget({ gate, budgetCycleKey, limit: 0 })
}
