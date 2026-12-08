import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { codeGuard } from "../code-agent/state"
import { CODE_SUBAGENTS } from "../code-agent/code-subagents"
import { loadDocTool } from "../code-agent/tools/load-doc"
import { planTool } from "../code-agent/tools/plan"
import { writeTool } from "../code-agent/tools/write"
import { guardTool, loadStateRecord } from "../../shared/tools/state-guard"
import {
  diffMetricRequirements,
  extractDocMetricCodes,
  resetDocMetricsForTest,
  setDocMetricState,
} from "./support/legacy-doc-metrics"
import { recordDocVersion } from "../../shared/lib/doc-history"
import { sha256 } from "../../shared/lib/util"
import { jobEnginesOf } from "../../shared/code-artifact/code-structure"
import { codeContextManager } from "../code-agent/context"
import { readDocLedger } from "../code-agent/lib/doc-ledger"
import { attachModelToHistoryVersion, modelFromMarkdown, modelWithHashes, writeModelForDocument } from "./support/requirement-model-fixture"

const sessionId = `code-incremental-${Date.now()}`

afterEach(() => {
  resetDocMetricsForTest(sessionId)
})

function ctx(workspace: string, guardFacts: Record<string, unknown> = { docHash: "sha256:doc", processingMode: "spark-sql" }) {
  return { sessionId, runId: sessionId, agentId: "code-agent" as const, state: "plan", workspace, backend: undefined, input: {}, guardFacts }
}

function metricRow(code: string, logic = "SUM(price)"): string {
  return `| ${code} | 指标${code} | 业务含义 | 交易域 | ${logic} | 日 | dt | 业务日期 | 1=1 | 源表 | 元 | decimal(18,2) | 负责人 |`
}

function docOf(rows: string[], statuses: string[] = []): string {
  return [
    "## 1. 文档信息",
    "内容",
    "",
    "## 5. 指标定义",
    "| 指标编码 | 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 统计粒度 | 时间维度 | 可下钻维度 | 过滤条件 | 数据来源 | 单位 | 精度/格式 | 负责人 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    ...statuses,
    "",
    "## 6. 数据清洗规则",
    "内容",
  ].join("\n")
}

