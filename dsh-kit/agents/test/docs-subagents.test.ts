import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DOCS_SUBAGENTS } from "../docs-agent/doc-subagents"
import { docsGuard } from "../docs-agent/state"
import { getCodedAgent } from "../../shared/registry"
import { loadStateRecord, resetStateForTest } from "../../shared/tools/state-guard"
import { runCodedAgent } from "../../shared/runner"
import { sha256 } from "../../shared/lib/util"

const sessionId = `docs-subagents-${Date.now()}`
const docPath = "docs/sales/sales_开发需求.md"
const docContent = "# sales 开发需求（mock 测试夹具）\n"
const docHash = sha256(docContent)

function tempDocWorkspace(): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "docs-flow-"))
  fs.mkdirSync(path.dirname(path.join(workspace, docPath)), { recursive: true })
  fs.writeFileSync(path.join(workspace, docPath), docContent)
  return workspace
}

afterEach(() => {
  resetStateForTest(sessionId, docsGuard)
  for (const sub of Object.values(DOCS_SUBAGENTS)) {
    resetStateForTest(`${sessionId}:${sub.id}`, sub.guard)
  }
})

function decision(tool: string, input: Record<string, unknown>): string {
  return JSON.stringify({ action: "tool", tool, input })
}

const writerOutput = {
  artifactPath: docPath,
  docHash,
  domain: "sales",
  summary: "需求初稿",
}

const reviewerOutput = {
  passed: true,
  summary: "结构完整",
  issues: [],
  artifactPath: writerOutput.artifactPath,
  docHash,
  chapterCount: 9,
  metricCount: 1,
  cleaningRuleCount: 1,
  qaRuleCount: 1,
  metrics: [{ code: "M001", unit: "元", refresh: "daily", grain: "day" }],
  cleaningRules: [{ code: "C001", action: "dedupe", targetLevel: "row" }],
  qaRules: [{ type: "not_null" }],
}

const designerOutput = {
  artifactPath: writerOutput.artifactPath,
  docHash,
  designSummary: "ODS/DWD/DWS 分层",
  tables: [{ name: "dwd_orders", layer: "DWD", grain: "order_id", source: "ods_orders" }],
  designValidated: true,
  designModelHash: "sha256:design-test",
}

const designReviewOutput = {
  passed: true,
  summary: "设计与需求一致",
  issues: [],
  artifactPath: writerOutput.artifactPath,
  docHash,
}

/** 按调用序号依次返回父/子 agent 的决策；未知调用直接报错，避免测试假通过。 */
function scriptedLlm(steps: Array<() => string>) {
  let call = 0
  const prompts: string[] = []
  const llm = async (prompt: string): Promise<string> => {
    prompts.push(prompt)
    const step = steps[call]
    if (!step) throw new Error(`未预期的第 ${call + 1} 次 LLM 调用：${prompt.slice(-1_000)}`)
    call += 1
    return step()
  }
  return { llm, prompts, calls: () => call }
}

