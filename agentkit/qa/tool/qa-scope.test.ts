import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ToolContext } from "../../shared/lib/opencode"
import qaScope from "./qa-scope"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

const envelope = (data: unknown) => ({ code: 200, message: "ok", data })

function context(root: string): ToolContext {
  return {
    sessionID: "ses_qa",
    messageID: "msg_qa",
    agent: "qa-orchestrator",
    directory: root,
    worktree: root,
    abort: new AbortController().signal,
    metadata: () => undefined,
    ask: async () => undefined,
  }
}

function publish(overrides: Record<string, unknown> = {}) {
  return {
    publishVersion: 9,
    stateRevision: 9,
    status: "SUCCESS",
    assetCount: 42,
    projectionState: "DONE",
    graphRetained: true,
    assetDataRetained: true,
    ...overrides,
  }
}

function stubFetch(publishBody: unknown) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes("/publish/current")) return reply(envelope(publishBody))
    if (url.includes("/reasoning/capabilities")) {
      return reply(envelope({ engine: "jena-tdb2", intents: ["relation-path", "class-hierarchy"], maxDepth: 2, maxLimit: 200 }))
    }
    if (url.includes("/cardinality-check")) {
      return reply(envelope({ schemaVersion: "bs-9", publishVersion: 9, entityCount: 3, relationCount: 2, violationCount: 1, violations: [] }))
    }
    if (url.includes("/business-schema/releases/9")) {
      return reply(envelope({ schemaVersion: "bs-9", sourcePublishVersion: 9, status: "READY", schema: null }))
    }
    return reply({ code: 404, message: `unexpected ${url}` }, 404)
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const roots: string[] = []
function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qa-scope-"))
  roots.push(root)
  return root
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe("qa-scope：S0 钉版预检", () => {
  it("成功时创建 run、固定发布版并读取能力/Schema/基数", async () => {
    const root = tmpRoot()
    stubFetch(publish())
    const result = await qaScope.execute({ question: "华东最近 30 天销售额" }, context(root))
    const parsed = JSON.parse(String(result)) as Record<string, unknown>
    expect(parsed.ok).toBe(true)
    expect(parsed.publishVersion).toBe(9)
    expect(parsed.schemaVersion).toBe("bs-9")
    expect(parsed.capabilities).toMatchObject({ available: true, engine: "jena-tdb2" })
    expect(parsed.cardinality).toMatchObject({ violationCount: 1 })
    expect(Array.isArray(parsed.warnings)).toBe(true)
    expect((parsed.warnings as string[]).join("；")).toContain("SHACL")

    const runId = String(parsed.runId)
    const runFile = path.join(root, ".qaagent", "runs", runId, "run.json")
    expect(fs.existsSync(runFile)).toBe(true)
    const run = JSON.parse(fs.readFileSync(runFile, "utf8")) as Record<string, any>
    expect(run.publishVersion).toBe(9)
    expect(run.budget.usage.calls).toBe(1)
  })

  it("投影未完成 → E_QA_PROJECTING，不建 run", async () => {
    const root = tmpRoot()
    stubFetch(publish({ projectionState: "BUILDING" }))
    const result = await qaScope.execute({ question: "问数" }, context(root))
    const parsed = JSON.parse(String(result)) as Record<string, unknown>
    expect(parsed.ok).toBe(false)
    expect(parsed.code).toBe("E_QA_PROJECTING")
    expect(fs.existsSync(path.join(root, ".qaagent", "runs"))).toBe(false)
  })

  it("图投影被淘汰 → E_PINNED_VERSION_EXPIRED，不降级到当前版", async () => {
    const root = tmpRoot()
    stubFetch(publish({ graphRetained: false }))
    const result = await qaScope.execute({ question: "问数" }, context(root))
    const parsed = JSON.parse(String(result)) as Record<string, unknown>
    expect(parsed.ok).toBe(false)
    expect(parsed.code).toBe("E_PINNED_VERSION_EXPIRED")
  })
})