describe("code-agent 增量指标状态", () => {
  it("状态=删除 不计入生效指标，状态=调整 会标记 changed", () => {
    const current = docOf(
      [metricRow("M001"), metricRow("M002", "COUNT(DISTINCT order_id)"), metricRow("M003")],
      ["- M002：状态=调整；说明=口径改为去重订单", "- M003：状态=删除；说明=业务下线"],
    )
    expect(extractDocMetricCodes(current)).toEqual(["M001", "M002"])

    const previous = docOf([metricRow("M001"), metricRow("M002"), metricRow("M003")])
    const changes = diffMetricRequirements(previous, current)
    expect(changes.unchanged).toEqual(["M001"])
    expect(changes.changed).toEqual(["M002"])
    expect(changes.removed).toEqual(["M003"])
    expect(changes.deleted).toEqual(["M003"])
    expect(changes.added).toEqual([])
  })

  it("新增指标进入 added，未变指标保持 unchanged", () => {
    const previous = docOf([metricRow("M001")])
    const current = docOf([metricRow("M001"), metricRow("M004")])
    const changes = diffMetricRequirements(previous, current)
    expect(changes.added).toEqual(["M004"])
    expect(changes.unchanged).toEqual(["M001"])
    expect(changes.changed).toEqual([])
    expect(changes.removed).toEqual([])
  })

  it("code-load-doc 不把未交付 checkpoint 当增量基线", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-checkpoint-baseline-"))
    const docPath = "docs/sales/sales_开发需求.md"
    const current = docOf([metricRow("M001")])
    const written = writeModelForDocument(workspace, docPath, current)
    recordDocVersion({ workspace, docPath, content: written.document, kind: "checkpoint" })
    const result = loadDocTool.execute({ docPath }, ctx(workspace)) as Record<string, unknown>
    expect(result.metricCodes).toEqual(["M001"])
    expect(result.incremental).toBe(false)
    expect(result.metricChanges).toMatchObject({ added: ["M001"], unchanged: [] })
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it("code-load-doc 用历史快照计算增量", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-incremental-"))
    const docPath = "docs/sales/sales_开发需求.md"
    const previous = docOf([metricRow("M001"), metricRow("M002")])
    const current = docOf([metricRow("M001"), metricRow("M002", "COUNT(DISTINCT id)"), metricRow("M004")])
    const previousModel = modelFromMarkdown(previous)
    const recorded = recordDocVersion({ workspace, docPath, content: previous, kind: "delivered" })
    attachModelToHistoryVersion({
      workspace, docPath, version: recorded.version,
      model: modelWithHashes({ ...previousModel, documentHash: recorded.hash }),
    })
    writeModelForDocument(workspace, docPath, current)

    const result = loadDocTool.execute({ docPath }, ctx(workspace)) as Record<string, unknown>
    expect(result.metricCodes).toEqual(["M001", "M002", "M004"])
    expect(result.incremental).toBe(true)
    expect(result.metricChanges).toMatchObject({
      added: ["M004"],
      changed: ["M002"],
      unchanged: ["M001"],
      removed: [],
    })
  })

  it("code-load-doc 返回业务时效推断", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-workload-"))
    const docPath = "docs/sales/sales_开发需求.md"
    const document = [
      "## 1. 文档信息\nT+1 每日产出日报，04:30 前完成。",
      "## 5. 指标定义\n| 指标编码 | 指标名称 | 计算口径 |\n| --- | --- | --- |\n| M001 | 指标 | SUM(a) |",
      "## 6. 数据清洗规则\n| 规则编码 | 规则名称 | 动作 |\n| --- | --- | --- |\n| C001 | 去重 | dedupe |",
      "## 7. 数据质检规则\n| 规则编码 | 规则名称 | 规则类型 |\n| --- | --- | --- |\n| Q001 | 非空 | not_null |",
      "## 8. 数据模型与数仓分层设计\n| 设计编码 | 目标表 | 分层 |\n| --- | --- | --- |\n| D001 | dwd_orders | dwd |",
    ].join("\n\n")
    writeModelForDocument(workspace, docPath, document)
    const result = loadDocTool.execute({ docPath }, ctx(workspace)) as {
      ok?: boolean
      workloadInference?: { workloadType?: string; confidence?: string }
    }
    expect(result.docHash).toMatch(/^[a-f0-9]{64}$/)
    expect(result.workloadInference?.workloadType).toBe("batch")
    expect(result.workloadInference?.confidence).toBe("high")
  })
})

describe("sql-developer 写入后必须自检", () => {
  it("write→verify→check fail→develop；check pass→submit→finalize", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-incremental-"))
    const session = `code-sub-gate-${Date.now()}`
    const sub = CODE_SUBAGENTS["sql-developer"]
    const context = {
      sessionID: session,
      runId: session,
      agentId: "sql-developer" as const,
      state: "develop",
      workspace,
      directory: workspace,
      backend: undefined,
      input: {},
      guardFacts: {},
    }
    const fake = (name: string, result: Record<string, unknown>) =>
      guardTool(sub.guard, name, {
        description: name,
        args: {},
        execute: async () => result,
      })
    const write = fake("code-write", { files: [{ path: "sqls/dwd/a.sql" }] })
    const checkFail = fake("code-check", {
      ok: false,
      issues: [{ code: "E_TEST", message: "bad", severity: "error" }],
    })
    const checkPass = fake("code-check", { ok: true, issues: [] })

    await write.execute({ files: [] }, context)
    expect(loadStateRecord(session, sub.guard).state).toBe("verify")
    const repeated = await write.execute({ files: [] }, context)
    expect(String(repeated)).toContain("E_STATE_TOOL")

    await checkFail.execute({ files: [] }, context)
    expect(loadStateRecord(session, sub.guard).state).toBe("develop")

    await write.execute({ files: [] }, context)
    await checkPass.execute({ files: [] }, context)
    expect(loadStateRecord(session, sub.guard).state).toBe("submit")

    const finalize = fake(sub.finalizeTool, { ok: true })
    const done = await finalize.execute(
      { files: [{ path: "sqls/dwd/a.sql", hash: "h", bytes: 1 }], check: { ok: true, issues: [] }, summary: "ok" },
      context,
    )
    expect(String(done)).not.toContain("E_STATE")
  })
})

