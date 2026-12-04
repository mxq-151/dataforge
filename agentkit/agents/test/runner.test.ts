import { describe, expect, it, afterEach } from "vitest"
import { runCodedAgent } from "../shared/runner"
import { resetStateForTest } from "../shared/state-guard"
import { taskGuard } from "../shared/registry"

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
