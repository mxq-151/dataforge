import { afterEach, describe, expect, it } from "vitest"
import { ontoAgent, ontoFinalize } from "../onto-agent/onto-agent"
import { ontoGuard } from "../onto-agent/state"
import {
  getPlan,
  loadOntoSession,
  markUnitMerged,
  resetOntoSession,
  setPlan,
  updateOntoSession,
} from "../onto-agent/lib/model-store"
import { emptyModelSpec, type ModelSpec } from "../onto-agent/lib/model-spec"
import { guardTool, loadStateRecord, replaceStageState, resetStateForTest, saveState } from "../../shared/tools/state-guard"
import type { ToolContext as LegacyToolContext } from "../../shared/legacy-tool"
import type { ToolContext } from "../types"

const session = `onto-state-${Date.now()}`

function context(sessionId = session): ToolContext {
  return {
    sessionId,
    runId: sessionId,
    agentId: "onto-agent",
    state: "",
    workspace: "/tmp",
    backend: undefined,
  }
}

function legacyContext(sessionId = session): LegacyToolContext {
  return {
    sessionID: sessionId,
    messageID: "",
    directory: "/tmp",
    worktree: "/tmp",
  } as LegacyToolContext
}

function units(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    index: index + 1,
    stage: "entities" as const,
    title: `unit-${index + 1}`,
    tableAssetIds: [`t_${index + 1}`],
    entityCodes: [],
  }))
}

afterEach(() => {
  resetOntoSession(session)
  resetStateForTest(session, ontoGuard)
})

describe("onto-agent unit 顺序与会话态", () => {
  it("unit 必须按顺序合并，重复上报幂等，全部完成后进入下一阶段", () => {
    setPlan(session, "entities", units(2))

    const outOfOrder = markUnitMerged(session, "entities", 2)
    expect(outOfOrder.ok).toBe(false)
    expect(outOfOrder.code).toBe("E_UNIT_ORDER")

    const first = markUnitMerged(session, "entities", 1)
    expect(first).toMatchObject({ ok: true, unitIndex: 2, unitsTotal: 2, stageComplete: false })

    const duplicate = markUnitMerged(session, "entities", 1)
    expect(duplicate).toMatchObject({ ok: true, duplicate: true, unitIndex: 2 })

    const second = markUnitMerged(session, "entities", 2)
    expect(second).toMatchObject({ ok: true, stageComplete: true, nextStage: "attributes" })
  })

  it("onto-stage-context 拒绝跳过当前 unit", async () => {
    setPlan(session, "entities", units(2))
    expect(getPlan(session, "entities")?.units).toHaveLength(2)
    const tool = ontoAgent.tools.find((item) => item.name === "onto-stage-context")
    expect(tool).toBeTruthy()
    const result = (await tool!.execute(
      { context: { tables: [] }, stage: "entities", unitIndex: 2 },
      context(),
    )) as Record<string, unknown>
    expect(result).toMatchObject({ ok: false, code: "E_UNIT_ORDER", expectedUnitIndex: 1 })
  })

  it("finalize 从会话态读取模型，不要求回传完整 ModelSpec", async () => {
    const model: ModelSpec = {
      ...emptyModelSpec(),
      entities: [
        {
          entityCode: "order",
          name: "订单",
          entityKind: "event",
          domainCodes: ["sales"],
          representedBy: ["t_orders"],
          naturalKey: ["order_id"],
          attributes: [],
        },
      ],
    }
    updateOntoSession(session, { model })

    const result = await ontoFinalize.execute(
      { stage: "all", ok: true, issues: [] },
      legacyContext(),
    )
    const parsed = typeof result === "string" ? JSON.parse(result) : result
    expect(parsed.ok).toBe(true)
    expect(parsed.model.entities).toHaveLength(1)
    expect(parsed.modelHash).toMatch(/^sha256:/)
  })
})

describe("onto-agent 加载阶段", () => {
  it("onto-load-existing 缺发布版时降级成功并进入实体规划，不重复空转", async () => {
    const tool = guardTool(ontoGuard, "onto-load-existing", {
      description: "fake load existing",
      args: {},
      execute: async () => ({
        ok: true,
        available: false,
        modelHash: "sha256:empty",
        skipToCheck: false,
        domains: [],
        terms: [],
        warnings: ["当前 run 没有可用发布版，已跳过已发布业务域/术语加载；DDL 与本地建模继续可用"],
      }),
    })
    const result = await tool.execute({ intent: "create" }, legacyContext())
    expect(result).toMatchObject({ ok: true })
    expect(loadStateRecord(session, ontoGuard).state).toBe("entities.plan")
  })

  it("真实工具失败保留在 facts，供最终阻断原因展示", async () => {
    const tool = guardTool(ontoGuard, "onto-search-resources", {
      description: "fake search",
      args: {},
      execute: async () => ({
        ok: false,
        code: "E_PUBLISH_VERSION_MISSING",
        message: "当前 run 尚未钉定可用发布版",
      }),
    })
    const result = await tool.execute({ query: "olist" }, legacyContext())
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_VERSION_MISSING" })
    const record = loadStateRecord(session, ontoGuard)
    expect(record.state).toBe("load-existing")
    expect(record.facts.lastToolFailure).toMatchObject({
      tool: "onto-search-resources",
      code: "E_PUBLISH_VERSION_MISSING",
      message: "当前 run 尚未钉定可用发布版",
    })
  })
})