describe("code-agent 增量计划与写入闸门", () => {
  async function executeIncrementalPlan(
    metrics: string[],
    base: ReturnType<typeof ctx>,
  ): Promise<unknown> {
    // 这些用例只验证指标增量规则；提供完整第 5～8 章和全部映射以满足新门禁。
    const content = docOf([metricRow("M001"), metricRow("M002"), metricRow("M004")])
      .replace("## 6. 数据清洗规则\n内容", [
        "## 6. 数据清洗规则",
        "| 规则编码 | 规则名称 | 动作 |",
        "| --- | --- | --- |",
        "| C001 | 去重 | dedupe |",
        "## 7. 数据质检规则",
        "| 规则编码 | 规则名称 | 规则类型 |",
        "| --- | --- | --- |",
        "| Q001 | 非空 | not_null |",
        "## 8. 数据模型与数仓分层设计",
        "| 设计编码 | 目标表 | 分层 |",
        "| --- | --- | --- |",
        "| D001 | dwd_orders | dwd |",
      ].join("\n"))
    const docPath = "docs/sales/plan_开发需求.md"
    const written = writeModelForDocument(base.workspace, docPath, content)
    const previousMarkdown = docOf([metricRow("M001"), metricRow("M002", "SUM(old_amount)")])
    const previousModel = modelWithHashes({
      ...modelFromMarkdown(previousMarkdown),
      documentHash: sha256(previousMarkdown),
    })
    const delivered = recordDocVersion({ workspace: base.workspace, docPath, content: previousMarkdown, kind: "delivered" })
    attachModelToHistoryVersion({
      workspace: base.workspace, docPath, version: delivered.version,
      model: { ...previousModel, documentHash: delivered.hash },
    })
    const docHash = `sha256:${written.docHash}`
    const ready = { ...base, guardFacts: { ...base.guardFacts, docPath, docHash } }
    const file = "sqls/dwd/dwd_orders.sql"
    const ledger = readDocLedger(base.workspace, docPath, docHash)!
    const requirementCoverage = ledger.requirements
      .filter((item) => item.type !== "delivery")
      .map((item) => ({ requirementId: item.id, plannedFiles: [file] }))
    return planTool.execute({
      tables: ["dwd_orders"], metrics, steps: ["实现增量指标"], files: [file], requirementCoverage,
    }, ready)
  }

  it("plan 不允许重写未变更指标", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-incremental-"))
    setDocMetricState(sessionId, {
      active: new Set(["M001", "M002", "M004"]),
      deleted: new Set(),
      adjusted: new Set(["M002"]),
      changes: {
        added: ["M004"],
        changed: ["M002"],
        removed: [],
        unchanged: ["M001"],
        deleted: [],
        adjusted: ["M002"],
      },
    })
    const result = await executeIncrementalPlan(["M001"], ctx(workspace))
    expect(String(result)).toContain("E_INCREMENTAL_METRIC_UNCHANGED")
  })

  it("plan 允许新增/调整指标", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-incremental-"))
    setDocMetricState(sessionId, {
      active: new Set(["M001", "M002", "M004"]),
      deleted: new Set(),
      adjusted: new Set(["M002"]),
      changes: {
        added: ["M004"],
        changed: ["M002"],
        removed: [],
        unchanged: ["M001"],
        deleted: [],
        adjusted: ["M002"],
      },
    })
    const result = await executeIncrementalPlan(["M002", "M004"], ctx(workspace))
    expect(result).toMatchObject({ metrics: ["M002", "M004"] })
  })

  it("code-write 重写已有文件不得删除未标删除的指标", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-incremental-"))
    setDocMetricState(sessionId, {
      active: new Set(["M001", "M002"]),
      deleted: new Set(),
      adjusted: new Set(),
      changes: { added: [], changed: [], removed: [], unchanged: ["M001", "M002"], deleted: [], adjusted: [] },
    })
    const file = "sqls/dwd/dwd_orders.sql"
    fs.mkdirSync(path.join(workspace, "sqls/dwd"), { recursive: true })
    fs.writeFileSync(path.join(workspace, file), "-- M001\n-- M002\nSELECT 1;")
    const result = writeTool.execute({ files: [{ path: file, content: "-- M001\nSELECT 1;" }] }, ctx(workspace))
    expect(String(result)).toContain("E_INCREMENTAL_METRIC_REMOVED")
    expect(String(result)).toContain("M002")
  })

  it("finalize 的 plan/check 以 facts 为准，显式 files 的旧 hash/bytes 与额外路径被定位", () => {
    const facts = {
      docPath: "docs/sales/sales_开发需求.md",
      docHash: "sha256:doc",
      plan: { tables: ["dwd_orders"], metrics: ["M002"], steps: ["实现"] },
      files: [{ path: "sqls/dwd/dwd_orders.sql", hash: "h1", bytes: 1 }],
      sqlFiles: [],
      jobFiles: [],
      lastCheck: { ok: true },
      reviewPlan: { requiredFiles: ["sqls/dwd/dwd_orders.sql"], noWorkBasis: null },
    }
    const good = {
      docPath: facts.docPath,
      docHash: facts.docHash,
      plan: { tables: ["evil"], metrics: [], steps: ["fake"] },
      files: facts.files,
      check: { ok: false, issues: [] },
      written: true,
    }
    // 无 workspace 的纯函数测试只核对声明一致性；真实 requireFacts 仍强制磁盘证据。
    expect(codeGuard.finalizeGuard?.(good, facts, {})).toEqual([])
    expect(codeGuard.finalizeGuard?.({ ...good, docHash: "sha256:other" }, facts, {})).toContain(
      "docHash:finalize-mismatch",
    )
    expect(
      codeGuard.finalizeGuard?.({ docPath: facts.docPath, docHash: facts.docHash }, facts, {}),
    ).toEqual([])
    expect(
      codeGuard.finalizeGuard?.({ ...good, files: [{ path: "sqls/other.sql", hash: "h1", bytes: 1 }] }, facts, {}),
    ).toEqual(expect.arrayContaining([
      "files:missing:sqls/dwd/dwd_orders.sql",
      "files:undeclared:sqls/other.sql",
    ]))
    expect(
      codeGuard.finalizeGuard?.({
        ...good,
        files: [{ path: "sqls/dwd/dwd_orders.sql", hash: "sha256:other", bytes: 2 }],
      }, facts, {}),
    ).toEqual(expect.arrayContaining([
      "files:hash-mismatch:sqls/dwd/dwd_orders.sql",
      "files:bytes-mismatch:sqls/dwd/dwd_orders.sql",
    ]))
    expect(codeGuard.finalizeGuard?.({ ...good, check: { ok: true } }, { ...facts, lastCheck: { ok: false } }, {}))
      .toContain("lastCheck:not-passed")
  })
})

