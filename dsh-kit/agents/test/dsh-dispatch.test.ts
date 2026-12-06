import { afterEach, beforeEach, describe, expect, it } from "vitest"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  applyDshDispatchResult,
  deriveDispatchId,
  prepareDshDispatch,
  reconcileDshDispatches,
  withParentDispatchLock,
} from "../../shared/dsh-dispatch"
import type { GuardConfig } from "../../shared/tools/state-guard"
import { loadStateRecord, resetStateForTest } from "../../shared/tools/state-guard"
import { resetAgentkitStoreForTest } from "../../shared/lib/agentkit-store"
import {
  resetDshRunStoreForTest,
  updateDshDispatchAttempt,
  listDshRecoveryBlocks,
} from "../../shared/lib/dsh-run-store"

const guard: GuardConfig = {
  agentId: "docs-agent",
  initial: "req-review",
  finalStage: "finalize",
  finalizeTool: "docs-finalize",
  allowed: { "req-review": ["docs-dispatch"], finalize: ["docs-finalize"] },
  advance: { "docs-dispatch": () => "finalize" },
  finalizeStages: ["finalize"],
}

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-dsh-dispatch-"))
  process.env.DATAFORGE_HOME = root
  resetAgentkitStoreForTest()
  resetDshRunStoreForTest()
})

afterEach(() => {
  resetStateForTest("s1", guard)
  resetAgentkitStoreForTest()
  resetDshRunStoreForTest()
  fs.rmSync(root, { recursive: true, force: true })
})

