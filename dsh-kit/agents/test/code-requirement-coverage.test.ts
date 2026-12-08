import { afterEach, beforeEach, describe, expect, it } from "vitest"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { workspaceScopeHash } from "../code-agent/lib/doc-ledger"
import { ledgerFromLegacyMarkdown } from "./support/requirement-model-fixture"
import {
  executableCodeMask,
  requirementAnchorPresent,
  scanRequirementCoverage,
  validateRequirementCoverage,
} from "../code-agent/lib/requirement-coverage"

const document = [
  "## 5. 指标定义",
  "| 指标编码 | 指标名称 | 计算口径 | 数据来源 |",
  "| --- | --- | --- | --- |",
  "| M_GMV | 销售额 | SUM(amount) | orders |",
  "| M_AOV | 客单价 | SUM(amount)/COUNT(*) | orders |",
  "## 6. 数据清洗规则",
  "| 规则编码 | 阶段 | 动作 | 目标 |",
  "| --- | --- | --- | --- |",
  "| C_PAID | dwd | filter | orders.status |",
  "## 7. 数据质检规则",
  "| 规则编码 | 规则类型 | 目标 | 严重级别 |",
  "| --- | --- | --- | --- |",
  "| Q_ID | not_null | orders.id | error |",
  "## 8. 数据模型与数仓分层设计",
  "| 目标表 | 字段映射 | 粒度 |",
  "| --- | --- | --- |",
  "| dwd_orders | orders.id→dwd_orders.id | order_id |",
].join("\n")

let workspace: string
let file: string
let docHash: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-coverage-"))
  file = "sqls/dwd/dwd_orders.sql"
  fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
  fs.writeFileSync(path.join(workspace, file), "SELECT id, amount FROM orders")
  docHash = crypto.createHash("sha256").update(document).digest("hex")
})

afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }))

function ledger() {
  // 单元测试没有上一版文档；显式禁用历史扫描，避免共享 DATAFORGE_HOME 中
  // 同路径的其他测试快照影响 changeStatus。
  return ledgerFromLegacyMarkdown(document, docHash, { previousContent: null })
}

function hashes() {
  const scope = workspaceScopeHash(docHash, [file], workspace, { allowMissing: true })!
  return scope.fileHashes
}

describe("validateRequirementCoverage", () => {
  it("所有新增/变更指标、清洗、质检和设计项都必须映射", () => {
    const parsed = ledger()
    expect(parsed.complete).toBe(true)
    const result = validateRequirementCoverage({ ledger: parsed, coverage: [], plannedFiles: [file] })
    expect(result.ok).toBe(false)
    expect(result.missing).toEqual(expect.arrayContaining(["M_GMV", "M_AOV", "C_PAID", "Q_ID", "design:dwd_orders"]))

    const full = parsed.requirements.filter((item) => item.type !== "delivery").map((item) => ({
      requirementId: item.id,
      plannedFiles: [file],
    }))
    expect(validateRequirementCoverage({ ledger: parsed, coverage: full, plannedFiles: [file] }).ok).toBe(true)
  })

  it("未知 ID、重复 ID、空文件和计划外文件均失败", () => {
    const parsed = ledger()
    const base = parsed.requirements.filter((item) => item.type !== "delivery").map((item) => ({
      requirementId: item.id, plannedFiles: [file],
    }))
    const unknown = validateRequirementCoverage({
      ledger: parsed,
      coverage: [...base, { requirementId: "M_UNKNOWN", plannedFiles: [file] }],
      plannedFiles: [file],
    })
    expect(unknown.unknown).toContain("M_UNKNOWN")
    const duplicate = validateRequirementCoverage({
      ledger: parsed,
      coverage: [...base, { requirementId: "M_GMV", plannedFiles: [file] }],
      plannedFiles: [file],
    })
    expect(duplicate.duplicate).toContain("M_GMV")
    const invalid = validateRequirementCoverage({
      ledger: parsed,
      coverage: base.map((item) => item.requirementId === "M_GMV" ? { ...item, plannedFiles: ["sqls/dwd/other.sql"] } : item),
      plannedFiles: [file],
    })
    expect(invalid.invalidFiles.some((value) => value.startsWith("M_GMV:"))).toBe(true)
  })
})

