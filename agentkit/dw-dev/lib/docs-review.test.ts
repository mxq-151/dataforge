/**
 * G3.5 设计评审：章节锚定、陈旧粒度、意见闭环与放行条件。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { contractPath, statePath } from "./constants"
import { renderDocsForRun } from "./docs"
import {
  AUTO_REVIEW_MAX_ATTEMPTS,
  autoReviewChapters,
  buildChapterIndex,
  chapterIndexPath,
  closeReview,
  evaluateDesignGate,
  readChapterIndex,
  readReviewFile,
  submitFindings,
  writeChapterIndex,
} from "./docs-review"
import { gateLogMarkdown } from "./render"
import type { Contract } from "./schema"
import { finishStage, initRun, startStage } from "./state"

const temps: string[] = []

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-review-"))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function contractFixture(): Contract {
  const dws = "dw.dws.dws_trade_order_agg_1d"
  return {
    run_id: "r1",
    tables: [
      {
        fqn: dws,
        cn_name: "交易域订单日汇总",
        layer: "dws",
        domain: "trade",
        period: "1d",
        physical_engine: "hive",
        replicas: ["doris"],
        external: false,
        partition_spec: { columns: ["dt"], type: "string", format: "yyyy-MM-dd" },
        grain: ["dt", "region_id"],
        columns: [
          { fqn: `${dws}.dt`, type: "string", partition: true, cn_name: "日期分区" },
          { fqn: `${dws}.region_id`, type: "string", cn_name: "地区", comment: "收货地区" },
          {
            fqn: `${dws}.gmv_amt`,
            type: "decimal(18,2)",
            binding: "output",
            metric_codes: ["M_TRADE_ORDER_GMV_D"],
            cn_name: "成交金额",
            comment: "支付成功且未全额退款的订单金额之和",
          },
          { fqn: `${dws}.etl_time`, type: "datetime", cn_name: "加工时间" },
          { fqn: `${dws}.etl_source`, type: "string", cn_name: "来源系统" },
        ],
        audit_columns: ["etl_time", "etl_source"],
        quality_rules: [],
        sources: ["dw.dwd.dwd_trade_order_detail_df"],
        produced_by: "dw_project.dws_trade_order_agg_1d",
      },
      {
        fqn: "dw.ods.ods_trade_order_di",
        cn_name: "订单源表",
        layer: "ods",
        domain: "trade",
        period: "di",
        physical_engine: "hive",
        replicas: ["doris"],
        external: true,
        partition_spec: { columns: ["dt"], type: "string" },
        grain: ["order_id"],
        columns: [
          { fqn: "dw.ods.ods_trade_order_di.dt", type: "string", partition: true },
          { fqn: "dw.ods.ods_trade_order_di.order_id", type: "string" },
          { fqn: "dw.ods.ods_trade_order_di.pay_amt", type: "decimal(18,2)" },
        ],
        audit_columns: [],
        quality_rules: [],
        sources: [],
        sync_task: "dw_project.ods_trade_order_di",
      },
    ],
    metrics: [
      {
        metric_code: "M_TRADE_ORDER_GMV_D",
        output_table: dws,
        output_columns: [`${dws}.dt`, `${dws}.gmv_amt`],
      },
    ],
  }
}

function setup(): string {
  const root = tempRoot()
  fs.mkdirSync(path.join(root, "contracts"), { recursive: true })
  fs.writeFileSync(contractPath(root, "r1"), `${JSON.stringify(contractFixture(), null, 2)}\n`)
  renderDocsForRun(root, "r1")
  return root
}

const dwsKey = "03_数据字典.md#dw.dws.dws_trade_order_agg_1d"
const odsKey = "03_数据字典.md#layer:ods"
const designChapters = ["01_数仓设计说明书.md#分层", "01_数仓设计说明书.md#域划分", "01_数仓设计说明书.md#命名规则"]

function approveAll(root: string): void {
  const index = readChapterIndex(root, "r1")!
  closeReview(root, "r1", { confirmedBy: "alice", chapters: index.chapters.map((chapter) => chapter.key) })
}

describe("设计评审章节索引", () => {
  it("01 三章必审，03 按指标绑定逐章、其余按层批量", () => {
    const root = setup()
    const index = readChapterIndex(root, "r1")!
    const keys = index.chapters.map((chapter) => chapter.key)
    for (const key of designChapters) expect(keys).toContain(key)
    expect(keys).toContain(dwsKey)
    expect(keys).toContain(odsKey)
    expect(keys.some((key) => key.includes("05_"))).toBe(false)

    const dws = index.chapters.find((chapter) => chapter.key === dwsKey)!
    expect(dws.status).toBe("draft")
    expect(dws.anchor.tables).toEqual(["dw.dws.dws_trade_order_agg_1d"])
    expect(dws.anchor.fields).toContain("dw.dws.dws_trade_order_agg_1d.gmv_amt")
    expect(dws.anchor.metrics).toEqual(["M_TRADE_ORDER_GMV_D"])
    expect(dws.contentSha).toHaveLength(64)

    const ods = index.chapters.find((chapter) => chapter.key === odsKey)!
    expect(ods.anchor.tables).toEqual(["dw.ods.ods_trade_order_di"])
  })

  it("缺少章节索引时 Gate fail-close", () => {
    const root = tempRoot()
    const gate = evaluateDesignGate(root, "r1")
    expect(gate.passed).toBe(false)
    expect(gate.findings.some((finding) => /契约不存在|章节索引/.test(finding.msg))).toBe(true)
  })
})

describe("评审意见闭环", () => {
  it("submit 落 finding；close 记录解决方式；章节必须由人确认批准", () => {
    const root = setup()
    const submitted = submitFindings(root, "r1", {
      reviewer: "bob",
      findings: [{ doc: "03_数据字典.md", chapter: "dw.dws.dws_trade_order_agg_1d", severity: "major", comment: "gmv_amt 口径需补充退款说明" }],
    })
    expect(submitted.added[0].id).toBe("F001")
    expect(readChapterIndex(root, "r1")!.chapters.find((chapter) => chapter.key === dwsKey)!.status).toBe("reviewing")

    expect(() =>
      closeReview(root, "r1", { confirmedBy: "", findingIds: ["F001"], resolution: "render", note: "补注释" }),
    ).toThrow(/confirmedBy/)
    expect(() =>
      closeReview(root, "r1", { confirmedBy: "alice", findingIds: ["F001"], resolution: "no-change" }),
    ).toThrow(/说明理由/)

    const closed = closeReview(root, "r1", {
      confirmedBy: "alice",
      findingIds: ["F001"],
      resolution: "no-change",
      note: "口径由指标字典定义，此处不重复",
    })
    expect(closed.closed).toHaveLength(1)
    expect(readReviewFile(root, "r1").findings[0].status).toBe("closed")
    expect(readChapterIndex(root, "r1")!.chapters.find((chapter) => chapter.key === dwsKey)!.status).toBe("reviewing")

    // 有 open 的 major 时不能批准
    submitFindings(root, "r1", {
      reviewer: "bob",
      findings: [{ doc: "03_数据字典.md", chapter: "dw.dws.dws_trade_order_agg_1d", severity: "major", comment: "再确认" }],
    })
    expect(() => closeReview(root, "r1", { confirmedBy: "alice", chapters: [dwsKey] })).toThrow(/open 的 blocker\/major/)

    closeReview(root, "r1", { confirmedBy: "alice", findingIds: ["F002"], resolution: "render", note: "已补渲染" })
    closeReview(root, "r1", { confirmedBy: "alice", chapters: [dwsKey] })
    expect(readChapterIndex(root, "r1")!.chapters.find((chapter) => chapter.key === dwsKey)!.status).toBe("approved")
  })

  it("全部章批准后 Gate 才通过", () => {
    const root = setup()
    expect(evaluateDesignGate(root, "r1").passed).toBe(false)
    approveAll(root)
    const gate = evaluateDesignGate(root, "r1")
    expect(gate.passed, JSON.stringify(gate.findings)).toBe(true)
    expect(gate.chapters.approved).toBe(gate.chapters.total)
  })
})

describe("陈旧判定", () => {
  it("改描述不 stale；改字段类型只让覆盖该字段的章 stale 并给 diff", () => {
    const root = setup()
    approveAll(root)
    expect(evaluateDesignGate(root, "r1").passed).toBe(true)

    const descriptive = contractFixture()
    descriptive.tables[0].cn_name = "交易域订单日汇总（新描述）"
    descriptive.tables[0].columns[2].comment = "新的描述文字，不影响结构"
    fs.writeFileSync(contractPath(root, "r1"), JSON.stringify(descriptive, null, 2))
    renderDocsForRun(root, "r1")
    expect(readChapterIndex(root, "r1")!.chapters.every((chapter) => chapter.status === "approved")).toBe(true)
    expect(evaluateDesignGate(root, "r1").passed).toBe(true)

    const structural = contractFixture()
    structural.tables[0].columns[2].type = "decimal(20,4)"
    fs.writeFileSync(contractPath(root, "r1"), JSON.stringify(structural, null, 2))
    renderDocsForRun(root, "r1")
    const index = readChapterIndex(root, "r1")!
    const dws = index.chapters.find((chapter) => chapter.key === dwsKey)!
    expect(dws.status).toBe("stale")
    expect(dws.stale?.diff.typeChanges).toEqual([
      { field: "dw.dws.dws_trade_order_agg_1d.gmv_amt", from: "decimal(18,2)", to: "decimal(20,4)" },
    ])
    expect(dws.stale?.summary.join("；")).toContain("字段类型")
    // 01 的命名/分层/域与 ods 批量章不覆盖被改字段，保持 approved
    expect(index.chapters.find((chapter) => chapter.key === "01_数仓设计说明书.md#命名规则")!.status).toBe("approved")
    expect(index.chapters.find((chapter) => chapter.key === odsKey)!.status).toBe("approved")

    const gate = evaluateDesignGate(root, "r1")
    expect(gate.passed).toBe(false)
    expect(gate.findings.some((finding) => finding.msg.includes("stale"))).toBe(true)

    // 重审后用 close chapters 重新批准，清掉 stale
    closeReview(root, "r1", { confirmedBy: "alice", chapters: [dwsKey] })
    expect(readChapterIndex(root, "r1")!.chapters.find((chapter) => chapter.key === dwsKey)!.status).toBe("approved")
    expect(evaluateDesignGate(root, "r1").passed).toBe(true)
  })

  it("契约变化但未重渲染时，Gate 仍按当前契约判 stale", () => {
    const root = setup()
    approveAll(root)
    const structural = contractFixture()
    structural.tables[0].columns.push({
      fqn: "dw.dws.dws_trade_order_agg_1d.refund_amt",
      type: "decimal(18,2)",
      cn_name: "退款金额",
    })
    fs.writeFileSync(contractPath(root, "r1"), JSON.stringify(structural, null, 2))
    const gate = evaluateDesignGate(root, "r1")
    expect(gate.passed).toBe(false)
    expect(gate.findings.some((finding) => finding.msg.includes("stale") && finding.msg.includes("refund_amt"))).toBe(true)
  })
})

describe("无人值守自动审查", () => {
  it("确定性检查全部通过即自动批准，记录 approver=auto、检查项与耗时", () => {
    const root = setup()
    const result = autoReviewChapters(root, "r1")
    expect(result.globalChecks.filter((item) => !item.passed)).toEqual([])
    expect(result.chapters.flatMap((chapter) => chapter.checks.filter((item) => !item.passed))).toEqual([])
    expect(result.stoppedForHuman).toBe(false)
    expect(result.failed).toEqual([])
    expect(result.escalated).toEqual([])

    const index = readChapterIndex(root, "r1")!
    expect(index.chapters.every((chapter) => chapter.status === "approved")).toBe(true)
    for (const chapter of index.chapters) {
      expect(chapter.approvedBy).toBe("auto")
      expect(chapter.approvalSource).toBe("auto")
      expect(chapter.approvalChecks?.length).toBeGreaterThan(0)
      expect(chapter.approvalChecks?.every((item) => item.passed)).toBe(true)
      expect(chapter.approvalRationale).toContain("自动审查通过")
      expect(chapter.approvalDurationMs).toBeGreaterThanOrEqual(0)
    }
    expect(evaluateDesignGate(root, "r1").passed).toBe(true)
  })

  it("open 的 major 阻止自动批准并计一次失败；意见关闭后自动通过", () => {
    const root = setup()
    submitFindings(root, "r1", {
      reviewer: "bob",
      findings: [{ doc: "03_数据字典.md", chapter: "dw.dws.dws_trade_order_agg_1d", severity: "major", comment: "口径需确认" }],
    })
    const first = autoReviewChapters(root, "r1")
    expect(first.failed).toContain(dwsKey)
    const blocked = readChapterIndex(root, "r1")!.chapters.find((chapter) => chapter.key === dwsKey)!
    expect(blocked.status).toBe("reviewing")
    expect(blocked.autoReview.attempts).toBe(1)
    expect(blocked.approvalSource).toBeNull()

    closeReview(root, "r1", {
      confirmedBy: "alice",
      findingIds: ["F001"],
      resolution: "render",
      note: "补充口径说明",
    })
    const second = autoReviewChapters(root, "r1")
    expect(second.failed).toEqual([])
    expect(readChapterIndex(root, "r1")!.chapters.find((chapter) => chapter.key === dwsKey)!.status).toBe("approved")
  })

  it("自动重审达到上限升级为需人决策；人工 close 可解除并批准", () => {
    const root = setup()
    fs.rmSync(path.join(root, "design-docs", "03_数据字典.md"))
    for (let attempt = 1; attempt <= AUTO_REVIEW_MAX_ATTEMPTS; attempt += 1) {
      const result = autoReviewChapters(root, "r1")
      expect(result.failed.length + result.escalated.length).toBeGreaterThan(0)
    }
    const index = readChapterIndex(root, "r1")!
    expect(index.chapters.every((chapter) => chapter.autoReview.attempts === AUTO_REVIEW_MAX_ATTEMPTS)).toBe(true)
    expect(index.chapters.every((chapter) => Boolean(chapter.autoReview.escalatedAt))).toBe(true)
    const gate = evaluateDesignGate(root, "r1")
    expect(gate.passed).toBe(false)
    expect(gate.findings.some((finding) => finding.msg.includes("需人工决策"))).toBe(true)

    // 人工修复文档渲染后，仍保留升级状态；必须显式人工 close 才解除。
    renderDocsForRun(root, "r1")
    closeReview(root, "r1", { chapters: index.chapters.map((chapter) => chapter.key) })
    const approved = readChapterIndex(root, "r1")!
    expect(approved.chapters.every((chapter) => chapter.status === "approved")).toBe(true)
    expect(approved.chapters.every((chapter) => chapter.approvalSource === "manual")).toBe(true)
    expect(approved.chapters.every((chapter) => chapter.autoReview.escalatedAt === null)).toBe(true)
    expect(evaluateDesignGate(root, "r1").passed).toBe(true)
  })

  it("契约自相矛盾立即停下，不自动批准", () => {
    const root = setup()
    const broken = contractFixture()
    broken.tables.push({ ...broken.tables[1] }) // 重复 FQN
    fs.writeFileSync(contractPath(root, "r1"), JSON.stringify(broken, null, 2))
    renderDocsForRun(root, "r1")
    const result = autoReviewChapters(root, "r1")
    expect(result.stoppedForHuman).toBe(true)
    expect(result.stopReason).toContain("CT01_TABLE_FQN_UNIQUE")
    expect(result.approved).toEqual([])
    expect(readChapterIndex(root, "r1")!.chapters.every((chapter) => chapter.status !== "approved")).toBe(true)
    expect(evaluateDesignGate(root, "r1").passed).toBe(false)
  })

  it("章节内容修复后自动复审作废旧意见，不阻塞无人值守", () => {
    const root = setup()
    submitFindings(root, "r1", {
      reviewer: "dw-design-reviewer",
      findings: [{ doc: "03_数据字典.md", chapter: "dw.dws.dws_trade_order_agg_1d", severity: "major", comment: "定义缺失" }],
    })
    expect(autoReviewChapters(root, "r1").failed).toContain(dwsKey)

    const fixed = contractFixture()
    fixed.tables[0].columns[2].comment = "补充退款口径与来源说明"
    fs.writeFileSync(contractPath(root, "r1"), JSON.stringify(fixed, null, 2))
    renderDocsForRun(root, "r1")
    const result = autoReviewChapters(root, "r1")
    expect(result.supersededFindings).toBe(1)
    expect(result.failed).toEqual([])
    const finding = readReviewFile(root, "r1").findings[0]
    expect(finding.status).toBe("closed")
    expect(finding.closedBy).toBe("auto-recheck")
    expect(finding.supersededByAuto).toBe(true)
    expect(readChapterIndex(root, "r1")!.chapters.find((chapter) => chapter.key === dwsKey)!.status).toBe("approved")
  })

  it("自动审查不覆盖人工批准的来源与放行人", () => {
    const root = setup()
    closeReview(root, "r1", { chapters: readChapterIndex(root, "r1")!.chapters.map((chapter) => chapter.key) })
    autoReviewChapters(root, "r1")
    const index = readChapterIndex(root, "r1")!
    expect(index.chapters.every((chapter) => chapter.approvalSource === "manual")).toBe(true)
    expect(index.chapters.every((chapter) => chapter.approvedBy === "manual")).toBe(true)
  })

  it("gate_log 区分自动通过、人工确认与 waiver", () => {
    const root = setup()
    autoReviewChapters(root, "r1")
    initRun(root, { runId: "r1", reqPath: "doc/req.md" })
    for (const gate of ["G1", "G2", "G3"] as const) {
      startStage(root, "r1", gate)
      finishStage(root, { runId: "r1", stageId: gate, verdict: "pass" })
    }
    startStage(root, "r1", "G3.5")
    finishStage(root, { runId: "r1", stageId: "G3.5", verdict: "pass" })
    expect(gateLogMarkdown(root, "r1")).toContain("G3.5 设计评审：自动通过")

    const manualRoot = setup()
    closeReview(manualRoot, "r1", { chapters: readChapterIndex(manualRoot, "r1")!.chapters.map((chapter) => chapter.key) })
    initRun(manualRoot, { runId: "r1", reqPath: "doc/req.md" })
    for (const gate of ["G1", "G2", "G3"] as const) {
      startStage(manualRoot, "r1", gate)
      finishStage(manualRoot, { runId: "r1", stageId: gate, verdict: "pass" })
    }
    startStage(manualRoot, "r1", "G3.5")
    finishStage(manualRoot, { runId: "r1", stageId: "G3.5", verdict: "pass" })
    expect(gateLogMarkdown(manualRoot, "r1")).toContain("G3.5 设计评审：人工确认通过")
  })
})

describe("G3.5 状态机", () => {
  it("未通过设计评审时 finish G3.5 pass 被拒；人工 waiver 放行并留痕", () => {
    const root = tempRoot()
    initRun(root, { runId: "r1", reqPath: "doc/req.md" })
    for (const gate of ["G1", "G2", "G3"] as const) {
      startStage(root, "r1", gate)
      finishStage(root, { runId: "r1", stageId: gate, verdict: "pass" })
    }
    startStage(root, "r1", "G3.5")
    expect(() => finishStage(root, { runId: "r1", stageId: "G3.5", verdict: "pass" })).toThrow(/设计评审未通过/)
    expect(() =>
      finishStage(root, { runId: "r1", stageId: "G3.5", verdict: "pass", waiver: true, decidedBy: "tool", reasons: ["x"] }),
    ).toThrow(/必须由人放行/)

    finishStage(root, {
      runId: "r1",
      stageId: "G3.5",
      verdict: "pass",
      waiver: true,
      decidedBy: "alice",
      reasons: ["时间窗口内先放行"],
    })
    const state = JSON.parse(fs.readFileSync(statePath(root), "utf8"))
    const gate = state.runs.r1.gates.find((item: { stageId: string }) => item.stageId === "G3.5")
    expect(gate.waiver).toEqual({ by: "alice", reason: "时间窗口内先放行" })
    expect(state.runs.r1.stages["G3.5"].status).toBe("passed")
  })

  it("章节索引可重复生成且保留批准哈希", () => {
    const root = setup()
    approveAll(root)
    const before = readChapterIndex(root, "r1")!
    const again = buildChapterIndex("r1", contractFixture(), null, before, null)
    expect(again.chapters.every((chapter) => chapter.status === "approved")).toBe(true)
    writeChapterIndex(root, again)
    expect(fs.existsSync(chapterIndexPath(root, "r1"))).toBe(true)
  })
})
