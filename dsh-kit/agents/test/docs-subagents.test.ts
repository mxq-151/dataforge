import { describe, expect, it } from "vitest"
import { DOCS_SUBAGENTS } from "../docs-agent/doc-subagents"
import { getDshAgentSpec, getDshDocsAgentSpec } from "../../shared/dsh-agent-spec"

describe("docs-agent 四个子 agent", () => {
  it("注册需求编写/需求审查/数据设计/设计审查，并各自拥有独立工具与 finalize", () => {
    expect(Object.keys(DOCS_SUBAGENTS)).toEqual([
      "req-writer",
      "req-reviewer",
      "data-designer",
      "design-reviewer",
    ])
    const parent = getDshDocsAgentSpec("docs-agent")
    expect(parent?.tools.find((tool) => tool.dispatch)?.name).toBe("docs-dispatch")
    expect(parent?.tools.map((tool) => tool.name)).toEqual([
      "docs-dispatch",
      "docs-validate",
      "docs-submit",
      "docs-finalize",
    ])
    expect(getDshAgentSpec("req-writer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-discover-context",
      "docs-requirement-model",
      "docs-build-outline",
      "docs-ontology-relations",
      "docs-ontology-infer",
      "docs-read",
      "docs-write",
      "req-writer-finalize",
    ])
    expect(getDshAgentSpec("req-reviewer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-ontology-infer",
      "docs-read",
      "docs-validate",
      "docs-requirement-model",
      "req-reviewer-finalize",
    ])
    expect(getDshAgentSpec("data-designer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-discover-context",
      "docs-ontology-infer",
      "docs-design-validate",
      "docs-read",
      "docs-write",
      "ddl-write",
      "data-designer-finalize",
    ])
    expect(getDshAgentSpec("design-reviewer")?.tools.map((tool) => tool.name)).toEqual([
      "docs-ontology-relations",
      "docs-ontology-infer",
      "docs-read",
      "docs-validate",
      "design-reviewer-finalize",
    ])
  })
})

describe("ddl-write（数仓设计 DDL 产出）", () => {
  const ddlSession = `ddl-write-${Date.now()}`
  const header = [
    "-- @datasource: sales.orders",
    "-- @engine: spark",
    "-- @upstream: sqls/ods/ods_orders.sql",
    "-- @params: dt=业务日期",
  ].join("\n")

  function tempCtx() {
    const fs = require("node:fs")
    const os = require("node:os")
    const nodePath = require("node:path")
    return {
      sessionId: ddlSession,
      runId: ddlSession,
      agentId: "docs-agent",
      state: "work",
      workspace: fs.mkdtempSync(nodePath.join(os.tmpdir(), "ddl-write-")),
      backend: undefined,
    }
  }

  it("合法路径 + 代码头齐全 → 写入并返回 ddls 清单", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/hive/ddl_orders.sql", content: `${header}\nCREATE TABLE dwd_orders (id BIGINT);` }] },
      tempCtx() as never,
    )
    expect((result as { ddls: Array<{ engine: string; path: string }> }).ddls).toEqual([
      { engine: "hive", path: "ddls/hive/ddl_orders.sql", hash: expect.any(String), bytes: expect.any(Number) },
    ])
  })

  it("路径缺引擎段 → E_CODE_PATH", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/ddl_orders.sql", content: `${header}\nCREATE TABLE t (id BIGINT);` }] },
      tempCtx() as never,
    )
    expect(String(result)).toContain("E_CODE_PATH")
  })

  it("代码头缺失 → E_CODE_HEADER（error，子 agent 修复后重写）", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/doris/ddl_orders.sql", content: "CREATE TABLE t (id BIGINT);" }] },
      tempCtx() as never,
    )
    expect(String(result)).toContain("E_CODE_HEADER")
    expect(String(result)).toContain("E_CODE_HEADER_MISSING")
  })

  it("引擎段大写 → E_CODE_PATH（小写标识约定）", async () => {
    const { ddlWriteTool } = await import("../docs-agent/tools/ddl-write")
    const result = await ddlWriteTool.execute(
      { files: [{ path: "ddls/Hive/x.sql", content: `${header}\nCREATE TABLE t (id BIGINT);` }] },
      tempCtx() as never,
    )
    expect(String(result)).toContain("E_CODE_PATH")
  })
})
