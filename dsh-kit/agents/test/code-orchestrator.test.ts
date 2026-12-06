import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CODE_SUBAGENTS } from "../code-agent/code-subagents"
import { codeGuard } from "../code-agent/state"
import { getCodedAgent } from "../../shared/registry"
import { runCodedAgent } from "../../shared/runner"
import { resetStateForTest } from "../../shared/tools/state-guard"
import { sha256 } from "../../shared/lib/util"

const sessionId = `code-orch-${Date.now()}`

afterEach(() => {
  resetStateForTest(sessionId, codeGuard)
  for (const sub of Object.values(CODE_SUBAGENTS)) {
    resetStateForTest(`${sessionId}:${sub.id}`, sub.guard)
  }
})

function decision(tool: string, input: Record<string, unknown>): string {
  return JSON.stringify({ action: "tool", tool, input })
}

describe("code-agent 编排器（子 agent 拆分）", () => {
  it("注册 sql-developer / job-developer 两个子 agent 与派发工具", () => {
    expect(getCodedAgent("code-agent")?.subAgents).toEqual(["sql-developer", "job-developer"])
    expect(getCodedAgent("code-agent")?.tools.map((tool) => tool.name)).toEqual([
      "code-dispatch",
      "code-load-doc",
      "code-context",
      "code-plan",
      "code-check",
      "code-plan-validate",
      "code-finalize",
    ])
    expect(getCodedAgent("sql-developer")?.tools.map((tool) => tool.name)).toEqual([
      "code-write",
      "code-check",
      "sql-developer-finalize",
    ])
    expect(getCodedAgent("job-developer")?.tools.map((tool) => tool.name)).toEqual([
      "code-write",
      "code-check",
      "code-run-harness",
      "code-plan-validate",
      "job-developer-finalize",
    ])
    // 编排器不再持有 code-write/code-run-harness（子 agent 专属）
    expect(getCodedAgent("code-agent")?.tools.some((tool) => tool.name === "code-write")).toBe(false)
  })

  it("编排流程：load-doc → context/plan → sql-developer → job-developer → review → finalize", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-orch-"))
    fs.mkdirSync(path.join(workspace, "docs/sales"), { recursive: true })
    const docPath = "docs/sales/sales_开发需求.md"
    const docContent = "## 5. 指标定义\n指标编码：M001\n指标名称：销售额"
    fs.writeFileSync(path.join(workspace, docPath), docContent)
    const docHash = sha256(docContent)
    // 产出作业文件时 reviewPlan 会强制要求 code-plan-validate；
    // 夹具按 harness 契约提供执行计划报告，避免把“缺少报告”误当成检查通过。
    fs.mkdirSync(path.join(workspace, "plans"), { recursive: true })
    fs.writeFileSync(
      path.join(workspace, "plans/plan-report.json"),
      JSON.stringify({ tables: ["dwd_orders"], joins: [], outputs: [] }),
    )

    const prompts: string[] = []
    const sqlHeader = "-- @datasource: sales.orders\n-- @engine: spark\n-- @upstream: ods_sync_daily\n-- @params: dt=业务日期"
    const pyHeader = "# @datasource: sales.orders\n# @engine: flink\n# @upstream: ods_sync_daily\n# @params: dt=业务日期"
    const sqlFiles = [{ path: "sqls/dwd/dwd_orders.sql", content: `${sqlHeader}\nSELECT id FROM dwd_orders WHERE dt='20260101';` }]
    const pyFiles = [{ path: "python/ods/job.py", content: `${pyHeader}\nprint('etl')` }]
    const sqlCheck = { ok: true, issues: [] as Array<{ code: string; message: string; severity: string }> }

    const llm = async (prompt: string): Promise<string> => {
      prompts.push(prompt)
      const step = prompts.length - 1
      switch (step) {
        case 0:
          return decision("code-load-doc", { docPath, domain: "sales" })
        case 1:
          return decision("code-context", { domain: "sales" })
        case 2:
          return decision("code-plan", { tables: ["dwd_orders"], metrics: ["M001"], steps: ["实现 dwd_orders 日汇总"] })
        case 3:
          return decision("code-dispatch", { agentId: "sql-developer", instruction: "实现 dwd_orders 日汇总 SQL" })
        case 4:
          return decision("code-write", { files: sqlFiles })
        case 5:
          return decision("code-check", { files: [{ path: "sqls/dwd/dwd_orders.sql" }] })
        case 6:
          return decision("sql-developer-finalize", {
            files: [{ path: "sqls/dwd/dwd_orders.sql", hash: "h1", bytes: 64 }],
            check: sqlCheck,
            summary: "SQL 完成",
          })
        case 7:
          return decision("code-dispatch", { agentId: "job-developer", instruction: "实现 python 作业骨架" })
        case 8:
          return decision("code-write", { files: pyFiles })
        case 9:
          return decision("code-check", { files: [{ path: "python/ods/job.py" }] })
        case 10:
          return decision("job-developer-finalize", {
            files: [{ path: "python/ods/job.py", hash: "h2", bytes: 32 }],
            planReport: true,
            summary: "作业骨架完成",
          })
        case 11:
          return decision("code-check", { files: [{ path: "sqls/dwd/dwd_orders.sql" }, { path: "python/ods/job.py" }] })
        case 12:
          return decision("code-plan-validate", {})
        case 13:
          return decision("code-finalize", {
            docPath,
            docHash,
            domain: "sales",
            plan: { tables: ["dwd_orders"], metrics: ["M001"], steps: ["实现 dwd_orders 日汇总"] },
            files: [
              { path: "sqls/dwd/dwd_orders.sql", hash: "h1", bytes: 64 },
              { path: "python/ods/job.py", hash: "h2", bytes: 32 },
            ],
            check: sqlCheck,
            written: true,
          })
        default:
          throw new Error(`未预期的第 ${step + 1} 次 LLM 调用`)
      }
    }

    const result = await runCodedAgent({
      agentId: "code-agent",
      sessionId,
      workspace,
      input: { docPath, expectedTables: ["dwd_orders"] },
      llm,
    })

    expect(result.status).toBe("completed")
    expect(
      result.events.filter((event) => event.type === "subagent.started").map((event) => event.data.agentId),
    ).toEqual(["sql-developer", "job-developer"])

    // sql-developer 的输入经 codeAgentContextManager 构造：plan/metricCodes/expectedTables 交接
    const sqlPrompt = prompts[4]
    expect(sqlPrompt).toContain('"dwd_orders"')
    expect(sqlPrompt).toContain("M001")
    expect(sqlPrompt).toContain("sql-developer")

    // 编排器 review 阶段的事实里有汇总 files（第 12 步为首次 code-check）
    const reviewPrompt = prompts[11]
    expect(reviewPrompt).toContain("sqls/dwd/dwd_orders.sql")
    expect(reviewPrompt).toContain("python/ods/job.py")
    expect(reviewPrompt).toContain("## 阶段上下文")
    const reviewSteps = result.trace?.decisions.filter((step) => step.stateBefore === "review") ?? []
    expect(reviewSteps.length).toBeGreaterThan(0)
    expect(reviewSteps[0]?.contextManifest?.strategy).toBe("code-agent")
    expect(reviewSteps[0]?.contextManifest?.sections.map((section) => section.key)).toEqual(
      expect.arrayContaining(["code.plan", "code.files"]),
    )
    // 第一次 review 尚未执行检查，不能伪造 last-check 回执。
    expect(reviewSteps[0]?.contextManifest?.sections.some((section) => section.key === "code.last-check")).toBe(false)
    expect(reviewSteps[0]?.promptSections.stageContext).toBeGreaterThan(0)
    expect(prompts.length).toBe(14)
  })
})
