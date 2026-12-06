// @ts-nocheck
/** DSH 专用 run 初始化：只补审查预算与 objective 元数据，不重写旧 runner。 */
import { loadStateRecord, replaceStageState } from "../../../agentkit/agents/shared/state-guard"
import { createReviewBudget } from "../../../agentkit/agents/shared/review-budget"
import { budgetCycleKeyOf } from "../../../agentkit/agents/shared/run-identity"
import { docsGuard } from "../../../agentkit/agents/docs-agent/state"

export function ensureDocsRunInitialized(sessionId, objectiveKey) {
  const record = loadStateRecord(sessionId, docsGuard)
  const facts = { ...record.facts }
  let changed = false
  if (objectiveKey && facts.objectiveKey !== objectiveKey) {
    facts.objectiveKey = objectiveKey
    changed = true
  }
  const budgets = { ...(facts.reviewBudgets ?? {}) }
  for (const gate of docsGuard.reviewBudget?.gates ?? []) {
    if (budgets[gate]) continue
    const docPath = String(facts.docPath ?? facts.artifactPath ?? "doc")
    const cycle = objectiveKey
      ? budgetCycleKeyOf({ objectiveKey, gate, docPath })
      : String(facts.budgetCycleKey ?? `${gate}:${docPath}`)
    budgets[gate] = createReviewBudget({
      gate,
      budgetCycleKey: cycle,
      verdictScopeHash: String(facts.docHash ?? ""),
    })
    changed = true
  }
  if (changed) replaceStageState(sessionId, docsGuard, record.state, { ...facts, reviewBudgets: budgets })
  return loadStateRecord(sessionId, docsGuard)
}
