/**
 * df-data-mode: data_query_hints 工具（步骤 0 问题相关术语提示）与精简系统提示。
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
  query: "2018上半年有效订单商品数怎么算",
  intent_candidates: [{ intent: "metric_query", score: 0.85, reasons: ["命中指标术语"] }],
  term_matches: [{
    category: "metric",
    matched_text: "商品数",
    canonical: "商品件数",
    score: 0.87,
    match_type: "measure_phrase_inferred",
    slot: "measure.canonical_name",
    asset_id: "metric:olist_m10_item_qty",
    unit: "件",
    grain: "订单商品行",
  }],
  suggested_slots: {
    intent: "metric_query",
    measure: { raw: "商品数", object: "商品", grain: "订单商品行", unit: "件", canonical_name: "商品件数" },
    filters: ["有效订单"],
    time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30" },
    dimensions: [],
  },
  unresolved_terms: [],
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
  it("系统提示不再包含业务术语初始化章节，而是要求生成槽位前调用 data_query_hints", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("data_query_hints")
    expect(prompt).toContain("/ontology/v2/ask-data/query-hints")
    expect(prompt).toContain("data_resolve_metrics")
    expect(prompt).not.toContain("初始化时已加载「业务术语参考」")
    expect(prompt).not.toContain("业务术语参考（初始化加载")
    expect(host.toolsByName.has("data_query_hints")).toBe(true)
  })

  it("提交用户问题与锁定发布版，返回术语/意图/建议槽位并附带下一步约束", async () => {
    const result = await host.call("data_query_hints", {
      query: "2018上半年有效订单商品数怎么算",
    }, agentFor(ACP_ID)) as { ok: boolean; data?: Record<string, unknown>; error?: unknown }
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const hintCalls = calls.filter(call => call.url.includes("/ask-data/query-hints"))
    expect(hintCalls).toHaveLength(1)
    expect(hintCalls[0].method).toBe("POST")
    expect(hintCalls[0].url).toBe("http://backend.test/api/ontology/v2/ask-data/query-hints")
    expect(hintCalls[0].body).toEqual({ query: "2018上半年有效订单商品数怎么算", publish_version: 42 })
    expect(result.data).toMatchObject({
      ok: true,
      stage: "hints",
      publishVersion: 42,
      query: "2018上半年有效订单商品数怎么算",
      term_matches: [expect.objectContaining({
        category: "metric",
        canonical: "商品件数",
        asset_id: "metric:olist_m10_item_qty",
      })],
      intent_candidates: [expect.objectContaining({ intent: "metric_query" })],
      suggested_slots: expect.objectContaining({ intent: "metric_query" }),
      unresolved_terms: [],
      warnings: [],
    })
    expect(String(result.data?.nextAction)).toContain("data_resolve_metrics")
    expect(String(result.data?.nextAction)).toContain("ambiguous")
  })

  it("空 query 本地 E_ARGS 拒绝且不发请求；后端错误按 ONT_BACKEND_ERROR 返回", async () => {
    const empty = await host.call("data_query_hints", { query: "   " }, agentFor(ACP_ID)) as
      { ok: boolean; error?: { code?: string } }
    expect(empty.ok).toBe(false)
    expect(empty.error?.code).toBe("E_ARGS")
    expect(calls).toHaveLength(0)

    responder = () => ({ status: 400, body: { error: { code: "E_ASKDATA_INVALID_QUERY", message: "bad query" } } })
    const failed = await host.call("data_query_hints", { query: "GMV" }, agentFor(ACP_ID)) as
      { ok: boolean; error?: { code?: string; message?: string } }
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe("ONT_BACKEND_ERROR")
    expect(failed.error?.message).toContain("E_ASKDATA_INVALID_QUERY")
  })
})
