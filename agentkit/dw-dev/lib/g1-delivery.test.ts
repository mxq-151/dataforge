/**
 * G1 工具级验证：交付映射能被自动消费，且三方漏项会阻断。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import submitSpec from "../tool/dw_submit_spec"
import { initRun } from "./state"
import { reqSpecPath } from "./constants"
import { readReqInput } from "./req-input"
import { readReqSpec } from "./contract"
import { procsRoot } from "../../shared/lib/procs"

const DOC = `# 交易域 开发需求

## 1. 需求背景

## 3. 数据指标

| 指标名称 | 主题域 | 业务定义 | 计算口径 | 过滤条件 | 下钻维度 | 应用场景 |
| --- | --- | --- | --- | --- | --- | --- |
| 支付金额 | 交易域 | 支付成功金额 | 口径 | 空 | 时间 | 日报 |
| 退款金额 | 交易域 | 退款金额 | 口径 | 空 | 时间 | 日报 |
`

const MAP = {
  version: 1,
  businessName: "交易域",
  requirementId: "REQ-001",
  owner: "交易数据组",
  metrics: [
    { name: "支付金额", shortName: "pay_amt", domainCode: "trade", layer: "dws" },
    { name: "退款金额", shortName: "refund_amt", domainCode: "trade", layer: "dws" },
  ],
  businessObjects: [{ name: "订单明细", shortName: "order_detail", domainCode: "trade", layer: "dwd" }],
  refresh: { frequency: "daily" },
}

const reqSpec = (metrics: string) => `run_id: r1
requirements:
  - title: 交易域
    acceptance: T+1 08:00 前产出
    business_objects:
      - cn_name: 订单明细
        definition: 订单明细
    metrics:
${metrics}
    dimensions: []
`

const twoMetrics = `      - cn_name: 支付金额
        definition: 支付成功金额
      - cn_name: 退款金额
        definition: 退款金额`

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("G1 consumes delivery map", () => {
  it("自动补齐 owner/需求编号/短名，并对齐三方", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dw-g1-"))
    tempDirs.push(root)
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs/交易域_开发需求.md"), DOC)
    fs.writeFileSync(path.join(root, "docs/交易域_交付映射.json"), JSON.stringify(MAP))
    initRun(root, { runId: "r1", reqPath: "docs/交易域_开发需求.md" })

    const output = JSON.parse(
      String(await submitSpec.execute({ action: "req_spec", runId: "r1", content: reqSpec(twoMetrics), stage: "G1", write: true }, { directory: root })),
    )
    expect(output.passed, JSON.stringify(output)).toBe(true)

    const written = readReqSpec(reqSpecPath(root, "r1"))
    const requirement = written.reqSpec!.requirements[0]
    expect(requirement.id).toBe("REQ-001")
    expect(requirement.owner).toBe("交易数据组")
    expect(requirement.metrics.map((item) => item.short_name)).toEqual(["pay_amt", "refund_amt"])
  })

  it("漏掉映射中的指标时 G1 以 C11 阻断", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dw-g1-"))
    tempDirs.push(root)
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs/交易域_开发需求.md"), DOC)
    fs.writeFileSync(path.join(root, "docs/交易域_交付映射.json"), JSON.stringify(MAP))
    initRun(root, { runId: "r1", reqPath: "docs/交易域_开发需求.md" })

    const oneMetric = `      - cn_name: 支付金额
        definition: 支付成功金额`
    const output = JSON.parse(
      String(await submitSpec.execute({ action: "req_spec", runId: "r1", content: reqSpec(oneMetric), stage: "G1", write: true }, { directory: root })),
    )
    expect(output.passed).toBe(false)
    expect(output.findings.some((item: any) => item.code === "C11_DELIVERY_COVERAGE" && /退款金额/.test(item.msg))).toBe(true)
  })

  it("没有交付映射时保持旧行为但给出 W14 提示", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dw-g1-"))
    tempDirs.push(root)
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs/交易域_开发需求.md"), DOC)
    initRun(root, { runId: "r1", reqPath: "docs/交易域_开发需求.md" })

    const legacy = `run_id: r1
requirements:
  - id: REQ-001
    owner: 交易数据组
    acceptance: T+1 08:00 前产出
    business_objects:
      - short_name: order_detail
        definition: 订单明细
    metrics:
      - short_name: pay_amt
        cn_name: 支付金额
        definition: 支付成功金额
      - short_name: refund_amt
        cn_name: 退款金额
        definition: 退款金额
    dimensions: []
`
    const output = JSON.parse(
      String(await submitSpec.execute({ action: "req_spec", runId: "r1", content: legacy, stage: "G1", write: true }, { directory: root })),
    )
    expect(output.passed).toBe(true)
    expect(output.findings.some((item: any) => item.code === "W14_DELIVERY_MISSING")).toBe(true)
  })

  it("requirement-docs 目录输入：读取全部章节与 handoff 交付映射", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dw-g1-"))
    tempDirs.push(root)
    writeRequirementDocs(root)
    const deliveryFile = writeHandoff(root)

    initRun(root, { runId: "r1", reqPath: "requirement-docs" })
    const output = JSON.parse(
      String(await submitSpec.execute({ action: "req_spec", runId: "r1", content: reqSpec(twoMetrics), stage: "G1", write: true }, { directory: root })),
    )
    expect(output.passed, JSON.stringify(output)).toBe(true)
    const written = readReqSpec(reqSpecPath(root, "r1"))
    expect(written.reqSpec!.requirements[0].id).toBe("REQ-001")
    expect(written.reqSpec!.requirements[0].metrics.map((item) => item.short_name)).toEqual(["pay_amt", "refund_amt"])

    const { getRun } = await import("./state")
    expect(getRun(root, "r1")?.deliveryPath).toBe(deliveryFile)
  })

  it("合成文档文件输入：按 docPath 父目录定位 handoff 并完整解析 9 章", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dw-g1-"))
    tempDirs.push(root)
    writeRequirementDocs(root, { domain: "销售渠道" })
    writeHandoff(root, { domains: ["销售渠道", "客户与会员"] })
    const docPath = "requirement-docs/销售渠道/销售渠道_开发需求.md"
    const handoff = JSON.parse(fs.readFileSync(path.join(procsRoot(root), "req-doc", "handoff.json"), "utf8"))
    const deliveryFile = handoff.domains.find((item: any) => item.name === "销售渠道").deliveryPath

    initRun(root, { runId: "r1", reqPath: docPath })
    const { getRun } = await import("./state")
    expect(getRun(root, "r1")?.deliveryPath).toBe(deliveryFile)

    const input = readReqInput(root, docPath)
    expect(input.businessName).toBe("交易域")
    expect(input.chapters).toHaveLength(9)
    expect(input.findings.filter((item) => item.code === "C01_REQ_CHAPTER_MISSING")).toHaveLength(0)
    expect(input.deliveryPath).toBe(deliveryFile)

    const output = JSON.parse(
      String(await submitSpec.execute({ action: "req_spec", runId: "r1", content: reqSpec(twoMetrics), stage: "G1", write: false }, { directory: root })),
    )
    expect(output.findings.filter((item: any) => item.code === "C01_REQ_CHAPTER_MISSING")).toHaveLength(0)
  })

  it("requirement-docs 缺章时 G1 以 C01 阻断", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dw-g1-"))
    tempDirs.push(root)
    writeRequirementDocs(root, { omit: 9 })
    writeHandoff(root)
    initRun(root, { runId: "r1", reqPath: "requirement-docs" })

    const output = JSON.parse(
      String(await submitSpec.execute({ action: "req_spec", runId: "r1", content: reqSpec(twoMetrics), stage: "G1", write: false }, { directory: root })),
    )
    expect(output.passed).toBe(false)
    expect(output.findings.some((item: any) => item.code === "C01_REQ_CHAPTER_MISSING")).toBe(true)
  })

  it("主题域目录输入：按 domain 的 handoff 指针定位交付映射", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dw-g1-"))
    tempDirs.push(root)
    writeRequirementDocs(root, { domain: "销售渠道" })
    const deliveryFile = writeHandoff(root, { domains: ["销售渠道", "客户与会员"] })

    initRun(root, { runId: "r1", reqPath: "requirement-docs/销售渠道" })
    const output = JSON.parse(
      String(await submitSpec.execute({ action: "req_spec", runId: "r1", content: reqSpec(twoMetrics), stage: "G1", write: true }, { directory: root })),
    )
    expect(output.passed, JSON.stringify(output)).toBe(true)
    expect(output.findings.some((item: any) => item.code === "C11_DELIVERY_COVERAGE")).toBe(false)

    const { getRun } = await import("./state")
    expect(getRun(root, "r1")?.deliveryPath).toBe(path.join(path.join(procsRoot(root), "req-doc"), "domains", "销售渠道", "delivery-map.json"))
    expect(deliveryFile).toContain("delivery-map.json")
  })
})

const TITLES = [
  "需求背景",
  "可分析场景梳理",
  "数据指标",
  "数据范围与加工逻辑",
  "数据时效要求",
  "数据输出方式",
  "质量检查要求",
  "优先级与验收标准",
  "待确认问题",
]

function writeRequirementDocs(root: string, options: { omit?: number; domain?: string } = {}): void {
  const title = options.domain ?? "交易域"
  const dir = path.join(root, "requirement-docs", title)
  fs.mkdirSync(dir, { recursive: true })
  const parts = [`# ${title} 开发需求`, "", "> 业务名称：交易域", ""]
  TITLES.forEach((chapterTitle, index) => {
    const id = index + 1
    if (options.omit === id) return
    const body = id === 3
      ? "| 指标名称 | 主题域 | 业务定义 | 计算口径 | 过滤条件 | 下钻维度 | 应用场景 |\n| --- | --- | --- | --- | --- | --- | --- |\n| 支付金额 | 交易域 | 支付成功金额 | 口径 | 空 | 时间 | 日报 |\n| 退款金额 | 交易域 | 退款金额 | 口径 | 空 | 时间 | 日报 |"
      : id === 1
        ? "**需求编号**：REQ-001"
        : "内容"
    parts.push(`## ${id}. ${chapterTitle}`, "", body, "")
  })
  fs.writeFileSync(path.join(dir, `${title}_开发需求.md`), parts.join("\n"))
}

function writeHandoff(root: string, options: { domains?: string[] } = {}): string {
  const dir = path.join(procsRoot(root), "req-doc")
  fs.mkdirSync(dir, { recursive: true })
  const deliveryFile = path.join(dir, "delivery-map.json")
  fs.writeFileSync(deliveryFile, JSON.stringify(MAP))
  const domains = options.domains?.map((name) => {
    const file = path.join(dir, "domains", name, "delivery-map.json")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(MAP))
    return { name, dir: `requirement-docs/${name}`, deliveryPath: file }
  })
  fs.writeFileSync(
    path.join(dir, "handoff.json"),
    JSON.stringify({
      version: domains ? 2 : 1,
      businessName: "交易域",
      docDir: "requirement-docs",
      deliveryPath: domains ? null : deliveryFile,
      domains,
    }),
  )
  return deliveryFile
}
