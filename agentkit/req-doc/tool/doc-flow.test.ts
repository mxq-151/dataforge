/**
 * 编排器 ↔ 子代理交互工具的集成单测（临时工作区，不依赖 opencode 运行时）。
 * 覆盖：子会话索引、审查摘要、复审上下文、增量结论、字段补丁、复合门禁。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import docSessions from "./doc-sessions"
import patchChapter from "./patch-chapter"
import reviewContext from "./review-context"
import reviewStatus from "./review-status"
import s2Gate from "./s2-gate"
import submitReviewFindings from "./submit-review-findings"

let root: string

const ctx = (sessionID = "ses_test_writer_6") => ({ directory: root, sessionID } as never)

const run = async (tool: any, args: Record<string, unknown> = {}, sessionID?: string) =>
  JSON.parse(String(await tool.execute(args as never, ctx(sessionID))))

function writeWork(name: string, value: unknown) {
  fs.writeFileSync(path.join(root, ".work", name), JSON.stringify(value, null, 2))
}

function readWork(name: string) {
  return JSON.parse(fs.readFileSync(path.join(root, ".work", name), "utf8"))
}

function sec6(access = "每日 08:30 后") {
  return {
    chapter: 6,
    payload: { outputs: [{ type: "看板", consumer: "销售运营团队", access }] },
    submittedAt: "2026-11-22T09:00:00.000Z",
    revision: 1,
    writerSessionId: "ses_writer_6",
  }
}

function finding(overrides: Record<string, unknown> = {}) {
  return {
    id: "C6-01",
    category: "self-consistency",
    severity: "blocker",
    chapter: 6,
    metric: "销售金额",
    claim: "看板可查询时间与第 5 章冲突",
    evidence: "access：每日 08:30 后",
    suggestion: "改为「次日 09:30 后」",
    status: "open",
    ...overrides,
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reqdoc-flow-"))
  fs.mkdirSync(path.join(root, ".work"), { recursive: true })
  writeWork("context.json", { businessName: "零售销售域" })
  writeWork("sec6.json", sec6())
  writeWork("review.json", {
    businessName: "零售销售域",
    findings: [finding(), finding({ id: "C2-01", chapter: 2, severity: "major", status: "fixed" })],
    updatedAt: "2026-11-22T09:00:00.000Z",
    reviewerSessionId: "ses_reviewer",
  })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("doc-sessions：子会话索引", () => {
  it("返回章节 writer 与 reviewer 的 taskId", async () => {
    const result = await run(docSessions)
    expect(result.ok).toBe(true)
    expect(result.chapters).toEqual([
      expect.objectContaining({ chapter: 6, agent: "chapter-writer", taskId: "ses_writer_6" }),
    ])
    expect(result.reviewer).toEqual(expect.objectContaining({ taskId: "ses_reviewer" }))
    expect(result.missingSessionChapters).toEqual([])
  })
})

describe("review-status：编排器只读摘要", () => {
  it("给出 open 计数与是否可收口", async () => {
    const result = await run(reviewStatus, {})
    expect(result.ok).toBe(true)
    expect(result.counts.open.blocker).toBe(1)
    expect(result.counts.fixed).toBe(1)
    expect(result.readyForFinalize).toBe(false)
    expect(result.open[0]).toEqual(expect.objectContaining({ id: "C6-01", severity: "blocker" }))
  })
})

describe("review-context：复审只给受影响章节", () => {
  it("recheck 只返回 open 条目涉及的章节", async () => {
    const result = await run(reviewContext, { mode: "recheck" })
    expect(result.ok).toBe(true)
    expect(result.chapters.map((item: any) => item.chapter)).toEqual([6])
    expect(result.open.map((item: any) => item.id)).toEqual(["C6-01"])
    expect(result.stats.findings.fixed).toEqual(["C2-01"])
  })
})

describe("submit-review-findings：增量更新", () => {
  it("未知 id 直接拒绝，不写盘", async () => {
    const result = await run(submitReviewFindings, { updates: [{ id: "C9-99", status: "fixed" }] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_REVIEW_UPDATE_UNKNOWN")
    expect(readWork("review.json").findings.find((item: any) => item.id === "C6-01").status).toBe("open")
  })

  it("已知 id 只改状态，保留原证据", async () => {
    const result = await run(submitReviewFindings, { updates: [{ id: "C6-01", status: "fixed" }] }, "ses_reviewer")
    expect(result.ok).toBe(true)
    expect(result.updated).toBe(1)
    const file = readWork("review.json")
    const item = file.findings.find((entry: any) => entry.id === "C6-01")
    expect(item.status).toBe("fixed")
    expect(item.evidence).toBe("access：每日 08:30 后")
    expect(file.reviewerSessionId).toBe("ses_reviewer")

    const status = await run(reviewStatus, {})
    expect(status.readyForFinalize).toBe(true)
  })
})

describe("patch-chapter：字段级修订", () => {
  it("改标量字段并保留 writerSessionId", async () => {
    const result = await run(patchChapter, {
      chapter: 6,
      ops: [{ path: "outputs[0].access", value: "次日 09:30 后" }],
    })
    expect(result.ok).toBe(true)
    expect(result.revision).toBe(2)
    const state = readWork("sec6.json")
    expect(state.payload.outputs[0].access).toBe("次日 09:30 后")
    expect(state.writerSessionId).toBe("ses_writer_6")
  })

  it("路径不存在时拒绝且不改 revision", async () => {
    const result = await run(patchChapter, {
      chapter: 6,
      ops: [{ path: "outputs[0].unknown", value: "x" }],
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_PATCH_PATH_MISSING")
    expect(readWork("sec6.json").revision).toBe(1)
  })

  it("补丁破坏 schema 时拒绝，并回传 expected 枚举", async () => {
    const result = await run(patchChapter, {
      chapter: 6,
      ops: [{ path: "outputs[0].type", value: "图表" }],
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E12_SCHEMA")
    expect(result.expected.enums.type).toContain("看板")
    expect(readWork("sec6.json").payload.outputs[0].type).toBe("看板")
  })

  it("第 3 章不走字段补丁", async () => {
    const result = await run(patchChapter, { chapter: 3, ops: [{ path: "x", value: 1 }] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_ARG_CHAPTER3")
  })
})

describe("s2-gate：复合门禁", () => {
  it("章节缺失时合并出阻断项", async () => {
    const result = await run(s2Gate, {})
    expect(result.ok).toBe(false)
    expect(result.blocking.length).toBeGreaterThan(0)
    expect(result.json.ok).toBe(false)
    expect(result.logic.blocking).toBeGreaterThan(0)
  })
})
