/**
 * task-agent 的上下文管理器——引擎诊断业务。
 *
 * 与通用台账的差异：
 * - distill：diag-* 的结论契约是 category/rootCause/confidence/gaps/rejected/…；
 *   evidence 数组可能很大，跨派发引用只留 ≤5 条，gaps/rejected/recommendations/
 *   unknowns 也按上限截断。rejected（已否决假设）是诊断最关键的上下文——
 *   换引擎排查时避免重复假设，必须保留。
 * - select：诊断是跨引擎排除法。派发引擎诊断时，同一引擎重跑以最新结论为准
 *   （每个 agentId 留最近一条），其它引擎的结论都要在（供排除引用）；
 *   派发 diag-review（证据复核）时全量注入——复核要核对所有引擎结论与缺口。
 * - buildInput：诊断子 agent 不需要 docs 的稿件字段（artifactPath/docHash/…），
 *   换成诊断事实：mode/taskType/diagnosable + 最近审查问题。
 */
import { defaultContextManager, pickFields, type BuildSubInputParams, type DistillInput, type SelectInput, type SubagentContextManager } from "../../shared/context-manager"
import type { SubagentRunRecord } from "../../shared/lib/subagent-context"

/** 证据复核子 agent：注入全量历史。 */
const DIAG_REVIEW_AGENT = "diag-review"

function distillDiagOutput(input: DistillInput): { instruction?: unknown; output?: unknown } | undefined {
  if (input.status !== "completed") return undefined
  const output = input.output
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined
  const record = output as Record<string, unknown>
  // 只有 diag-* 结论契约（TASK_SUBAGENT_FINALIZE_ARGS） recognizable；其它子 agent 走默认。
  if (record.category === undefined && record.rootCause === undefined && record.evidence === undefined) {
    return undefined
  }
  return {
    output: pickFields(record, {
      category: undefined,
      subCategory: undefined,
      rootCause: undefined,
      confidence: undefined,
      level: undefined,
      evidence: 5,
      gaps: 6,
      rejected: 6,
      recommendations: 4,
      unknowns: 4,
    }),
  }
}

function selectTaskHistory({ target, history }: SelectInput): SubagentRunRecord[] {
  // 复核子 agent 需要核对全部引擎结论与缺口：全量注入（存储层预算内）。
  if (target === DIAG_REVIEW_AGENT) return history
  const seen = new Set<string>()
  const kept: SubagentRunRecord[] = []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const record = history[index]
    // 每个引擎只保留最近一条结论：同引擎重跑以最新为准，旧结论作废。
    if (seen.has(record.agentId)) continue
    seen.add(record.agentId)
    kept.push(record)
  }
  return kept.reverse()
}

function buildTaskSubInput({ parentInput, instruction, facts }: BuildSubInputParams): Record<string, unknown> {
  const base = parentInput && typeof parentInput === "object" && !Array.isArray(parentInput)
    ? (parentInput as Record<string, unknown>)
    : { requestText: parentInput }
  return {
    ...base,
    instruction: instruction ?? base.instruction,
    previousIssues: facts.lastReviewIssues ?? [],
    mode: facts.mode,
    taskType: facts.taskType,
    diagnosable: facts.diagnosable,
  }
}

export const taskContextManager: SubagentContextManager = {
  ...defaultContextManager,
  id: "task-agent",
  distill: distillDiagOutput,
  select: selectTaskHistory,
  buildInput: buildTaskSubInput,
}
