import { describe, expect, it } from "vitest"
import { docsContextManager } from "../docs-agent/context"
import { taskContextManager } from "../task-agent/context"
import { defaultContextManager } from "../../shared/context-manager"
import { getCodedAgent } from "../../shared/registry"
import {
  loadSubagentHistory,
  recordSubagentRun,
  resetSubagentContextForTest,
  type SubagentRunRecord,
} from "../../shared/lib/subagent-context"

/** 便捷构造：seq 按出现顺序自动编号。 */
function rec(agentId: string, seq: number, output: unknown = {}, status: SubagentRunRecord["status"] = "completed"): SubagentRunRecord {
  return { seq, agentId, parentAgentId: "docs-agent", status, output, at: new Date().toISOString() }
}

describe("docs-agent 上下文管理器（文档演进链）", () => {
  it("distill：稿件类只留路径/hash/domain/summary，审查类留结论与 issues 计数、丢大数组", () => {
    const writer = docsContextManager.distill({
      agentId: "req-writer",
      status: "completed",
      output: { artifactPath: "docs/a.md", docHash: "h1", domain: "sales", summary: "初稿", noise: "应被丢弃" },
      error: null,
    })
    expect(writer?.output).toEqual({ artifactPath: "docs/a.md", docHash: "h1", domain: "sales", summary: "初稿" })

    const reviewer = docsContextManager.distill({
      agentId: "req-reviewer",
      status: "completed",
      output: {
        passed: false,
        summary: "缺规则",
        issues: Array.from({ length: 10 }, (_, i) => ({ code: `E${i}` })),
        artifactPath: "docs/a.md",
        docHash: "h1",
        chapterCount: 9,
        metrics: [{ code: "M001" }, { code: "M002" }],
        cleaningRules: [{ code: "C001" }],
        qaRules: [{ type: "not_null" }],
      },
      error: null,
    })
    const shaped = reviewer?.output as Record<string, unknown>
    expect(shaped.passed).toBe(false)
    expect(shaped.summary).toBe("缺规则")
    expect(shaped.chapterCount).toBe(9)
    // issues 截到 8 条；大数组（metrics/cleaningRules/qaRules）不进台账。
    expect(shaped.issues).toHaveLength(8)
    expect(shaped.metrics).toBeUndefined()
    expect(shaped.cleaningRules).toBeUndefined()
    expect(shaped.qaRules).toBeUndefined()

    // 失败结论不提炼（runner 兜底记 error）；未知子 agent 返回 undefined 走原文。
    expect(docsContextManager.distill({ agentId: "req-writer", status: "failed", output: null, error: { code: "E", message: "x" } })).toBeUndefined()
    expect(docsContextManager.distill({ agentId: "future-agent", status: "completed", output: { a: 1 }, error: null })).toBeUndefined()
  })

  it("select：稿件类每类只留最新一条，审查类每类留最近两条，保持时间线正序", () => {
    const history = [
      rec("req-writer", 1, { summary: "初稿" }), // 旧稿 → 裁
      rec("req-reviewer", 2, { passed: false }), // 审查 1 → 留（最近两条内）
      rec("req-writer", 3, { summary: "中间稿" }), // req-writer 非最新 → 裁
      rec("req-reviewer", 4, { passed: true }), // 审查 2 → 留
      rec("data-designer", 5, { designSummary: "分层" }), // 设计稿 → 留
      rec("req-writer", 6, { summary: "最新稿" }), // req-writer 最新 → 留
    ]
    const kept = docsContextManager.select({ target: "req-reviewer", instruction: "复审", history, facts: {} })
    expect(kept.map((item) => item.seq)).toEqual([2, 4, 5, 6])
    // 时间线正序。
    const seqs = kept.map((item) => item.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    // 空历史安全。
    expect(docsContextManager.select({ target: "req-writer", instruction: "", history: [], facts: {} })).toEqual([])
  })

  it("buildInput 沿用默认：注入 artifactPath/previousIssues/requirementSummary 等 docs facts", () => {
    const input = docsContextManager.buildInput({
      parentInput: { requestText: "写文档" },
      instruction: "修复 issues",
      facts: { artifactPath: "docs/a.md", docHash: "h1", lastReviewIssues: [{ code: "E1" }], requirementSummary: "摘要" },
    })
    expect(input).toMatchObject({
      requestText: "写文档",
      instruction: "修复 issues",
      artifactPath: "docs/a.md",
      docHash: "h1",
      previousIssues: [{ code: "E1" }],
      requirementSummary: "摘要",
    })
  })
})

describe("task-agent 上下文管理器（引擎诊断）", () => {
  it("distill：保留诊断结论骨架，evidence/gaps/rejected 截断，非诊断结论不处理", () => {
    const diag = taskContextManager.distill({
      agentId: "diag-spark",
      status: "completed",
      output: {
        category: "RESOURCE",
        rootCause: "executor OOM",
        confidence: 0.8,
        level: "task",
        evidence: Array.from({ length: 10 }, (_, i) => ({ log: `line-${i}` })),
        gaps: ["缺 GC 日志"],
        rejected: [{ category: "SKEW", reason: "各分区耗时均衡" }],
        recommendations: [{ action: "调大内存" }],
        unknowns: ["上游是否有补数"],
      },
      error: null,
    })
    const shaped = diag?.output as Record<string, unknown>
    expect(shaped.category).toBe("RESOURCE")
    expect(shaped.rootCause).toBe("executor OOM")
    // 已否决假设是诊断最关键的上下文，必须保留。
    expect(shaped.rejected).toEqual([{ category: "SKEW", reason: "各分区耗时均衡" }])
    // evidence 截到 5 条。
    expect(shaped.evidence).toHaveLength(5)
    expect(taskContextManager.distill({ agentId: "diag-spark", status: "failed", output: null, error: { code: "E", message: "x" } })).toBeUndefined()
    // 非 diag 结论契约（无 category/rootCause/evidence）→ 走默认原文。
    expect(taskContextManager.distill({ agentId: "unknown", status: "completed", output: { foo: 1 }, error: null })).toBeUndefined()
  })

  it("select：引擎诊断每引擎留最近一条（跨引擎排除假设），diag-review 全量注入", () => {
    const history = [
      rec("diag-spark", 1, { category: "A" }), // spark 旧结论 → 裁
      rec("diag-flink", 2, { category: "B" }), // flink → 留
      rec("diag-spark", 3, { category: "A2" }), // spark 最新 → 留
    ]
    const forEngine = taskContextManager.select({ target: "diag-doris", instruction: "排查 Doris", history, facts: {} })
    expect(forEngine.map((item) => item.seq)).toEqual([2, 3])
    const forReview = taskContextManager.select({ target: "diag-review", instruction: "复核", history, facts: {} })
    expect(forReview.map((item) => item.seq)).toEqual([1, 2, 3])
  })

  it("buildInput：诊断事实（mode/taskType/previousIssues），不带 docs 稿件字段", () => {
    const input = taskContextManager.buildInput({
      parentInput: { requestText: "任务变慢" },
      instruction: "排查 Spark",
      facts: { mode: "SLOW", taskType: "spark", diagnosable: "slow", artifactPath: "docs/a.md", lastReviewIssues: [{ code: "E1" }] },
    })
    expect(input).toMatchObject({
      requestText: "任务变慢",
      instruction: "排查 Spark",
      mode: "SLOW",
      taskType: "spark",
      diagnosable: "slow",
      previousIssues: [{ code: "E1" }],
    })
    expect(input.artifactPath).toBeUndefined()
    expect(input.docHash).toBeUndefined()
  })
})

describe("上下文管理器装配", () => {
  it("docs-agent / task-agent / code-agent 注册管理器，其余 agent 缺省（runner 回落 default）", () => {
    expect(getCodedAgent("docs-agent")?.contextManager?.id).toBe("docs-agent")
    expect(getCodedAgent("task-agent")?.contextManager?.id).toBe("task-agent")
    expect(getCodedAgent("code-agent")?.contextManager?.id).toBe("code-agent")
    expect(getCodedAgent("data-agent")?.contextManager).toBeUndefined()
    expect(getCodedAgent("onto-agent")?.contextManager).toBeUndefined()
    // 默认管理器：时间线直通 + 原文不提炼。
    const history = [rec("x", 1), rec("y", 2)]
    expect(defaultContextManager.select({ target: "x", instruction: "", history, facts: {} })).toEqual(history)
    expect(defaultContextManager.distill({ agentId: "x", status: "completed", output: { a: 1 }, error: null })).toBeUndefined()
    // 子 agent spec 不带管理器（不派发）。
    expect(getCodedAgent("req-writer")?.contextManager).toBeUndefined()
  })

  it("台账存储按 parentAgentId 过滤依旧生效（管理器只负责其上的业务取舍）", () => {
    const sid = `ctx-manager-${Date.now()}`
    try {
      recordSubagentRun(sid, { parentAgentId: "docs-agent", agentId: "req-writer", status: "completed", output: { summary: "文档" } })
      recordSubagentRun(sid, { parentAgentId: "task-agent", agentId: "diag-spark", status: "completed", output: { category: "A" } })
      const docsHistory = loadSubagentHistory(sid, "docs-agent")
      const taskHistory = loadSubagentHistory(sid, "task-agent")
      expect(docsHistory).toHaveLength(1)
      expect(taskHistory).toHaveLength(1)
      // 默认管理器的 select 只是直通，过滤发生在存储层。
      expect(defaultContextManager.select({ target: "req-reviewer", instruction: "", history: docsHistory, facts: {} })).toEqual(docsHistory)
    } finally {
      resetSubagentContextForTest(sid)
    }
  })
})
