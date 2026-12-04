import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readRunMeta, runRoot, upsertRunMeta } from "./procs"
import { buildSessionTree, collectRunUsage, readUsageReport, resolveServerCandidates } from "./usage"
import { recordToolCall } from "./runstore"

let home: string
let root: string
let previousHome: string | undefined

function json(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function assistant(overrides: Record<string, unknown>) {
  return {
    info: {
      role: "assistant",
      modelID: "deepseek-flash",
      providerID: "deepseek",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), completed: Date.now() },
      ...overrides,
    },
  }
}

function seedRun(runId = "req-1") {
  const meta = upsertRunMeta(root, runId, "req-doc", { status: "running" })
  // 事件唯一落点是 runstore：种一条 tool_calls，让 usage 采集拿到 session/message 引用
  recordToolCall(root, {
    runId,
    kit: "req-doc",
    tool: "req-finalize",
    agent: "doc-orchestrator",
    sessionId: "ses_root",
    messageId: "msg_tool",
    attempt: 1,
    argsHash: "seed0000",
    argBytes: 0,
    args: undefined,
    resultCode: "OK",
    ok: true,
    resultBytes: 0,
    error: null,
    startedAt: meta.createdAt,
    endedAt: meta.createdAt,
    durationMs: 0,
  })
  return meta
}

