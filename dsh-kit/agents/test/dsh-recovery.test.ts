import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { beginDshDocsRun, persistDshDocsBrief } from "../docs-agent/lib/run-recovery"
import { loadStateRecord, replaceStageState, resetStateForTest } from "../../shared/tools/state-guard"
import { docsGuard } from "../docs-agent/state"
import { resetAgentkitStoreForTest } from "../../shared/lib/agentkit-store"
import { resetDshRunStoreForTest } from "../../shared/lib/dsh-run-store"
import { resetSessionBriefStoreForTest, latestSessionBrief, queryBriefs } from "../../shared/lib/session-brief"
import { createReviewBudget } from "../../shared/lib/review-budget"
import { budgetCycleKeyOf } from "../../shared/lib/run-identity"
import { recallCandidates } from "../../shared/recovery"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-dsh-recovery-"))
  process.env.DATAFORGE_HOME = root
  process.env.DATAFORGE_API_HOST = "default-host"
  resetAgentkitStoreForTest()
  resetDshRunStoreForTest()
  resetSessionBriefStoreForTest()
})

afterEach(() => {
  resetStateForTest("source", docsGuard)
  resetStateForTest("target", docsGuard)
  resetAgentkitStoreForTest()
  resetDshRunStoreForTest()
  resetSessionBriefStoreForTest()
  fs.rmSync(root, { recursive: true, force: true })
})

function runInput(sessionId: string, text = "继续上次任务", extra: Record<string, unknown> = {}) {
  return {
    dataforgeSessionId: sessionId,
    workspace: root,
    requestText: text,
    identity: {
      hostKey: "host-a",
      tenantId: "tenant-a",
      userKey: "user-a",
      projectCode: "project-a",
      projectRoot: root,
      directory: root,
    },
    ...extra,
  }
}

