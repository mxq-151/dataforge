import { afterEach, describe, expect, it } from "vitest"
import { z } from "zod"
import {
  guardTool,
  loadStateRecord,
  replaceStageState,
  resetStateForTest,
  type GuardConfig,
} from "../../shared/tools/state-guard"
import { successObjectSchema, toolOutputSchema } from "../../shared/lib/tool-output-contract"
import { outputOf } from "../../shared/dsh-runtime/tool-output"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"
import { docsGuard } from "../docs-agent/state"
import { buildStateText } from "../../shared/dsh-runtime/turn"

const outputSchema = successObjectSchema({ docHash: z.string().min(1), passed: z.boolean() })
const guard: GuardConfig = {
  agentId: "output-contract-test",
  initial: "work",
  finalStage: "done",
  finalizeTool: "test-finalize",
  allowed: { work: ["test-tool"] },
  advance: { "test-tool": "done" },
}
const session = `output-${Date.now()}`

afterEach(() => resetStateForTest(session, guard))

describe("stateful tool output contracts", () => {
  it("异常成功结果在 observe/advance 前被拦截，阶段不变", async () => {
    let observed = false
    const observedGuard: GuardConfig = {
      ...guard,
      observe: { "test-tool": () => { observed = true; return { shouldNotExist: true } } },
    }
    const tool = guardTool(observedGuard, "test-tool", {
      description: "test",
      args: {},
      outputSchema,
      execute: async () => JSON.stringify({ ok: true, passed: true }),
    })
    const result = JSON.parse(String(await tool.execute({}, {
      sessionID: session, messageID: "m", directory: "/tmp", worktree: "/tmp",
    })))
    expect(result).toMatchObject({ ok: false, code: "E_TOOL_OUTPUT_INVALID" })
    expect(observed).toBe(false)
    expect(loadStateRecord(session, observedGuard).state).toBe("work")
  })

  it("业务检查失败即使缺少成功字段也不被输出契约拦截，允许进入修复回退", async () => {
    replaceStageState(session, guard, "work", {})
    const tool = guardTool(guard, "test-tool", {
      description: "test",
      args: {},
      outputSchema,
      execute: async () => JSON.stringify({ ok: false, code: "E_CHECK_FAILED", issues: [] }),
    })
    const result = String(await tool.execute({}, {
      sessionID: session, messageID: "m", directory: "/tmp", worktree: "/tmp",
    }))
    expect(result).toContain("E_CHECK_FAILED")
    expect(result).not.toContain("E_TOOL_OUTPUT_INVALID")
  })

  it("DSH 展示 schema 允许失败信封，严格必填项只用于 guard", () => {
    const output = outputOf({ raw: { outputSchema } })
    expect(output.schema.type).toBe("object")
    expect(output.schema.required ?? []).toEqual([])
    const displaySchema = toolOutputSchema(outputSchema)
    expect(displaySchema.safeParse({ ok: false, code: "E_CHECK_FAILED" }).success).toBe(true)
    expect(outputSchema.safeParse({ ok: true }).success).toBe(false)
  })

  it("关键工具的输出契约可转换为 DSH object-root JSON Schema", () => {
    for (const [agentId, toolName] of [
      ["docs-agent", "docs-validate"],
      ["req-writer", "docs-write"],
      ["data-designer", "docs-design-validate"],
      ["code-agent", "code-plan"],
      ["sql-developer", "code-check"],
      ["job-developer", "code-plan-validate"],
      ["task-agent", "tele-capabilities"],
      ["onto-agent", "onto-check-model"],
    ] as const) {
      const spec = getDshAgentSpec(agentId)
      const tool = spec?.tools.find(item => item.name === toolName)
      expect(tool, `${agentId}:${toolName}`).toBeTruthy()
      const output = outputOf(tool)
      expect(output.schema.type, `${agentId}:${toolName}`).toBe("object")
      expect(output.schema.properties, `${agentId}:${toolName}`).toBeTruthy()
      expect(output.schema.oneOf, `${agentId}:${toolName}`).toBeUndefined()
    }
  })
})

describe("DSH main context projection", () => {
  it("docs finalize 注入 context bundle，且通用 facts 不重复携带大数组", () => {
    const session = `context-${Date.now()}`
    replaceStageState(session, docsGuard, "finalize", {
      artifactPath: "docs/sales/sales_开发需求.md",
      docHash: "h1",
      designModelHash: "sha256:m1",
      metrics: Array.from({ length: 300 }, (_, index) => ({ code: `M${index}` })),
      cleaningRules: [{ code: "C1" }],
      qaRules: [{ type: "not_null" }],
      lastReviewIssues: [{ code: "E1", message: "old issue" }],
    })
    try {
      const text = buildStateText(
        {
          dataforgeSessionId: session, agentId: "docs-agent", role: "root",
          workspace: "/tmp", stepCount: 3,
        },
        getDshAgentSpec("docs-agent"),
        { runInputFor: () => ({ requestText: "生成需求" }) },
      )
      expect(text).toContain("## 阶段上下文")
      expect(text).toContain("docs.finalize-contract-data")
      expect(text).toContain('"docHash":"h1"')
      expect(text).not.toContain("docs.last-review")
      expect(text.length).toBeLessThan(30_000)
    } finally {
      resetStateForTest(session, docsGuard)
    }
  })
})
