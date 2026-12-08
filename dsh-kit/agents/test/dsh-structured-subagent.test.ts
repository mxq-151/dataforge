import { describe, expect, it } from "vitest"
import { detectDshCapabilities, supportsStructuredSubagentOutput } from "../../shared/dsh-capabilities"
import { getDshAgentSpec, getDshDocsAgentSpec } from "../../shared/dsh-agent-spec"
import {
  finalizeOutputSchemaOf,
  parseStructuredFinalize,
} from "../../shared/dsh-runtime/structured-result"
import { canonicalToolValue } from "../../shared/dsh-runtime/tool-output"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readTaskEnvelope } from "../../shared/dsh-runtime/binding"
import { ensureRootContext } from "../../shared/dsh-runtime/runtime-context"
import { TASK_SUBAGENTS } from "../task-agent/task-subagents"
import { CODE_SUBAGENTS } from "../code-agent/code-subagents"

describe("DSH 能力探测", () => {
  it("仅在 provider 声明 outputSchema 时启用结构化子 agent 输出", () => {
    const base = { subagents: { getProvider: () => ({ capabilities: {} }) } }
    expect(supportsStructuredSubagentOutput(base)).toBe(false)
    const enabled = { subagents: { getProvider: () => ({ capabilities: { outputSchema: true } }) } }
    expect(supportsStructuredSubagentOutput(enabled)).toBe(true)
    expect(detectDshCapabilities(enabled).nativeStateGraph).toBe(false)
  })

  it("sessionQuery 按 readSession 是否存在判定", () => {
    expect(detectDshCapabilities({}).sessionQuery).toBe(false)
    expect(detectDshCapabilities({ sessionQuery: { readSession: () => undefined } }).sessionQuery).toBe(true)
  })
})

describe("子 agent structured finalize", () => {
  it("四个 docs 子 agent 的 finalize schema 都能转成 object-root JSON Schema", () => {
    for (const id of ["req-writer", "req-reviewer", "data-designer", "design-reviewer"]) {
      const spec = getDshDocsAgentSpec(id)
      expect(spec).not.toBeNull()
      const schema = finalizeOutputSchemaOf(spec!)
      expect(schema?.type).toBe("object")
      expect(schema?.properties).toBeTruthy()
    }
  })

  it("合法 structured 结果按业务 Zod schema 解析", () => {
    const spec = getDshDocsAgentSpec("req-writer")!
    const parsed = parseStructuredFinalize(
      { artifactPath: "docs/a.md", docHash: "sha256:abc", domain: "sales", summary: "初稿" },
      spec,
    )
    expect(parsed?.ok).toBe(true)
    if (parsed?.ok) expect(parsed.result.artifactPath).toBe("docs/a.md")
  })

  it("非法 structured 结果返回 E_CHILD_FINALIZE_ARGS，且不回退", () => {
    const spec = getDshDocsAgentSpec("req-writer")!
    const parsed = parseStructuredFinalize({ artifactPath: 1 }, spec)
    expect(parsed?.ok).toBe(false)
    if (parsed && !parsed.ok) expect(parsed.code).toBe("E_CHILD_FINALIZE_ARGS")
  })

  it("provider 未返回 structured 时返回 null，交由会话日志回退", () => {
    const spec = getDshDocsAgentSpec("req-writer")!
    expect(parseStructuredFinalize(undefined, spec)).toBeNull()
  })
})

describe("工具输出规范化", () => {
  it("JSON 字符串转对象，纯文本包成 text，数组包成 data", () => {
    expect(canonicalToolValue('{"ok":true,"value":1}')).toEqual({ ok: true, value: 1 })
    expect(canonicalToolValue("plain text")).toEqual({ text: "plain text" })
    expect(canonicalToolValue([1, 2])).toEqual({ data: [1, 2] })
    expect(canonicalToolValue({ ok: true })).toEqual({ ok: true })
  })
})