describe("dsh dispatch idempotency", () => {
  it("derives stable ids independent of object key order", () => {
    const base = {
      parentSessionId: "s1",
      parentState: "req-review",
      target: "req-reviewer",
      reviewGeneration: 0,
      scopeHash: "h1",
    }
    expect(deriveDispatchId({ ...base, instruction: { a: 1, b: [2, 3] } })).toBe(
      deriveDispatchId({ ...base, instruction: { b: [2, 3], a: 1 } }),
    )
  })

  it("applies one result once and recognizes lastDispatchId after crash", () => {
    const prepared = prepareDshDispatch({
      parentSessionId: "s1",
      parentAgentId: "docs-agent",
      parentState: "req-review",
      target: "req-reviewer",
      instruction: { text: "review" },
      reviewGeneration: 0,
      scopeHash: "h1",
      callId: "call-1",
    })
    expect(prepared.created).toBe(true)
    if (!prepared.created) return
    const outcome = { passed: true, docHash: "h1" }

    const first = applyDshDispatchResult("s1", guard, prepared.attempt, outcome, root)
    expect(first.kind).toBe("applied")
    expect(first.state).toBe("finalize")
    expect(loadStateRecord("s1", guard).facts.lastDispatchId).toBe(prepared.attempt.dispatchId)

    // 模拟 attempt 更新失败后的重放：先把状态留在“已推进”，再次 apply。
    const second = applyDshDispatchResult("s1", guard, prepared.attempt, outcome, root)
    expect(second.kind).toBe("already_applied")
    expect(loadStateRecord("s1", guard).state).toBe("finalize")
  })

  it("rejects a different dispatch when parent state changed", () => {
    const first = prepareDshDispatch({
      parentSessionId: "s1",
      parentAgentId: "docs-agent",
      parentState: "req-review",
      target: "req-reviewer",
      instruction: { text: "one" },
      reviewGeneration: 0,
      scopeHash: "h1",
      callId: "call-2",
    })
    if (!first.created) throw new Error("expected first")
    applyDshDispatchResult("s1", guard, first.attempt, { passed: true }, root)

    const second = prepareDshDispatch({
      parentSessionId: "s1",
      parentAgentId: "docs-agent",
      parentState: "req-review",
      target: "req-reviewer",
      instruction: { text: "two" },
      reviewGeneration: 0,
      scopeHash: "h1",
      callId: "call-3",
    })
    if (!second.created) throw new Error("expected second")
    const conflict = applyDshDispatchResult("s1", guard, second.attempt, { passed: false }, root)
    expect(conflict.kind).toBe("state_conflict")
    expect(loadStateRecord("s1", guard).state).toBe("finalize")
  })

  it("distinguishes a new model call from a transport replay even with same state/hash", () => {
    const base = {
      parentSessionId: "s1", parentState: "req-review", target: "req-reviewer",
      reviewGeneration: 0, scopeHash: "h1", instruction: { text: "same" },
    }
    expect(deriveDispatchId({ ...base, callId: "call-a" }))
      .toBe(deriveDispatchId({ ...base, callId: "call-a" }))
    expect(deriveDispatchId({ ...base, callId: "call-a" }))
      .not.toBe(deriveDispatchId({ ...base, callId: "call-b" }))
  })

  it("reconciles a captured result after restart and never replays an unknown writer", async () => {
    const doc = path.join(root, "doc.md")
    fs.writeFileSync(doc, "requirement")
    const docHash = crypto.createHash("sha256").update("requirement").digest("hex")
    const captured = prepareDshDispatch({
      parentSessionId: "s1", parentAgentId: "docs-agent", parentState: "req-review",
      target: "req-reviewer", instruction: { text: "review" }, reviewGeneration: 0,
      scopeHash: "h1", callId: "call-captured",
    })
    if (!captured.created) throw new Error("expected captured")
    updateDshDispatchAttempt(captured.attempt.dispatchId, {
      status: "result_captured",
      result: { passed: true, artifactPath: "doc.md", docHash },
    })
    const unknown = prepareDshDispatch({
      parentSessionId: "s1", parentAgentId: "docs-agent", parentState: "req-review",
      target: "req-writer", instruction: { text: "write" }, reviewGeneration: 0,
      scopeHash: "h1", callId: "call-unknown",
    })
    if (!unknown.created) throw new Error("expected unknown")
    updateDshDispatchAttempt(unknown.attempt.dispatchId, { status: "running" })

    const report = await reconcileDshDispatches("s1", guard, root)
    expect(report.applied).toHaveLength(1)
    expect(report.applied[0]?.state).toBe("finalize")
    expect(report.interrupted).toHaveLength(1)
    expect(report.interrupted[0]?.writer).toBe(true)
    // 成功补 apply 的 captured attempt 不留下阻断；只有结果未知的 writer 需要核查。
    expect(listDshRecoveryBlocks("s1").map(item => item.dispatchId)).toEqual([
      unknown.attempt.dispatchId,
    ])
  })

  it("recovers a running dispatch from the child session reader", async () => {
    const doc = path.join(root, "doc.md")
    fs.writeFileSync(doc, "requirement")
    const docHash = crypto.createHash("sha256").update("requirement").digest("hex")
    const prepared = prepareDshDispatch({
      parentSessionId: "s1", parentAgentId: "docs-agent", parentState: "req-review",
      target: "req-reviewer", instruction: { text: "review" }, reviewGeneration: 0,
      scopeHash: "h1", callId: "call-reader",
    })
    if (!prepared.created) throw new Error("expected running attempt")
    expect(prepared.attempt.status).toBe("running")
    const report = await reconcileDshDispatches("s1", guard, root, {
      readCaptured: async attempt => attempt.dispatchId === prepared.attempt.dispatchId
        ? { passed: true, artifactPath: "doc.md", docHash }
        : null,
    })
    expect(report.applied).toHaveLength(1)
    expect(report.interrupted).toHaveLength(0)
    expect(loadStateRecord("s1", guard).state).toBe("finalize")
  })

  it("does not apply a captured result whose artifact hash changed", async () => {
    const doc = path.join(root, "doc.md")
    fs.writeFileSync(doc, "current")
    const captured = prepareDshDispatch({
      parentSessionId: "s1", parentAgentId: "docs-agent", parentState: "req-review",
      target: "req-reviewer", instruction: { text: "review" }, reviewGeneration: 0,
      scopeHash: "h1", callId: "call-stale",
    })
    if (!captured.created) throw new Error("expected stale")
    updateDshDispatchAttempt(captured.attempt.dispatchId, {
      status: "result_captured",
      result: { passed: true, artifactPath: "doc.md", docHash: "old-hash" },
    })
    const report = await reconcileDshDispatches("s1", guard, root)
    expect(report.applied).toHaveLength(0)
    expect(report.conflicts).toHaveLength(1)
    expect(loadStateRecord("s1", guard).state).toBe("req-review")
  })

  it("serializes parent applications", async () => {
    const order: number[] = []
    await Promise.all([
      withParentDispatchLock("s1", async () => {
        await new Promise((resolve) => setTimeout(resolve, 15))
        order.push(1)
      }),
      withParentDispatchLock("s1", async () => {
        order.push(2)
      }),
    ])
    expect(order).toEqual([1, 2])
  })
})