describe("job-developer finalize 闸门", () => {
  const spec = CODE_SUBAGENTS["job-developer"]
  const guard = spec.guard.finalizeGuard!

  it("只有 SQL、planReport=false、未自检 → 拒绝提交", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-job-gate-"))
    const sql = "SELECT 1;"
    fs.mkdirSync(path.join(workspace, "sqls/ads"), { recursive: true })
    fs.writeFileSync(path.join(workspace, "sqls/ads/a.sql"), sql)
    const problems = guard(
      { files: [{ path: "sqls/ads/a.sql", hash: sha256(sql), bytes: Buffer.byteLength(sql) }], planReport: false },
      { lastCheck: { ok: true } },
      { workspace },
    )
    expect(problems).toContain("jobFiles:no-source")
    expect(problems).toContain("planReport:false")
    expect(problems).toContain("lastPlanCheck:not-passed")
  })

  it("作业源文件 + 计划报告 + 双检查通过 → 放行", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-job-gate-"))
    const code = "# @datasource: olist_orders\n# @engine: python\n# @upstream: sqls/ods/ods_olist_orders.sql\n# @params: dt=业务日期\nprint('job')\n"
    const report = JSON.stringify({ tables: ["olist_orders"], joins: [], outputs: ["ads_trade_daily_paid_sales_summary"] })
    fs.mkdirSync(path.join(workspace, "python/ads"), { recursive: true })
    fs.mkdirSync(path.join(workspace, "plans"), { recursive: true })
    fs.writeFileSync(path.join(workspace, "python/ads/order_trade_daily_job.py"), code)
    fs.writeFileSync(path.join(workspace, "plans/plan-report.json"), report)
    const problems = guard(
      {
        files: [
          { path: "python/ads/order_trade_daily_job.py", hash: sha256(code), bytes: Buffer.byteLength(code) },
        ],
        planReport: true,
      },
      { lastCheck: { ok: true }, lastPlanCheck: { ok: true } },
      { workspace },
    )
    expect(problems).toEqual([])
  })
})

