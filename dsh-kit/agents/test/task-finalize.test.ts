import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { guardTool, replaceStageState, resetStateForTest } from "../../shared/tools/state-guard"
import { taskGuard } from "../task-agent/state"
import { taskFinalize } from "../task-agent/task-agent"
import type { LegacyToolDefinition, ToolContext } from "../../shared/legacy-tool"
import { resetAgentkitStoreForTest } from "../../shared/lib/agentkit-store"

const homes: string[] = []
const workspaces: string[] = []
const sessions: string[] = []
let previousHome: string | undefined

function setup(facts: Record<string, unknown>, state = "report") {
  previousHome ??= process.env.DATAFORGE_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "task-finalize-state-"))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "task-finalize-workspace-"))
  process.env.DATAFORGE_HOME = home
  const session = `task-finalize-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  replaceStageState(session, taskGuard, state, facts)
  homes.push(home)
  workspaces.push(workspace)
  sessions.push(session)
  const context: ToolContext = {
    sessionID: session,
    messageID: "m",
    directory: workspace,
    worktree: workspace,
  }
  return { session, workspace, context }
}

function parse(result: unknown): Record<string, unknown> {
  return JSON.parse(String(result)) as Record<string, unknown>
}

afterEach(() => {
  for (const session of sessions.splice(0)) resetStateForTest(session, taskGuard)
  resetAgentkitStoreForTest()
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
  for (const workspace of workspaces.splice(0)) fs.rmSync(workspace, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.DATAFORGE_HOME
  else process.env.DATAFORGE_HOME = previousHome
  previousHome = undefined
})

describe("task-finalize DSH 接线", () => {
  it("triage chat 经 guard 和 legacy execute 均可直接通过", async () => {
    const { session, context } = setup({}, "triage")
    const guarded = guardTool(taskGuard, "task-finalize", taskFinalize).execute(
      { kind: "chat", summary: "你好", evidence: [], gaps: [], findings: [], nextSteps: [] },
      context,
    )
    expect(parse(await guarded).ok).toBe(true)
    const direct = await taskFinalize.execute(
      { kind: "chat", summary: "你好", evidence: [], gaps: [], findings: [], nextSteps: [] },
      { ...context, guardFacts: {} },
    )
    expect(parse(direct).ok).toBe(true)
    expect(session).toBeTruthy()
  })

  it("report 阶段即使绕过 guard 直接 execute，也不能改报 chat", async () => {
    const { context } = setup({ mode: "FAILED" })
    const result = parse(await taskFinalize.execute(
      { kind: "chat", summary: "bypass", evidence: [], gaps: [], findings: [], nextSteps: [] },
      { ...context, guardFacts: { mode: "FAILED" } },
    ))
    expect(result.ok).toBe(false)
    expect(result.missing).toContain("chat:only-triage")
  })

  it("report 阶段缺报告时 guard 拒绝，不执行 finalize", async () => {
    const { context } = setup({ mode: "FAILED" })
    let executed = false
    const spy: LegacyToolDefinition = {
      ...taskFinalize,
      execute: async (input, ctx) => {
        executed = true
        return taskFinalize.execute(input, ctx)
      },
    }
    const result = await guardTool(taskGuard, "task-finalize", spy).execute(
      { kind: "diagnosis", summary: "done", evidence: [], gaps: [], findings: [], nextSteps: [] },
      context,
    )
    const parsed = parse(result)
    expect(parsed.ok).toBe(false)
    expect(parsed.code).toBe("E_STATE_FACTS")
    expect(executed).toBe(false)
  })

  it("legacy execute 对缺证据 diagnosis 返回 ok:false，阻止 DSH markFinalized", async () => {
    const { context } = setup({})
    const result = parse(await taskFinalize.execute(
      { kind: "diagnosis", summary: "done", evidence: [], gaps: [], findings: [], nextSteps: [] },
      { ...context, guardFacts: {} },
    ))
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_STATE_FACTS")
    expect(result.missing).toContain("reportEvidence:missing")
  })

  it("observe 只固化成功 audit pass；失败回执清除旧 pass", () => {
    const observe = taskGuard.observe?.["local-common-check-evidence"]
    expect(observe).toBeTypeOf("function")
    const context = { workspace: path.join(os.tmpdir(), "missing-task-workspace") }
    const failed = observe?.({ ok: true, pass: false, runId: "20261207T120000-spark-abcd" }, {}, {}, context)
    expect(failed?.auditEvidence).toBeUndefined()
  })

  it("review 中真实 pass:false 会回 diagnose，而不是误推进到 report", () => {
    const advance = taskGuard.advance["local-common-check-evidence"]
    expect(typeof advance).toBe("function")
    const target = (advance as (
      input: unknown,
      current: string,
      result: Record<string, unknown>,
      facts: Record<string, unknown>,
    ) => string)({}, "review", { ok: true, pass: false }, { reviewAttempts: 1 })
    expect(target).toBe("diagnose")
  })
})
