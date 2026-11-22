/**
 * state.json 只做派生汇聚：阶段/章节/门禁/决策，不复制章节正文。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { workPath } from "./constants"
import { refreshRunState, runStatePath } from "./run-state"
import { seedRun, testWorkPath } from "../test-helpers"

let root: string

function writeWork(name: string, value: unknown) {
  fs.mkdirSync(path.dirname(testWorkPath(root, name)), { recursive: true })
  fs.writeFileSync(testWorkPath(root, name), JSON.stringify(value))
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-state-"))
  seedRun(root)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("req-doc state.json：派生视图", () => {
  it("初始为 S0，章节全部 missing", () => {
    const state = refreshRunState(root)!
    expect(state.derived).toBe(true)
    expect(state.stage.current).toBe("S0")
    expect(state.chapters["1"].status).toBe("missing")
    expect(fs.existsSync(runStatePath(root))).toBe(true)
  })

  it("章节提交后进入 S1，只记状态不复制 payload", () => {
    writeWork("sec1.json", {
      chapter: 1,
      payload: { businessGoal: "降低超时率" },
      submittedAt: "2026-11-23T00:00:00.000Z",
      revision: 2,
      writerSessionId: "ses_w1",
    })
    const state = refreshRunState(root)!
    expect(state.stage.current).toBe("S1")
    expect(state.chapters["1"]).toEqual({
      status: "submitted",
      revision: 2,
      writerSessionId: "ses_w1",
      updatedAt: "2026-11-23T00:00:00.000Z",
    })
    const raw = fs.readFileSync(runStatePath(root), "utf8")
    expect(raw).not.toContain("降低超时率")
  })

  it("门禁与审查结论映射到 gates，决策事件按顺序追加", () => {
    writeWork("errors.json", { generatedAt: "2026-11-23T01:00:00.000Z", errors: [] })
    writeWork("logic-errors.json", { generatedAt: "2026-11-23T01:01:00.000Z", blocking: 0, issues: [] })
    writeWork("goal-grounding.json", { generatedAt: "2026-11-23T01:02:00.000Z", blocking: 0, issues: [], skipped: false })
    writeWork("review.json", {
      findings: [
        { id: "C1-01", severity: "blocker", status: "fixed" },
        { id: "C2-01", severity: "major", status: "open" },
      ],
      updatedAt: "2026-11-23T01:03:00.000Z",
      reviewerSessionId: "ses_r",
    })
    const state = refreshRunState(root, {
      decision: { by: "logic-reviewer", type: "review.submit", summary: "首轮审查" },
    })!
    expect(state.stage.current).toBe("S2")
    expect(state.gates.s2).toMatchObject({ status: "pass", blocking: 0 })
    expect(state.gates.review).toMatchObject({ open: 1, blocker: 0, fixed: 1, readyForFinalize: true })
    expect(state.decisions.at(-1)).toMatchObject({ type: "review.submit", summary: "首轮审查" })
    expect(state.sources).toContain(workPath(root, "review.json"))
  })
})
