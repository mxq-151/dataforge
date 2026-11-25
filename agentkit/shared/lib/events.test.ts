import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { z } from "zod"
import type { ToolContext } from "@opencode-ai/plugin"
import { toolFail, toolOk } from "./http"
import { digestArgs, eventsPath, hashArgs, instrumentTool, type ToolEvent } from "./events"
import { procsRoot, runRoot } from "./procs"

let home: string
let root: string
let previousHome: string | undefined

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionID: "ses_test",
    messageID: "msg_test",
    agent: "doc-orchestrator",
    directory: root,
    worktree: root,
    abort: new AbortController().signal,
    metadata: () => undefined,
    ask: async () => undefined,
    ...overrides,
  }
}

function readEvents(file: string): ToolEvent[] {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as ToolEvent)
}

beforeEach(() => {
  previousHome = process.env.DATAFORGE_HOME
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-events-home-"))
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-events-root-"))
  process.env.DATAFORGE_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.DATAFORGE_HOME
  else process.env.DATAFORGE_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

describe("instrumentTool：事件落盘", () => {
  it("成功调用写入 run 目录，字段齐全", async () => {
    const def = {
      description: "测试工具",
      args: { runId: z.string().optional(), sql: z.string().optional() },
      execute: async () => toolOk({ runId: "req-1", rows: 2 }),
    }
    const wrapped = instrumentTool("req-doc", "req-demo", def)
    await wrapped.execute({ runId: "req-1", sql: "select 1" }, context())

    const file = eventsPath(root, "req-1")
    expect(file).toBe(path.join(runRoot(root, "req-1"), "events.jsonl"))
    const events = readEvents(file)
    expect(events).toHaveLength(1)
    const event = events[0]
    expect(event).toMatchObject({
      schemaVersion: 1,
      kit: "req-doc",
      tool: "req-demo",
      runId: "req-1",
      sessionId: "ses_test",
      messageId: "msg_test",
      agent: "doc-orchestrator",
      attempt: 1,
      resultCode: "OK",
      ok: true,
    })
    expect(event.argBytes).toBe(Buffer.byteLength(JSON.stringify({ runId: "req-1", sql: "select 1" }), "utf8"))
    expect(event.resultBytes).toBeGreaterThan(0)
    expect(Date.parse(event.startedAt)).toBeLessThanOrEqual(Date.parse(event.endedAt))
    expect(event.durationMs).toBeGreaterThanOrEqual(0)
    expect(wrapped.description).toBe(def.description)
    expect(wrapped.args).toBe(def.args)
  })

  it("同入参重试 attempt 递增，不同入参各自从 1 开始", async () => {
    const def = {
      description: "测试工具",
      args: { runId: z.string().optional(), domain: z.string().optional() },
      execute: async () => toolOk({}),
    }
    const wrapped = instrumentTool("dw-dev", "dw-demo", def)
    await wrapped.execute({ runId: "dw-1", domain: "a" }, context())
    await wrapped.execute({ runId: "dw-1", domain: "a" }, context())
    await wrapped.execute({ runId: "dw-1", domain: "b" }, context())

    const events = readEvents(eventsPath(root, "dw-1"))
    expect(events.map((event) => event.attempt)).toEqual([1, 2, 1])
  })

  it("toolFail 记录错误码，成功标记为 false", async () => {
    const def = {
      description: "测试工具",
      args: { runId: z.string() },
      execute: async () => toolFail("E_RUN_NOT_FOUND", "未找到 run"),
    }
    const wrapped = instrumentTool("data-analysis", "ana-demo", def)
    await wrapped.execute({ runId: "AN-1" }, context())

    const event = readEvents(eventsPath(root, "AN-1"))[0]
    expect(event.ok).toBe(false)
    expect(event.resultCode).toBe("E_RUN_NOT_FOUND")
  })

  it("抛异常记录 THROWN 并原样抛出", async () => {
    const def = {
      description: "测试工具",
      args: { runId: z.string() },
      execute: async (): Promise<string> => {
        throw new Error("boom")
      },
    }
    const wrapped = instrumentTool("req-doc", "req-boom", def)
    await expect(wrapped.execute({ runId: "req-2" }, context())).rejects.toThrow("boom")

    const event = readEvents(eventsPath(root, "req-2"))[0]
    expect(event.resultCode).toBe("THROWN")
    expect(event.ok).toBe(false)
    expect(event.resultBytes).toBe(Buffer.byteLength("boom", "utf8"))
  })

  it("dataset 工具从结果顶层取 runId 并落到该 run 目录", async () => {
    const def = {
      description: "测试工具",
      args: { projectKey: z.string() },
      execute: async () => toolOk({ runId: "req-9" }),
    }
    const wrapped = instrumentTool("req-doc", "req-dataset-demo", def)
    await wrapped.execute({ projectKey: "proj" }, context())

    const events = readEvents(eventsPath(root, "req-9"))
    expect(events).toHaveLength(1)
    expect(events[0].runId).toBe("req-9")
  })

  it("没有 runId 时落项目级 events.jsonl", async () => {
    const def = {
      description: "测试工具",
      args: { projectKey: z.string() },
      execute: async () => toolFail("E_INVALID_REQUEST", "缺少参数"),
    }
    const wrapped = instrumentTool("dw-dev", "dw-preflight", def)
    await wrapped.execute({ projectKey: "proj" }, context())

    const file = path.join(procsRoot(root), "events.jsonl")
    const events = readEvents(file)
    expect(events).toHaveLength(1)
    expect(events[0].runId).toBeNull()
  })
})

describe("入参摘要与指纹", () => {
  it("脱敏密钥、截断长字符串与长数组", () => {
    const long = "x".repeat(200)
    const digest = digestArgs({
      apiKey: "secret-value",
      authorization: "Bearer abc",
      sql: long,
      values: [1, 2, 3, 4, 5, 6, 7],
    }) as Record<string, unknown>

    expect(digest.apiKey).toBe("***")
    expect(digest.authorization).toBe("***")
    expect(String(digest.sql)).toContain("…(200)")
    expect((digest.values as unknown[]).length).toBe(6)
    expect(String((digest.values as unknown[])[5])).toContain("…(7 items)")
  })

  it("指纹与键顺序无关", () => {
    expect(hashArgs({ a: 1, b: 2 })).toBe(hashArgs({ b: 2, a: 1 }))
    expect(hashArgs({ a: 1 })).not.toBe(hashArgs({ a: 2 }))
  })
})
