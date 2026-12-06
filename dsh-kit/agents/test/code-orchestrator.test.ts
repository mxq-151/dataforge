import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { codeFinalize } from "../code-agent/code-agent"
import { sha256 } from "../../shared/lib/util"
import { CODE_SUBAGENTS } from "../code-agent/code-subagents"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"
import { allowedToolNames } from "../../shared/tools/state-guard"
import { codeGuard } from "../code-agent/state"

describe("code-agent 编排器（子 agent 拆分）", () => {
  it("注册 sql-developer / job-developer 两个子 agent 与派发工具", () => {
    expect(Object.keys(CODE_SUBAGENTS)).toEqual(["sql-developer", "job-developer"])
    const parent = getDshAgentSpec("code-agent")
    expect(parent?.tools.map((tool) => tool.name)).toEqual([
      "code-dispatch",
      "code-load-doc",
      "code-stack",
      "code-context",
      "code-plan",
      "code-write",
      "code-check",
      "code-run-harness",
      "code-plan-report",
      "code-plan-validate",
      "code-finalize",
    ])
    expect(getDshAgentSpec("sql-developer")?.tools.map((tool) => tool.name)).toEqual([
      "code-write",
      "code-check",
      "sql-developer-finalize",
    ])
    expect(getDshAgentSpec("job-developer")?.tools.map((tool) => tool.name)).toEqual([
      "code-write",
      "code-check",
      "code-run-harness",
      "code-plan-report",
      "code-plan-validate",
      "job-developer-finalize",
    ])
    // DSH 注册全集后按阶段过滤；root 的任何阶段都不得执行子 agent 专属写入/harness。
    for (const stage of Object.keys(codeGuard.allowed)) {
      const allowed = allowedToolNames(codeGuard, stage)
      expect(allowed).not.toContain("code-write")
      expect(allowed).not.toContain("code-run-harness")
      expect(allowed).not.toContain("code-plan-report")
    }
  })

  it("code-finalize 从 facts 与磁盘自动填充文件 hash、plan 和检查结论", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-finalize-"))
    const file = "sqls/dwd/dwd_orders.sql"
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
    const content = "SELECT 1"
    fs.writeFileSync(path.join(workspace, file), content)
    const plan = { tables: ["dwd_orders"], metrics: ["M001"], steps: ["实现汇总"] }
    const result = await codeFinalize.execute(
      { docPath: "docs/a.md", docHash: "h1", domain: "sales" },
      {
        sessionID: "s1", messageID: "m1", directory: workspace, worktree: workspace,
        guardFacts: { plan, files: [{ path: file }], lastCheck: { ok: true, issues: [] } },
      } as never,
    )
    const output = JSON.parse(String(result))
    expect(output).toMatchObject({
      ok: true,
      plan,
      check: { ok: true, issues: [] },
      files: [{ path: file, hash: sha256(content), bytes: Buffer.byteLength(content) }],
    })
    fs.rmSync(workspace, { recursive: true, force: true })
  })
})
