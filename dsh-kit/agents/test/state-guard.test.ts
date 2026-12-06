import { describe, expect, it, afterEach } from "vitest"
import { applyDispatch, guardTool, loadState, loadStateRecord, markFinalized, replaceStageState, resetStateForTest } from "../../shared/tools/state-guard"
import { docsGuard } from "../docs-agent/state"
import { dataGuard } from "../data-agent/state"
import { taskGuard } from "../task-agent/state"
import { toolOk } from "../../shared/lib/http"
import type { LegacyToolDefinition, ToolContext } from "../../shared/legacy-tool"

const context = (sessionID: string): ToolContext => ({
  sessionID,
  messageID: "m",
  directory: "/tmp",
  worktree: "/tmp",
})

const okTool = (): LegacyToolDefinition => ({
  description: "ok",
  args: {},
  async execute() {
    return toolOk({ ok: true })
  },
})

const failTool = (): LegacyToolDefinition => ({
  description: "fail",
  args: {},
  async execute() {
    return JSON.stringify({ ok: false, code: "E_TEST", message: "failed" })
  },
})

const session = `test-${Date.now()}`

afterEach(() => {
  resetStateForTest(session, docsGuard)
  resetStateForTest(session, dataGuard)
})

describe("opencode 工具状态闸", () => {
  it("docs-agent 由四个子 agent 推进，越阶段调用被拒绝", async () => {
    const write = guardTool(docsGuard, "docs-write", okTool())
    const finalize = guardTool(docsGuard, "docs-finalize", okTool())
    const validate = guardTool(docsGuard, "docs-validate", okTool())

    // 编排器不再拥有 docs-write；即使手工包 guard，也会因阶段白名单被拒绝。
    const rejected = await write.execute({}, context(session))
    expect(rejected).toContain("E_STATE_TOOL")
    expect(loadState(session, docsGuard)).toBe("intake")

    applyDispatch(session, docsGuard, { agentId: "req-writer" }, { artifactPath: "docs/sales/sales_开发需求.md", docHash: "h1" })
    expect(loadState(session, docsGuard)).toBe("req-review")
    applyDispatch(session, docsGuard, { agentId: "req-reviewer" }, { passed: true, summary: "ok" })
    expect(loadState(session, docsGuard)).toBe("designing")
    applyDispatch(session, docsGuard, { agentId: "data-designer" }, { artifactPath: "docs/sales/sales_开发需求.md", docHash: "h2" })
    expect(loadState(session, docsGuard)).toBe("design-review")
    applyDispatch(session, docsGuard, { agentId: "design-reviewer" }, { passed: true, summary: "ok" })
    expect(loadState(session, docsGuard)).toBe("finalize")

    const early = await guardTool(dataGuard, "data-run-sql", okTool()).execute({}, context(session))
    expect(early).toContain("E_STATE_TOOL")
    await validate.execute({ path: "docs/sales/sales_开发需求.md" }, context(session))
    expect(loadState(session, docsGuard)).toBe("finalize")
    await finalize.execute({}, context(session))
    expect(loadState(session, docsGuard)).toBe("finalize")
    markFinalized(session, docsGuard)
    expect(loadState(session, docsGuard)).toBe("done")
  })

  it("validate_only 在状态推进前拒绝 dispatch/finalize，且不改变阶段与 facts", async () => {
    const readonlySession = `docs-readonly-${Date.now()}`
    replaceStageState(readonlySession, docsGuard, "design-review", { docHash: "h1", kept: true })
    const dispatch = guardTool(docsGuard, "docs-dispatch", okTool())
    const finalize = guardTool(docsGuard, "docs-finalize", okTool())
    const readonlyContext = { ...context(readonlySession), input: { validateOnly: true } }

    const dispatched = await dispatch.execute({ agentId: "design-reviewer" }, readonlyContext)
    const finalized = await finalize.execute({}, readonlyContext)
    expect(dispatched).toContain("E_READONLY_INTENT")
    expect(finalized).toContain("E_READONLY_INTENT")
    expect(loadStateRecord(readonlySession, docsGuard)).toEqual({
      state: "design-review",
      facts: { docHash: "h1", kept: true },
    })
    resetStateForTest(readonlySession, docsGuard)
  })

  it("设计审查的空规则数组不覆盖需求审查摘要", () => {
    const factSession = `docs-facts-${Date.now()}`
    const metrics = [{ code: "M001" }]
    const cleaningRules = [{ code: "C001" }]
    const qaRules = [{ type: "not_null" }]
    applyDispatch(factSession, docsGuard, { agentId: "req-writer" }, { artifactPath: "a.md", docHash: "h1" })
    applyDispatch(factSession, docsGuard, { agentId: "req-reviewer" }, {
      passed: true, summary: "ok", metrics, cleaningRules, qaRules,
    })
    applyDispatch(factSession, docsGuard, { agentId: "data-designer" }, { artifactPath: "a.md", docHash: "h2" })
    applyDispatch(factSession, docsGuard, { agentId: "design-reviewer" }, {
      passed: true, summary: "design ok", metrics: [], cleaningRules: [], qaRules: [],
    })
    expect(loadStateRecord(factSession, docsGuard).facts).toMatchObject({ metrics, cleaningRules, qaRules })
    resetStateForTest(factSession, docsGuard)
  })

  it("审查失败先回修复阶段，第二次仍失败则进入 blocked", () => {
    applyDispatch(session, docsGuard, { agentId: "req-writer" }, { artifactPath: "a.md", docHash: "h1" })
    applyDispatch(session, docsGuard, { agentId: "req-reviewer" }, { passed: false, issues: [{ code: "E1", message: "缺字段" }] })
    expect(loadStateRecord(session, docsGuard)).toMatchObject({
      state: "writing",
      facts: { reqReviewAttempts: 1, lastReviewPassed: false },
    })
    applyDispatch(session, docsGuard, { agentId: "req-writer" }, { artifactPath: "a.md", docHash: "h2" })
    applyDispatch(session, docsGuard, { agentId: "req-reviewer" }, { passed: false, issues: [{ code: "E2", message: "仍缺字段" }] })
    expect(loadState(session, docsGuard)).toBe("blocked")
  })

  it("工具返回 ok=false 时不推进阶段", async () => {
    const validate = guardTool(docsGuard, "docs-validate", failTool())
    applyDispatch(session, docsGuard, { agentId: "req-writer" }, { artifactPath: "a.md", docHash: "h1" })
    expect(loadState(session, docsGuard)).toBe("req-review")
    await validate.execute({ path: "a.md" }, context(session))
    expect(loadState(session, docsGuard)).toBe("req-review")
  })

  it("data-agent 未校验不得执行 SQL", async () => {
    const run = guardTool(dataGuard, "data-run-sql", okTool())
    const result = await run.execute({}, context(session))
    expect(result).toContain("E_STATE_TOOL")
    expect(loadState(session, dataGuard)).toBe("interpret")
  })

  it("data-agent：plan-sql 可校验，校验成功后可执行并 finalize（不再死锁）", async () => {
    const resolve = guardTool(dataGuard, "data-resolve-term", okTool())
    const semantic = guardTool(dataGuard, "data-semantic-context", okTool())
    const validate = guardTool(dataGuard, "data-validate-sql", okTool())
    const run = guardTool(dataGuard, "data-run-sql", okTool())
    const finalize = guardTool(dataGuard, "data-finalize", okTool())

    await resolve.execute({ q: "销售额" }, context(session))
    expect(loadState(session, dataGuard)).toBe("resolve-context")
    await semantic.execute({ terms: ["销售额"] }, context(session))
    expect(loadState(session, dataGuard)).toBe("plan-sql")
    // 关键回归：规划阶段必须能直接发起校验，否则没有任何路径进入 validate。
    const validated = await validate.execute({ datasourceId: 3, sql: "SELECT 1" }, context(session))
    expect(validated).not.toContain("E_STATE_TOOL")
    expect(loadState(session, dataGuard)).toBe("validate")
    const ran = await run.execute({ datasourceId: 3, sql: "SELECT 1" }, context(session))
    expect(ran).not.toContain("E_STATE_TOOL")
    expect(loadState(session, dataGuard)).toBe("execute")
    const finalized = await finalize.execute({}, context(session))
    expect(finalized).not.toContain("E_STATE_TOOL")
  })
})