describe("onto/code/task DSH 规格", () => {
  it("onto-agent 暴露全部建模工具与 onto-finalize", () => {
    const spec = getDshAgentSpec("onto-agent")!
    expect(spec.root).toBe(true)
    expect(spec.finalizeTool).toBe("onto-finalize")
    expect(spec.tools.map((tool) => tool.name)).toContain("onto-check-model")
    expect(spec.tools.find((tool) => tool.finalize)?.name).toBe("onto-finalize")
  })

  it("code-agent 带 code-dispatch，子 agent 可解析", () => {
    const spec = getDshAgentSpec("code-agent")!
    const dispatch = spec.tools.find((tool) => tool.dispatch)
    expect(dispatch?.name).toBe("code-dispatch")
    for (const id of Object.keys(CODE_SUBAGENTS)) {
      const child = getDshAgentSpec(id)
      expect(child?.root).toBe(false)
      expect(child?.finalizeTool).toBe(`${id}-finalize`)
      expect(finalizeOutputSchemaOf(child!)?.type).toBe("object")
    }
  })

  it("task-agent 带 task-dispatch，子 agent 可解析", () => {
    const spec = getDshAgentSpec("task-agent")!
    expect(spec.tools.find((tool) => tool.dispatch)?.name).toBe("task-dispatch")
    for (const id of Object.keys(TASK_SUBAGENTS)) {
      expect(getDshAgentSpec(id)?.finalizeTool).toBe(`${id}-finalize`)
    }
  })
})

describe("data-agent DSH 规格", () => {
  it("复用 dataGuard 与全部 data 工具，并暴露 data-finalize", () => {
    const spec = getDshAgentSpec("data-agent")
    expect(spec).not.toBeNull()
    expect(spec?.root).toBe(true)
    expect(spec?.guard.initial).toBe("interpret")
    expect(spec?.finalizeTool).toBe("data-finalize")
    expect(spec?.tools.map((tool) => tool.name)).toEqual([
      "data-resolve-term",
      "data-semantic-context",
      "data-query-targets",
      "data-validate-sql",
      "data-run-sql",
      "data-finalize",
    ])
  })

  it("data-finalize 输出 schema 是 object root", () => {
    const spec = getDshAgentSpec("data-agent")!
    const schema = finalizeOutputSchemaOf(spec)
    expect(schema?.type).toBe("object")
    expect(schema?.required).toContain("sql")
  })

  it("可信信封接受 data-agent，模型不能伪造 agentId", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "df-envelope-"))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const dir = path.join(home, "dataforge-tasks")
      fs.mkdirSync(dir, { recursive: true })
      const base = {
        schemaVersion: 2,
        dataforgeSessionId: "s1",
        turnId: "t1",
        workspace: home,
        requestText: "最近 30 天销售额",
        runInput: {},
        identity: { hostKey: "h", tenantId: "t", directory: home },
        bridgeUrl: "http://127.0.0.1:1",
      }
      fs.writeFileSync(path.join(dir, "ok.json"), JSON.stringify({ ...base, taskProfile: "qa", agentId: "data-agent" }))
      fs.writeFileSync(path.join(dir, "onto.json"), JSON.stringify({ ...base, taskProfile: "ontology", agentId: "onto-agent" }))
      fs.writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ ...base, taskProfile: "qa", agentId: "unknown-agent" }))
      expect(readTaskEnvelope("ok")?.agentId).toBe("data-agent")
      expect(readTaskEnvelope("onto")?.agentId).toBe("onto-agent")
      expect(readTaskEnvelope("bad")).toBeNull()
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("root binding 同步建立", () => {
  it("ensureRootContext 首次调用即返回 binding（不是 Promise），agentId 可直接用于角色提示词", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "df-root-binding-"))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const dir = path.join(home, "dataforge-tasks")
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, "root.json"),
        JSON.stringify({
          schemaVersion: 2,
          taskProfile: "ontology",
          agentId: "onto-agent",
          dataforgeSessionId: "s-root",
          turnId: "t-root",
          workspace: home,
          requestText: "给销售域建模",
          runInput: {},
          identity: { hostKey: "h", tenantId: "t", directory: home },
          bridgeUrl: "http://127.0.0.1:1",
        }),
      )
      const binding = ensureRootContext("root")
      // 之前是 async：这里拿到 Promise，binding.agentId 为 undefined，角色提示词为空。
      expect(binding).not.toBeInstanceOf(Promise)
      expect(binding.agentId).toBe("onto-agent")
      expect(binding.role).toBe("root")
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("任务类型 → agent 角色提示词", () => {
  it("五个 root agent 的 prompt 互不相同，切换任务类型能改变系统提示", () => {
    const ids = ["docs-agent", "code-agent", "onto-agent", "task-agent", "data-agent"]
    const prompts = ids.map(id => getDshAgentSpec(id)?.prompt ?? "")
    expect(prompts.every(prompt => prompt.length > 0)).toBe(true)
    expect(new Set(prompts).size).toBe(ids.length)
  })
})
