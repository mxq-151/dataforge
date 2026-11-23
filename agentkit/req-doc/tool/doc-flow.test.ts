/**
 * 编排器 ↔ 子代理交互工具的集成单测（临时工作区，不依赖 opencode 运行时）。
 * 覆盖：子会话索引、审查摘要、复审上下文、增量结论、字段补丁、复合门禁。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { seedRun, testWorkPath } from "../test-helpers"
import { indexPath } from "../lib/constants"
import { runRoot } from "../../shared/lib/procs"
import docSessions from "./doc-sessions"
import extractContext from "./extract-context"
import patchChapter from "./patch-chapter"
import reviewContext from "./review-context"
import reviewStatus from "./review-status"
import s2Gate from "./s2-gate"
import submitReviewFindings from "./submit-review-findings"
import submitMetricsBatch from "./submit-metrics-batch"
import submitChapter from "./submit-chapter"

let root: string

const ctx = (sessionID = "ses_test_writer_6") => ({ directory: root, sessionID } as never)

const run = async (tool: any, args: Record<string, unknown> = {}, sessionID?: string) =>
  JSON.parse(String(await tool.execute(args as never, ctx(sessionID))))

function writeWork(name: string, value: unknown) {
  fs.writeFileSync(testWorkPath(root, name), JSON.stringify(value, null, 2))
}

function readWork(name: string) {
  return JSON.parse(fs.readFileSync(testWorkPath(root, name), "utf8"))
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
  seedRun(root)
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

    const packet = result.contextPacket
    expect(packet.evidencePaths.some((file: string) => file.endsWith("goal-selection.json"))).toBe(false)
    expect(packet.extras.missingEvidence.some((file: string) => file.endsWith("goal-selection.json"))).toBe(true)
    expect(packet.extras.goalSelectionPath).toBeNull()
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

describe("submit-metrics-batch：追加与修订", () => {
  const evidence = () => [testWorkPath(root, "context.json")]

  function metric(name: string, definition = "业务定义") {
    return {
      name,
      domain: "销售渠道",
      definition,
      caliber: {
        objectScope: "按订单计，一个订单一行",
        counting: "按订单号去重计数",
        timeBasis: "按支付时间，Asia/Shanghai，自然日 00:00–24:00",
        validity: "有效支付=支付成功且未全额退款",
        attribution: "无法分摊时计入未分摊",
      },
      filter: "",
      dimensions: "无",
      scenario: "日常运营日报",
      delivery: {
        shortName: "pay_amt",
        domainCode: "trade",
        layer: "dws",
        formula: "支付金额 / 订单数",
        unit: "元",
        precision: 2,
        nullHandling: "exclude",
        dedupRule: "按订单号去重",
        timeField: "支付时间",
        sla: "T+1 08:00 前",
        owner: "交易数据组",
      },
    }
  }

  it("append 模式下同名指标被拒绝，首次提交正常落盘", async () => {
    const first = await run(submitMetricsBatch, { metrics: [metric("支付金额")], evidenceRefs: evidence() })
    expect(first.ok, JSON.stringify(first)).toBe(true)
    expect(first.totalMetrics).toBe(1)

    const duplicate = await run(submitMetricsBatch, {
      metrics: [metric("支付金额", "改了定义")],
      evidenceRefs: evidence(),
    })
    expect(duplicate.ok).toBe(false)
    expect(duplicate.rejected[0].code).toBe("E08_METRIC_DUPLICATE")
    expect(readWork("sec3.json").payload).toHaveLength(1)
    expect(readWork("sec3.json").payload[0].definition).toBe("业务定义")
  })

  it("upsert 原位替换同名指标，并追加新指标", async () => {
    await run(submitMetricsBatch, { metrics: [metric("支付金额")], evidenceRefs: evidence() })

    const updated = await run(submitMetricsBatch, {
      metrics: [metric("支付金额", "修订后的定义")],
      mode: "upsert",
      evidenceRefs: evidence(),
    })
    expect(updated.ok, JSON.stringify(updated)).toBe(true)
    expect(updated.updatedCount).toBe(1)
    expect(updated.addedCount).toBe(0)
    expect(updated.totalMetrics).toBe(1)
    expect(readWork("sec3.json").payload[0].definition).toBe("修订后的定义")

    const added = await run(submitMetricsBatch, {
      metrics: [metric("退款金额")],
      mode: "upsert",
      evidenceRefs: evidence(),
    })
    expect(added.ok, JSON.stringify(added)).toBe(true)
    expect(added.updatedCount).toBe(0)
    expect(added.addedCount).toBe(1)
    expect(added.totalMetrics).toBe(2)
  })

  it("upsert 可修订目标文档已有指标", async () => {
    writeWork("context.json", { businessName: "零售销售域", existingMetricNames: ["存量指标"] })
    const result = await run(submitMetricsBatch, {
      metrics: [metric("存量指标", "修订后的目标文档口径")],
      mode: "upsert",
      evidenceRefs: evidence(),
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.updatedCount).toBe(1)
    expect(result.addedCount).toBe(0)
    expect(readWork("sec3.json").payload[0].definition).toBe("修订后的目标文档口径")
  })

  it("append 仍拒绝目标文档已有指标", async () => {
    writeWork("context.json", { businessName: "零售销售域", existingMetricNames: ["存量指标"] })
    const result = await run(submitMetricsBatch, {
      metrics: [metric("存量指标")],
      evidenceRefs: evidence(),
    })
    expect(result.ok).toBe(false)
    expect(result.rejected[0].code).toBe("E08_METRIC_DUPLICATE")
  })
})

describe("submit-chapter：证据校验", () => {
  it("evidenceRefs 为空时拒绝且不落盘", async () => {
    const result = await run(submitChapter, { chapter: 6, payload: sec6().payload, evidenceRefs: [] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_ARG_EVIDENCE_MISSING")
    expect(readWork("sec6.json").revision).toBe(1)
  })

  it("evidenceRefs 指向不存在文件时拒绝并回传缺失路径", async () => {
    const missing = path.join(root, "not-exists.json")
    const result = await run(submitChapter, { chapter: 6, payload: sec6().payload, evidenceRefs: [missing] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_ARG_EVIDENCE_NOT_FOUND")
    expect(result.missing).toContain(missing)
    expect(readWork("sec6.json").revision).toBe(1)
  })

  it("证据存在时写入并把路径记入 child-result", async () => {
    const evidence = testWorkPath(root, "context.json")
    const result = await run(submitChapter, { chapter: 6, payload: sec6().payload, evidenceRefs: [evidence] })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(readWork("sec6.json").revision).toBe(2)
    const child = readWork("child-results/chapter-writer.json")
    expect(child.evidenceRefs).toEqual([evidence])
  })
})

describe("S0 runId：身份与业务名解耦", () => {
  it("同一业务复用 runId，并记录 parentSessionId", async () => {
    const first = await run(extractContext, { businessName: "订单域" }, "ses_parent_1")
    const second = await run(extractContext, { businessName: "订单域" }, "ses_parent_1")
    expect(second.ok).toBe(true)
    expect(second.runId).toMatch(/^[0-9A-Za-z_-]{6,64}$/)
    expect(second.runId).toBe(first.runId)
    expect(second.runIdSource).toBe("resumed")
    expect(readWork("run.json").kits["req-doc"].parentSessionId).toBe("ses_parent_1")
    expect(readWork("context.json").runId).toBe(first.runId)
  })

  it("业务改名时显式带 runId 仍是同一 run", async () => {
    const first = await run(extractContext, { businessName: "订单域" }, "ses_parent_1")
    const renamed = await run(
      extractContext,
      { businessName: "订单中心", runId: first.runId },
      "ses_parent_1",
    )
    expect(renamed.runId).toBe(first.runId)
    expect(renamed.runIdSource).toBe("requested")
    expect(renamed.previousBusinessNames).toContain("订单域")
    expect(readWork("run.json").kits["req-doc"].businessName).toBe("订单中心")
  })

  it("同一会话切换业务且不带 runId 时复用同一 run，只改标题", async () => {
    const first = await run(extractContext, { businessName: "订单域" }, "ses_parent_1")
    const second = await run(extractContext, { businessName: "会员域" }, "ses_parent_1")
    expect(second.runId).toBe(first.runId)
    expect(second.runIdSource).toBe("resumed")
    expect(second.businessName).toBe("会员域")
    expect(second.previousBusinessNames).toContain("订单域")
  })

  it("非法 runId 直接拒绝，不覆盖现有 run.json", async () => {
    const first = await run(extractContext, { businessName: "订单域" }, "ses_parent_1")
    const bad = await run(
      extractContext,
      { businessName: "订单域", runId: "../escape" },
      "ses_parent_1",
    )
    expect(bad.ok).toBe(false)
    expect(bad.code).toBe("E00_BUSINESS_NAME_INVALID")
    expect(readWork("run.json").runId).toBe(first.runId)
  })

  it("旧 context 没有 runId 时 doc-sessions 回退到 run.json", async () => {
    writeWork("context.json", { businessName: "零售销售域" })
    const legacyRun = runRoot(root, "legacy-run-01")
    fs.mkdirSync(legacyRun, { recursive: true })
    fs.writeFileSync(path.join(legacyRun, "run.json"), JSON.stringify({
      version: 1,
      runId: "legacy-run-01",
      projectRoot: root,
      host: "localhost_8082",
      projectCode: "test",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
      kits: {
        "req-doc": {
          businessName: "零售销售域",
          parentSessionId: null,
          parentSessionIdSource: "unavailable",
        },
      },
    }))
    const index = JSON.parse(fs.readFileSync(indexPath(root), "utf8"))
    index.activeByKit = { ...(index.activeByKit ?? {}), "req-doc": "legacy-run-01" }
    fs.writeFileSync(indexPath(root), JSON.stringify(index))
    const result = await run(docSessions)
    expect(result.runId).toBe("legacy-run-01")
    expect(result.contextPacket.runId).toBe("legacy-run-01")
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