/** 构造一个返回固定 JSON 的工具（用于驱动 taskGuard 分支）。 */
function resultTool(payload: Record<string, unknown>) {
  return {
    description: "result",
    args: {},
    async execute() {
      return toolOk(payload)
    },
  }
}

describe("task-agent 分支状态机", () => {
  const branchSession = `task-branch-${Date.now()}`
  const teleResolve = guardTool(taskGuard, "tele-resolve", resultTool({ resolved: true }))
  const teleCapabilities = guardTool(taskGuard, "tele-capabilities", resultTool({}))
  const teleUpstream = guardTool(taskGuard, "tele-upstream", resultTool({ status: "resolved" }))
  const checkEvidence = guardTool(taskGuard, "local-common-check-evidence", resultTool({}))
  const saveReport = guardTool(taskGuard, "local-diag-save-report", resultTool({ reportPath: "r.md" }))
  const finalize = guardTool(taskGuard, "task-finalize", resultTool({ kind: "diagnosis" }))

  afterEach(() => {
    resetStateForTest(branchSession, taskGuard)
  })

  it("FAILED：capabilities → preflight → diagnose", async () => {
    await teleResolve.execute({ mode: "FAILED" }, context(branchSession))
    await teleCapabilities.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("preflight")
    await teleUpstream.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("diagnose")
  })

  it("SLOW：capabilities 直接跳过 preflight 进入 diagnose", async () => {
    await teleResolve.execute({ mode: "SLOW" }, context(branchSession))
    await teleCapabilities.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("diagnose")
  })

  it("diagnosable=none：capabilities 短路到 report，允许 finalize", async () => {
    const noneCapabilities = guardTool(taskGuard, "tele-capabilities", resultTool({ diagnosable: "none" }))
    await teleResolve.execute({ mode: "FAILED" }, context(branchSession))
    await noneCapabilities.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("report")
    await expect(
      guardTool(taskGuard, "tele-upstream", resultTool({})).execute({}, context(branchSession)),
    ).resolves.toContain("E_STATE_TOOL")
    await finalize.execute({}, context(branchSession))
    markFinalized(branchSession, taskGuard)
    expect(loadState(branchSession, taskGuard)).toBe("done")
  })

  it("review 不通过回退 diagnose 一次，第二次仍不通过则落报告", async () => {
    const failCheck = guardTool(
      taskGuard,
      "local-common-check-evidence",
      // 业务复核不通过：工具调用成功（ok:true），复核结论 passed:false
      resultTool({ ok: true, passed: false }),
    )
    await teleResolve.execute({ mode: "FAILED" }, context(branchSession))
    await teleCapabilities.execute({}, context(branchSession))
    await teleUpstream.execute({}, context(branchSession))
    // diagnose 首查 → review
    await failCheck.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("review")
    // review 复查不通过（第 2 次）→ 回退 diagnose
    await failCheck.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("diagnose")
    // 重新取证后再查（第 3 次）→ 通过 → report
    await checkEvidence.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("review")
    await checkEvidence.execute({}, context(branchSession))
    expect(loadState(branchSession, taskGuard)).toBe("report")
    await saveReport.execute({}, context(branchSession))
    await finalize.execute({}, context(branchSession))
    markFinalized(branchSession, taskGuard)
    expect(loadState(branchSession, taskGuard)).toBe("done")
  })
})