describe("scanRequirementCoverage", () => {
  function fullCoverage() {
    return ledger().requirements.filter((item) => item.type !== "delivery").map((item) => ({
      requirementId: item.id, plannedFiles: [file],
    }))
  }

  it("有效 hash 回执不够：代码必须包含真实需求/表/字段锚点", () => {
    const actual = hashes()[file]
    const result = scanRequirementCoverage({
      workspace, ledger: ledger(), coverage: fullCoverage(), plannedFiles: [file],
      scopeHashes: { [file]: actual }, verifiedHashes: { [file]: actual },
    })
    expect(result.ok).toBe(false)
    expect(result.uncovered.some((issue) => issue.code === "E_REQUIREMENT_ANCHOR_MISSING" && issue.requirementId === "M_GMV")).toBe(true)
  })

  it("拒绝 SELECT/COUNT/id 等通用子串作为 implementationSymbols", () => {
    fs.writeFileSync(path.join(workspace, file), "SELECT id, COUNT(*) FROM orders")
    const actual = hashes()[file]
    const coverage = ledger().requirements.filter((item) => item.type !== "delivery").map((item) => ({
      requirementId: item.id,
      plannedFiles: [file],
      implementationSymbols: ["SELECT", "COUNT", "id"],
    }))
    const result = scanRequirementCoverage({
      workspace, ledger: ledger(), coverage, plannedFiles: [file],
      scopeHashes: { [file]: actual }, verifiedHashes: { [file]: actual },
    })
    expect(result.ok).toBe(false)
    expect(result.uncovered.some((issue) => issue.code === "E_REQUIREMENT_ANCHOR_MISSING")).toBe(true)
  })

  it("注释和字符串中的伪声明/编码不能作为实现锚点", async () => {
    const { requirementAnchorPresent, executableCodeMask } = await import("../code-agent/lib/requirement-coverage")
    const item = ledger().requirements.find((entry) => entry.id === "M_GMV")!
    for (const content of [
      "-- function buildSales() M_GMV",
      "/* class buildSales M_GMV */",
      "/* outer /* inner */ buildSales M_GMV */",
      "# def buildSales(): M_GMV",
      "const marker = 'function buildSales() M_GMV'",
    ]) {
      expect(requirementAnchorPresent(item, content, ["buildSales"]), content).toBe(false)
      expect(executableCodeMask(content)).not.toContain("buildSales")
    }
  })

  it("控制结构不能作为实现符号；真实函数/类/变量声明仍可验证", () => {
    const item = ledger().requirements.find((entry) => entry.id === "M_GMV")!
    for (const symbol of ["switch", "for", "catch", "if", "while"]) {
      const content = `${symbol} (kind) { return 1; }`
      expect(requirementAnchorPresent(item, content, [symbol]), symbol).toBe(false)
    }
    for (const [symbol, content] of [
      ["ready", "if ready(kind) { return }"],
      ["classify", "switch classify(x) { }"],
      ["checkKind", "for checkKind(x) { }"],
      ["handleError", "catch handleError(error) { }"],
    ]) {
      expect(requirementAnchorPresent(item, content, [symbol]), content).toBe(false)
    }
    expect(requirementAnchorPresent(
      item,
      "function buildSales() { return 1 }",
      ["buildSales"],
    )).toBe(true)
    expect(requirementAnchorPresent(
      item,
      "class SalesMetric { value() { return 1 } }",
      ["SalesMetric"],
    )).toBe(true)
    expect(requirementAnchorPresent(
      item,
      "const salesMetric = () => 1",
      ["salesMetric"],
    )).toBe(true)
    expect(requirementAnchorPresent(
      item,
      "public class SalesJob { public void buildSales() { return; } }",
      ["buildSales"],
    )).toBe(true)
  })

  it("PostgreSQL dollar quote 中的编码/表名不是可执行锚点", () => {
    const item = ledger().requirements.find((entry) => entry.id === "M_GMV")!
    for (const content of [
      "SELECT $$ M_GMV dwd_orders $$",
      "SELECT $tag$ M_GMV dwd_orders $tag$",
      "SELECT $amount FROM orders",
    ]) {
      const masked = executableCodeMask(content)
      if (content.includes("$$") || content.includes("$tag$")) {
        expect(masked).not.toContain("M_GMV")
        expect(masked).not.toContain("dwd_orders")
        expect(requirementAnchorPresent(item, content)).toBe(false)
      } else {
        expect(masked).toContain("$amount")
      }
    }
    expect(requirementAnchorPresent(
      item,
      "SELECT M_GMV, dwd_orders FROM orders",
    )).toBe(true)
  })

  it("写入稳定编码与目标表锚点后通过；文件变化使回执失效", () => {
    fs.writeFileSync(path.join(workspace, file), [
      "INSERT INTO dwd_orders (order_id, paid_amount)",
      "SELECT order_id, amount AS paid_amount,",
      "  SUM(amount) AS M_GMV,",
      "  SUM(amount) / COUNT(*) AS M_AOV,",
      "  CASE WHEN order_status = 'paid' THEN 1 ELSE 0 END AS C_PAID,",
      "  COUNT(*) FILTER (WHERE order_id IS NOT NULL) AS Q_ID",
      "FROM orders",
    ].join("\n"))
    const actual = hashes()[file]
    const passed = scanRequirementCoverage({
      workspace, ledger: ledger(), coverage: fullCoverage(), plannedFiles: [file],
      scopeHashes: { [file]: actual }, verifiedHashes: { [file]: actual },
    })
    expect(passed.ok).toBe(true)
    expect(passed.covered).toEqual(expect.arrayContaining(["M_GMV", "M_AOV", "C_PAID", "Q_ID", "design:dwd_orders"]))

    const stale = scanRequirementCoverage({
      workspace, ledger: ledger(), coverage: fullCoverage(), plannedFiles: [file],
      scopeHashes: { [file]: actual }, verifiedHashes: { [file]: "sha256:old" },
    })
    expect(stale.ok).toBe(false)
    expect(stale.uncovered.every((issue) => issue.code === "E_REQUIREMENT_RECEIPT_MISSING" || issue.code === "E_REQUIREMENT_ANCHOR_MISSING" || issue.code === "E_REQUIREMENT_FILE_STALE")).toBe(true)
  })
})