describe("onto-agent 自检通过后的收口", () => {
  it("进入 submit，只允许 finalize，不再开放 stage-context/merge", async () => {
    saveState(session, ontoGuard, "check")
    updateOntoSession(session, {
      model: { ...emptyModelSpec(), entities: [{
        entityCode: "order", name: "订单", domainCodes: [], representedBy: ["t"], naturalKey: [], attributes: [],
      }] },
    })
    const check = guardTool(ontoGuard, "onto-check-model", {
      description: "fake check",
      args: {},
      execute: async () => ({ ok: true, passed: true, issues: [], modelHash: "sha256:x" }),
    })
    await check.execute({}, legacyContext())
    const record = loadStateRecord(session, ontoGuard)
    expect(record.state).toBe("submit")

    const mergeTool = ontoAgent.tools.find(item => item.name === "onto-merge-model")!
    const noop = await mergeTool.execute({ fragment: {} }, context()) as Record<string, unknown>
    // submit 下工具仍可见，但必须是幂等 noop，不能执行写入或返回错误。
    expect(noop).toMatchObject({ ok: true, noop: true, nextTool: "onto-finalize" })
  })

  it("submit 后只允许补充 openQuestions，并同步 finalize 所需 modelHash", async () => {
    saveState(session, ontoGuard, "submit")
    const base = { ...emptyModelSpec(), entities: [{
      entityCode: "demo", name: "演示", domainCodes: [], representedBy: ["t"], naturalKey: [], attributes: [],
    }] }
    const saved = updateOntoSession(session, { model: base })
    saveState(session, ontoGuard, "submit")
    const before = loadStateRecord(session, ontoGuard)
    // 模拟真实 check 通过后的 facts；replaceStageState 负责整体替换。
    replaceStageState(session, ontoGuard, "submit", { ...before.facts, checkPassed: true, modelHash: saved.modelHash })

    const rawMerge = ontoAgent.tools.find(item => item.name === "onto-merge-model")!
    const guarded = guardTool(ontoGuard, "onto-merge-model", {
      description: "merge",
      args: {},
      execute: async (input: unknown, ctx: LegacyToolContext) => rawMerge.execute(input as never, {
        sessionId: ctx.sessionID,
        runId: ctx.messageID,
        agentId: "onto-agent",
        state: "submit",
        workspace: ctx.directory,
        backend: undefined,
      }),
    } as never)
    const result = await guarded.execute({
      fragment: { openQuestions: [{ question: "坐标不形成层级，不另建地理概念", category: "coverage", status: "deferred" }] },
    }, legacyContext()) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, questionsAdded: 1, nextTool: "onto-finalize" })
    const state = loadOntoSession(session)
    expect(state.model.openQuestions).toHaveLength(1)
    const record = loadStateRecord(session, ontoGuard)
    expect(record.state).toBe("submit")
    expect(record.facts.checkPassed).toBe(true)
    expect(record.facts.modelHash).toBe(state.modelHash)

    const locked = await guarded.execute({ fragment: { entities: [] } }, legacyContext()) as Record<string, unknown>
    expect(locked).toMatchObject({ ok: true, noop: true })
  })

  it("check 态的 onto-check-model 不被收口拦截，旧 merge 调用才 noop", async () => {
    saveState(session, ontoGuard, "check")
    updateOntoSession(session, {
      model: { ...emptyModelSpec(), entities: [{
        entityCode: "order", name: "订单", domainCodes: [], representedBy: ["t"], naturalKey: [], attributes: [],
      }] },
    })
    const check = ontoAgent.tools.find(item => item.name === "onto-check-model")!
    const result = await check.execute({ context: { tables: [] } }, context()) as Record<string, unknown>
    expect(result.code).not.toBe("E_CHECK_REQUIRED")

    const merge = ontoAgent.tools.find(item => item.name === "onto-merge-model")!
    const noop = await merge.execute({ fragment: {} }, context()) as Record<string, unknown>
    expect(noop).toMatchObject({ ok: true, noop: true, nextTool: "onto-check-model" })
  })
})

describe("onto-agent 自检重试上限", () => {
  it("首次/第二次失败回到 issue 所属阶段，第三次失败 blocked", async () => {
    saveState(session, ontoGuard, "check")
    const tool = guardTool(ontoGuard, "onto-check-model", {
      description: "fake check",
      args: {},
      execute: async () => ({
        ok: true,
        passed: false,
        issues: [
          {
            code: "E_ATTRIBUTE_CODE_DUPLICATE",
            severity: "error",
            path: "/entities/0/attributes/1",
            message: "属性编码重复",
          },
        ],
      }),
    })

    await tool.execute({}, legacyContext())
    expect(loadStateRecord(session, ontoGuard).state).toBe("attributes.plan")

    saveState(session, ontoGuard, "check")
    await tool.execute({}, legacyContext())
    expect(loadStateRecord(session, ontoGuard).state).toBe("attributes.plan")

    saveState(session, ontoGuard, "check")
    await tool.execute({}, legacyContext())
    expect(loadStateRecord(session, ontoGuard).state).toBe("blocked")
  })
})
