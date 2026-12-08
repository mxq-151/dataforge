import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { readDocLedger, workspaceScopeHash } from "../code-agent/lib/doc-ledger"
import { writeModelForDocument, attachModelToHistoryVersion, modelFromMarkdown, modelWithHashes, ledgerFromLegacyMarkdown } from "./support/requirement-model-fixture"
import {
  requirementAnchorPresent,
  scanRequirementCoverage,
  validateRequirementCoverage,
} from "../code-agent/lib/requirement-coverage"
import { planTool } from "../code-agent/tools/plan"
import { mergeWhitelist, resetWhitelistForTest } from "../code-agent/lib/whitelist"
import { codeGuard } from "../code-agent/state"
import { sha256 } from "../../shared/lib/util"
import { recordDocVersion } from "../../shared/lib/doc-history"

const sessionId = `requirement-coverage-${Date.now()}`
const roots: string[] = []

afterEach(() => {
  resetWhitelistForTest(sessionId)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "requirement-coverage-"))
  roots.push(root)
  return root
}

const METRIC_HEADER = "| 指标编码 | 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 统计粒度 | 时间维度 | 可下钻维度 | 过滤条件 | 数据来源 | 单位 | 精度/格式 | 负责人 |"
const CLEAN_HEADER = "| 规则编码 | 规则名称 | 阶段 | 动作 | 目标 | 规则表达式 | 异常处理 | 优先级 | 生效版本 |"
const QUALITY_HEADER = "| 规则编码 | 规则名称 | 规则类型 | 目标 | 严重级别 | 规则表达式 | 处理方式 | 负责人 |"
const DESIGN_HEADER = "| 设计编码 | 目标表 | 分层 | 来源字段 | 目标字段 | 粒度 | 分区 |"

function document(options: { metrics?: string[]; includeChapters?: number[] } = {}): string {
  const metrics = options.metrics ?? ["M001", "M002"]
  const included = new Set(options.includeChapters ?? [5, 6, 7, 8])
  const chapters: string[] = []
  if (included.has(5)) {
    chapters.push([
      "## 5. 指标定义",
      METRIC_HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...metrics.map((code) => `| ${code} | 指标${code} | 业务含义 | sales | SUM(amount) | 天 | dt | 域 | 1=1 | orders | 元 | decimal | 张三 |`),
    ].join("\n"))
  }
  if (included.has(6)) {
    chapters.push([
      "## 6. 数据清洗规则",
      CLEAN_HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| C001 | 订单去重 | ods | dedupe | orders.order_id | ROW_NUMBER()=1 | 保留最新 | 1 | v1 |",
    ].join("\n"))
  }
  if (included.has(7)) {
    chapters.push([
      "## 7. 数据质检规则",
      QUALITY_HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| Q001 | 订单非空 | 非空 | dwd_orders.order_id | error | order_id IS NOT NULL | 阻断 | 李四 |",
    ].join("\n"))
  }
  if (included.has(8)) {
    chapters.push([
      "## 8. 数据模型与数仓分层设计",
      DESIGN_HEADER,
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| D001 | dwd_orders | dwd | amount | paid_amount | order_id | dt |",
      "| D002 | dws_sales_daily | dws | paid_amount | sales_amount | dt | dt |",
    ].join("\n"))
  }
  return chapters.join("\n\n")
}

function writeDoc(workspace: string, content = document()): { docPath: string; docHash: string; model: ReturnType<typeof writeModelForDocument>["model"] } {
  const docPath = "docs/sales/sales_开发需求.md"
  const written = writeModelForDocument(workspace, docPath, content)
  return { docPath, docHash: written.docHash, model: written.model }
}

function planContext(workspace: string, docHash: string, docPath: string) {
  mergeWhitelist(sessionId, ["dwd_orders", "dws_sales_daily"], true)
  return {
    sessionId,
    runId: sessionId,
    agentId: "code-agent" as const,
    state: "planning",
    workspace,
    backend: undefined,
    input: { expectedTables: ["dwd_orders", "dws_sales_daily"], processingMode: "spark-sql" },
    guardFacts: { docHash, docPath, processingMode: "spark-sql" },
  }
}

function mapping(ids: string[], file = "sqls/dwd/dwd_orders.sql") {
  return ids.map((requirementId) => ({ requirementId, plannedFiles: [file], implementationSymbols: [] }))
}

