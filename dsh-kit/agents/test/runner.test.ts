import { describe, expect, it, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runCodedAgent } from "../../shared/runner"
import { resetStateForTest } from "../../shared/tools/state-guard"
import { taskGuard } from "../../shared/registry"

const sessionId = `runner-test-${Date.now()}`

afterEach(() => {
  resetStateForTest(sessionId, taskGuard)
})

const finalize = JSON.stringify({
  action: "tool",
  tool: "task-finalize",
  input: { kind: "chat", summary: "hi", reply: "hello" },
})

describe("代码智能体运行器（opencode client 驱动）", () => {
  it("通过注入的 llm 决策并执行 finalize 工具", async () => {
    const prompts: string[] = []
    const result = await runCodedAgent({
      agentId: "task-agent",
      sessionId,
      workspace: "/tmp",
      input: { text: "你好" },
      llm: async (prompt) => {
        prompts.push(prompt)
        return finalize
      },
    })
    expect(result.status).toBe("completed")
    expect(result.output).toMatchObject({ kind: "chat", reply: "hello" })
    expect(prompts[0]).toContain("task-finalize")
    expect(result.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["run.created", "tool.started", "tool.succeeded", "run.completed"]),
    )
    expect(result.trace).toMatchObject({
      agentId: "task-agent",
      status: "completed",
      steps: 1,
      toolCalls: 1,
      finalState: "done",
    })
    expect(result.trace?.decisions[0]).toMatchObject({
      stateBefore: "triage",
      parseOk: true,
      action: "tool",
      tool: "task-finalize",
      outcome: "tool_succeeded",
    })
    expect(result.trace?.decisions[0].promptChars).toBeGreaterThan(0)
    expect(result.trace?.prompt.sections?.protocol).toBeGreaterThan(0)
  })

  it("记录每次 LLM 的真实 usage、耗时与 run JSON（默认不含完整 prompt）", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "coded-agent-trace-"))
    let requestMeta: { runId: string; step: number; state: string } | undefined
    const result = await runCodedAgent({
      agentId: "task-agent",
      sessionId,
      workspace: "/tmp",
      input: { text: "你好" },
      dataDir,
      llm: async (_prompt, meta) => {
        requestMeta = meta
        return {
          text: finalize,
          usage: {
            input: 120,
            output: 30,
            reasoning: 5,
            cacheRead: 900,
            cacheWrite: 0,
            total: 1055,
            cost: 0.002,
            messages: 1,
            modelId: "test-model",
            providerId: "test-provider",
            messageIds: ["msg_1"],
          },
        }
      },
    })
    expect(result.status).toBe("completed")
    expect(requestMeta).toMatchObject({ agentId: "task-agent", step: 1, state: "triage" })
    expect(result.trace?.usage).toMatchObject({ input: 120, output: 30, cacheRead: 900, total: 1055, llmCalls: 1, available: true })
    expect(result.trace?.decisions[0].usage?.messageIds).toEqual(["msg_1"])
    expect(result.trace?.decisions[0].llmDurationMs).toBeGreaterThanOrEqual(0)

    const files = fs.readdirSync(path.join(dataDir, "runs"))
    expect(files).toHaveLength(1)
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, "runs", files[0]), "utf8"))
    expect(record.schemaVersion).toBe(2)
    expect(record.id).toBe(requestMeta?.runId)
    expect(record.trace.decisions[0].prompt).toBeUndefined()
    expect(record.trace.decisions[0].promptChars).toBeGreaterThan(0)
    expect(record.trace.decisions[0].promptSections.facts).toBeGreaterThan(0)
    expect(record.usage.total).toBe(1055)
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it("非法 JSON 会重试，不直接失败", async () => {
    let calls = 0
    const result = await runCodedAgent({
      agentId: "task-agent",
      sessionId,
      workspace: "/tmp",
      input: { text: "你好" },
      llm: async () => {
        calls += 1
        return calls === 1 ? "not json" : finalize
      },
    })
    expect(calls).toBe(2)
    expect(result.status).toBe("completed")
  })

  it("未 finalize 的 finish 被拒绝，随后仍可完成", async () => {
    let calls = 0
    const result = await runCodedAgent({
      agentId: "task-agent",
      sessionId,
      workspace: "/tmp",
      input: { text: "你好" },
      llm: async () => {
        calls += 1
        return calls === 1 ? JSON.stringify({ action: "finish", summary: "early" }) : finalize
      },
    })
    expect(result.status).toBe("completed")
    expect(result.steps).toBe(2)
  })
})
