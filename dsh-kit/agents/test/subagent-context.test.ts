import { afterEach, describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DOCS_SUBAGENTS } from "../docs-agent/doc-subagents"
import { docsGuard } from "../docs-agent/state"
import { getCodedAgent } from "../../shared/registry"
import { resetStateForTest } from "../../shared/tools/state-guard"
import { runCodedAgent } from "../../shared/runner"
import { sha256 } from "../../shared/lib/util"
import {
  loadSubagentHistory,
  recordSubagentRun,
  renderSubagentHistory,
  resetSubagentContextForTest,
  type SubagentRunRecord,
} from "../../shared/lib/subagent-context"
import { agentkitDbFile } from "../../shared/lib/agentkit-store"

const sessionId = `subagent-ctx-${Date.now()}`
const docPath = "docs/sales/sales_开发需求.md"
const docContent = "# sales 开发需求（mock 台账测试）\n"
const docHash = sha256(docContent)

function tempDocWorkspace(): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-ctx-"))
  fs.mkdirSync(path.dirname(path.join(workspace, docPath)), { recursive: true })
  fs.writeFileSync(path.join(workspace, docPath), docContent)
  return workspace
}

afterEach(() => {
  resetStateForTest(sessionId, docsGuard)
  resetSubagentContextForTest(sessionId)
})

