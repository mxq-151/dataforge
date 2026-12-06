import { afterEach, describe, expect, it } from "vitest"
import { ontoAgent, ontoFinalize } from "../onto-agent/onto-agent"
import { ontoGuard } from "../onto-agent/state"
import {
  getPlan,
  markUnitMerged,
  resetOntoSession,
  setPlan,
  updateOntoSession,
} from "../onto-agent/lib/model-store"
import { emptyModelSpec, type ModelSpec } from "../onto-agent/lib/model-spec"
import { guardTool, loadStateRecord, resetStateForTest, saveState } from "../../shared/tools/state-guard"
import type { ToolContext as LegacyToolContext } from "../../shared/lib/opencode"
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
