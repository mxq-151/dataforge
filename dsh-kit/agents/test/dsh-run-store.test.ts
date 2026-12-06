import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  createDshDispatchAttempt,
  deleteDshSessionData,
  getDshDispatchAttempt,
  getDshRunOutcome,
  resetDshRunStoreForTest,
  saveDshRunOutcome,
  updateDshDispatchAttempt,
  acquireDshRunLock,
  renewDshRunLock,
  releaseDshRunLock,
  updateDshRunLockActivity,
  getDshSessionMark,
} from "../../shared/lib/dsh-run-store"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-dsh-store-"))
  process.env.DATAFORGE_HOME = root
  resetDshRunStoreForTest()
})

afterEach(() => {
  resetDshRunStoreForTest()
  fs.rmSync(root, { recursive: true, force: true })
})

function attempt(dispatchId = "d1") {
  return {
    dispatchId,
    parentSessionId: "s1",
    parentAgentId: "docs-agent",
    parentState: "req-review",
    target: "req-reviewer",
    childSessionId: `s1:req-reviewer:${dispatchId}`,
    attemptNo: 1,
    inputHash: "i1",
    scopeHash: "h1",
    reviewGeneration: 0,
    status: "prepared" as const,
  }
}

describe("dsh dispatch store", () => {
  it("keeps the first attempt on duplicate insert and persists result", () => {
    const first = createDshDispatchAttempt(attempt())
    expect(first.created).toBe(true)
    const second = createDshDispatchAttempt({ ...attempt(), parentState: "changed" })
    expect(second.created).toBe(false)
    expect(second.attempt.parentState).toBe("req-review")

    updateDshDispatchAttempt("d1", { status: "result_captured", result: { passed: false } })
    const stored = getDshDispatchAttempt("d1")
    expect(stored?.status).toBe("result_captured")
    expect(stored?.result).toEqual({ passed: false })
  })

  it("leases run locks and keeps a permanent write/child mark after release", () => {
    const now = Date.now()
    const lock = {
      dataforgeSessionId: "s1", turnId: "t1", engine: "dsh" as const,
      ownerId: "owner-1", startedAt: new Date(now).toISOString(),
      heartbeatAt: new Date(now).toISOString(), writeOccurred: false, childCount: 0,
    }
    expect(acquireDshRunLock(lock).acquired).toBe(true)
    const second = acquireDshRunLock({ ...lock, ownerId: "owner-2", turnId: "t2" })
    expect(second.acquired).toBe(false)
    expect(second.current?.ownerId).toBe("owner-1")

    expect(updateDshRunLockActivity("s1", "t1", "wrong", { writeOccurred: true })).toBeNull()
    const updated = updateDshRunLockActivity("s1", "t1", "owner-1", { writeOccurred: true, childStarted: true })
    expect(updated?.writeOccurred).toBe(true)
    expect(updated?.childCount).toBe(1)
    expect(getDshSessionMark("s1")?.writeOccurred).toBe(true)
    expect(getDshSessionMark("s1")?.childCount).toBe(1)

    expect(renewDshRunLock("s1", "t1", "owner-1")).toBe(true)
    releaseDshRunLock("s1", "t1", "owner-1")
    expect(acquireDshRunLock({ ...lock, ownerId: "owner-3", turnId: "t3" }).acquired).toBe(true)
    // 新 turn 的锁计数从 0 开始，但历史写入标记不能被覆盖。
    expect(getDshSessionMark("s1")?.writeOccurred).toBe(true)
    expect(getDshSessionMark("s1")?.childCount).toBe(1)
  })

  it("reclaims only stale locks", () => {
    const old = new Date(Date.now() - 120_000).toISOString()
    acquireDshRunLock({
      dataforgeSessionId: "s1", turnId: "old", engine: "dsh", ownerId: "dead",
      startedAt: old, heartbeatAt: old, writeOccurred: false, childCount: 0,
    }, 60_000)
    const fresh = new Date().toISOString()
    const reclaimed = acquireDshRunLock({
      dataforgeSessionId: "s1", turnId: "new", engine: "opencode", ownerId: "alive",
      startedAt: fresh, heartbeatAt: fresh, writeOccurred: false, childCount: 0,
    }, 60_000)
    expect(reclaimed.acquired).toBe(true)
  })

  it("persists outcomes and deletes root/child data together", () => {
    createDshDispatchAttempt(attempt())
    saveDshRunOutcome({
      dataforgeSessionId: "s1",
      turnId: "t1",
      status: "blocked",
      state: "blocked",
      message: "failed",
      updatedAt: new Date().toISOString(),
    })
    expect(getDshRunOutcome("s1", "t1")?.status).toBe("blocked")
    deleteDshSessionData("s1")
    expect(getDshDispatchAttempt("d1")).toBeNull()
    expect(getDshRunOutcome("s1", "t1")).toBeNull()
  })
})