describe("job-developer 硬状态机", () => {
  const guard = CODE_SUBAGENTS["job-developer"].guard

  it("code-write 使检查失效；plan-validate/code-check 双通过才进入 submit", () => {
    expect(CODE_SUBAGENTS["job-developer"].toolNames).toContain("code-plan-report")
    expect(guard.invalidates?.["code-write"]?.({}, "develop", { ok: true }, {})).toEqual(
      expect.arrayContaining(["lastCheck", "lastPlanCheck"]),
    )
    const check = guard.advance?.["code-check"] as (
      input: unknown,
      current: string,
      result: Record<string, unknown>,
      facts: Record<string, unknown>,
    ) => string
    expect(check({}, "develop", { ok: true }, { lastPlanCheck: { ok: false } })).toBe("develop")
    expect(check({}, "develop", { ok: true }, { lastPlanCheck: { ok: true } })).toBe("submit")
    const validate = guard.advance?.["code-plan-validate"] as (
      input: unknown,
      current: string,
      result: Record<string, unknown>,
      facts: Record<string, unknown>,
    ) => string
    expect(validate({}, "develop", { ok: true }, { lastCheck: { ok: false } })).toBe("develop")
    expect(validate({}, "develop", { ok: true }, { lastCheck: { ok: true } })).toBe("submit")
  })
})

describe("review 回执复用", () => {
  it("未变更文件沿用上一轮通过回执，只检查变化文件", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-review-reuse-"))
    const oldPath = "sqls/dwd/old.sql"
    const newPath = "sqls/dwd/new.sql"
    const oldContent = "SELECT 1;"
    const newContent = "SELECT 2;"
    fs.mkdirSync(path.join(workspace, "sqls/dwd"), { recursive: true })
    fs.writeFileSync(path.join(workspace, oldPath), oldContent)
    fs.writeFileSync(path.join(workspace, newPath), newContent)
    const facts = {
      docHash: "doc",
      reviewPlan: {
        reviewGeneration: 1,
        scopeHash: "",
        requiredChecks: ["code-check"],
        planReportRequired: false,
        noWorkBasis: null,
        requiredFiles: [oldPath, newPath],
        ownerByIssueCode: {},
      },
      reviewReceipts: [
        {
          check: "code-check",
          generation: 0,
          scopeHash: "old-scope",
          status: "completed",
          verdict: "passed",
          issues: [],
          checkedHashes: { [oldPath]: `sha256:${sha256(oldContent)}` },
          completedAt: new Date().toISOString(),
        },
      ],
    }
    const patch = codeGuard.observe?.["code-check"]?.(
      { ok: true, issues: [] },
      { files: [{ path: newPath }] },
      facts,
      { workspace },
    ) as { reviewReceipts: Array<{ checkedHashes: Record<string, string> }>; reviewPendingFiles: string[] }
    const latest = patch.reviewReceipts[patch.reviewReceipts.length - 1]
    expect(Object.keys(latest.checkedHashes)).toEqual(expect.arrayContaining([oldPath, newPath]))
    expect(patch.reviewPendingFiles).toEqual([])
  })
})

describe("作业引擎参数化", () => {
  it("从文件推断 spark/flink/python，并按引擎注入规范", () => {
    expect(
      jobEnginesOf([
        "python/ads/order_job.py",
        "spark-app/src/main/scala/com/dataforge/dwd/SparkJob.scala",
        "flink-app/src/main/java/com/dataforge/dws/FlinkJob.java",
        "sqls/ods/ods_orders.sql",
      ]),
    ).toEqual(["spark", "flink", "python"])

    const input = codeContextManager.buildInput({
      parentInput: { expectedTables: ["dwd_orders"] },
      instruction: "实现作业",
      facts: {
        plan: { files: ["spark-app/src/main/scala/com/dataforge/dwd/SparkJob.scala"] },
        jobEngines: ["spark"],
      },
    })
    expect(input.jobEngines).toEqual(["spark"])
    expect(String((input.engineGuidance as Record<string, string>).spark)).toContain("DataFrame")
    expect((input.engineGuidance as Record<string, string>).flink).toBeUndefined()
  })
})
