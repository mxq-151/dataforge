import { describe, expect, it } from "vitest"
import { ontoAgent } from "../onto-agent/onto-agent"
import { taskAgent } from "../task-agent/task-agent"
import { TASK_SUBAGENTS } from "../task-agent/task-subagents"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"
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

  it("task-agent 保留子 agent 目录，DSH 可为每个角色生成独立工具规格", () => {
    const orchestrator = getDshAgentSpec("task-agent")
    expect(orchestrator?.tools.find((tool) => tool.dispatch)).toBeTruthy()
    expect(Object.keys(TASK_SUBAGENTS)).toEqual(
      expect.arrayContaining([
        "diag-spark",
        "diag-flink",
        "diag-kafka",
        "diag-scheduler",
        "diag-upstream",
        "diag-review",
      ]),
    )
    expect(TASK_SUBAGENTS["diag-spark"].prompt).toContain("Spark")
    const spark = getDshAgentSpec("diag-spark")
    expect(spark?.root).toBe(false)
    expect(spark?.finalizeTool).toBe("diag-spark-finalize")
    expect(spark?.tools.map((tool) => tool.name)).toContain("diag-spark-finalize")
  })
})