describe("第 5～8 章台账", () => {
  it("保留模型规范字段、来源位置、内容 hash 和不依赖行序的设计稳定 ID", () => {
    const ledger = ledgerFromLegacyMarkdown(document(), "h")
    expect(ledger.complete).toBe(true)
    expect(ledger.counts).toMatchObject({ metric: 2, cleaning: 1, quality: 1, design: 2 })
    const metric = ledger.requirements.find((item) => item.id === "M001")!
    expect(metric.fields.caliber).toBe("SUM(amount)")
    expect(metric.fields["计算口径"]).toBeUndefined()
    expect(metric.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(metric.sourceLocation).toMatchObject({ chapter: 5, line: expect.any(Number) })
    const design = ledger.requirements.find((item) => item.table === "dwd_orders")!
    expect(design.id).toBe("design:dwd_orders")
    expect(design.fields.sourceField).toBe("amount")
    expect(design.fields.targetField).toBe("paid_amount")

    const reordered = document().replace(
      /\| D001 \| dwd_orders[^\n]*\n\| D002 \| dws_sales_daily[^\n]*/,
      "| D002 | dws_sales_daily | dws | paid_amount | sales_amount | dt | dt |\n| D001 | dwd_orders | dwd | amount | paid_amount | order_id | dt |",
    )
    expect(ledgerFromLegacyMarkdown(reordered, "h2").requirements.map((item) => item.id).sort()).toEqual(
      ledger.requirements.map((item) => item.id).sort(),
    )
  })

  it("缺章、空章、无编码行和解析异常均为 incomplete；历史比较产生 changed/unchanged", () => {
    expect(ledgerFromLegacyMarkdown(document({ includeChapters: [5, 6, 7] }), "h").complete).toBe(false)
    const empty = document().replace(
      /\| C001 \| 订单去重[^\n]*/,
      "|  |  |  |  |  |  |  |  |",
    )
    const emptyLedger = ledgerFromLegacyMarkdown(empty, "h")
    expect(emptyLedger.complete).toBe(false)
    expect(emptyLedger.parseIssues.some((issue) => issue.chapter === 6)).toBe(true)

    const previous = document()
    const current = document({ metrics: ["M001", "M002"] }).replace("SUM(amount)", "SUM(paid_amount)")
    const incremental = ledgerFromLegacyMarkdown(current, "current", { previousContent: previous })
    expect(incremental.requirements.find((item) => item.id === "M001")?.changeStatus).toBe("changed")
    expect(incremental.requirements.find((item) => item.id === "M002")?.changeStatus).toBe("unchanged")
    expect(incremental.changeCounts.metric).toMatchObject({ changed: 1, unchanged: 1 })
  })
})

describe("code-plan 需求覆盖与设计表", () => {
  it("多类型漏映射、未知 ID、空文件和非法/计划外文件均返回具体 missing/unknown", async () => {
    const workspace = tempWorkspace()
    const { docPath, docHash } = writeDoc(workspace)
    const ctx = planContext(workspace, docHash, docPath)
    const ledger = readDocLedger(workspace, docPath, docHash)!
    const allIds = ledger.requirements.filter((item) => item.type !== "delivery").map((item) => item.id)

    const omitted = await planTool.execute({
      tables: ["dwd_orders"], metrics: ["M001", "M002"], steps: ["实现"], files: ["sqls/dwd/dwd_orders.sql"],
      requirementCoverage: mapping(["M001", "C001", "Q001", "design:dwd_orders", "design:dws_sales_daily"]),
    }, ctx)
    expect(String(omitted)).toContain("E_REQUIREMENT_COVERAGE")
    expect(String(omitted)).toContain("M002")

    const unknown = validateRequirementCoverage({
      ledger,
      plannedFiles: ["sqls/dwd/dwd_orders.sql"],
      coverage: [
        ...mapping(allIds),
        { requirementId: "M999", plannedFiles: ["sqls/dwd/dwd_orders.sql"] },
      ],
    })
    expect(unknown.ok).toBe(false)
    expect(unknown.unknown).toContain("M999")

    const invalid = validateRequirementCoverage({
      ledger,
      plannedFiles: ["sqls/dwd/dwd_orders.sql"],
      coverage: [
        ...mapping(allIds),
      ].map((item) => item.requirementId === "M001"
        ? { ...item, plannedFiles: ["python/orders.py"] }
        : item),
    })
    expect(invalid.invalidFiles.some((file) => file.startsWith("M001:"))).toBe(true)
  })

  it("完整映射通过并进入 scopeHash；designTables 夹带被拒绝，合法第 8 章表可用", async () => {
    const workspace = tempWorkspace()
    const { docPath, docHash } = writeDoc(workspace)
    const ctx = planContext(workspace, docHash, docPath)
    const ledger = readDocLedger(workspace, docPath, docHash)!
    const ids = ledger.requirements.filter((item) => item.type !== "delivery").map((item) => item.id)
    const input = {
      tables: ["dwd_orders"], metrics: ["M001", "M002"], steps: ["实现"], files: ["sqls/dwd/dwd_orders.sql"],
      requirementCoverage: mapping(ids),
    }
    const ok = await planTool.execute(input, ctx)
    expect(ok).toMatchObject({ requiredRequirementIds: expect.arrayContaining(ids), zeroWork: false })
    expect(String((ok as { scopeHash: string }).scopeHash)).toMatch(/^sha256:/)

    const smuggled = await planTool.execute({ ...input, designTables: ["evil_table"] }, ctx)
    expect(String(smuggled)).toContain("E_TABLE_NOT_DECLARED")
    expect(String(smuggled)).toContain("evil_table")
    const declared = await planTool.execute({ ...input, designTables: ["dwd_orders"] }, ctx)
    expect(declared).toMatchObject({ tables: ["dwd_orders"] })
  })
})

describe("finalize 实际代码锚点与 hash 回执", () => {
  function codeWithAnchors(): string {
    return [
      "INSERT INTO dwd_orders (order_id, paid_amount)",
      "SELECT order_id, amount AS paid_amount,",
      "  SUM(amount) AS M001,",
      "  SUM(paid_amount) AS M002,",
      "  CASE WHEN paid_amount > 0 THEN 1 ELSE 0 END AS C001,",
      "  COUNT(*) FILTER (WHERE order_id IS NOT NULL) AS Q001",
      "FROM orders;",
    ].join("\n")
  }

  function scan(workspace: string, content: string, coverage: ReturnType<typeof mapping>, previous?: string) {
    const doc = document()
    const ledger = ledgerFromLegacyMarkdown(doc, "doc", { previousContent: previous })
    const file = "sqls/dwd/dwd_orders.sql"
    const hash = `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`
    return scanRequirementCoverage({
      workspace,
      ledger,
      coverage,
      plannedFiles: [file],
      scopeHashes: { [file]: hash },
      verifiedHashes: { [file]: hash },
    })
  }

  it("伪映射失败；真实编码/符号/表字段锚点在有效 hash 回执下通过，代码变化后 stale", () => {
    const workspace = tempWorkspace()
    const file = "sqls/dwd/dwd_orders.sql"
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
    const fake = "SELECT 1 -- dwd_orders.sql 只是文件名相似"
    fs.writeFileSync(path.join(workspace, file), fake)
    const ids = ["M001", "M002", "C001", "Q001", "design:dwd_orders", "design:dws_sales_daily"]
    const fakeScan = scan(workspace, fake, mapping(ids))
    expect(fakeScan.ok).toBe(false)
    expect(fakeScan.uncovered.some((issue) => issue.code === "E_REQUIREMENT_ANCHOR_MISSING")).toBe(true)
    expect(requirementAnchorPresent(
      ledgerFromLegacyMarkdown(document(), "h").requirements.find((item) => item.id === "M001")!,
      "SELECT 1",
      ["buildSales"],
    )).toBe(false)

    const real = codeWithAnchors()
    fs.writeFileSync(path.join(workspace, file), real)
    const realScan = scan(workspace, real, mapping(ids))
    // dws_sales_daily 未在这段 SQL 中实现，不能被同一文件名自动视为覆盖。
    expect(realScan.uncovered.some((issue) => issue.requirementId === "design:dws_sales_daily")).toBe(true)
    const partialIds = ["M001", "M002", "C001", "Q001", "design:dwd_orders"]
    const withOtherDesignOutOfScope = ledgerFromLegacyMarkdown(document(), "h")
    withOtherDesignOutOfScope.requirements = withOtherDesignOutOfScope.requirements.filter(
      (item) => item.id !== "design:dws_sales_daily",
    )
    const passed = scanRequirementCoverage({
      workspace,
      ledger: withOtherDesignOutOfScope,
      coverage: mapping(partialIds),
      plannedFiles: [file],
      scopeHashes: { [file]: `sha256:${sha256(real)}` },
      verifiedHashes: { [file]: `sha256:${sha256(real)}` },
    })
    expect(passed.uncovered).toEqual([])
    expect(passed.ok).toBe(true)

    const changed = `${real}\n-- after review`
    const stale = scanRequirementCoverage({
      workspace,
      ledger: ledgerFromLegacyMarkdown(document(), "h"),
      coverage: mapping(partialIds),
      plannedFiles: [file],
      scopeHashes: { [file]: `sha256:${sha256(changed)}` },
      verifiedHashes: { [file]: `sha256:${sha256(real)}` },
    })
    expect(stale.ok).toBe(false)
    expect(stale.uncovered.some((issue) => issue.code === "E_REQUIREMENT_RECEIPT_MISSING")).toBe(true)
  })

  it("第 8 章只有来源表/来源字段时，SELECT 来源表不等于目标设计已实现", () => {
    const workspace = tempWorkspace()
    const file = "sqls/dwd/dwd_orders.sql"
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
    const content = "SELECT M001, C001, Q001 FROM ods.orders"
    fs.writeFileSync(path.join(workspace, file), content)
    const doc = [
      "## 8. 数据模型与数仓分层设计",
      "| 设计编码 | 来源表 | 来源字段 | 目标字段 |",
      "| --- | --- | --- | --- |",
      "| D003 | ods.orders | id | order_id |",
    ].join("\n")
    const ledger = ledgerFromLegacyMarkdown(doc, "h")
    const design = ledger.requirements.find((item) => item.fields.code === "D003")!
    expect(design).toBeTruthy()
    expect(design.table).not.toBe("ods.orders")
    expect(requirementAnchorPresent(design, content)).toBe(false)
    expect(requirementAnchorPresent(design, "SELECT id AS order_id FROM ods.orders")).toBe(true)
  })

  it("unchanged 项不要求重写；空台账即使 allowEmpty 也不能零工作放行", () => {
    const workspace = tempWorkspace()
    const file = "sqls/dwd/existing.sql"
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
    const content = "-- existing M001 M002 C001 Q001 dwd_orders dws_sales_daily"
    fs.writeFileSync(path.join(workspace, file), content)
    const unchanged = scan(workspace, content, [], document())
    expect(unchanged.ok).toBe(true)
    expect(unchanged.required).toEqual([])

    const incomplete = ledgerFromLegacyMarkdown("## 5. 指标定义\n", "h")
    const empty = scanRequirementCoverage({
      workspace,
      ledger: incomplete,
      coverage: [],
      plannedFiles: [],
      allowEmpty: true,
    })
    expect(empty.ok).toBe(false)
    expect(empty.uncovered.some((issue) => issue.code === "E_LEDGER_INCOMPLETE")).toBe(true)
  })

  it("零工作空映射不能绕过；历史全 unchanged 且真实文件/有效回执齐全才通过", () => {
    const workspace = tempWorkspace()
    const previous = document()
    const current = document({ metrics: ["M001"] })
    const previousModel = modelFromMarkdown(previous)
    const recorded = recordDocVersion({ workspace, docPath: "docs/sales/sales_开发需求.md", content: previous, kind: "delivered" })
    attachModelToHistoryVersion({
      workspace,
      docPath: "docs/sales/sales_开发需求.md",
      version: recorded.version,
      model: modelWithHashes({ ...previousModel, documentHash: recorded.hash }),
    })
    const { docPath, docHash } = writeDoc(workspace, current)
    const file = "sqls/dwd/existing.sql"
    const content = [
      "SELECT M001, C001, Q001, dwd_orders, dws_sales_daily",
      "FROM existing_table;",
    ].join("\n")
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
    fs.writeFileSync(path.join(workspace, file), content)
    const ledger = readDocLedger(workspace, docPath, docHash)!
    const ids = ledger.requirements.filter((item) => item.type !== "delivery").map((item) => item.id)
    const coverage = mapping(ids, file)
    const scope = workspaceScopeHash(docHash, [file], workspace)!
    const hash = scope.fileHashes[file]
    const receipts = [{
      check: "code-check", generation: 0, scopeHash: scope.scopeHash, status: "completed",
      verdict: "passed", issues: [], checkedHashes: { [file]: hash }, completedAt: new Date().toISOString(),
    }]
    const baseFacts = {
      docPath,
      docHash,
      metricChanges: { added: [], changed: [], removed: [], unchanged: ["M001"] },
      requirementCoverage: coverage,
      lastCheck: { ok: true, checkedHashes: { [file]: hash } },
      reviewAggregated: true,
      reviewPlan: {
        reviewGeneration: 0, scopeHash: scope.scopeHash, requiredChecks: ["code-check"],
        planReportRequired: false, noWorkBasis: null, requiredFiles: [],
      },
      reviewReceipts: receipts,
      zeroWorkNeedsReview: true,
      zeroWorkRequired: true,
    }
    const empty = codeGuard.requireFacts?.finalize?.(
      { ...baseFacts, requirementCoverage: [], plan: { requirementCoverage: [] } },
      { workspace, sessionId },
    ) as string[]
    expect(empty.join("\n")).toContain("E_REQUIREMENT_COVERAGE")

    const passed = codeGuard.requireFacts?.finalize?.(
      { ...baseFacts, plan: { requirementCoverage: coverage } },
      { workspace, sessionId },
    )
    expect(passed).toEqual([])
  })

  it("state.finalize 普通路径拒绝伪映射，零工作路径拒绝缺章/新增需求", () => {
    const workspace = tempWorkspace()
    const content = "SELECT 1"
    const file = "sqls/dwd/dwd_orders.sql"
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
    fs.writeFileSync(path.join(workspace, file), content)
    const { docPath, docHash } = writeDoc(workspace)
    const ledger = readDocLedger(workspace, docPath, docHash)!
    const ids = ledger.requirements.filter((item) => item.type !== "delivery").map((item) => item.id)
    const coverage = mapping(ids)
    const scope = workspaceScopeHash(docHash, [file], workspace)!
    const hash = scope.fileHashes[file]
    const facts = {
      docPath,
      docHash,
      plan: { tables: ["dwd_orders"], metrics: ["M001", "M002"], steps: ["实现"], requirementCoverage: coverage },
      requirementCoverage: coverage,
      lastCheck: { ok: true, checkedHashes: { [file]: hash } },
      reviewAggregated: true,
      reviewPlan: {
        reviewGeneration: 0,
        scopeHash: scope.scopeHash,
        requiredChecks: ["code-check"],
        planReportRequired: false,
        noWorkBasis: null,
        requiredFiles: [file],
      },
      reviewReceipts: [{
        check: "code-check", generation: 0, scopeHash: scope.scopeHash, status: "completed",
        verdict: "passed", issues: [], checkedHashes: { [file]: hash }, completedAt: new Date().toISOString(),
      }],
    }
    const context = { workspace, sessionId: sessionId }
    const problems = codeGuard.requireFacts?.finalize?.(facts, context) as string[]
    expect(problems.join("\n")).toContain("E_REQUIREMENT_ANCHOR_MISSING")

    const zeroFacts = {
      ...facts,
      reviewPlan: { ...facts.reviewPlan, requiredFiles: [], requiredChecks: [], noWorkBasis: "no-pending-requirements + current-valid-evidence" },
    }
    const zeroProblems = codeGuard.requireFacts?.finalize?.(zeroFacts, context) as string[]
    expect(zeroProblems.join("\n")).toMatch(/zeroWork:required-changes|E_REQUIREMENT_(?:FILE_STALE|ANCHOR_MISSING)/)

    const emptyDoc = writeModelForDocument(workspace, "docs/sales/empty_开发需求.md", "## 5. 指标定义\n")
    const emptyFacts = { ...zeroFacts, docPath: "docs/sales/empty_开发需求.md", docHash: emptyDoc.docHash }
    expect((codeGuard.requireFacts?.finalize?.(emptyFacts, context) as string[]).join("\n")).toContain("ledger-incomplete")
  })
})
