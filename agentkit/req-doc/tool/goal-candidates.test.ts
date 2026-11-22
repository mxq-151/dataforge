/**
 * goal-candidates 单测：
 * - submit 的 evidence 必须命中 data-inventory.json，未知引用整批拒绝；
 * - 置信度由证据类型计算，模型传入的 confidence 不生效；
 * - select 记录 user / derived / derived-confirmed，且不抬高置信度；
 * - 兼容旧流程：没有 goals.json 时 select 明确报错。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { seedRun, testWorkPath } from "../test-helpers"
import { workPath } from "../lib/constants"
import goalCandidates from "./goal-candidates"

let root: string

function context() {
  return { directory: root } as any
}

function writeWork(name: string, value: unknown) {
  const dir = path.join(root, ".work")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2))
}

function readWork(name: string) {
  return JSON.parse(fs.readFileSync(path.join(root, ".work", name), "utf8"))
}

async function run(args: Record<string, unknown>) {
  return JSON.parse(String(await goalCandidates.execute(args as any, context())))
}

const INVENTORY = {
  status: "ok",
  businessName: "订单域",
  tables: [
    {
      id: 101,
      ref: "test_db.order_detail",
      name: "订单明细",
      comment: "订单明细表",
      topic: "交易",
      detailStatus: "ok",
    },
    {
      id: 102,
      ref: "test_db.order_refund",
      name: "订单退款",
      comment: "订单退款表",
      detailStatus: "ok",
    },
  ],
  indicators: [{ id: 7, code: "order_timeout_rate", name: "订单超时率", tableRef: "test_db.order_detail" }],
  quality: [
    { tableId: 101, tableRef: "test_db.order_detail", status: "ok", ruleCount: 0, errorCount: 0, problemRuleCount: 0 },
  ],
  previews: [{ tableId: 101, tableRef: "test_db.order_detail", status: "ok", rowCount: 20 }],
}

const CANDIDATE_HIGH = {
  id: "G1",
  goal: "降低订单履约超时率，提升履约时效",
  audiences: ["履约运营"],
  decisionScenes: ["每日超时订单跟踪"],
  evidence: [
    { kind: "indicator", ref: "order_timeout_rate" },
    { kind: "table", id: 101 },
    { kind: "quality", ref: "test_db.order_detail" },
    { kind: "preview", ref: "test_db.order_detail" },
  ],
}

const CANDIDATE_MEDIUM = {
  id: "G2",
  goal: "看清退款规模与原因分布",
  audiences: ["售后运营"],
  decisionScenes: ["周度退款复盘"],
  evidence: [{ kind: "table", ref: "test_db.order_refund" }],
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-goals-"))
  seedRun(root)
  writeWork("context.json", { businessName: "订单域", requestText: "" })
  writeWork("data-inventory.json", INVENTORY)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("goal-candidates：submit 证据校验", () => {
  it("合法 evidence 通过，并按证据类型算置信度", async () => {
    const result = await run({ action: "submit", candidates: [CANDIDATE_HIGH, CANDIDATE_MEDIUM] })

    expect(result.ok).toBe(true)
    expect(result.file).toBe(workPath(root, "goals.json"))
    expect(result.candidates.find((item: any) => item.id === "G1").confidence).toBe("high")
    expect(result.candidates.find((item: any) => item.id === "G2").confidence).toBe("medium")
    const saved = readWork("goals.json")
    expect(saved.candidates).toHaveLength(2)
    expect(saved.candidates[0].score).toBeGreaterThanOrEqual(5)
  })

  it("模型传入 confidence 不生效，仍按证据算", async () => {
    const result = await run({
      action: "submit",
      candidates: [{ ...CANDIDATE_MEDIUM, confidence: "high" }, CANDIDATE_HIGH],
    })
    expect(result.candidates.find((item: any) => item.id === "G2").confidence).toBe("medium")
  })

  it("引用不存在的 evidence 时整批拒绝，且不写 goals.json", async () => {
    const result = await run({
      action: "submit",
      candidates: [
        { ...CANDIDATE_HIGH, evidence: [{ kind: "table", ref: "test_db.not_exist" }] },
        CANDIDATE_MEDIUM,
      ],
    })

    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_GOAL_EVIDENCE_UNKNOWN")
    expect(result.issues[0].candidateId).toBe("G1")
    expect(fs.existsSync(path.join(root, ".work", "goals.json"))).toBe(false)
  })

  it("候选 id 重复时拒绝", async () => {
    const result = await run({
      action: "submit",
      candidates: [{ ...CANDIDATE_MEDIUM, id: "G1" }, CANDIDATE_HIGH],
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_GOAL_DUPLICATE_ID")
  })

  it("缺少 data-inventory.json 时拒绝，不用空依据生成候选", async () => {
    fs.rmSync(testWorkPath(root, "data-inventory.json"))
    const result = await run({ action: "submit", candidates: [CANDIDATE_HIGH, CANDIDATE_MEDIUM] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVENTORY_MISSING")
  })

  it("目录不可用时拒绝，不生成候选", async () => {
    writeWork("data-inventory.json", { ...INVENTORY, status: "auth" })
    const result = await run({ action: "submit", candidates: [CANDIDATE_HIGH, CANDIDATE_MEDIUM] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVENTORY_UNAVAILABLE")
  })
})

describe("goal-candidates：select 来源与置信度", () => {
  beforeEach(async () => {
    await run({ action: "submit", candidates: [CANDIDATE_HIGH, CANDIDATE_MEDIUM] })
  })

  it("选候选记 derived，置信度沿用工具计算结果", async () => {
    const result = await run({ action: "select", id: "G2" })
    expect(result.ok).toBe(true)
    expect(result.source).toBe("derived")
    expect(result.confidence).toBe("medium")
    const saved = readWork("goal-selection.json")
    expect(saved).toMatchObject({ candidateId: "G2", source: "derived", confidence: "medium" })
  })

  it("用户说「你定」记 derived-confirmed，但不抬高置信度", async () => {
    const result = await run({ action: "select", id: "G2", confirmedByUser: true })
    expect(result.source).toBe("derived-confirmed")
    expect(result.confidence).toBe("medium")
    expect(readWork("goal-selection.json").confirmedByUser).toBe(true)
  })

  it("用户自定义目标记 user，置信度 high", async () => {
    const result = await run({ action: "select", customGoal: "提升订单履约时效" })
    expect(result.source).toBe("user")
    expect(result.confidence).toBe("high")
    expect(readWork("goal-selection.json").evidence[0].kind).toBe("requestText")
  })

  it("未知候选 id 拒绝", async () => {
    const result = await run({ action: "select", id: "G9" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_GOAL_CANDIDATE_NOT_FOUND")
  })

  it("id 与 customGoal 同时给拒绝", async () => {
    const result = await run({ action: "select", id: "G1", customGoal: "另一个目标" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_GOAL_ARG")
  })
})
