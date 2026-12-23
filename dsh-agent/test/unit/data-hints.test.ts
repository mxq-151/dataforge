/**
 * df-data-mode: data_query_hints 工具（步骤 0 问题相关规范词汇提示）与精简系统提示。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { createHost } from "../support/host"

interface Call {
  url: string
  method: string
  body: unknown
}

const ACP_ID = "sess-hints"
let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Call[]
let responder: (url: URL) => { status?: number; body: unknown }
const originalFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function agentFor(id: string) {
  return { id, session: { header: { id, cwd: root } } }
}

function writeContext(acpSessionId: string, publishVersion = 42): void {
  fs.writeFileSync(
    path.join(contextDir, `s-${encodeURIComponent(acpSessionId)}.json`),
    `${JSON.stringify({
      schemaVersion: 3,
      acpSessionId,
      dataforgeSessionId: `df-${acpSessionId}`,
      turnId: "turn-1",
      mode: "data",
      workspace: root,
      taskProfile: "analysis",
      bridgeUrl: "http://bridge.test",
      datasource: { id: 7, name: "dw_hive_prod", engineType: "hive" },
      publishVersion,
    }, null, 2)}\n`,
  )
}

const HINTS_RESPONSE = {
  version: "v2",
  publish_version: 42,
  related_words: ["交易额", "有效订单", "商品品类"],
  warnings: [],
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-data-hints-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "test-bridge-token"
  host = createHost()
  plugin.apply(host, { workspaceRoot: root, apiHost: "http://backend.test" })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/run-context") {
      return jsonResponse({ apiHost: "http://backend.test", authToken: "backend-token" })
    }
    const raw = init?.body
    calls.push({
      url: url.toString(),
      method: init?.method ?? "GET",
      body: typeof raw === "string" ? JSON.parse(raw) : undefined,
    })
    const reply = responder(url)
    return jsonResponse(reply.body, reply.status ?? 200)
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  delete process.env.DATAFORGE_DSH_BRIDGE_TOKEN
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  calls = []
  responder = () => ({ body: HINTS_RESPONSE })
  writeContext(ACP_ID, 42)
  releaseSession({ acpSessionId: ACP_ID, dataforgeSessionId: `df-${ACP_ID}` })
})

describe("data_query_hints 与精简系统提示", () => {
  it("系统提示将 data_query_hints 降级为可选辅助（不再作为必经第 1 步），第 1 步为 data_resolve_metrics", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("data_query_hints")
    expect(prompt).toContain("keywords")
    expect(prompt).toContain("/asset-contract/ask-data/query-hints")
    expect(prompt).toContain("data_resolve_metrics")
    expect(prompt).toContain("业务语义词典命中的规范业务词")
    expect(prompt).toContain("不包含指标名、清洗规则名、字段名/注释、表名等本体资产信息")
    expect(prompt).toContain("data_query_hints 仅在无法确定业务词典规范词时可选调用")
    expect(prompt).toContain("不再作为必经第 1 步")
    expect(prompt).toContain("1. **关键词检索本体资源（data_resolve_metrics）**")
    expect(prompt).not.toContain("1. **获取规范化词汇（data_query_hints）**")
    expect(prompt).not.toContain("为指标名称/清洗规则名称/字段列名")
    expect(prompt).not.toContain("初始化时已加载「业务术语参考」")
    expect(prompt).not.toContain("业务术语参考（初始化加载")
    expect(host.toolsByName.has("data_query_hints")).toBe(true)
  })

  it("提交关键词数组与锁定发布版，返回 related_words 与下一步约束", async () => {
    const result = await host.call("data_query_hints", {
      keywords: [" GMV ", "有效订单", "GMV", "  "],
    }, agentFor(ACP_ID)) as { ok: boolean; data?: Record<string, unknown>; error?: unknown }
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const hintCalls = calls.filter(call => call.url.includes("/ask-data/query-hints"))
    expect(hintCalls).toHaveLength(1)
    expect(hintCalls[0].method).toBe("POST")
    expect(hintCalls[0].url).toBe("http://backend.test/api/asset-contract/ask-data/query-hints")
    expect(hintCalls[0].body).toEqual({ keywords: ["GMV", "有效订单"], publish_version: 42 })
    expect(result.data).toMatchObject({
      ok: true,
      stage: "hints",
      publishVersion: 42,
      keywords: ["GMV", "有效订单"],
      related_words: ["交易额", "有效订单", "商品品类"],
      warnings: [],
    })
    expect(String(result.data?.nextAction)).toContain("data_resolve_metrics")
    expect(String(result.data?.nextAction)).toContain("keywords")
    expect(String(result.data?.nextAction)).toContain("业务语义词典命中的规范业务词")
  })

  it("未命中 related_words 时提示保留原词并继续检索", async () => {
    responder = () => ({
      body: {
        version: "v2",
        publish_version: 42,
        related_words: [],
        warnings: [{ code: "W_ASKDATA_QUERY_HINTS_NO_TERM_MATCH", message: "未命中任何相关词汇" }],
      },
    })
    const result = await host.call("data_query_hints", { keywords: ["ROI"] }, agentFor(ACP_ID)) as
      { ok: boolean; data?: Record<string, unknown> }
    expect(result.ok).toBe(true)
    expect(result.data?.related_words).toEqual([])
    expect(result.data?.warnings).toEqual([
      { code: "W_ASKDATA_QUERY_HINTS_NO_TERM_MATCH", message: "未命中任何相关词汇" },
    ])
    expect(String(result.data?.nextAction)).toContain("不得猜测或编造")
    expect(String(result.data?.nextAction)).toContain("data_resolve_metrics")
  })

  it("keywords 缺失/空/超量/超长本地 E_ARGS 拒绝且不发请求；后端错误按 ONT_BACKEND_ERROR 返回", async () => {
    for (const args of [
      {},
      { keywords: [] },
      { keywords: ["   ", ""] },
      { keywords: "GMV" },
      { keywords: ["GMV", 1] },
      { keywords: Array.from({ length: 17 }, (_, i) => `kw${i}`) },
      { keywords: ["a".repeat(65)] },
    ]) {
      const invalid = await host.call("data_query_hints", args, agentFor(ACP_ID)) as
        { ok: boolean; error?: { code?: string } }
      expect(invalid.ok).toBe(false)
      expect(invalid.error?.code).toBe("E_ARGS")
    }
    expect(calls).toHaveLength(0)

    responder = () => ({ status: 400, body: { error: { code: "E_ASKDATA_INVALID_KEYWORDS", message: "bad keywords" } } })
    const failed = await host.call("data_query_hints", { keywords: ["GMV"] }, agentFor(ACP_ID)) as
      { ok: boolean; error?: { code?: string; message?: string } }
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe("ONT_BACKEND_ERROR")
    expect(failed.error?.message).toContain("E_ASKDATA_INVALID_KEYWORDS")
  })
})
