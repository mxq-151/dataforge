import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { persistOutcome } from "../../shared/dsh-runtime/turn"
import { getDshRunOutcome, resetDshRunStoreForTest } from "../../shared/lib/dsh-run-store"

let workspace: string
const sessionId = `terminal-outcome-${Date.now()}`
const turnId = "turn-secret"

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-outcome-"))
  process.env.DATAFORGE_HOME = workspace
  resetDshRunStoreForTest()
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "bridge-token"
})

afterEach(() => {
  resetDshRunStoreForTest()
  vi.unstubAllGlobals()
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe("persistOutcome 统一脱敏", () => {
  it("返回值、本地台账和桥接请求体均不含版本字段或 token", async () => {
    const bodies: unknown[] = []
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")))
      return new Response(null, { status: 204 })
    }))
    const binding = {
      dataforgeSessionId: sessionId,
      parentDataforgeSessionId: sessionId,
      turnId,
    }
    const outcome = {
      status: "blocked",
      state: "blocked",
      message: "publishVersion=710000000001 token=secret-value",
      unresolvedIssues: [{
        code: "E1",
        message: "publicVersion=710000000002 jdbc:hive2://user:pass@host/db",
        publishVersion: 710000000001,
      }],
      output: { publishVersion: 710000000001, summary: "token=secret-value" },
    }
    const saved = await persistOutcome(binding, outcome, "http://bridge.test") as Record<string, unknown>
    const savedText = JSON.stringify(saved)
    expect(savedText).not.toContain("secret-value")
    expect(savedText).not.toContain("publishVersion")
    expect(savedText).not.toContain("publicVersion")
    expect(savedText).not.toContain("710000000001")
    expect(savedText).not.toContain("710000000002")
    expect(savedText).not.toContain("user:pass")

    const local = getDshRunOutcome(sessionId, turnId)
    expect(local).toBeTruthy()
    expect(JSON.stringify(local)).toBe(savedText)
    expect(bodies).toHaveLength(1)
    const bridgeText = JSON.stringify(bodies[0])
    expect(bridgeText).not.toContain("secret-value")
    expect(bridgeText).not.toContain("publishVersion")
    expect(bridgeText).not.toContain("publicVersion")
    expect(bridgeText).not.toContain("710000000001")
    expect(bridgeText).not.toContain("710000000002")
    expect(bridgeText).not.toContain("user:pass")
  })
})
