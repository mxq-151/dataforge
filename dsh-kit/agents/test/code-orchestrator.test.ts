import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { codeFinalize } from "../code-agent/code-agent"
import { sha256 } from "../../shared/lib/util"
import { CODE_SUBAGENTS } from "../code-agent/code-subagents"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"
import { allowedToolNames } from "../../shared/tools/state-guard"
import { afterSqlDevelopmentStage, codeGuard } from "../code-agent/state"
import { writeModelForDocument } from "./support/requirement-model-fixture"

function finalizeContext(workspace: string, facts: Record<string, unknown>) {
  return {
    sessionID: "s1", messageID: "m1", directory: workspace, worktree: workspace,
    guardFacts: facts,
  } as never
}

function writeCodeFile(workspace: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
  fs.writeFileSync(path.join(workspace, file), content)
}

describe("code-agent 编排器（子 agent 拆分）", () => {
  it("注册 sql-developer / job-developer 两个子 agent 与派发工具", () => {
    expect(Object.keys(CODE_SUBAGENTS)).toEqual(["sql-developer", "job-developer"])
    const parent = getDshAgentSpec("code-agent")
    expect(parent?.tools.map((tool) => tool.name)).toEqual([
      "code-dispatch",
      "code-load-doc",
      "code-stack",
      "code-context",
      "code-plan",
      "code-write",
      "code-check",
      "code-run-harness",
      "code-plan-report",
      "code-plan-validate",
      "code-finalize",
    ])
    expect(getDshAgentSpec("sql-developer")?.tools.map((tool) => tool.name)).toEqual([
      "code-write",
      "code-check",
      "sql-developer-finalize",
    ])
    expect(getDshAgentSpec("job-developer")?.tools.map((tool) => tool.name)).toEqual([
      "code-write",
      "code-check",
      "code-run-harness",
      "code-plan-report",
      "code-plan-validate",
      "job-developer-finalize",
    ])
    // DSH 注册全集后按阶段过滤；root 的任何阶段都不得执行子 agent 专属写入/harness。
    for (const stage of Object.keys(codeGuard.allowed)) {
      const allowed = allowedToolNames(codeGuard, stage)
      expect(allowed).not.toContain("code-write")
      expect(allowed).not.toContain("code-run-harness")
      expect(allowed).not.toContain("code-plan-report")
    }
  })

  it("code-finalize 从 facts 与磁盘自动填充文件 hash、plan 和检查结论", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-finalize-"))
    const file = "sqls/dwd/dwd_orders.sql"
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
    const content = "SELECT 1"
    fs.writeFileSync(path.join(workspace, file), content)
    const plan = { tables: ["dwd_orders"], metrics: ["M001"], steps: ["实现汇总"] }
    const docPath = "docs/sales/sales_开发需求.md"
    const { docHash } = writeModelForDocument(workspace, docPath, [
      "## 5. 指标定义\n| 指标编码 | 指标名称 | 计算口径 |\n| --- | --- | --- |\n| M001 | 销售额 | SUM(amount) |",
      "## 6. 数据清洗规则\n| 规则编码 | 规则名称 | 动作 |\n| --- | --- | --- |\n| C001 | 去重 | dedupe |",
      "## 7. 数据质检规则\n| 规则编码 | 规则名称 | 规则类型 |\n| --- | --- | --- |\n| Q001 | 非空 | not_null |",
      "## 8. 数据模型与数仓分层设计\n| 设计编码 | 目标表 | 分层 |\n| --- | --- | --- |\n| D001 | dwd_orders | dwd |",
    ].join("\n\n"))
    const result = await codeFinalize.execute(
      { docPath, docHash, domain: "sales" },
      {
        sessionID: "s1", messageID: "m1", directory: workspace, worktree: workspace,
        guardFacts: { plan, files: [{ path: file }], lastCheck: { ok: true, issues: [] } },
      } as never,
    )
    const output = JSON.parse(String(result))
    expect(output).toMatchObject({
      ok: true,
      plan,
      check: { ok: true, issues: [] },
      files: [{ path: file, hash: sha256(content), bytes: Buffer.byteLength(content) }],
    })
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it("finalize 重算可信文件，模型旧 hash/bytes、额外 files、plan/check/incremental 均不能污染输出", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-finalize-tamper-"))
    const file = "sqls/dwd/dwd_orders.sql"
    const otherFile = "sqls/ads/ads_orders.sql"
    const content = "SELECT M001 FROM dwd_orders"
    const otherContent = "SELECT 1"
    writeCodeFile(workspace, file, content)
    writeCodeFile(workspace, otherFile, otherContent)
    const plan = {
      tables: ["dwd_orders"], metrics: ["M001"], steps: ["实现汇总"], files: [file, otherFile],
      requirementCoverage: [{ requirementId: "M001", plannedFiles: [file] }],
    }
    const lastCheck = { ok: true, issues: [], checkedHashes: { [file]: "sha256:current" } }
    const metricChanges = { added: ["M001"], changed: [], removed: [], unchanged: [] }
    const coverage = { ok: true, issues: [], covered: ["M001"] }
    const docPath = "docs/sales/sales_开发需求.md"
    const { docHash } = writeModelForDocument(workspace, docPath, [
      "## 5. 指标定义\n| 指标编码 | 指标名称 | 计算口径 |\n| --- | --- | --- |\n| M001 | 销售额 | SUM(amount) |",
      "## 6. 数据清洗规则\n| 规则编码 | 规则名称 | 动作 |\n| --- | --- | --- |\n| C001 | 去重 | dedupe |",
      "## 7. 数据质检规则\n| 规则编码 | 规则名称 | 规则类型 |\n| --- | --- | --- |\n| Q001 | 非空 | not_null |",
      "## 8. 数据模型与数仓分层设计\n| 设计编码 | 目标表 | 分层 |\n| --- | --- | --- |\n| D001 | dwd_orders | dwd |",
    ].join("\n\n"))
    const facts = {
      docPath, docHash, domain: "sales", plan,
      files: [
        { path: file, hash: "sha256:old", bytes: 999 },
        { path: otherFile, hash: "sha256:old-other", bytes: 888 },
      ],
      lastCheck, metricChanges, requirementCoverageReport: coverage,
    }
    const result = await codeFinalize.execute({
      docPath: facts.docPath,
      docHash: facts.docHash,
      domain: "evil-domain",
      plan: { tables: ["evil"], metrics: [], steps: ["fake"] },
      files: [
        { path: file, hash: "sha256:stale", bytes: 1 },
        { path: otherFile, hash: "sha256:stale-other", bytes: 2 },
        { path: "sqls/dwd/not_registered.sql", hash: sha256("extra"), bytes: 5 },
      ],
      check: { ok: false, issues: [{ code: "FAKE", message: "fake", severity: "error" }] },
      incremental: { added: ["EVIL"] },
    }, finalizeContext(workspace, facts))
    const output = JSON.parse(String(result))
    // 额外文件明确失败，而不是从结果中静默过滤。
    expect(output).toMatchObject({ ok: false, code: "E_FINALIZE_FILE_FACTS" })
    expect(output.problems).toContain("files:undeclared:sqls/dwd/not_registered.sql")

    const accepted = await codeFinalize.execute({
      docPath: facts.docPath,
      docHash: facts.docHash,
      domain: "sales",
      plan: { tables: ["evil"], metrics: [], steps: ["fake"] },
      check: { ok: false, issues: [] },
      incremental: { added: ["EVIL"] },
    }, finalizeContext(workspace, facts))
    const finalized = JSON.parse(String(accepted))
    expect(finalized.ok).toBe(true)
    expect(finalized.plan).toEqual(plan)
    expect(finalized.check).toEqual(lastCheck)
    expect(finalized.lastCheck).toEqual(lastCheck)
    expect(finalized.coverage).toEqual(coverage)
    expect(finalized.requirementCoverage).toEqual(plan.requirementCoverage)
    expect(finalized.incremental).toEqual(metricChanges)
    expect(finalized.domain).toBe("sales")
    expect(finalized.files).toEqual([
      { path: otherFile, hash: sha256(otherContent), bytes: Buffer.byteLength(otherContent) },
      { path: file, hash: sha256(content), bytes: Buffer.byteLength(content) },
    ])
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it("finalize 对必需文件缺失/不可读和模型错误 bytes 返回具体路径", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-finalize-missing-"))
    const file = "sqls/dwd/dwd_orders.sql"
    const missing = "sqls/dwd/missing.sql"
    writeCodeFile(workspace, file, "SELECT 1")
    const facts = {
      docPath: "docs/a.md", docHash: "h1", domain: "sales",
      plan: { tables: ["dwd_orders"], metrics: [], steps: ["实现"], files: [file, missing] },
      files: [{ path: file }, { path: missing }],
      lastCheck: { ok: true, issues: [] },
    }
    const result = await codeFinalize.execute({
      docPath: facts.docPath, docHash: facts.docHash, domain: "sales",
      files: [
        { path: file, hash: "old", bytes: 123456 },
        { path: missing, hash: "old", bytes: 1 },
      ],
    }, finalizeContext(workspace, facts))
    const output = JSON.parse(String(result))
    expect(output.ok).toBe(false)
    expect(output.problems).toEqual(expect.arrayContaining([
      `files:missing:${missing}`,
      `files:bytes-mismatch:${file}`,
    ]))
    expect(String(output.problems.join(","))).not.toContain("files:missing:sqls/dwd/dwd_orders.sql")
    fs.rmSync(workspace, { recursive: true, force: true })
  })
})

describe("sql-developer 后的确定性状态分支", () => {
  const advance = codeGuard.advance["code-dispatch"] as (
    input: unknown,
    current: string,
    result: Record<string, unknown>,
    facts: Record<string, unknown>,
  ) => string

  it("仅 sqls/（即使 planReportRequired=true）进入 review；job-developer 后仍进入 review", () => {
    const facts = {
      plan: { files: ["sqls/dwd/a.sql"] },
      reviewPlan: { requiredFiles: ["sqls/dwd/a.sql"], planReportRequired: true, requiredChecks: ["code-check", "code-plan-validate"] },
      jobEngines: ["hive"],
    }
    expect(afterSqlDevelopmentStage({ facts })).toBe("review")
    expect(advance({ agentId: "sql-developer" }, "coding", { files: [{ path: "sqls/dwd/a.sql" }] }, facts)).toBe("review")
    expect(advance({ agentId: "job-developer" }, "app-design", { ok: true }, facts)).toBe("review")
    expect(codeGuard.dispatchTargets?.coding).toEqual(["sql-developer"])
    expect(codeGuard.dispatchTargets?.["app-design"]).toEqual(["job-developer"])
  })

  it("计划或结果含 python/spark-app/flink-app，或 jobEngines 非空 → app-design", () => {
    for (const file of [
      "python/ads/job.py",
      "spark-app/src/main/scala/com/dataforge/ads/Job.scala",
      "flink-app/src/main/java/com/dataforge/ads/Job.java",
    ]) {
      const facts = {
        plan: { files: [file] },
        reviewPlan: { requiredFiles: ["sqls/dwd/a.sql", file], planReportRequired: true },
        jobEngines: [],
      }
      expect(advance({ agentId: "sql-developer" }, "coding", { files: [] }, facts)).toBe("app-design")
    }
    const engineOnly = {
      plan: { files: ["sqls/dwd/a.sql"] },
      reviewPlan: { requiredFiles: ["sqls/dwd/a.sql"] },
      jobEngines: ["python"],
    }
    expect(afterSqlDevelopmentStage({ facts: engineOnly })).toBe("app-design")
    const resultRevealed = {
      reviewPlan: { requiredFiles: ["sqls/dwd/a.sql"] },
    }
    expect(afterSqlDevelopmentStage({
      facts: resultRevealed,
      resultFiles: [{ path: "python/ads/discovered.py" }],
    })).toBe("app-design")

    // 当前计划存在时，旧 files/jobFiles 不得把本轮送回 app-design；
    // code-plan 的 observe 会按新计划重算 jobEngines=[]。
    expect(afterSqlDevelopmentStage({
      facts: {
        plan: { files: ["sqls/dwd/a.sql"] },
        reviewPlan: { requiredFiles: ["sqls/dwd/a.sql"] },
        files: [{ path: "python/ads/old.py" }],
        jobFiles: [{ path: "python/ads/old.py" }],
        jobEngines: [],
      },
      resultFiles: [{ path: "sqls/dwd/a.sql" }],
    })).toBe("review")
  })

  it("zeroWork 的 code-plan 仍直接进入独立 review，不经过 coding/app-design", () => {
    const planAdvance = codeGuard.advance["code-plan"] as (
      input: unknown, current: string, result: Record<string, unknown>, facts: Record<string, unknown>,
    ) => string
    expect(planAdvance({}, "planning", { zeroWork: true, files: [] }, {})).toBe("review")
    expect(planAdvance({}, "planning", { zeroWork: false, files: ["sqls/dwd/a.sql"] }, {})).toBe("coding")
  })
})
