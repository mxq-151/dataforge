/** 工具可见性：data 模式在 agent 作用域隐藏非 data_* 受管工具 schema（真实 DSH 忽略 register when）。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { dataModeDeniedTools, installModeToolRestrictions, type RestrictableAgent } from "../../src/sdk/tool-visibility"
import { releaseSession } from "../../src/sdk/session-lifecycle"

const ALL_TOOLS = [
  "data_resolve_metrics",
  "data_get_table_context",
  "data_run_sql",
  "data_present_result",
  "data_query_hints",
  "workspace_list",
  "workspace_read",
  "workspace_search",
  "semspec_tableSchema",
  "semspec_publishedList",
  "vds_readOutline",
  "vds_codeOutline",
  "docs_designDoc",
  "code_scaffold",
  "compile_renderDdl",
  "orchestrator_related",
  "analyzer_metrics",
  "watcher_status",
]

let contextDir: string
const originalEnv = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR

function writeContext(acpSessionId: string, mode: string): void {
  fs.writeFileSync(
    path.join(contextDir, `s-${encodeURIComponent(acpSessionId)}.json`),
    JSON.stringify({
      schemaVersion: 3,
      acpSessionId,
      dataforgeSessionId: `df-${acpSessionId}`,
      turnId: "turn-1",
      mode,
      workspace: contextDir,
      taskProfile: "analysis",
      bridgeUrl: "http://127.0.0.1:1",
    }),
  )
}

interface FakeHost {
  ctx: Parameters<typeof installModeToolRestrictions>[0]
  emit(name: string, ...args: unknown[]): void
}

function createFakeHost(): FakeHost {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const ctx = {
    tools: { register() {} },
    emit() {},
    on(name: string, listener: (...args: unknown[]) => unknown) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {
        const i = list.indexOf(listener)
        if (i >= 0) list.splice(i, 1)
      }
    },
    get() { return undefined },
    logger: { warn() {}, info() {}, error() {} },
  } as unknown as Parameters<typeof installModeToolRestrictions>[0]
  return {
    ctx,
    emit(name: string, ...args: unknown[]) {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
  }
}

function makeAgent(id: string): { agent: RestrictableAgent; restricted: Array<{ deny?: string[]; allow?: string[] }>; disposed: () => number } {
  const restricted: Array<{ deny?: string[]; allow?: string[] }> = []
  const state = { disposed: 0 }
  const agent: RestrictableAgent = {
    id,
    name: "data-agent",
    session: { id, header: { id, cwd: contextDir } },
    ctx: {
      tools: {
        getAll: () => ALL_TOOLS.map(name => ({ name })),
        restrict: (filter) => {
          restricted.push(filter)
          return () => { state.disposed += 1 }
        },
      },
    },
  }
  return { agent, restricted, disposed: () => state.disposed }
}

describe("按会话模式隐藏未授权工具 schema", () => {
  beforeAll(() => {
    contextDir = fs.mkdtempSync(path.join(os.tmpdir(), "df-tool-visible-"))
    process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  })

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
    else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = originalEnv
    fs.rmSync(contextDir, { recursive: true, force: true })
  })

  it("dataModeDeniedTools 只保留 data_* 工具", () => {
    const deny = dataModeDeniedTools(ALL_TOOLS)
    expect(deny).toContain("workspace_list")
    expect(deny).toContain("semspec_tableSchema")
    expect(deny).toContain("vds_readOutline")
    expect(deny).toContain("docs_designDoc")
    expect(deny).toContain("code_scaffold")
    expect(deny.some(name => name.startsWith("data_"))).toBe(false)
  })

  it("agent/created 时上下文未写入、turn/start 时再按 data 模式隐藏工具", () => {
    const host = createFakeHost()
    installModeToolRestrictions(host.ctx)
    const id = `data-late-${Date.now()}`
    const session = { id, header: { id, cwd: contextDir } }
    const { agent, restricted } = makeAgent(id)
    releaseSession({ acpSessionId: id })

    // 模拟真实 ACP：session/new 触发 agent/created 时 DataForge 上下文尚未落盘
    host.emit("agent/created", { agent, source: "fresh" })
    expect(restricted).toHaveLength(0)

    // prompt 前写入 v3 上下文；turn/start 在 AgentLoop 捕获 ToolStep 之前触发
    writeContext(id, "data")
    host.emit("session/event", session, { type: "turn/start", data: { turn: 1 } })
    expect(restricted).toHaveLength(1)
    const deny = restricted[0]?.deny ?? []
    expect(deny).toContain("workspace_list")
    expect(deny).toContain("semspec_tableSchema")
    expect(deny).toContain("vds_readOutline")
    expect(deny).toContain("docs_designDoc")
    expect(deny).not.toContain("data_run_sql")
    expect(deny).not.toContain("data_resolve_metrics")

    // 同一 agent 后续轮次不重复 restrict
    host.emit("session/event", session, { type: "turn/start", data: { turn: 2 } })
    expect(restricted).toHaveLength(1)

    host.emit("agent/disposed", { agent })
    releaseSession({ acpSessionId: id })
  })

  it("docs 模式会话不隐藏工具", () => {
    const host = createFakeHost()
    installModeToolRestrictions(host.ctx)
    const id = `docs-mode-${Date.now()}`
    writeContext(id, "docs")
    const { agent, restricted } = makeAgent(id)
    releaseSession({ acpSessionId: id })
    host.emit("agent/created", { agent, source: "fresh" })
    host.emit("session/event", { id, header: { id, cwd: contextDir } }, { type: "turn/start", data: { turn: 1 } })
    expect(restricted).toHaveLength(0)
    releaseSession({ acpSessionId: id })
  })

  it("agent/disposed 释放限制，释放器被调用", () => {
    const host = createFakeHost()
    installModeToolRestrictions(host.ctx)
    const id = `data-dispose-${Date.now()}`
    writeContext(id, "data")
    const { agent, restricted, disposed } = makeAgent(id)
    releaseSession({ acpSessionId: id })
    host.emit("session/event", { id, header: { id, cwd: contextDir } }, { type: "turn/start", data: { turn: 1 } })
    // agent/created 尚未到达时拿不到 agent 实例，先补发 created 后下一轮生效
    expect(restricted).toHaveLength(0)
    host.emit("agent/created", { agent, source: "fresh" })
    expect(restricted).toHaveLength(1)
    host.emit("agent/disposed", { agent })
    expect(disposed()).toBe(1)
    releaseSession({ acpSessionId: id })
  })
})
