import { afterEach, describe, expect, it, vi } from "vitest"
import { inferTool, searchResourcesTool } from "../onto-agent/tools"
import { ontoAgent } from "../onto-agent/onto-agent"
import { taskAgent } from "../task-agent/task-agent"
import { TASK_SUBAGENTS } from "../task-agent/task-subagents"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"
import type { DdlContext } from "../onto-agent/lib/model-spec"
import { resolveDdlContext, resetDdlContextCache } from "../onto-agent/lib/context-source"
import { httpRequestScope } from "../../shared/lib/http"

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

afterEach(() => {
  resetDdlContextCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("onto/task 迁移到代码工具契约", () => {
  it("onto 直接透传出口递归脱敏，不泄漏版本字段、错误文本和连接串", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: 200,
      data: {
        publishVersion: 99,
        query: "q",
        hits: [],
        nested: { token: "secret-value", jdbcUrl: "jdbc:hive2://u:p@h/db" },
      },
    }), { status: 200, headers: { "content-type": "application/json" } }))
    vi.stubGlobal("fetch", fetchMock)
    const result = await searchResourcesTool.execute(
      { query: "sales" },
      { sessionId: "onto-safe", runId: "r", agentId: "onto-agent", state: "load-existing", workspace: "/tmp", backend: undefined, publishVersion: 99 },
    ) as Record<string, unknown>
    const text = JSON.stringify(result)
    expect(text).not.toContain("publishVersion")
    expect(text).not.toContain("99")
    expect(text).not.toContain("secret-value")
    expect(text).not.toContain("u:p")
  })

  it("onto 缺少钉定时直接返回统一缺失错误，不调用 current", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const result = await inferTool.execute(
      { intent: "relation-path", seeds: ["table:orders"] },
      { sessionId: "onto-missing", runId: "r", agentId: "onto-agent", state: "load-existing", workspace: "/tmp", backend: undefined },
    ) as Record<string, unknown>
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_VERSION_MISSING" })
    expect(result.message).toBe("当前 run 尚未钉定可用发布版；请先发布本体，或新建任务并重新固定发布版。")
    expect(fetchMock).not.toHaveBeenCalled()
  })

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

  it("DDL 指纹从 table-contexts 读取，不再调用已下线的 ddl-contexts", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: 200,
      data: context,
    }), { status: 200, headers: { "content-type": "application/json" } }))
    vi.stubGlobal("fetch", fetchMock)
    await httpRequestScope({ apiHost: "http://localhost:8082", projectRoot: "/tmp" }, async () => {
      const loaded = await resolveDdlContext({ ddlDigest: "sha256:abc" })
      expect(loaded.tables).toHaveLength(1)
    })
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "http://localhost:8082/api/ontology/v2/modeling/table-contexts/sha256%3Aabc",
    )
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
