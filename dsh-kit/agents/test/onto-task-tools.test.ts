import { describe, expect, it, afterEach } from "vitest"
import { ontoAgent } from "../onto-agent/onto-agent"
import { taskAgent } from "../task-agent/task-agent"
import { TASK_SUBAGENTS } from "../task-agent/task-subagents"
import { getCodedAgent } from "../../shared/registry"
import { resetStateForTest } from "../../shared/tools/state-guard"
import { runCodedAgent } from "../../shared/runner"
import type { DdlContext } from "../onto-agent/lib/model-spec"

const context: DdlContext = {
  databaseName: "shop",
  tables: [
    {
      tableAssetId: "t_orders",
      tableName: "orders",
      tableComment: "订单",
      tableKind: "fact",
      businessDomains: ["sales"],
      columns: [
        { name: "order_id", primaryKey: true, nullable: false, fieldAssetId: "f_order_id" },
        { name: "amount", nullable: true, fieldAssetId: "f_amount" },
      ],
      constraints: [],
    },
  ],
}

const subSession = `diag-spark-test-${Date.now()}`

afterEach(() => {
  resetStateForTest(subSession, TASK_SUBAGENTS["diag-spark"].guard)
})

describe("onto/task 迁移到代码工具契约", () => {
  it("onto-agent 工具直接走确定性 lib，不再依赖旧 opencode tool", async () => {
    const plan = ontoAgent.tools.find((tool) => tool.name === "onto-stage-plan")
    expect(plan).toBeTruthy()
    const result = (await plan!.execute(
      { context, stage: "entities", currentModel: { domains: [], entities: [], relations: [], terms: [], openQuestions: [] } },
      {
        sessionId: "s",
        runId: "r",
        agentId: "onto-agent",
        state: "entities.plan",
        workspace: "/tmp",
        backend: undefined,
      },
    )) as { units?: unknown[]; counts?: { tables?: number } }
    expect(result.units).toHaveLength(1)
    expect(result.counts?.tables).toBe(1)
  })

  it("task-agent 的 18 个诊断能力已包成 ToolDefinition", () => {
    const names = taskAgent.tools.map((tool) => tool.name)
    expect(names).toEqual(
      expect.arrayContaining([
        "tele-resolve",
        "tele-capabilities",
        "tele-logs",
        "tele-metrics",
        "tele-exceptions",
        "tele-instances",
        "tele-lineage",
        "tele-upstream",
        "tele-task-definition",
        "tele-kafka-offsets",
        "tele-config",
        "tele-compare",
        "local-diag-upstream-context",
        "local-common-check-evidence",
        "local-common-record-evidence",
        "local-common-budget",
        "local-diag-save-report",
        "local-diag-unsupported-report",
      ]),
    )
    const resolve = taskAgent.tools.find((tool) => tool.name === "tele-resolve")
    expect(resolve?.inputSchema).toBeTruthy()
    expect(resolve?.outputSchema).toBeTruthy()
  })

  it("task-agent 保留子 agent 目录，子 agent 可独立运行并 finalize", async () => {
    const orchestrator = getCodedAgent("task-agent")
    expect(orchestrator?.subAgents).toEqual(
      expect.arrayContaining([
        "diag-spark",
        "diag-flink",
        "diag-kafka",
        "diag-scheduler",
        "diag-upstream",
        "diag-review",
      ]),
    )
    expect(getCodedAgent("diag-spark")?.prompt).toContain("Spark")
    const result = await runCodedAgent({
      agentId: "diag-spark",
      sessionId: subSession,
      workspace: "/tmp",
      input: { instruction: "订单任务失败" },
      llm: async () =>
        JSON.stringify({
          action: "tool",
          tool: "diag-spark-finalize",
          input: {
            category: "RESOURCE",
            rootCause: "executor 内存不足",
            confidence: 0.8,
            level: "L2",
          },
        }),
    })
    expect(result.status).toBe("completed")
    expect(result.output).toMatchObject({ category: "RESOURCE", level: "L2" })
  })
})
