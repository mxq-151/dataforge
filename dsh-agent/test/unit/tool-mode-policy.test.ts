import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost } from "../support/host"
import { sessionContextFileName } from "@dataforge/contracts/agent/dsh-session-context"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { disposeAllSessionRuntimes } from "../../src/runtime/session-runtime"
import { apply as vds } from "../../src/plugins/df-vds"
import { apply as gateway } from "../../src/plugins/df-semspec-gateway"
import { apply as compiler } from "../../src/plugins/df-protocol-compiler"
import { apply as docs } from "../../src/plugins/df-docs-mode"
import { apply as code } from "../../src/plugins/df-code-mode"
import { apply as data } from "../../src/plugins/df-data-mode"
import { apply as orchestrator } from "../../src/plugins/df-orchestrator"
import { apply as watcher } from "../../src/plugins/df-diff-watcher"
import { apply as analyzer } from "../../src/plugins/df-analyzer"

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
const previousContextDir = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
const previousBridgeUrl = process.env.DATAFORGE_DSH_BRIDGE_URL

function agent(mode: "docs" | "code" | "data") {
  const id = `policy-${mode}`
  return { id, name: `${mode}-agent`, session: { id, header: { id, cwd: root } } }
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-tool-policy-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  delete process.env.DATAFORGE_DSH_BRIDGE_URL
  for (const mode of ["docs", "code", "data"] as const) {
    const id = `policy-${mode}`
    fs.writeFileSync(path.join(contextDir, sessionContextFileName(id)), JSON.stringify({
      schemaVersion: 3,
      acpSessionId: id,
      dataforgeSessionId: `df-${id}`,
      turnId: "turn-1",
      mode,
      workspace: root,
      taskProfile: mode === "docs" ? "req-doc" : mode === "code" ? "dw-dev" : "analysis",
      bridgeUrl: "http://127.0.0.1:1",
    }), { mode: 0o600 })
  }
  host = createHost()
  const config = { workspaceRoot: root, apiHost: "http://127.0.0.1:1" }
  for (const apply of [vds, gateway, compiler, docs, code, data, orchestrator, watcher, analyzer]) {
    apply(host, config)
  }
})

afterAll(() => {
  for (const mode of ["docs", "code", "data"] as const) {
    releaseSession({ acpSessionId: `policy-${mode}`, dataforgeSessionId: `df-policy-${mode}` })
  }
  disposeAllSessionRuntimes()
  if (previousContextDir === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = previousContextDir
  if (previousBridgeUrl !== undefined) process.env.DATAFORGE_DSH_BRIDGE_URL = previousBridgeUrl
  fs.rmSync(root, { recursive: true, force: true })
})

describe("全工具模式授权矩阵", () => {
  it("每个注册工具都有由统一策略生成的 when", () => {
    expect(host.toolsByName.size).toBeGreaterThan(50)
    for (const name of host.toolsByName.keys()) {
      expect(host.registrationOptions.has(name), name).toBe(true)
      expect(typeof host.registrationOptions.get(name)?.when, name).toBe("function")
    }
  })

  it("跨模式直接 dispatch 在执行层被拒绝", async () => {
    const cases: Array<[string, Record<string, unknown>, ReturnType<typeof agent>]> = [
      ["semspec_publishedList", {}, agent("data")],
      ["compile_renderDdl", { tableId: "t", engine: "hive" }, agent("data")],
      ["compile_renderDdl", { tableId: "t", engine: "hive" }, agent("code")],
      ["compile_listBusinessDomains", {}, agent("code")],
      ["watcher_status", {}, agent("data")],
      ["orchestrator_enqueueCodeTasks", { publishVersion: 1 }, agent("docs")],
      ["data_resolve_metrics", { question: "orders" }, agent("docs")],
      ["data_get_table_context", { table_asset_ids: ["table:hive/a/b"] }, agent("docs")],
      ["data_get_table_context", { tables: ["a.b"] }, agent("code")],
      ["docs_scaffold", { kind: "design", domain: "x" }, agent("code")],
      ["docs_readSourceDdl", { file: "ddl/hive/olist_ods.sql" }, agent("code")],
      ["docs_writeTargetDdl", { file: "ddl/hive/olist_dwd/dwd_order_d.sql", content: "x" }, agent("code")],
      ["code_taskPackage", { task: "x" }, agent("data")],
      ["code_readDesignDoc", { designDoc: "docs/X/X_数仓设计.md" }, agent("docs")],
      ["code_readDesignDoc", { designDoc: "docs/X/X_数仓设计.md" }, agent("data")],
      ["analyzer_metrics", {}, agent("docs")],
    ]
    for (const [name, args, caller] of cases) {
      const result = await host.call(name, args, caller) as { ok: boolean; error?: { code?: string } }
      expect(result.ok, name).toBe(false)
      expect(result.error?.code, name).toBe("E_TOOL_FORBIDDEN")
    }
  })
})