beforeEach(() => {
  previousHome = process.env.DATAFORGE_HOME
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-usage-home-"))
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-usage-root-"))
  process.env.DATAFORGE_HOME = home
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (previousHome === undefined) delete process.env.DATAFORGE_HOME
  else process.env.DATAFORGE_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

describe("会话树", () => {
  it("从子会话种子向上找到根并展开整棵树", () => {
    const sessions = [
      { id: "root" },
      { id: "child", parentID: "root" },
      { id: "grand", parentID: "child" },
      { id: "other" },
    ]
    expect(buildSessionTree(sessions, ["grand"])).toEqual(["root", "child", "grand"])
    expect(buildSessionTree(sessions, ["child"])).toEqual(["root", "child", "grand"])
    expect(buildSessionTree([], ["solo"])).toEqual(["solo"])
  })
})

describe("collectRunUsage：宿主 HTTP API", () => {
  it("按 assistant 消息聚合并区分会话树累计与 run 时间窗", async () => {
    const meta = seedRun()
    const runStart = Date.parse(meta.createdAt)
    const beforeRun = runStart - 60_000

    const messages: Record<string, unknown[]> = {
      ses_root: [
        assistant({ id: "msg_tool", sessionID: "ses_root", mode: "doc-orchestrator", messageID: "msg_user", tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 100, write: 0 } }, time: { created: Date.now(), completed: Date.now() } }),
        assistant({ id: "msg_old", sessionID: "ses_root", mode: "doc-orchestrator", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: beforeRun, completed: beforeRun + 100 } }),
        { info: { id: "msg_user", sessionID: "ses_root", role: "user" } },
      ],
      ses_child: [
        assistant({ id: "msg_child", sessionID: "ses_child", mode: "chapter-writer", tokens: { input: 2, output: 3, reasoning: 1, cache: { read: 4, write: 0 } }, time: { created: Date.now(), completed: Date.now() } }),
      ],
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const text = String(url)
        if (text.includes("/session?")) return json([{ id: "ses_root" }, { id: "ses_child", parentID: "ses_root" }])
        const match = text.match(/\/session\/([^/?]+)\/message/)
        if (match) return json(messages[decodeURIComponent(match[1])] ?? [])
        return { ok: false, status: 404, text: async () => "not found" } as unknown as Response
      }),
    )

    const report = await collectRunUsage({ root, runId: "req-1", kit: "req-doc", context: { directory: root } })

    expect(report.available).toBe(true)
    expect(report.granularity).toBe("assistant-message")
    expect(report.session?.messages).toBe(3)
    expect(report.session?.tokens.total).toBe(115 + 2 + 10)
    expect(report.runWindow?.messages).toBe(2)
    expect(report.runWindow?.tokens.total).toBe(115 + 10)
    expect(report.runWindow?.byAgent["chapter-writer"]?.messages).toBe(1)
    expect(report.byMessage?.find((message) => message.messageId === "msg_old")?.inRunWindow).toBe(false)
    expect(report.bySession?.map((item) => item.sessionId)).toEqual(expect.arrayContaining(["ses_root", "ses_child"]))

    // 报告只落 runstore artifacts，不再写 usage.json
    expect(fs.existsSync(path.join(runRoot(root, "req-1"), "usage.json"))).toBe(false)
    expect(readUsageReport(root, "req-1")?.available).toBe(true)
    expect(readRunMeta(root, "req-1")?.businessName).toBeNull()
  })

  it("v2 /api/session 信封与扁平 context 消息可直接采集", async () => {
    seedRun()
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const text = String(url)
        if (text.includes("/api/session?")) {
          return json({ location: { directory: root }, data: [{ id: "ses_root" }] })
        }
        if (text.includes("/api/session/ses_root/context")) {
          return json({
            data: [
              {
                id: "msg_tool",
                type: "assistant",
                agent: "doc-orchestrator",
                model: { id: "m1", providerID: "p1" },
                cost: 0.2,
                tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: new Date().toISOString(), completed: new Date().toISOString() },
              },
            ],
          })
        }
        return { ok: false, status: 404, text: async () => "not found" } as unknown as Response
      }),
    )

    const report = await collectRunUsage({ root, runId: "req-1", kit: "req-doc", context: { directory: root } })
    expect(report.available).toBe(true)
    expect(report.source.apiVersion).toBe("v2")
    expect(report.byMessage?.[0]).toMatchObject({
      messageId: "msg_tool",
      agent: "doc-orchestrator",
      modelID: "m1",
      providerID: "p1",
      inRunWindow: true,
    })
    expect(report.runWindow?.tokens.total).toBe(10)
  })

  it("API 不可达时标记不可用且不写任何 token 数字", async () => {
    seedRun()
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:4096")
      }),
    )

    const report = await collectRunUsage({ root, runId: "req-1", kit: "req-doc", context: { directory: root } })

    expect(report.available).toBe(false)
    expect(report.reason).toContain("不可达")
    expect(report.session).toBeUndefined()
    expect(report.runWindow).toBeUndefined()
    expect(report.bySession).toBeUndefined()
    expect(report.byMessage).toBeUndefined()
    expect(report.attempts.length).toBeGreaterThan(0)

    const stored = readUsageReport(root, "req-1")
    expect(stored?.available).toBe(false)
    expect(JSON.stringify(stored)).not.toMatch(/"tokens"/)
    expect(readRunMeta(root, "req-1")?.status).toBe("running")
  })

  it("run 记录里没有 sessionId 时不猜测", async () => {
    upsertRunMeta(root, "req-2", "req-doc", { status: "running" })
    const report = await collectRunUsage({ root, runId: "req-2", kit: "req-doc", context: { directory: root } })
    expect(report.available).toBe(false)
    expect(report.reason).toContain("sessionId")
    expect(report.session).toBeUndefined()
  })
})

describe("服务地址发现", () => {
  it("优先环境变量，其次 argv 的 port/hostname，最后默认端口", () => {
    expect(resolveServerCandidates({ DATAFORGE_OPENCODE_URL: "http://127.0.0.1:5000/" }, ["node", "serve"])).toEqual([
      "http://127.0.0.1:5000",
      "http://127.0.0.1:4099",
      "http://127.0.0.1:4096",
    ])
    expect(resolveServerCandidates({}, ["opencode", "serve", "--hostname=0.0.0.0", "--port=4096"])).toEqual([
      "http://0.0.0.0:4096",
      "http://127.0.0.1:4099",
      "http://127.0.0.1:4096",
    ])
    expect(resolveServerCandidates({}, ["opencode", "serve"])).toEqual([
      "http://127.0.0.1:4099",
      "http://127.0.0.1:4096",
    ])
  })
})
