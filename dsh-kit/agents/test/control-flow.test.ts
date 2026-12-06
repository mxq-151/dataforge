import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runCodedAgent } from "../../shared/runner"
import { dataGuard } from "../data-agent/state"
import { taskGuard } from "../task-agent/state"
import { docsGuard } from "../docs-agent/state"
import { resetStateForTest, loadStateRecord } from "../../shared/tools/state-guard"
import { saveSessionBrief, resetSessionBriefStoreForTest, type SessionBrief } from "../../shared/lib/session-brief"
import { createReviewBudget } from "../../shared/lib/review-budget"
import { buildRunIdentity } from "../../shared/lib/run-identity"

const sessions: Array<{ id: string; guard: typeof dataGuard }> = []
function session(prefix: string, guard: typeof dataGuard): string {
  const id = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  sessions.push({ id, guard })
  return id
}

afterEach(() => {
  for (const item of sessions.splice(0)) resetStateForTest(item.id, item.guard)
  resetSessionBriefStoreForTest()
})

describe("TurnOutcome 主 agent 控制流", () => {
  it("data-agent 离线查询意图直接 unsupported，不调用 LLM/工具，不写状态", async () => {
    const id = session("data-unsupported", dataGuard)
    let llmCalls = 0
    const result = await runCodedAgent({
      agentId: "data-agent",
      sessionId: id,
      workspace: "/tmp",
      input: { question: "查询最近订单销售额" },
      llm: async () => {
        llmCalls += 1
        return "{}"
      },
    })
    expect(llmCalls).toBe(0)
    expect(result.outcome?.outcome).toBe("unsupported")
    expect(result.status).toBe("failed")
    expect(result.error?.code).toBe("E_UNSUPPORTED")
    expect(loadStateRecord(id, dataGuard)).toEqual({ state: "interpret", facts: {} })
  })

  it("task-agent 缺任务引用返回 needs_input；回答后恢复 pendingIntent", async () => {
    const id = session("task-clarify", taskGuard)
    let llmCalls = 0
    const first = await runCodedAgent({
      agentId: "task-agent",
      sessionId: id,
      workspace: "/tmp",
      input: { text: "帮我诊断这个失败任务为什么这么慢" },
      llm: async () => {
        llmCalls += 1
        return "{}"
      },
    })
    expect(first.outcome?.outcome).toBe("needs_input")
    expect(first.status).toBe("blocked")
    expect((first.output as { question: string }).question).toContain("taskInstanceId")
    expect(first.outcome && "resumeToken" in first.outcome ? first.outcome.resumeToken : undefined).toMatch(/^rt_/)
    expect(llmCalls).toBe(0)
    const pending = loadStateRecord(id, taskGuard).facts.pendingIntent
    expect(pending).toBeTruthy()

    const second = await runCodedAgent({
      agentId: "task-agent",
      sessionId: id,
      workspace: "/tmp",
      input: { taskInstanceId: "task-123", text: "task-123" },
      llm: async () => JSON.stringify({ action: "tool", tool: "tele-resolve", input: { taskInstanceId: "task-123" } }),
    })
    // 恢复意图后进入真实状态机；脚本只执行一步，后续 LLM 未提供会失败，但 pending 已清除。
    expect(second.intent?.disposition).toBe("execute")
    expect(second.intent?.scope.taskRef).toMatchObject({ taskInstanceId: "task-123" })
    expect(loadStateRecord(id, taskGuard).facts.pendingIntent).toBeUndefined()
  })

  it("explain 在无历史 brief 时允许结束为 answered，不调用 finalize、不写 done", async () => {
    const id = session("docs-explain", docsGuard)
    const result = await runCodedAgent({
      agentId: "docs-agent",
      sessionId: id,
      workspace: "/tmp",
      input: { requestText: "解释一下当前文档流程的结论" },
      noResume: true,
      llm: async () => JSON.stringify({ action: "finish", summary: "当前需求审查已通过，设计尚未开始。" }),
    })
    expect(result.outcome?.outcome).toBe("answered")
    expect(result.status).toBe("completed")
    expect(result.output).toMatchObject({ kind: "answered" })
    expect(loadStateRecord(id, docsGuard).state).toBe("intake")
  })

  it("handoff 返回结构化信封，不进入执行状态机", async () => {
    const id = session("docs-handoff", docsGuard)
    const result = await runCodedAgent({
      agentId: "docs-agent",
      sessionId: id,
      workspace: "/tmp",
      input: { requestText: "把这份文档交给 code-agent 编码", docPath: "docs/sales/sales_开发需求.md" },
      llm: async () => {
        throw new Error("handoff 不应调用 LLM")
      },
    })
    expect(result.outcome?.outcome).toBe("handed_off")
    const handoff = (result.output as { kind: string; handoff: Record<string, unknown> }).handoff
    expect(handoff).toMatchObject({
      fromAgentId: "docs-agent",
      toAgentId: "code-agent",
      sourceSessionId: id,
    })
    expect(loadStateRecord(id, docsGuard).state).toBe("intake")
  })

  it("候选 30～59 分：返回编号确认问题，不写恢复阶段、不调用 LLM；回复编号后按候选恢复", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "resume-confirm-"))
    const oldSession = `resume-old-${Date.now()}`
    const newSession = session("resume-new", docsGuard)
    const now = new Date().toISOString()
    const identity = buildRunIdentity({
      hostKey: "mock-host",
      tenantId: "t1",
      userKey: "u-resume",
      projectRoot: workspace,
      directory: workspace,
      sessionId: oldSession,
    })
    const brief: SessionBrief = {
      briefId: "brief-resume-confirm",
      schemaVersion: 1,
      source: { sessionId: oldSession, agentId: "docs-agent", createdAt: now, updatedAt: now, trigger: "checkpoint" },
      identity: {
        hostKey: identity.hostKey,
        tenantId: identity.tenantId,
        userKey: identity.userKey,
        projectCode: identity.projectCode,
        projectRoot: identity.projectRoot,
        directory: identity.directory,
      },
      objectiveKey: "obj-resume",
      runStatus: "running",
      taskType: "req-doc",
      scope: { domain: "sales" },
      phase: "writing",
      facts: { artifactPath: "docs/sales/sales_开发需求.md", objectiveKey: "obj-resume" },
      reviewBudgets: { "docs.req": createReviewBudget({ gate: "docs.req", budgetCycleKey: "cycle-resume" }) },
      artifacts: [],
      openIssues: [],
      decisions: [],
      rejected: [],
      nextActions: [],
      stale: false,
      staleReasons: [],
      omitted: {},
    }
    saveSessionBrief(brief)

    let llmCalls = 0
    const first = await runCodedAgent({
      agentId: "docs-agent",
      sessionId: newSession,
      workspace,
      userKey: "u-resume",
      tenantId: "t1",
      hostKey: "mock-host",
      input: { requestText: "继续", domain: "sales", taskType: "req-doc" },
      llm: async () => {
        llmCalls += 1
        return "{}"
      },
    })
    expect(llmCalls).toBe(0)
    expect(first.outcome?.outcome).toBe("needs_input")
    expect(first.recovery).toBeUndefined()
    expect((first.output as { question: string }).question).toMatch(/1\. \[docs-agent\]/)
    expect(loadStateRecord(newSession, docsGuard).state).toBe("intake")
    expect(loadStateRecord(newSession, docsGuard).facts.recoveredFromSession).toBeUndefined()

    // 用户回复编号：pendingIntent 带候选列表，applyIntentAnswer 选中后继续执行。
    const second = await runCodedAgent({
      agentId: "docs-agent",
      sessionId: newSession,
      workspace,
      userKey: "u-resume",
      tenantId: "t1",
      hostKey: "mock-host",
      input: { requestText: "1" },
      llm: async () => {
        throw new Error("stop-after-confirm")
      },
    })
    expect(second.status).toBe("failed")
    const state = loadStateRecord(newSession, docsGuard)
    expect(state.state).toBe("writing")
    expect(state.facts.recoveredFromSession).toBe(oldSession)
    expect(state.facts.objectiveKey).toMatch(/^obj_/)

    resetStateForTest(oldSession, docsGuard)
    fs.rmSync(workspace, { recursive: true, force: true })
  })
})
