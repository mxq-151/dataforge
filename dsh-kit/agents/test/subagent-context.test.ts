import { afterEach, describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import {
  loadSubagentHistory,
  recordSubagentRun,
  renderSubagentHistory,
  resetSubagentContextForTest,
} from "../../shared/lib/subagent-context"
import { agentkitDbFile } from "../../shared/lib/agentkit-store"

const sessionId = `subagent-ctx-${Date.now()}`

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
