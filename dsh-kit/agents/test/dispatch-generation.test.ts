import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { createDispatchService } from "../docs-agent/lib/dispatch"
import { codeGuard } from "../code-agent/state"
import { replaceStageState } from "../../shared/tools/state-guard"
import {
  resetDshRunStoreForTest,
  saveDshBinding,
} from "../../shared/lib/dsh-run-store"
import { resetAgentkitStoreForTest } from "../../shared/lib/agentkit-store"
import { resetSubagentContextForTest } from "../../shared/lib/subagent-context"

const sessionId = `dispatch-generation-${Date.now()}`
const now = new Date().toISOString()
const docPath = "docs/sales/requirements.md"
const codePath = "sqls/dwd/dwd_orders.sql"
const document = [
  "## 5. 指标定义",
  "| 指标编码 | 指标名称 | 计算口径 | 过滤条件 | 数据来源 |",
  "| --- | --- | --- | --- | --- |",
  "| M_GMV | 销售额 | SUM(payment_value) | status='paid' | table:orders |",
  "## 6. 数据清洗规则",
  "| 规则编码 | 阶段 | 动作 | 目标 | 规则表达式 |",
  "| --- | --- | --- | --- | --- |",
  "| C_PAID | dwd | filter | orders.status | status='paid' |",
  "## 7. 数据质检规则",
  "| 规则编码 | 规则类型 | 目标 | 严重级别 | 规则表达式 |",
  "| --- | --- | --- | --- | --- |",
  "| Q_ID | not_null | dwd_orders.order_id | error | order_id IS NOT NULL |",
  "## 8. 数据模型与数仓分层设计",
  "| 目标表 | 分层 | 字段映射 | 粒度 | 分区 |",
  "| --- | --- | --- | --- | --- |",
  "| dwd_orders | dwd | orders.id→dwd_orders.id | order_id | dt |",
].join("\n")

let workspace: string
let prompts: Array<Record<string, unknown>>
let turnId: string
let planHash: string

function parentBinding() {
  return {
    dataforgeSessionId: sessionId,
    acpSessionId: "acp-generation",
    dshAgentSessionId: `root-${sessionId}`,
    role: "root" as const,
    agentId: "code-agent",
    workspace,
    turnId,
    publishVersion: 71,
    stepCount: 0,
    steerCount: 0,
    createdAt: now,
    updatedAt: now,
  }
}

function facts() {
  const docHash = createHash("sha256").update(document).digest("hex")
  return {
    docPath,
    docHash,
    objectiveKey: "objective-1",
    scopeHash: planHash,
    planHash,
    plan: {
      tables: ["dwd_orders"],
      metrics: ["M_GMV"],
      requirementIds: ["M_GMV", "C_PAID", "Q_ID", "design:dwd_orders"],
      files: [codePath],
      steps: ["实现 M_GMV"],
    },
    reviewPlan: {
      reviewGeneration: 0,
      scopeHash: planHash,
      requiredChecks: ["code-check"],
      requiredFiles: [codePath],
      planReportRequired: false,
      noWorkBasis: null,
    },
  }
}

function resetCoding() {
  replaceStageState(sessionId, codeGuard, "coding", facts())
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-generation-"))
  process.env.DATAFORGE_HOME = workspace
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "bridge-token"
  fs.mkdirSync(path.dirname(path.join(workspace, docPath)), { recursive: true })
  fs.writeFileSync(path.join(workspace, docPath), document)
  turnId = "turn-1"
  planHash = "plan-a"
  resetAgentkitStoreForTest()
  resetDshRunStoreForTest()
  resetSubagentContextForTest(sessionId)
  saveDshBinding(parentBinding())
  resetCoding()
  prompts = []
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).includes("/v1/events")) return new Response(null, { status: 204 })
    throw new Error(`unexpected fetch ${String(url)}`)
  }))
})

afterEach(() => {
  resetSubagentContextForTest(sessionId)
  resetDshRunStoreForTest()
  resetAgentkitStoreForTest()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe("dispatchGeneration 与首次需求切片", () => {
  it("同代际第二次仅 refs；新计划或新 turn 的首次恢复完整切片和原始 requestText", async () => {
    const ctx = {
      subagents: {
        startActivation: vi.fn(async (input: { prompt: Array<{ text: string }> }) => {
          prompts.push(JSON.parse(input.prompt[0]?.text ?? "{}") as Record<string, unknown>)
          return {
            result: {
              stopReason: "completed",
              structured: {
                files: [{ path: codePath, hash: "h1", bytes: 1 }],
                check: { ok: true, issues: [] },
                summary: "done",
              },
            },
          }
        }),
      },
    }
    const service = createDispatchService(ctx, {
      envelopeOf: () => ({
        bridgeUrl: "http://bridge.test",
        requestText: "实现销售需求",
        runInput: { requestText: "实现销售需求", domain: "sales" },
        identity: {},
      }),
      runInputFor: () => ({ requestText: "实现销售需求", domain: "sales" }),
      markActivity: vi.fn(),
    })
    let call = 0
    const dispatch = async () => {
      call += 1
      const result = await service.dispatch(
        { agentId: "sql-developer", instruction: `实现第 ${call} 次` },
        { callId: `call-generation-${call}`, agent: {} },
        parentBinding(),
      ) as Record<string, unknown>
      if (result.ok !== true) throw new Error(JSON.stringify(result))
      // code-dispatch 成功后 coding -> app-design；下一次场景重新置于 coding。
      resetCoding()
    }

    await dispatch()
    expect(prompts.at(-1)?.requirementSlice).toBeDefined()
    expect(prompts.at(-1)?.requestText).toBe("实现销售需求")
    expect(prompts.at(-1)?.plan).toBeDefined()

    await dispatch()
    expect(prompts.at(-1)?.requirementSlice).toBeUndefined()
    expect(prompts.at(-1)?.metrics).toBeUndefined()
    expect(prompts.at(-1)?.plan).toBeUndefined()
    expect(prompts.at(-1)?.requirementRefs).toContain("M_GMV")

    planHash = "plan-b"
    // 模拟重新执行 code-plan：新计划契约写入父 facts。
    resetCoding()
    await dispatch()
    expect(prompts.at(-1)?.requirementSlice).toBeDefined()
    expect(prompts.at(-1)?.plan).toBeDefined()

    turnId = "turn-2"
    saveDshBinding(parentBinding())
    await dispatch()
    expect(prompts.at(-1)?.requirementSlice).toBeDefined()
    expect(prompts.at(-1)?.requestText).toBe("实现销售需求")
  })
})