describe("docs-agent 四个子 agent", () => {
  it("注册需求编写/需求审查/数据设计/设计审查，并各自拥有独立工具与 finalize", () => {
    expect(Object.keys(DOCS_SUBAGENTS)).toEqual([
      "req-writer",
      "req-reviewer",
      "data-designer",
      "design-reviewer",
    ])
    const parent = getCodedAgent("docs-agent")
    expect(parent?.subAgents).toEqual(Object.keys(DOCS_SUBAGENTS))
    expect(parent?.tools.map((tool) => tool.name)).toEqual([
      "docs-dispatch",
      "docs-validate",
      "docs-submit",
      "docs-finalize",
    ])
    expect(getCodedAgent("req-writer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-discover-context",
      "docs-build-outline",
      "docs-ontology-relations",
      "docs-ontology-infer",
      "docs-read",
      "docs-write",
      "req-writer-finalize",
    ])
    expect(getCodedAgent("req-reviewer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-ontology-infer",
      "docs-read",
      "docs-validate",
      "req-reviewer-finalize",
    ])
    expect(getCodedAgent("data-designer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-discover-context",
      "docs-ontology-infer",
      "docs-design-validate",
      "docs-read",
      "docs-write",
      "ddl-write",
      "data-designer-finalize",
    ])
    expect(getCodedAgent("design-reviewer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-ontology-relations",
      "docs-ontology-infer",
      "docs-read",
      "docs-validate",
      "design-reviewer-finalize",
    ])
  })

  it("编排器按 writer → reviewer → designer → reviewer → finalize 完成，事实带入最终输出", async () => {
    const { llm, calls } = scriptedLlm([
      () => decision("docs-dispatch", { agentId: "req-writer", instruction: "编写 sales 需求" }),
      () => decision("req-writer-finalize", writerOutput),
      () => decision("docs-dispatch", { agentId: "req-reviewer", instruction: "审查最新稿" }),
      () => decision("req-reviewer-finalize", reviewerOutput),
      () => decision("docs-dispatch", { agentId: "data-designer", instruction: "完善第 8 章" }),
      () =>
        decision("docs-design-validate", {
          domainCode: "sales",
          entities: [
            {
              entityCode: "order",
              name: "订单",
              tableAssetId: "table:sales.orders",
              attributes: [
                { attributeCode: "order_id", name: "订单号", role: "natural_key" },
                { attributeCode: "amount", name: "金额", role: "measure" },
              ],
            },
          ],
          relations: [],
        }),
      () => decision("data-designer-finalize", designerOutput),
      () => decision("docs-dispatch", { agentId: "design-reviewer", instruction: "审查设计" }),
      () => decision("design-reviewer-finalize", designReviewOutput),
      () =>
        decision("docs-finalize", {
          ...writerOutput,
          docHash,
          chapterCount: 9,
          metricCount: 1,
          cleaningRuleCount: 1,
          qaRuleCount: 1,
          requirementSummary: writerOutput.summary,
          designSummary: designerOutput.designSummary,
          tables: designerOutput.tables,
          designValidated: true,
          designModelHash: designerOutput.designModelHash,
          metrics: reviewerOutput.metrics,
          cleaningRules: reviewerOutput.cleaningRules,
          qaRules: reviewerOutput.qaRules,
        }),
    ])

    const result = await runCodedAgent({
      agentId: "docs-agent",
      sessionId,
      workspace: tempDocWorkspace(),
      input: { requestText: "生成销售域需求文档", domain: "sales" },
      llm,
    })

    expect(result.status).toBe("completed")
    expect(result.output).toMatchObject({
      artifactPath: writerOutput.artifactPath,
      docHash,
      designSummary: designerOutput.designSummary,
    })
    expect(calls()).toBe(10)
    expect(result.trace?.children.map((child) => child.agentId)).toEqual([
      "req-writer",
      "req-reviewer",
      "data-designer",
      "design-reviewer",
    ])
    expect(result.trace?.treeUsage.llmCalls).toBe(10)
    expect(result.trace?.decisions.map((step) => step.childRunId).filter(Boolean)).toHaveLength(4)
    // 第二次派发（req-reviewer）应自动带上第一次 req-writer 的结论；
    // 这里记录的是实际 select 结果，不是仅凭台账推测。
    expect(result.trace?.decisions[1].history).toMatchObject({ candidates: 1, selected: 1, targets: ["req-writer"] })
    expect(result.trace?.decisions[1].history?.renderedChars).toBeGreaterThan(0)
    expect(result.events.filter((event) => event.type === "subagent.started").map((event) => event.data.agentId)).toEqual([
      "req-writer",
      "req-reviewer",
      "data-designer",
      "design-reviewer",
    ])
    const finalFacts = loadStateRecord(sessionId, docsGuard)
    expect(finalFacts.state).toBe("done")
    // 设计审查的空规则数组不能覆盖需求审查得到的服务端词表摘要。
    expect(finalFacts.facts.cleaningRules).toEqual(reviewerOutput.cleaningRules)
    expect(finalFacts.facts.metrics).toEqual(reviewerOutput.metrics)
  })

  it("审查失败会回退修复；修复后第二次失败则 blocked，不再调用 LLM", async () => {
    const failedReview = {
      passed: false,
      summary: "缺清洗规则",
      issues: [{ code: "E_CLEANING_EMPTY", severity: "error", message: "缺少数据清洗规则" }],
    }
    const { llm, calls } = scriptedLlm([
      () => decision("docs-dispatch", { agentId: "req-writer" }),
      () => decision("req-writer-finalize", writerOutput),
      () => decision("docs-dispatch", { agentId: "req-reviewer" }),
      () => decision("req-reviewer-finalize", failedReview),
      () => decision("docs-dispatch", { agentId: "req-writer", instruction: "按 issues 修复" }),
      () => decision("req-writer-finalize", { ...writerOutput, summary: "修复稿（未改文件，hash 不变）" }),
      () => decision("docs-dispatch", { agentId: "req-reviewer" }),
      () => decision("req-reviewer-finalize", failedReview),
    ])

    const result = await runCodedAgent({
      agentId: "docs-agent",
      sessionId,
      workspace: tempDocWorkspace(),
      input: { requestText: "生成销售域需求文档" },
      llm,
    })

    expect(result.status).toBe("blocked")
    expect(result.error?.code).toBe("E_REVIEW_BLOCKED")
    expect(result.error?.message).toContain("E_CLEANING_EMPTY")
    expect(calls()).toBe(8)
    expect(loadStateRecord(sessionId, docsGuard).state).toBe("blocked")
  })
})