function decision(tool: string, input: Record<string, unknown>): string {
  return JSON.stringify({ action: "tool", tool, input })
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

const writerOutput = {
  artifactPath: docPath,
  docHash,
  domain: "sales",
  summary: "需求初稿",
}

const writerRepairOutput = { ...writerOutput, summary: "需求修订稿" }

const failedReview = {
  passed: false,
  summary: "缺清洗规则",
  issues: [{ code: "E_CLEANING_EMPTY", severity: "error", message: "缺少数据清洗规则" }],
}

const passedReview = {
  passed: true,
  summary: "修复通过",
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

function designValidateStep() {
  return decision("docs-design-validate", {
    domainCode: "sales",
    entities: [
      {
        entityCode: "order",
        name: "订单",
        tableAssetId: "table:demo.orders",
        attributes: [
          { attributeCode: "order_id", name: "订单号", role: "natural_key" },
          { attributeCode: "amount", name: "金额", role: "measure" },
        ],
      },
    ],
    relations: [],
  })
}

const designReviewOutput = {
  passed: true,
  summary: "设计与需求一致",
  issues: [],
  artifactPath: writerOutput.artifactPath,
  docHash,
}

function finalizeInput() {
  return {
    ...writerOutput,
    docHash,
    chapterCount: 9,
    metricCount: 1,
    cleaningRuleCount: 1,
    qaRuleCount: 1,
    requirementSummary: writerRepairOutput.summary,
    designSummary: designerOutput.designSummary,
    tables: designerOutput.tables,
    designValidated: true,
    designModelHash: designerOutput.designModelHash,
    metrics: passedReview.metrics,
    cleaningRules: passedReview.cleaningRules,
    qaRules: passedReview.qaRules,
  }
}

describe("子 agent 上下文自动注入（dispatch ledger）", () => {
  it("A1→B1→A1：第二次调用的 A1 自动注入 A1 与 B1 的历史结论", async () => {
    const { llm, prompts, calls } = scriptedLlm([
      // 父：派发 A1（req-writer）
      () => decision("docs-dispatch", { agentId: "req-writer", instruction: "编写 sales 需求" }),
      // A1 第一次：直接 finalize
      () => decision("req-writer-finalize", writerOutput),
      // 父：派发 B1（req-reviewer）
      () => decision("docs-dispatch", { agentId: "req-reviewer", instruction: "审查最新稿" }),
      // B1：审查不通过
      () => decision("req-reviewer-finalize", failedReview),
      // 父：回 writing，再次派发 A1 修复
      () => decision("docs-dispatch", { agentId: "req-writer", instruction: "按 issues 修复" }),
      // A1 第二次：finalize 修订稿
      () => decision("req-writer-finalize", writerRepairOutput),
      // 父：复审通过 → designing
      () => decision("docs-dispatch", { agentId: "req-reviewer", instruction: "复审" }),
      () => decision("req-reviewer-finalize", passedReview),
      () => decision("docs-dispatch", { agentId: "data-designer", instruction: "完善第 8 章" }),
      () => designValidateStep(),
      () => decision("data-designer-finalize", designerOutput),
      () => decision("docs-dispatch", { agentId: "design-reviewer", instruction: "审查设计" }),
      () => decision("design-reviewer-finalize", designReviewOutput),
      () => decision("docs-finalize", finalizeInput()),
    ])

    const result = await runCodedAgent({
      agentId: "docs-agent",
      sessionId,
      input: { requestText: "生成销售域需求文档", domain: "sales" },
      llm,
      workspace: tempDocWorkspace(),
    })

    expect(result.status).toBe("completed")
    expect(calls()).toBe(14)

    // prompt 序：0 父 / 1 writer#1 / 2 父 / 3 reviewer#1 / 4 父 / 5 writer#2 / 6 父 / 7 reviewer#2 / ...
    const writerFirst = prompts[1]
    const reviewerFirst = prompts[3]
    const writerSecond = prompts[5]
    const reviewerSecond = prompts[7]

    // A1 第一次调用：没有任何历史。
    expect(writerFirst).not.toContain("历史子 agent 执行结论")

    // B1 第一次调用：注入 A1 的结论。
    expect(reviewerFirst).toContain("历史子 agent 执行结论")
    expect(reviewerFirst).toContain("agent=req-writer")
    expect(reviewerFirst).toContain("需求初稿")

    // A1 第二次调用：同时注入 A1 自己的结论与 B1（兄弟 agent）的结论。
    expect(writerSecond).toContain("历史子 agent 执行结论")
    expect(writerSecond).toContain("agent=req-writer")
    expect(writerSecond).toContain("需求初稿")
    expect(writerSecond).toContain("agent=req-reviewer")
    expect(writerSecond).toContain("缺清洗规则")
    expect(writerSecond).toContain("E_CLEANING_EMPTY")

    // B1 第二次调用：docs 管理器的稿件链策略——旧稿（需求初稿）被裁掉，
    // 只注入最新稿（需求修订稿）+ 最近的审查结论（缺清洗规则）。
    expect(reviewerSecond).toContain("需求修订稿")
    expect(reviewerSecond).toContain("缺清洗规则")

    // subagent.started 事件带 priorRuns 计数（select 之后的条数）：
    // writer#1:0 → reviewer#1:1 → writer#2:2 → reviewer#2:2（旧稿被裁）→ designer:3 → design-reviewer:4。
    expect(
      result.events
        .filter((event) => event.type === "subagent.started")
        .map((event) => event.data.priorRuns),
    ).toEqual([0, 1, 2, 2, 3, 4])
  })

  it("同一父会话新一轮运行：父状态重置后，子 agent 仍能注入上一轮结论", async () => {
    // 先落两条"上一轮"的结论（模拟上一轮 A1/B1 各执行一次）。
    recordSubagentRun(sessionId, {
      parentAgentId: "docs-agent",
      agentId: "req-writer",
      instruction: "编写 sales 需求",
      status: "completed",
      output: writerOutput,
    })
    recordSubagentRun(sessionId, {
      parentAgentId: "docs-agent",
      agentId: "req-reviewer",
      instruction: "审查最新稿",
      status: "completed",
      output: failedReview,
    })

    const { llm, prompts } = scriptedLlm([
      () => decision("docs-dispatch", { agentId: "req-writer", instruction: "第二轮继续完善" }),
      () => decision("req-writer-finalize", { ...writerOutput, summary: "第二轮结论" }),
      () => decision("docs-dispatch", { agentId: "req-reviewer", instruction: "审查" }),
      () => decision("req-reviewer-finalize", passedReview),
      () => decision("docs-dispatch", { agentId: "data-designer", instruction: "完善第 8 章" }),
      () => designValidateStep(),
      () => decision("data-designer-finalize", designerOutput),
      () => decision("docs-dispatch", { agentId: "design-reviewer", instruction: "审查设计" }),
      () => decision("design-reviewer-finalize", designReviewOutput),
      () => decision("docs-finalize", { ...finalizeInput(), docHash }),
    ])

    const result = await runCodedAgent({
      agentId: "docs-agent",
      sessionId,
      input: { requestText: "生成销售域需求文档（第二轮）" },
      llm,
      workspace: tempDocWorkspace(),
    })

    expect(result.status).toBe("completed")
    // 新一轮 A1 的 prompt 仍携带上一轮 A1/B1 的结论（runToken 隔离状态，台账负责结论）。
    expect(prompts[1]).toContain("历史子 agent 执行结论")
    expect(prompts[1]).toContain("需求初稿")
    expect(prompts[1]).toContain("缺清洗规则")
  })

  it("同一会话先后使用不同父 agent：台账按 parentAgentId 过滤，互不串味", async () => {
    recordSubagentRun(sessionId, {
      parentAgentId: "docs-agent",
      agentId: "req-writer",
      status: "completed",
      output: { summary: "文档结论" },
    })
    recordSubagentRun(sessionId, {
      parentAgentId: "task-agent",
      agentId: "diag-spark",
      status: "completed",
      output: { category: "RESOURCE" },
    })
    const docsHistory = loadSubagentHistory(sessionId, "docs-agent")
    const taskHistory = loadSubagentHistory(sessionId, "task-agent")
    expect(docsHistory.map((item) => item.agentId)).toEqual(["req-writer"])
    expect(taskHistory.map((item) => item.agentId)).toEqual(["diag-spark"])
  })
})

describe("subagent-context 台账", () => {
  const ledgerSids: string[] = []
  afterEach(() => {
    for (const sid of ledgerSids) resetSubagentContextForTest(sid)
  })

  it("按时间线正序返回；指令与结论超长截断；失败记录同样入账", () => {
    const sid = `${sessionId}-ledger-a`
    ledgerSids.push(sid)
    recordSubagentRun(sid, {
      parentAgentId: "docs-agent",
      agentId: "req-writer",
      instruction: "x".repeat(800),
      status: "completed",
      output: { blob: "y".repeat(6_000) },
    })
    recordSubagentRun(sid, {
      parentAgentId: "docs-agent",
      agentId: "req-reviewer",
      status: "failed",
      output: { code: "E_LLM", message: "boom" },
    })
    const history = loadSubagentHistory(sid, "docs-agent")
    expect(history.map((item) => item.seq)).toEqual([1, 2])
    // 指令截断到 500 字符 + 省略号标记。
    expect(typeof history[0].instruction).toBe("string")
    expect(String(history[0].instruction).length).toBeLessThanOrEqual(600)
    expect(String(history[0].instruction)).toContain("[truncated]")
    // 结论截断：不再是 6000 字符的原对象。
    expect(typeof history[0].output).toBe("string")
    expect(String(history[0].output).length).toBeLessThanOrEqual(4_100)
    // 失败记录同样入账。
    expect(history[1].status).toBe("failed")
    // 渲染结果包含 agentId 与结论标记。
    const rendered = renderSubagentHistory(history)
    expect(rendered).toContain("agent=req-writer 状态=completed")
    expect(rendered).toContain("agent=req-reviewer 状态=failed")
    expect(rendered).toContain("E_LLM")
  })

  it("记录上限 20 条丢最旧，时间线保持正序", () => {
    const sid = `${sessionId}-ledger-cap`
    ledgerSids.push(sid)
    for (let index = 1; index <= 25; index += 1) {
      recordSubagentRun(sid, {
        parentAgentId: "docs-agent",
        agentId: `agent-${String(index).padStart(2, "0")}`,
        status: "completed",
        output: { seq: index },
      })
    }
    const history = loadSubagentHistory(sid, "docs-agent")
    // 台账最多保留 20 条：25 条写入后最旧的 5 条被丢弃。
    expect(history.length).toBe(20)
    expect(history[0].agentId).toBe("agent-06")
    expect(history[history.length - 1].agentId).toBe("agent-25")
    const seqs = history.map((item) => item.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
  })

  it("注入预算超限时从最旧开始丢弃，最新一条始终保留", () => {
    const sid = `${sessionId}-ledger-budget`
    ledgerSids.push(sid)
    for (let index = 1; index <= 8; index += 1) {
      recordSubagentRun(sid, {
        parentAgentId: "docs-agent",
        agentId: `blob-${String(index).padStart(2, "0")}`,
        status: "completed",
        output: { seq: index, blob: "z".repeat(4_000) },
      })
    }
    const history = loadSubagentHistory(sid, "docs-agent")
    // 单条结论约 4.2k，预算 24k 装不下 8 条：历史被裁剪，但最新一条一定在。
    expect(history.length).toBeLessThan(8)
    expect(history[history.length - 1].agentId).toBe("blob-08")
    const seqs = history.map((item) => item.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
  })

  it("不同父会话互相隔离", () => {
    const sidA = `${sessionId}-ledger-iso-a`
    const sidB = `${sessionId}-ledger-iso-b`
    ledgerSids.push(sidA, sidB)
    recordSubagentRun(sidA, {
      parentAgentId: "docs-agent",
      agentId: "req-writer",
      status: "completed",
      output: { summary: "A 会话结论" },
    })
    recordSubagentRun(sidB, {
      parentAgentId: "docs-agent",
      agentId: "req-writer",
      status: "completed",
      output: { summary: "B 会话结论" },
    })
    expect(loadSubagentHistory(sidA, "docs-agent")).toHaveLength(1)
    expect(JSON.stringify(loadSubagentHistory(sidA, "docs-agent")[0].output)).toContain("A 会话结论")
    expect(JSON.stringify(loadSubagentHistory(sidB, "docs-agent")[0].output)).toContain("B 会话结论")
  })

  it("上下文落在 agentkit.db：新连接（模拟宿主重启后）可直接读出记录", () => {
    const sid = `${sessionId}-ledger-sqlite`
    ledgerSids.push(sid)
    recordSubagentRun(sid, {
      parentAgentId: "docs-agent",
      agentId: "req-writer",
      instruction: "编写 sales 需求",
      status: "completed",
      output: { artifactPath: "docs/a.md", summary: "持久化结论" },
    })
    // 全新连接打开同一个库文件（WAL 允许多连接），绕过模块内缓存——
    // 证明记录在外部 SQLite 而不是进程内存，宿主重启后依然可读。
    const db = new DatabaseSync(agentkitDbFile(), { readOnly: true })
    try {
      const row = db
        .prepare(
          "SELECT agent_id, seq, status, instruction, output, at FROM subagent_runs WHERE parent_session_id = ? AND parent_agent_id = ?",
        )
        .get(sid, "docs-agent") as Record<string, unknown>
      expect(row).toBeTruthy()
      expect(row.agent_id).toBe("req-writer")
      expect(row.status).toBe("completed")
      expect(JSON.parse(String(row.output))).toMatchObject({ artifactPath: "docs/a.md", summary: "持久化结论" })
      expect(JSON.parse(String(row.instruction))).toBe("编写 sales 需求")
      // 多条记录按 seq 排序可读。
      const count = db
        .prepare("SELECT COUNT(*) AS n FROM subagent_runs WHERE parent_session_id = ?")
        .get(sid) as { n: number }
      expect(Number(count.n)).toBeGreaterThan(0)
    } finally {
      db.close()
    }
  })
})