describe("DSH cross-session recovery", () => {
  it("inherits consumed review budgets and open issues instead of resetting", () => {
    const objectiveKey = "obj_same"
    const cycle = budgetCycleKeyOf({ objectiveKey, gate: "docs.req", docPath: "docs/a.md" })
    const budget = {
      ...createReviewBudget({ gate: "docs.req", budgetCycleKey: cycle }),
      failedReviews: 1,
      repairsStarted: 1,
      lastVerdictHash: "hash-1",
    }
    replaceStageState("source", docsGuard, "blocked", {
      objectiveKey,
      artifactPath: "docs/a.md",
      docHash: "hash-1",
      reviewBudgets: { "docs.req": budget },
      lastReviewIssues: [{ code: "E_CHAPTER", gate: "docs.req", ownerStage: "writing", message: "缺少章节" }],
    })
    const first = beginDshDocsRun(runInput("source"))
    expect(first.action.kind).toBe("blocked")
    const brief = persistDshDocsBrief({
      identity: first.identity,
      objectiveKey,
      requestText: "继续",
      runStatus: "blocked",
    })
    expect(brief).not.toBeNull()
    expect(latestSessionBrief("source", "docs-agent", first.identity)?.reviewBudgets["docs.req"].repairsStarted).toBe(1)
    const queried = queryBriefs({ identity: first.identity, directory: first.identity.directory, agentIds: ["docs-agent"] })
    expect(queried).toHaveLength(1)
    expect(queried?.[0]?.source.sessionId).toBe("source")

    // 新 session 没有本地状态；高重叠的显式 session 引用确保召回 source。
    const target = beginDshDocsRun(runInput("target", "继续上次任务", {
      runInput: { sessionId: "source" },
    }))
    // 显式 sessionId 已选定 source；预算耗尽应直接请求授权，而不是再让用户选编号。
    expect(target.action.kind).toBe("needs_input")
    expect(target.action.question).toMatch(/授权|预算/)

    const authorized = beginDshDocsRun(runInput("target", "授权恢复重试", {
      runInput: { sessionId: "source", explicitRecoveryRetry: true, text: "授权恢复重试" },
    }))
    expect(authorized.action.kind).toBe("ready")
    if (authorized.action.kind !== "ready") return
    const budgets = authorized.action.facts.reviewBudgets as Record<string, typeof budget>
    expect(budgets["docs.req"].repairsStarted).toBe(1)
    expect(budgets["docs.req"].recoveryRetryUsed).toBe(1)
    expect(authorized.action.state).toBe("writing")
  })

  it("does not auto restore old done state", () => {
    replaceStageState("source", docsGuard, "done", { summary: "finished without local artifact" })
    const first = beginDshDocsRun(runInput("source", "查看结论", { runInput: { text: "查看结论" } }))
    if (first.action.kind !== "answered") throw new Error("expected answered")
    persistDshDocsBrief({ identity: first.identity, objectiveKey: first.objectiveKey, runStatus: "completed" })

    const target = beginDshDocsRun(runInput("target", "继续上次任务", {
      runInput: { sessionId: "source", text: "继续上次任务" },
    }))
    // 显式选择已完成会话只能回答，不能把 target 写成 done。
    if (target.action.kind === "answered") {
      expect(loadStateRecord("target", docsGuard).state).toBe("intake")
    } else {
      expect(target.action.kind).toBe("needs_input")
    }
  })

  it("prefers preloaded DSH briefs over procs.db", () => {
    replaceStageState("source", docsGuard, "done", { summary: "finished" })
    const first = beginDshDocsRun(runInput("source", "查看结论", { runInput: { text: "查看结论" } }))
    if (first.action.kind !== "answered") throw new Error("expected answered")
    persistDshDocsBrief({ identity: first.identity, objectiveKey: first.objectiveKey, runStatus: "completed" })

    const fromDb = beginDshDocsRun(runInput("target", "继续上次任务", {
      runInput: { sessionId: "source", text: "继续上次任务" },
    }))
    expect(fromDb.action.kind).toBe("answered")

    const fromDsh = beginDshDocsRun(runInput("target", "继续上次任务", {
      runInput: { sessionId: "source", text: "继续上次任务" },
      briefs: [],
    }))
    // 权威源显式为空时不得再回读 procs.db。
    expect(fromDsh.action.kind).toBe("ready")

    const recalled = recallCandidates({
      identity: first.identity,
      input: { sessionId: "source" },
      agentId: "docs-agent",
      briefs: [],
    })
    expect(recalled).toEqual([])
  })

  it("reopens done only for an explicit revision request, not repeated completion", () => {
    replaceStageState("target", docsGuard, "done", {
      artifactPath: "docs/a.md", docHash: "h", designValidated: true,
    })
    const repeated = beginDshDocsRun(runInput("target", "你好", { runInput: { text: "你好" } }))
    expect(repeated.action.kind).toBe("answered")
    expect(loadStateRecord("target", docsGuard).state).toBe("done")

    const revised = beginDshDocsRun(runInput("target", "继续修改设计", {
      runInput: { text: "继续修改设计" },
    }))
    expect(revised.action.kind).toBe("ready")
    if (revised.action.kind === "ready") expect(revised.action.state).toBe("designing")
  })

  it("allows explicit recovery retry on the same blocked session once", () => {
    const objectiveKey = "obj_blocked"
    const cycle = budgetCycleKeyOf({ objectiveKey, gate: "docs.req", docPath: "doc" })
    replaceStageState("target", docsGuard, "blocked", {
      objectiveKey,
      reviewBudgets: {
        "docs.req": { ...createReviewBudget({ gate: "docs.req", budgetCycleKey: cycle }), repairsStarted: 1 },
      },
      lastReviewIssues: [{ code: "E_X", gate: "docs.req", ownerStage: "writing", message: "still broken" }],
    })
    const retried = beginDshDocsRun(runInput("target", "授权恢复重试"))
    expect(retried.action.kind).toBe("ready")
    if (retried.action.kind !== "ready") return
    const budgets = retried.action.facts.reviewBudgets as Record<string, { recoveryRetryUsed: number }>
    expect(budgets["docs.req"].recoveryRetryUsed).toBe(1)
    const blockedFacts = {
      ...retried.action.facts,
      reviewBudgets: {
        ...budgets,
        "docs.req": { ...budgets["docs.req"], repairsStarted: 2 },
      },
    }
    replaceStageState("target", docsGuard, "blocked", blockedFacts)
    const again = beginDshDocsRun(runInput("target", "再次授权恢复重试", {
      runInput: { explicitRecoveryRetry: true, text: "再次授权恢复重试" },
    }))
    expect(again.action.kind).toBe("blocked")
  })
})
