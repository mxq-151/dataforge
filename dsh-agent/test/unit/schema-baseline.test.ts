import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost } from "../support/host"
import { sessionContextFileName } from "@dataforge/contracts/agent/dsh-session-context"
import { apply as data } from "../../src/plugins/df-data-mode"
import { assertSingleReadOnlySelect, isSchemaOnlyExperiment } from "../../src/plugins/df-data-mode/schema-baseline-tools"

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
const previous = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
const id = "schema-baseline-policy"
let caller: { id: string; name: string; session: { id: string; header: { id: string; cwd: string } } }

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-schema-baseline-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  caller = { id, name: "data-agent", session: { id, header: { id, cwd: root } } }
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  fs.writeFileSync(path.join(contextDir, sessionContextFileName(id)), JSON.stringify({
    schemaVersion: 3,
    acpSessionId: id,
    dataforgeSessionId: `df-${id}`,
    turnId: "turn-1",
    mode: "data",
    taskProfile: "analysis",
    workspace: root,
    bridgeUrl: "http://127.0.0.1:1",
    datasource: { id: 2, name: "kyuubi_datasource", engineType: "kyuubi" },
    publishVersion: 1,
    experimentArm: "schema_only",
  }), { mode: 0o600 })
  host = createHost()
  data(host, { workspaceRoot: root, apiHost: "http://127.0.0.1:1" })
})

afterAll(() => {
  if (previous === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = previous
  fs.rmSync(root, { recursive: true, force: true })
})

describe("schema-only 实验隔离", () => {
  it("只开放物理目录与执行入口，语义规约问数工具对模型不可见", () => {
    expect(isSchemaOnlyExperiment(caller as never)).toBe(true)
    expect(host.registrationOptions.get("data_schema_catalog")?.when?.({ agent: caller, signal: new AbortController().signal })).toBe(true)
    expect(host.registrationOptions.get("data_run_sql")?.when?.({ agent: caller, signal: new AbortController().signal })).toBe(true)
    for (const name of ["data_resolve_metrics", "data_get_table_context", "data_validate_sql"]) {
      expect(host.registrationOptions.get(name)?.when?.({ agent: caller, signal: new AbortController().signal }), name).toBe(false)
    }
  })

  it("直接 dispatch 语义规约问数工具也在执行层被拒绝", async () => {
    for (const [name, args] of [
      ["data_resolve_metrics", { question: "orders" }],
      ["data_get_table_context", { table_asset_ids: ["table:hive/a/b"] }],
      ["data_validate_sql", { sql: "SELECT 1" }],
    ] as const) {
      const result = await host.call(name, args, caller) as { ok: boolean; error?: { code: string; message?: string } }
      expect(result.ok, name).toBe(false)
      expect(result.error?.code, name).toBe("E_TOOL_FORBIDDEN")
    }
  })

  it("执行器拒绝写操作和多语句", () => {
    expect(() => assertSingleReadOnlySelect("WITH x AS (SELECT 1) SELECT * FROM x")).not.toThrow()
    expect(() => assertSingleReadOnlySelect("SELECT 1; SELECT 2")).toThrow(/MULTI_STATEMENT/)
    expect(() => assertSingleReadOnlySelect("DELETE FROM olist_ods.olist_orders")).toThrow(/READ_ONLY/)
    expect(() => assertSingleReadOnlySelect("SELECT * FROM x; DROP TABLE y")).toThrow()
  })
})
