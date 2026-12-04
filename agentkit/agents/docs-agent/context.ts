/**
 * docs-agent 的上下文管理器——文档演进链业务。
 *
 * 与通用台账的差异：
 * - distill：按子 agent 结论类型提炼骨架。稿件类只留 artifactPath/docHash/domain/summary；
 *   审查类留 passed/summary/issues（≤8）与计数，丢 metrics/cleaningRules/qaRules 大数组
 *   （它们经 guard observe 已进父 facts，跨派发引用只需要结论与问题清单）；
 * - select：文档是版本演进链，旧稿会误导（审查要核对 docHash 是否最新稿）——
 *   每个稿件类子 agent 只保留最新一条；每个审查类子 agent 保留最近两条
 *   （最新结论 + 上一次结论，便于对比修复效果；docs 守卫回退上限 1 次，
 *   所以最近的未通过审查必然在这两条之内）。
 * - buildInput：docs 的 facts 字段（artifactPath/docHash/previousIssues/…）就是通用
 *   形态，直接沿用默认实现。
 */
import { defaultContextManager, pickFields, type DistillInput, type SelectInput, type SubagentContextManager } from "../shared/context-manager"
import type { SubagentRunRecord } from "../shared/subagent-context"

/** 产出稿件/设计稿的子 agent。 */
const DOC_WRITER_AGENTS = new Set(["req-writer", "data-designer"])
/** 审查类子 agent。 */
const DOC_REVIEWER_AGENTS = new Set(["req-reviewer", "design-reviewer"])

function distillDocsOutput(input: DistillInput): { instruction?: unknown; output?: unknown } | undefined {
  if (input.status !== "completed") return undefined
  const output = input.output
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined
  const record = output as Record<string, unknown>
  switch (input.agentId) {
    case "req-writer":
      return { output: pickFields(record, { artifactPath: undefined, docHash: undefined, domain: undefined, summary: undefined }) }
    case "req-reviewer":
    case "design-reviewer":
      return {
        output: pickFields(record, {
          passed: undefined,
          summary: undefined,
          issues: 8,
          artifactPath: undefined,
          docHash: undefined,
          chapterCount: undefined,
          metricCount: undefined,
          cleaningRuleCount: undefined,
          qaRuleCount: undefined,
        }),
      }
    case "data-designer":
      return {
        output: pickFields(record, {
          artifactPath: undefined,
          docHash: undefined,
          designSummary: undefined,
          tables: 10,
        }),
      }
    default:
      // 未知子 agent：不提炼，走默认原文截断。
      return undefined
  }
}

function selectDocsHistory({ history }: SelectInput): SubagentRunRecord[] {
  const kept: SubagentRunRecord[] = []
  const writerSeen = new Set<string>()
  const reviewerCount = new Map<string, number>()
  // 从最新往回收集，保持时间线正序返回。
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const record = history[index]
    if (DOC_WRITER_AGENTS.has(record.agentId)) {
      // 稿件链：每类稿件只保留最新一条，旧版本已过时。
      if (writerSeen.has(record.agentId)) continue
      writerSeen.add(record.agentId)
    } else if (DOC_REVIEWER_AGENTS.has(record.agentId)) {
      // 审查链：最近两条（最新结论 + 上一次结论对比修复效果）。
      const count = reviewerCount.get(record.agentId) ?? 0
      if (count >= 2) continue
      reviewerCount.set(record.agentId, count + 1)
    }
    kept.push(record)
  }
  return kept.reverse()
}

export const docsContextManager: SubagentContextManager = {
  ...defaultContextManager,
  id: "docs-agent",
  distill: distillDocsOutput,
  select: selectDocsHistory,
}
