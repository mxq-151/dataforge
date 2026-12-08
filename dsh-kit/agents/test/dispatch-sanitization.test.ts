import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createDispatchService } from "../../shared/dsh-runtime/dispatch"
import { docsGuard } from "../docs-agent/state"
import { replaceStageState } from "../../shared/tools/state-guard"
import { sha256 } from "../../shared/lib/util"
import {
  resetDshRunStoreForTest,
  saveDshBinding,
} from "../../shared/lib/dsh-run-store"
import { resetAgentkitStoreForTest } from "../../shared/lib/agentkit-store"
import { resetSubagentContextForTest } from "../../shared/lib/subagent-context"

const sessionId = `dispatch-sanitize-${Date.now()}`
const now = new Date().toISOString()
let workspace: string
let fetchMock: ReturnType<typeof vi.fn>
let prompts: string[]
let events: Array<Record<string, unknown>>
let currentDocHash: string

function binding(overrides: Record<string, unknown> = {}) {
  return {
    dataforgeSessionId: sessionId,
    acpSessionId: "acp-1",
    dshAgentSessionId: `root-${sessionId}`,
    role: "root" as const,
    agentId: "docs-agent",
    workspace,
    turnId: "turn-1",
    publishVersion: 71,
    stepCount: 0,
    steerCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-sanitize-"))
  process.env.DATAFORGE_HOME = workspace
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "bridge-token"
  resetAgentkitStoreForTest()
  resetDshRunStoreForTest()
  resetSubagentContextForTest(sessionId)
  saveDshBinding(binding())
  fs.mkdirSync(path.join(workspace, "docs"), { recursive: true })
  fs.writeFileSync(path.join(workspace, "docs/req.md"), "# req\n")
  currentDocHash = sha256("# req\n")
  replaceStageState(sessionId, docsGuard, "req-review", {
    artifactPath: "docs/req.md",
    docPath: "docs/req.md",
    docHash: currentDocHash,
    objectiveKey: "objective-1",
    lastReviewIssues: [{ code: "E1", message: "publishVersion=71 token=secret-value" }],
  })
  prompts = []
  events = []
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/v1/events")) {
      events.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      return new Response(null, { status: 204 })
    }
    throw new Error(`unexpected fetch ${String(url)}`)
  })
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  resetSubagentContextForTest(sessionId)
  resetDshRunStoreForTest()
  resetAgentkitStoreForTest()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe("dispatch 统一脱敏", () => {
  it("失败分支的历史记录也不保存原始版本或凭据", async () => {
    const ctx = {
      subagents: {
        startActivation: vi.fn(async () => ({
          result: {
            stopReason: "completed",
            structured: {
              passed: "not-a-boolean",
              summary: "bad",
              issues: [],
            },
          },
        })),
      },
    }
    const service = createDispatchService(ctx, {
      envelopeOf: () => ({
        bridgeUrl: "http://bridge.test",
        requestText: "生成需求",
        runInput: { requestText: "生成需求" },
        identity: {},
      }),
      runInputFor: () => ({ requestText: "生成需求" }),
      markActivity: vi.fn(),
    })
    const result = await service.dispatch(
      { agentId: "req-reviewer", instruction: "审查 publishVersion=71 token=secret-value" },
      { callId: "call-sanitize-failure", agent: {} },
      binding(),
    ) as Record<string, unknown>
    expect(result.ok).toBe(false)
    const { loadSubagentHistory } = await import("../../shared/lib/subagent-context")
    const historyText = JSON.stringify(loadSubagentHistory(sessionId, "docs-agent"))
    expect(historyText).toContain("E_CHILD_FINALIZE_ARGS")
    expect(historyText).not.toContain("secret-value")
    expect(historyText).not.toContain("publishVersion=71")
    expect(historyText).not.toContain("publishVersion")
  })

  it("started/completed 事件、历史记录和 child prompt 不携带版本或凭据", async () => {
    const childSessionId = `child-${sessionId}`
    const ctx = {
      subagents: {
        startActivation: vi.fn(async (input: { prompt: Array<{ text: string }> }) => {
          prompts.push(input.prompt[0]?.text ?? "")
          return {
            result: {
              stopReason: "completed",
              structured: {
                passed: false,
                summary: "publishVersion=71 token=secret-value",
                issues: [{
                  code: "E_DOC",
                  severity: "error",
                  message: "publishVersion=71 token=secret-value",
                }],
                artifactPath: "docs/req.md",
                docHash: currentDocHash,
              },
            },
          }
        }),
      },
    }
    const service = createDispatchService(ctx, {
      envelopeOf: () => ({
        bridgeUrl: "http://bridge.test",
        requestText: "生成需求",
        runInput: { requestText: "生成需求" },
        identity: {},
      }),
      runInputFor: () => ({ requestText: "生成需求" }),
      markActivity: vi.fn(),
    })
    const result = await service.dispatch(
      {
        agentId: "req-reviewer",
        instruction: "审查 publishVersion=71 token=secret-value",
      },
      { callId: "call-sanitize", agent: {} },
      binding(),
    ) as Record<string, unknown>

    // passed=false 不要求审查证据；父状态应正常记录修复结论。
    if (result.ok !== true) throw new Error(JSON.stringify(result))
    expect(result).toMatchObject({ ok: true, passed: false })
    expect(prompts).toHaveLength(1)
    const promptText = prompts[0] ?? ""
    expect(promptText).toContain("E1")
    expect(promptText).not.toContain("secret-value")
    expect(promptText).not.toContain("publishVersion=71")
    expect(promptText).not.toContain("publishVersion")

    const eventText = JSON.stringify(events)
    expect(eventText).toContain("subagent.started")
    expect(eventText).toContain("subagent.completed")
    expect(eventText).not.toContain("secret-value")
    expect(eventText).not.toContain("publishVersion=71")
    expect(eventText).not.toContain("publishVersion")

    const { loadSubagentHistory } = await import("../../shared/lib/subagent-context")
    const historyText = JSON.stringify(loadSubagentHistory(sessionId, "docs-agent"))
    expect(historyText).toContain("dispatchGeneration")
    expect(historyText).not.toContain("secret-value")
    expect(historyText).not.toContain("publishVersion=71")
    expect(historyText).not.toContain("publishVersion")
  })
})
