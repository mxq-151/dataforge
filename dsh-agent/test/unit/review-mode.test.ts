import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost } from "../support/host"
import { resolveDshAgentMode, sessionContextFileName } from "@dataforge/contracts/agent/dsh-session-context"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { disposeAllSessionRuntimes } from "../../src/runtime/session-runtime"
import { apply as vds } from "../../src/plugins/df-vds"
import { apply as gateway } from "../../src/plugins/df-semspec-gateway"
import { apply as compiler } from "../../src/plugins/df-protocol-compiler"
import { apply as docs } from "../../src/plugins/df-docs-mode"
import { apply as code } from "../../src/plugins/df-code-mode"
import { apply as data } from "../../src/plugins/df-data-mode"
import { apply as review } from "../../src/plugins/df-review-mode"

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
const previousContextDir = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
const previousBridgeUrl = process.env.DATAFORGE_DSH_BRIDGE_URL

type TestMode = "docs" | "code" | "data" | "review"

function agent(mode: TestMode) {
  const id = `policy-${mode}`
  const name = mode === "review" ? "review-agent" : `${mode}-agent`
  return { id, name, session: { id, header: { id, cwd: root } } }
}

const MODE_PROFILE: Record<TestMode, string> = {
  docs: "req-doc",
  code: "dw-dev",
  data: "analysis",
  review: "change-review"
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-review-mode-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  delete process.env.DATAFORGE_DSH_BRIDGE_URL
  for (const mode of Object.keys(MODE_PROFILE) as TestMode[]) {
    const id = `policy-${mode}`
    fs.writeFileSync(path.join(contextDir, sessionContextFileName(id)), JSON.stringify({
      schemaVersion: 3,
      acpSessionId: id,
      dataforgeSessionId: `df-${id}`,
      turnId: "turn-1",
      mode,
      workspace: root,
      taskProfile: MODE_PROFILE[mode],
      bridgeUrl: "http://127.0.0.1:1"
    }), { mode: 0o600 })
  }
  host = createHost()
  const config = { workspaceRoot: root, apiHost: "http://127.0.0.1:1" }
  for (const apply of [vds, gateway, compiler, docs, code, data, review]) {
    apply(host, config)
  }
})

afterAll(() => {
  for (const mode of Object.keys(MODE_PROFILE) as TestMode[]) {
    releaseSession({ acpSessionId: `policy-${mode}`, dataforgeSessionId: `df-policy-${mode}` })
  }
  disposeAllSessionRuntimes()
  if (previousContextDir === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = previousContextDir
  if (previousBridgeUrl !== undefined) process.env.DATAFORGE_DSH_BRIDGE_URL = previousBridgeUrl
  fs.rmSync(root, { recursive: true, force: true })
})

describe("review 只读审查模式", () => {
  it("resolveDshAgentMode 将 change-review/review-agent 映射为 review，既有模式映射不变", () => {
    expect(resolveDshAgentMode({ taskProfile: "change-review" })).toBe("review")
    expect(resolveDshAgentMode({ agent: "review-agent" })).toBe("review")
    expect(resolveDshAgentMode({ taskProfile: "req-doc" })).toBe("docs")
    expect(resolveDshAgentMode({ taskProfile: "dw-dev" })).toBe("code")
    expect(resolveDshAgentMode({ taskProfile: "analysis", agent: "data-agent" })).toBe("data")
    expect(resolveDshAgentMode({})).toBe("docs")
  })

  it("review 会话只开放只读工具与审查提示词，不暴露写工具/业务工具", () => {
    const reviewAgent = agent("review")
    const ctx = { agent: reviewAgent, signal: new AbortController().signal }
    for (const name of ["workspace_list", "workspace_read", "workspace_search", "docs_readSourceDdl"]) {
      expect(host.registrationOptions.get(name)?.when?.(ctx), name).toBe(true)
    }
    for (const name of [
      "vds_patchCode",
      "vds_patchLines",
      "docs_designDoc",
      "docs_writeTargetDdl",
      "code_taskPackage",
      "semspec_publishedList",
      "compile_renderDdl",
      "data_resolve_metrics"
    ]) {
      expect(host.registrationOptions.get(name)?.when?.(ctx), name).toBe(false)
    }
    // docs/code 的既有可见性不变
    const docsAgent = agent("docs")
    const codeAgent = agent("code")
    expect(host.registrationOptions.get("workspace_read")?.when?.({ agent: docsAgent, signal: new AbortController().signal })).toBe(true)
    expect(host.registrationOptions.get("workspace_read")?.when?.({ agent: codeAgent, signal: new AbortController().signal })).toBe(true)
    expect(host.registrationOptions.get("docs_readSourceDdl")?.when?.({ agent: codeAgent, signal: new AbortController().signal })).toBe(false)

    const prompt = host.promptSections.find(section => section.name === "df-review-mode")
    expect(prompt?.text ?? "").toContain("只读")
    expect(prompt?.text ?? "").toContain("JSON")
  })

  it("执行层：review 可调用只读工具，写工具/业务工具返回 E_TOOL_FORBIDDEN", async () => {
    const reviewAgent = agent("review")
    const list = await host.call("workspace_list", { path: "." }, reviewAgent) as { ok: boolean }
    expect(list.ok).toBe(true)
    const cases: Array<[string, Record<string, unknown>]> = [
      ["vds_patchCode", { file: "sql/a.sql", patches: [] }],
      ["docs_designDoc", { operation: "validate" }],
      ["docs_writeTargetDdl", { file: "ddl/hive/x_sql/x.sql", content: "x" }],
      ["code_taskPackage", { task: "x" }],
      ["semspec_publishedList", {}]
    ]
    for (const [name, args] of cases) {
      const result = await host.call(name, args, reviewAgent) as { ok: boolean; error?: { code?: string } }
      expect(result.ok, name).toBe(false)
      expect(result.error?.code, name).toBe("E_TOOL_FORBIDDEN")
    }
  })
})
