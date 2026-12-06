import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  contextRoot,
  isAgentkitAgent,
  partFileName,
  recordMode,
  redact,
  redactHeaders,
  safeStringify,
  safeToken,
  sessionDirectory,
  shouldRecord,
  snapshotFileName,
  summarizeMessages,
  textFileName,
  toolFileName,
} from "../lib/context-recorder"

const originalHome = process.env.DATAFORGE_HOME
const originalDir = process.env.DATAFORGE_CONTEXT_DIR

afterEach(() => {
  if (originalHome === undefined) delete process.env.DATAFORGE_HOME
  else process.env.DATAFORGE_HOME = originalHome
  if (originalDir === undefined) delete process.env.DATAFORGE_CONTEXT_DIR
  else process.env.DATAFORGE_CONTEXT_DIR = originalDir
})

describe("recordMode / shouldRecord：默认只录 agentkit，显式开关可全录或关闭", () => {
  it("开关解析", () => {
    expect(recordMode(undefined)).toBe("agentkit")
    expect(recordMode("")).toBe("agentkit")
    expect(recordMode("0")).toBe("off")
    expect(recordMode("OFF")).toBe("off")
    expect(recordMode("false")).toBe("off")
    expect(recordMode("all")).toBe("all")
    expect(recordMode("1")).toBe("all")
    expect(recordMode("true")).toBe("all")
    expect(recordMode("on")).toBe("all")
    expect(recordMode("unexpected")).toBe("agentkit")
  })

  it("agentkit agent 识别按文件名前缀", () => {
    for (const agent of [
      "doc-writer",
      "doc-orchestrator",
      "dw-codegen",
      "diag-flink",
      "diag-orchestrator",
      "qa-orchestrator",
      "onto-modeler",
      "ana-orchestrator",
      "qa",
    ]) {
      expect(isAgentkitAgent(agent), agent).toBe(true)
    }
    for (const agent of ["build", "plan", "general", "docagent", "reviewer", ""]) {
      expect(isAgentkitAgent(agent), agent).toBe(false)
    }
  })

  it("按模式过滤：普通会话默认不落盘", () => {
    expect(shouldRecord("doc-writer", "agentkit")).toBe(true)
    expect(shouldRecord("build", "agentkit")).toBe(false)
    expect(shouldRecord(undefined, "agentkit")).toBe(false)
    expect(shouldRecord("build", "all")).toBe(true)
    expect(shouldRecord(undefined, "all")).toBe(true)
    expect(shouldRecord("doc-writer", "off")).toBe(false)
  })
})

describe("脱敏：按敏感键名替换，正文保持原样", () => {
  it("请求头", () => {
    expect(
      redactHeaders({
        Authorization: "Bearer sk-xxx",
        "x-api-key": "sk-xxx",
        cookie: "a=b",
        "anthropic-beta": "prompt-caching-2024-07-31",
        "content-type": "application/json",
      }),
    ).toEqual({
      Authorization: "[redacted]",
      "x-api-key": "[redacted]",
      cookie: "[redacted]",
      "anthropic-beta": "prompt-caching-2024-07-31",
      "content-type": "application/json",
    })
  })

  it("嵌套 provider options 递归脱敏，非敏感值不动", () => {
    expect(
      redact({
        apiKey: "sk-xxx",
        baseURL: "https://example.com",
        nested: { accessToken: "t", temperature: 0.2 },
        list: [{ password: "p", model: "m" }],
      }),
    ).toEqual({
      apiKey: "[redacted]",
      baseURL: "https://example.com",
      nested: { accessToken: "[redacted]", temperature: 0.2 },
      list: [{ password: "[redacted]", model: "m" }],
    })
  })

  it("循环引用与 BigInt 不抛错", () => {
    const value: Record<string, unknown> = { count: 1n }
    value.self = value
    const text = safeStringify(value)
    expect(text).toContain('"count":"1"')
    expect(text).toContain("[circular]")
    expect(redact(value)).toMatchObject({ count: "1", self: "[circular]" })
  })

  it("同一对象被多处引用（非循环）不能被误判为 circular", () => {
    const shared = { context: 1000 }
    const text = safeStringify({ a: shared, b: shared })
    expect(text).not.toContain("[circular]")
    expect(text).toBe('{"a":{"context":1000},"b":{"context":1000}}')
  })
})

describe("落盘路径：session/文件片段不可逃逸目录", () => {
  it("DATAFORGE_CONTEXT_DIR 优先，其次 DATAFORGE_HOME/agent-context", () => {
    process.env.DATAFORGE_HOME = "/tmp/df-home"
    delete process.env.DATAFORGE_CONTEXT_DIR
    expect(contextRoot()).toBe(path.join("/tmp/df-home", "agent-context"))

    process.env.DATAFORGE_CONTEXT_DIR = "/tmp/df-context"
    expect(contextRoot()).toBe("/tmp/df-context")
  })

  it("安全片段去掉斜杠与前后点号", () => {
    expect(safeToken("../../etc/passwd")).toBe("etc-passwd")
    expect(safeToken("ses_abc-123")).toBe("ses_abc-123")
    expect(safeToken("")).toBe("x")
    expect(safeToken("a".repeat(200)).length).toBe(80)
    expect(sessionDirectory("../../etc/passwd", "/root")).toBe(path.join("/root", "etc-passwd"))
  })

  it("文件名含序号、可排序时间戳与 userMessageID", () => {
    expect(snapshotFileName(3, "2026-12-03T02:15:30.123Z", "msg_abc")).toBe(
      "step-0003-20261203T021530123Z-msg_abc.json.gz",
    )
    expect(toolFileName("2026-12-03T02:15:30.123Z", "call_1", "read")).toBe(
      "tools/tool-20261203T021530123Z-call_1-read.json.gz",
    )
    expect(textFileName("2026-12-03T02:15:30.123Z", "msg_1", "prt_1")).toBe(
      "text/text-20261203T021530123Z-msg_1-prt_1.json.gz",
    )
    expect(partFileName("2026-12-03T02:15:30.123Z", "msg_1", "prt_1", "tool")).toBe(
      "parts/part-20261203T021530123Z-msg_1-prt_1-tool.json.gz",
    )
  })
})

describe("消息统计：给 step 快照提供可快速核对的摘要", () => {
  it("按角色与 part 类型计数，工具错误单独统计", () => {
    expect(
      summarizeMessages([
        { info: { role: "user" }, parts: [{ type: "text" }] },
        {
          info: { role: "assistant" },
          parts: [{ type: "text" }, { type: "tool", state: { status: "completed" } }, { type: "tool", state: { status: "error" } }],
        },
      ]),
    ).toEqual({
      total: 2,
      user: 1,
      assistant: 1,
      partsByType: { text: 2, tool: 2 },
      toolCalls: 2,
      toolErrors: 1,
    })
  })

  it("空输入不抛错", () => {
    expect(summarizeMessages(undefined)).toEqual({
      total: 0,
      user: 0,
      assistant: 0,
      partsByType: {},
      toolCalls: 0,
      toolErrors: 0,
    })
  })
})