describe("ddl-write（数仓设计 DDL 产出）", () => {
  const ddlSession = `ddl-write-${Date.now()}`
  const header = [
    "-- @datasource: sales.orders",
    "-- @engine: spark",
    "-- @upstream: sqls/ods/ods_orders.sql",
    "-- @params: dt=业务日期",
  ].join("\n")

  function tempCtx() {
    const fs = require("node:fs")
    const os = require("node:os")
    const nodePath = require("node:path")
    return {
      sessionId: ddlSession,
      runId: ddlSession,
      agentId: "docs-agent",
      state: "work",
      workspace: fs.mkdtempSync(nodePath.join(os.tmpdir(), "ddl-write-")),
      backend: undefined,
    }
  }

  it("合法路径 + 代码头齐全 → 写入并返回 ddls 清单", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/hive/ddl_orders.sql", content: `${header}\nCREATE TABLE dwd_orders (id BIGINT);` }] },
      tempCtx() as never,
    )
    expect((result as { ddls: Array<{ engine: string; path: string }> }).ddls).toEqual([
      { engine: "hive", path: "ddls/hive/ddl_orders.sql", hash: expect.any(String), bytes: expect.any(Number) },
    ])
  })

  it("路径缺引擎段 → E_CODE_PATH", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/ddl_orders.sql", content: `${header}\nCREATE TABLE t (id BIGINT);` }] },
      tempCtx() as never,
    )
    expect(String(result)).toContain("E_CODE_PATH")
  })

  it("代码头缺失 → E_CODE_HEADER（error，子 agent 修复后重写）", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/doris/ddl_orders.sql", content: "CREATE TABLE t (id BIGINT);" }] },
      tempCtx() as never,
    )
    expect(String(result)).toContain("E_CODE_HEADER")
    expect(String(result)).toContain("E_CODE_HEADER_MISSING")
  })

  it("引擎段大写 → E_CODE_PATH（小写标识约定）", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/Hive/x.sql", content: `${header}\nCREATE TABLE t (id BIGINT);` }] },
      tempCtx() as never,
    )
    expect(String(result)).toContain("E_CODE_PATH")
  })
})
