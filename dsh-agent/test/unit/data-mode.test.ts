/** df-data-mode：data-agent 工具链（检索/校验/执行 + 修复上限 + meta 合并 + 数据源上下文）。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { runtimeFor } from "../../src/runtime/session-runtime"
import { runWithAgent } from "../../src/sdk/execution"
import { activeObjectives, dataState } from "../../src/plugins/df-data-mode/state"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { createHost } from "../support/host"

interface Call {
  url: string
  method: string
  body: unknown
}

interface TestUserEvent {
  type: "user/message"
  seq: number
  data: {
    id: string
    role: "user"
    source: { kind: string }
    content: Array<{ type: "text"; text: string }>
  }
}

interface TestAgent {
  session: {
    header: { id: string; cwd: string }
    snapshotEvents: () => TestUserEvent[]
  }
}

const ACP_ID = "sess-data"
const NO_DATASOURCE_ID = "sess-no-datasource"
const NO_ENGINE_ID = "sess-no-engine"
const WRITE_ID = "sess-write"
const GATE_PARSE_ID = "sess-gate-parse"
const GATE_DOWN_ID = "sess-gate-down"
const WRITE_GATE_ID = "sess-write-gate"
const WRITE_MISSING_GUARD_ID = "sess-write-missing-guard"
const LOCKED_META_ID = "sess-locked-meta"

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Call[]
let responder: (url: URL, init: RequestInit) => unknown
/** 闭环会话默认桩：记录后端权威会话/目标/计划状态，供 analyze-intent 绑定；测试可用 closedLoopResponder 覆盖。 */
let closureObjectives: Map<string, { revision: number; status: string; gateStatus?: string }>
let closurePlanSeq: number
let closedLoopResponder: ((url: URL, init: RequestInit, body: unknown) => unknown | undefined) | undefined

function defaultClosedLoopResponse(url: URL, method: string, body: Record<string, unknown>): unknown | undefined {
  const path = url.pathname
  if (!path.startsWith("/api/ontology/v2/sqlguard/")) return undefined
  const segments = path.slice("/api/ontology/v2/sqlguard/".length).split("/").filter(Boolean)
  if (segments[0] === "sessions" && segments.length === 1 && method === "POST") {
    return { code: 200, data: { sessionContextId: `ctx-test-${closurePlanSeq + 1}`, sessionId: body.sessionId, turnId: body.turnId,
      publishVersion: body.publishVersion, datasource: body.datasource, mode: "objectives", status: "active" } }
  }
  if (segments[0] === "sessions" && segments.length === 2 && method === "GET") {
    return { code: 200, data: { sessionContextId: segments[1], mode: "objectives", status: "active" } }
  }
  if (segments[0] === "sessions" && segments[2] === "mode" && method === "POST") {
    return { code: 200, data: { sessionContextId: segments[1], mode: body.mode, status: "active" } }
  }
  if (segments[0] === "sessions" && segments[2] === "objectives" && segments.length === 3 && method === "POST") {
    const contextId = segments[1]
    const objectiveId = String(body.objectiveId)
    const key = `${contextId}|${objectiveId}`
    if (!closureObjectives.has(key)) closureObjectives.set(key, { revision: 1, status: "candidate" })
    const row = closureObjectives.get(key) as { revision: number; status: string; gateStatus?: string }
    return { code: 200, data: { objectiveId, objectiveRevision: row.revision, status: row.status,
      sessionContextId: contextId, ...(row.gateStatus ? { gateStatus: row.gateStatus } : {}),
      targetRaw: body.targetRaw, targetConceptId: body.targetConceptId, targetAssetId: body.targetAssetId } }
  }
  if (segments[0] === "sessions" && segments[2] === "objectives" && segments[4] === "transitions" && method === "POST") {
    const contextId = segments[1]
    const objectiveId = segments[3]
    const key = `${contextId}|${objectiveId}`
    const current = closureObjectives.get(key) ?? { revision: 1, status: "candidate" }
    const next = { revision: Number(body.objectiveRevision) + 1, status: String(body.toStatus),
      ...(String(body.toStatus) === "suspended" ? { gateStatus: current.status } : {}) }
    closureObjectives.set(key, next)
    return { code: 200, data: { objectiveId, objectiveRevision: next.revision, status: next.status,
      sessionContextId: contextId, ...(next.gateStatus ? { gateStatus: next.gateStatus } : {}) } }
  }
  if (segments[0] === "sessions" && segments[2] === "objectives" && segments[4] === "confirmations" && method === "POST") {
    return { code: 200, data: { transitionType: "user_confirmed", confirmationId: body.confirmationId,
      objectiveRevision: Number(body.objectiveRevision), objectiveId: segments[3] } }
  }
  if (segments[0] === "plans" && segments.length === 2 && method === "POST") {
    closurePlanSeq += 1
    return { code: 200, data: { planId: `plan-test-${closurePlanSeq}`, planVersion: 1,
      planHash: `hash-test-${closurePlanSeq}`, status: "draft", objectiveId: body.objectiveId,
      objectiveRevision: body.objectiveRevision, publishVersion: body.publishVersion } }
  }
  if (segments[0] === "plans" && segments[4] === "confirmations" && method === "POST") {
    return { code: 200, data: { confirmationId: `pc-test-${closurePlanSeq}`, status: "active",
      planId: segments[1], planVersion: Number(segments[2]) } }
  }
  if (segments[0] === "probes" && segments.length === 2 && method === "POST") {
    return { code: 200, data: { probeId: `probe-test-${closurePlanSeq + 1}`, status: "registered",
      purpose: body.purpose, sqlHash: "hash", objectiveId: body.objectiveId,
      objectiveRevision: body.objectiveRevision, planId: body.planId, planVersion: body.planVersion,
      planHash: body.planHash, publishVersion: 42 } }
  }
  return undefined
}

const originalFetch = globalThis.fetch

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
}

const userMessages = new Map<string, Array<{ id: string; text: string; kind?: string }>>()

function agentFor(id: string): TestAgent {
  const messages = userMessages.get(id) ?? [{ id: `${id}-m1`, text: "请分析当前数据问题" }]
  return {
    session: {
      header: { id, cwd: root },
      snapshotEvents: () => messages.map((message, seq) => ({
        type: "user/message",
        seq,
        data: {
          id: message.id,
          role: "user",
          source: { kind: message.kind ?? "user" },
          content: [{ type: "text", text: message.text }],
        },
      })),
    },
  }
}

function setUserMessages(id: string, texts: string[]): void {
  userMessages.set(id, texts.map((text, index) => ({ id: `${id}-m${index + 1}`, text })))
}

function appendUserMessage(id: string, text: string): void {
  const messages = userMessages.get(id) ?? []
  messages.push({ id: `${id}-m${messages.length + 1}`, text })
  userMessages.set(id, messages)
}

function advanceTurn(id: string, text?: string): void {
  if (text) appendUserMessage(id, text)
  const contextPath = path.join(contextDir, `s-${encodeURIComponent(id)}.json`)
  const context = JSON.parse(fs.readFileSync(contextPath, "utf8")) as { turnId: string }
  const match = /^turn-(\d+)$/.exec(context.turnId)
  const next = match ? Number(match[1]) + 1 : Date.now()
  fs.writeFileSync(contextPath, JSON.stringify({ ...context, turnId: `turn-${next}` }))
}

function objectiveRequest(index?: number): Record<string, unknown> {
  const call = index === undefined
    ? [...calls].reverse().find(item => item.url.includes("/sql/analyze-intent"))
    : calls.at(index)
  if (!call) throw new Error("没有捕获到 analyze-intent 请求")
  const body = call.body as Record<string, unknown>
  expect(body.objectiveContext).toBeDefined()
  expect(body.publishVersion).toBe(42)
  expect(body.turnId).toMatch(/^turn-/)
  expect(body).not.toHaveProperty("targetMetrics")
  return body
}

function activeObjectiveRows(index?: number): Array<Record<string, unknown>> {
  const call = index === undefined
    ? [...calls].reverse().find(item => item.url.includes("/sql/analyze-intent"))
    : calls.at(index)
  if (!call?.body || typeof call.body !== "object") return []
  const body = call.body as Record<string, unknown>
  const context = body.objectiveContext as { objectives?: Array<Record<string, unknown>> } | undefined
  return context?.objectives ?? []
}

/** 写入 DataForge v3 会话绑定：数据源上下文由数据探索页选择框注入。 */
function writeContext(acpSessionId: string, datasource?: { id?: number; name: string; engineType: string }, publishVersion?: number): void {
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
      ...(datasource ? { datasource } : {}),
      ...(publishVersion !== undefined ? { publishVersion } : {}),
    }, null, 2)}\n`,
  )
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-data-mode-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  writeContext(ACP_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(NO_DATASOURCE_ID)
  writeContext(NO_ENGINE_ID, { name: "dw_hive_prod", engineType: "" })
  writeContext(WRITE_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(GATE_PARSE_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(GATE_DOWN_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(WRITE_GATE_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(WRITE_MISSING_GUARD_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(LOCKED_META_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 77)
  delete process.env.DATAFORGE_SQL_DATASOURCE
  delete process.env.DATAFORGE_DSH_BRIDGE_URL
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "test-bridge-token"
  host = createHost()
  plugin.apply(host, { workspaceRoot: root, apiHost: "http://backend.test" })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/run-context") {
      return jsonResponse({ apiHost: "http://backend.test" })
    }
    const raw = init?.body
    let body: unknown = undefined
    if (typeof raw === "string") body = JSON.parse(raw)
    else if (raw instanceof FormData) {
      const file = raw.get("request")
      body = file && typeof (file as Blob).text === "function"
        ? JSON.parse(await (file as Blob).text())
        : { formData: true }
    }
    calls.push({ url: url.toString(), method: init?.method ?? "GET", body })
    const method = init?.method ?? "GET"
    const bodyRecord = body && typeof body === "object" ? body as Record<string, unknown> : {}
    const customClosedLoop = closedLoopResponder?.(url, init ?? {}, body)
    if (customClosedLoop !== undefined) return jsonResponse(customClosedLoop)
    const closedLoop = defaultClosedLoopResponse(url, method, bodyRecord)
    if (closedLoop !== undefined) return jsonResponse(closedLoop)
    try {
      return jsonResponse(responder(url, init ?? {}))
    } catch (error) {
      // 既有通用 SQL 测试只关心 validate/execute；未单独声明 analyze 时给默认 allow。
      // 已声明 analyze 的测试若发生断言失败，不在此吞掉。
      const message = error instanceof Error ? error.message : String(error)
      if (url.pathname.endsWith("/sql/analyze-intent") && /unexpected path|未预期请求/.test(message)) {
        return jsonResponse({ code: 200, data: { decision: "allow", reason: "independent_query" } })
      }
      throw error
    }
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
  closureObjectives = new Map()
  closurePlanSeq = 0
  closedLoopResponder = undefined
  userMessages.clear()
  for (const id of [ACP_ID, NO_DATASOURCE_ID, NO_ENGINE_ID, GATE_PARSE_ID, GATE_DOWN_ID, WRITE_GATE_ID, WRITE_MISSING_GUARD_ID, WRITE_ID, LOCKED_META_ID]) {
    setUserMessages(id, [id === ACP_ID ? "请分析退货率 return_rate 与独立数据问题" : "请核查当前数据目标 return_rate"])
    const contextPath = path.join(contextDir, `s-${encodeURIComponent(id)}.json`)
    if (fs.existsSync(contextPath)) {
      const context = JSON.parse(fs.readFileSync(contextPath, "utf8"))
      fs.writeFileSync(contextPath, `${JSON.stringify({ ...context, turnId: "turn-1" }, null, 2)}\n`)
    }
    releaseSession({ acpSessionId: id, dataforgeSessionId: `df-${id}` })
  }
})

function callBody(index = -1) {
  const call = calls.at(index)
  if (!call) throw new Error("没有捕获到请求")
  return call.body as Record<string, unknown>
}

describe("data-agent 输出约束", () => {
  it("要求比较级、合计和子集计数必须由已执行结果复核", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("比较级/最高级")
    expect(prompt).toContain("不得凭印象写反")
    expect(prompt).toContain("合计、占比、率值、子集数量与差异拆解必须由对应结果行重算")
    expect(prompt).toContain("若发现总量与子集矛盾，先补执行一条核对 SQL")
  })

  it("系统提示保持通用问数约束，不写死具体业务/数据集术语", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    for (const term of [
      "退货率", "取消率", "毛利率", "库存周转", "ROI", "GMV",
      "payment_value", "freight_value", "customer_unique_id", "order_id", "olist",
      "canceled", "unavailable",
    ]) {
      expect(prompt, term).not.toContain(term)
    }
    expect(prompt).toContain("范围与状态过滤")
    expect(prompt).toContain("计数/聚合粒度")
    expect(prompt).toContain("主体身份")
    expect(prompt).toContain("度量口径")
    expect(prompt).toContain("时间与窗口")
    const metricTool = host.toolsByName.get("data_check_metric_support")
    expect(JSON.stringify(metricTool?.parameters)).not.toMatch(/退货|退款|refund/)
  })
})

describe("data_search_ontology", () => {
  it("命中里没有指标/术语/业务域时给出 semanticHint（不声称全局缺失）", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          message: "ok",
          data: { publishVersion: 42, hits: [{ assetId: "table:hive/olist_ods/olist_orders", entityType: "SourceEntity" }], total: 1 },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      if (url.pathname.endsWith("/assets/published")) {
        return {
          code: 200,
          data: {
            publishVersion: 42,
            total: 1,
            records: [{ assetId: "table:hive/olist_ods/olist_orders", entityType: "SourceEntity", assetVersion: 1, payload: {} }],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const result = (await host.call("data_search_ontology", { query: "订单" }, agentFor(ACP_ID))) as {
      ok: boolean
      data: Record<string, unknown>
    }
    expect(result.ok).toBe(true)
    const hint = String(result.data.semanticHint ?? "")
    expect(hint).toContain("未命中已发布 Metric")
    expect(hint).toContain("口径由本次查询定义")
    expect(result.data.semanticCoverage).toMatchObject({ metric: false, concept: false, businessDomain: false })
  })

  it("命中指标时不产生 semanticHint", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          message: "ok",
          data: {
            publishVersion: 42,
            hits: [
              { assetId: "metric:gmv", entityType: "Metric" },
              { assetId: "concept:shared.repeat", entityType: "Concept" },
              { assetId: "domain:trade", entityType: "BusinessDomain" },
            ],
            total: 3,
          },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      if (url.pathname.endsWith("/assets/published")) {
        return { code: 200, data: { publishVersion: 42, total: 0, records: [] } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const result = (await host.call("data_search_ontology", { query: "GMV" }, agentFor(ACP_ID))) as {
      ok: boolean
      data: Record<string, unknown>
    }
    expect(result.ok).toBe(true)
    expect(result.data.semanticHint).toBeUndefined()
  })

  it('只缺 Concept/业务域时明确已命中 Metric，不再误报“未命中已发布指标”', async () => {
    responder = url => {
      if (url.pathname.endsWith('/search/resources')) {
        return {
          code: 200,
          data: { publishVersion: 42, hits: [{ assetId: 'metric:m17', entityType: 'Metric', name: '平均评分' }], total: 1 },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false }
        };
      }
      if (url.pathname.endsWith('/assets/published')) {
        return { code: 200, data: { publishVersion: 42, total: 0, records: [] } };
      }
      throw new Error(`unexpected path ${url.pathname}`);
    };
    const result = await host.call('data_search_ontology', { query: 'm17' }, agentFor(ACP_ID)) as {
      ok: boolean; data: Record<string, unknown>;
    };
    const coverage = result.data.semanticCoverage as Record<string, unknown>;
    expect(coverage.metric).toBe(true);
    expect(coverage.concept).toBe(false);
    expect(coverage.businessDomain).toBe(false);
    expect(String(result.data.semanticHint)).toContain('已命中已发布 Metric');
    expect(String(result.data.semanticHint)).toContain('不得声称「未命中已发布指标」');
  })

  it("把 meta 合并进 data，钉住 publishVersion，并用 /assets/published 展开命中", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          message: "ok",
          data: { publishVersion: 42, hits: [{ assetId: "bentity:orders", entityType: "BusinessEntity" }], total: 1 },
          meta: {
            publishVersion: 42,
            currentPublishVersion: 45,
            stale: true,
            warnings: [{ code: "W_PUBLISH_VERSION_STALE", message: "版本落后" }],
          },
        }
      }
      if (url.pathname.endsWith("/assets/published")) {
        return {
          code: 200,
          data: {
            publishVersion: 42,
            total: 1,
            records: [{ assetId: "bentity:orders", entityType: "BusinessEntity", assetVersion: 3, payload: { payload: { name: "orders" }, relations: {} } }],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const result = (await host.call("data_search_ontology", { query: "订单 金额" }, agentFor(ACP_ID))) as {
      ok: boolean
      data: Record<string, unknown>
    }
    expect(result.ok).toBe(true)
    expect(result.data.publishVersion).toBe(42)
    expect(result.data.currentPublishVersion).toBe(45)
    expect(result.data.stale).toBe(true)
    expect(String(result.data.versionNotice)).toContain("42")
    expect((result.data.assets as Array<Record<string, unknown>>)[0]?.assetId).toBe("bentity:orders")

    // 第二次检索必须携带已钉定的版本。
    await host.call("data_search_ontology", { query: "订单 金额" }, agentFor(ACP_ID))
    const searches = calls.filter(call => call.url.includes("/search/resources"))
    expect((searches.at(-1)?.body as Record<string, unknown>)?.publishVersion).toBe(42)
    const published = calls.filter(call => call.url.includes("/assets/published")).at(-1)
    expect(published?.url).toContain("publishVersion=42")
    expect(published?.url).toContain(`assetIds=${encodeURIComponent("bentity:orders")}`)
  })

  it("显式会话锁定 77 时，连续检索的请求与 state/runtime 钉版均不被 meta 99 覆盖", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          data: { publishVersion: 99, hits: [], total: 0 },
          meta: { publishVersion: 99, currentPublishVersion: 99, stale: false },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const agent = agentFor(LOCKED_META_ID)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await host.call("data_search_ontology", { query: "locked" }, agent) as { ok: boolean }
      expect(result.ok).toBe(true)
    }

    const searches = calls.filter(call => call.url.includes("/search/resources"))
    expect(searches).toHaveLength(2)
    for (const search of searches) {
      expect((search.body as Record<string, unknown>).publishVersion).toBe(77)
    }

    await runWithAgent(agent, async () => {
      const state = dataState(agent)
      const runtime = runtimeFor({ workspaceRoot: root, apiHost: "http://backend.test" })
      expect(state.pinnedPublishVersion).toBe(77)
      expect(runtime.publishVersion).not.toBe(99)
    })
  })
})

describe("data_reason_ontology", () => {
  it("使用会话钉版调用推理，收敛 depth/limit，并原样返回 basis 与 unknownSeeds", async () => {
    responder = url => {
      if (url.pathname.endsWith("/reasoning/capabilities")) {
        return {
          code: 200,
          data: {
            engine: "jena-tdb2", reasoner: "OWLFBRuleReasoner", profile: "owl",
            intents: ["relation-path", "metric-lineage", "impact-analysis"],
            maxDepth: 2, maxLimit: 200,
          },
        }
      }
      if (url.pathname.endsWith("/reasoning/inferences")) {
        return {
          code: 200,
          data: {
            inferences: [{
              subject: "metric:m17", predicate: "fromField",
              object: "table:hive/dws/review_cnt", subjectType: "Metric", objectType: "SourceField",
              confidence: 1, origin: "rule", rule: "RELATION_PATH",
              basis: ["metric:m17", "table:hive/dws/review_cnt"],
              explanation: "m17 → review_cnt",
            }],
            truncated: false, unsupported: [], unknownSeeds: ["metric:missing"], scannedTriples: 3187,
          },
          meta: { publishVersion: 42, currentPublishVersion: 45, stale: true },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const result = await host.call("data_reason_ontology", {
      intent: "metric-lineage",
      seeds: ["metric:m17", " metric:m17 "],
      depth: 9,
      limit: 9999,
      minConfidence: 2,
      publishVersion: 20,
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(true)
    const inferCall = calls.find(call => call.url.includes("/reasoning/inferences"))
    expect(inferCall?.method).toBe("POST")
    expect(inferCall?.body).toMatchObject({
      publishVersion: 42,
      intent: "metric-lineage",
      seeds: ["metric:m17"],
      depth: 2,
      limit: 200,
      minConfidence: 1,
    })
    expect(result.data.inferenceCount).toBe(1)
    expect(result.data.unknownSeeds).toEqual(["metric:missing"])
    expect(result.data.publishVersion).toBe(42)
    expect(result.data.stale).toBe(true)
    expect(String(result.data.evidenceNotice)).toContain("不证明 join 基数")
  })

  it("join-path 保留 seeds 顺序（seeds[0] 起点），并透传物理连接条件", async () => {
    responder = url => {
      if (url.pathname.endsWith("/reasoning/capabilities")) {
        return {
          code: 200,
          data: {
            engine: "jena-tdb2", reasoner: "OWLFBRuleReasoner", profile: "owl",
            intents: ["relation-path", "metric-lineage", "impact-analysis", "join-path"],
            maxDepth: 2, maxLimit: 200,
          },
        }
      }
      if (url.pathname.endsWith("/reasoning/inferences")) {
        return {
          code: 200,
          data: {
            inferences: [{
              subject: "bentity:olist_orders", predicate: "fk_olist_orders_olist_customers_customer_id",
              object: "bentity:olist_customers", subjectType: "BusinessEntity", objectType: "BusinessEntity",
              confidence: 1, origin: "rule", rule: "JOIN_PATH",
              basis: ["bentity:olist_orders", "bentity:olist_customers"],
              explanation: "实体 olist_orders 经 fk join olist_customers：hive.olist_ods.olist_orders.customer_id = hive.olist_ods.olist_customers.customer_id",
            }],
            truncated: false, unsupported: [], unknownSeeds: [], scannedTriples: 3187,
          },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_reason_ontology", {
      intent: "join-path",
      seeds: ["bentity:olist_orders", "bentity:olist_customers"],
      depth: 1, limit: 20,
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(true)
    expect(result.data.inferenceCount).toBe(1)
    const inferCall = calls.find(call => call.url.includes("/reasoning/inferences"))
    expect((inferCall?.body as Record<string, unknown>).seeds).toEqual(["bentity:olist_orders", "bentity:olist_customers"])
    const first = (result.data.inferences as Array<Record<string, unknown>>)[0]
    expect(first.rule).toBe("JOIN_PATH")
    expect(String(first.explanation)).toContain("olist_orders.customer_id = hive.olist_ods.olist_customers.customer_id")
    expect(String(result.data.evidenceNotice)).toContain("不证明 join 基数")
  })

  it("拒绝空 seeds 和非法意图；后端不支持意图时明确返回 supported=false", async () => {
    const empty = await host.call("data_reason_ontology", {
      intent: "metric-lineage", seeds: [],
    }, agentFor(ACP_ID)) as { ok: boolean; error?: { message?: string } }
    expect(empty.ok).toBe(false)
    expect(empty.error?.message).toContain("seeds 不能为空")

    const invalid = await host.call("data_reason_ontology", {
      intent: "sparql", seeds: ["metric:m17"],
    }, agentFor(ACP_ID)) as { ok: boolean; error?: { message?: string } }
    expect(invalid.ok).toBe(false)
    expect(invalid.error?.message).toContain("不支持的推理意图")

    responder = url => {
      if (url.pathname.endsWith("/reasoning/capabilities")) {
        return {
          code: 200,
          data: { engine: "none", reasoner: "none", profile: "rdfs", intents: ["relation-path"], maxDepth: 1, maxLimit: 50 },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    // class-hierarchy is absent from the capabilities used by the previous
    // test, so this also works when the per-plugin capability cache is warm.
    const result = await host.call("data_reason_ontology", {
      intent: "class-hierarchy", seeds: ["metric:m17"],
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }
    expect(result.ok).toBe(true)
    expect(result.data.supported).toBe(false)
    expect(calls.some(call => call.url.includes("/reasoning/inferences"))).toBe(false)
  })
})

describe("data_query_graph", () => {
  it("source-existence-check 参数化关键词并强制会话版本，返回图证据与空结果边界", async () => {
    responder = url => {
      if (url.pathname.endsWith("/graph/sparql")) {
        return {
          code: 200,
          data: { kind: "select", columns: ["assetId", "type", "name"], rows: [], truncated: false },
          meta: { publishVersion: 42, currentPublishVersion: 45, stale: true },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_query_graph", {
      template: "source-existence-check",
      keywords: ["退货", "return\" OR *"],
      entityTypes: ["SourceEntity", "Metric"],
      limit: 10,
      timeoutMs: 120000,
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(true)
    const call = calls.find(c => c.url.includes("/graph/sparql"))
    const body = call?.body as Record<string, unknown>
    expect(body.publishVersion).toBe(42)
    expect(body.limit).toBe(10)
    expect(body.timeoutMs).toBe(60000)
    const query = String(body.query)
    expect(query).toContain('VALUES ?type { "SourceEntity" "Metric" }')
    expect(query).toContain('return\\" OR *')
    expect(query).not.toContain('return" OR *')
    expect(result.data.rowCount).toBe(0)
    expect(result.data.stale).toBe(true)
    expect(String(result.data.emptyNotice)).toContain("不要把空结果直接解释为业务上不存在")
  })

  it("join-edges-between 要求恰好两个 seeds；reverse-dependency-count 生成聚合模板", async () => {
    const bad = await host.call("data_query_graph", {
      template: "join-edges-between", seeds: ["bentity:olist_orders"],
    }, agentFor(ACP_ID)) as { ok: boolean; error?: { message?: string } }
    expect(bad.ok).toBe(false)
    expect(bad.error?.message).toContain("恰好两个 seeds")

    responder = url => {
      if (url.pathname.endsWith("/graph/sparql")) {
        return {
          code: 200,
          data: {
            kind: "select", columns: ["sourceType", "relationName", "cnt"],
            rows: [{ sourceType: "Metric", relationName: "fromField", cnt: "2" }], truncated: false,
          },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_query_graph", {
      template: "reverse-dependency-count",
      seeds: ["table:hive/olist_dws/dws_olist_order_d/review_cnt"],
      relations: ["fromField"],
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }
    expect(result.ok).toBe(true)
    const body = calls.find(c => c.url.includes("/graph/sparql"))?.body as Record<string, unknown>
    expect(String(body.query)).toContain("GROUP BY ?sourceType ?relationName")
    expect(String(body.query)).toContain('VALUES ?targetId { "table:hive/olist_dws/dws_olist_order_d/review_cnt" }')
  })

  it("join-edges-between 生成可执行的关系查询，且不使用会被后端 FROM 正则误判的 ?from 变量", async () => {
    responder = url => {
      if (url.pathname.endsWith("/graph/sparql")) {
        return {
          code: 200,
          data: { kind: "select", columns: ["relationId"], rows: [], truncated: false },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_query_graph", {
      template: "join-edges-between",
      seeds: ["bentity:olist_orders", "bentity:olist_customers"],
    }, agentFor(ACP_ID))
    const body = calls.find(c => c.url.includes("/graph/sparql"))?.body as Record<string, unknown>
    const query = String(body.query)
    expect(query).toContain("df:fromEntity ?fromNode")
    expect(query).not.toMatch(/\?from\b/)
    expect(query).toContain("BusinessEntity/olist_orders")
    expect(query).toContain("BusinessEntity/olist_customers")
  })

  it("拒绝任意 query 和未审核模板", async () => {
    const result = await host.call("data_query_graph", {
      template: "raw-sparql", query: "SELECT * WHERE { ?s ?p ?o }",
    }, agentFor(ACP_ID)) as { ok: boolean; error?: { message?: string } }
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain("不支持的图查询模板")
    expect(calls.some(c => c.url.includes("/graph/sparql"))).toBe(false)
  })
})

describe("UNSUPPORTED_METRIC 门禁", () => {
  it("精确命中 Metric 只证明定义存在：fromField 完整才 source_complete，缺失或读取失败不静默放行", async () => {
    setUserMessages(ACP_ID, ["请核查 olist_m06_cancel_rate（退货率）"])
    const metricId = "metric:olist_m06_cancel_rate"
    const fieldId = "table:hive/olist_dws/dws_order_d/review_cnt"
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          data: { hits: [{ assetId: metricId, entityType: "Metric", name: "订单取消率" }] },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      if (url.pathname.endsWith("/assets/published")) {
        const ids = new URL(url).searchParams.get("assetIds")?.split(",") ?? []
        const records = ids.includes(metricId)
          ? [{ assetId: metricId, entityType: "Metric", payload: { payload: {}, relations: { fromField: fieldId } } }]
          : ids.includes(fieldId)
            ? [{ assetId: fieldId, entityType: "SourceField", payload: { payload: {}, relations: {} } }]
            : []
        return { code: 200, data: { publishVersion: 42, records } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const complete = await host.call("data_check_metric_support", {
      action: "add", targetMetric: "olist_m06_cancel_rate", missingSources: ["取消"],
      evidenceText: "olist_m06_cancel_rate",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(complete.data.decision).toBe("source_complete")
    expect((complete.data.objective as Record<string, unknown>).status).toBe("source_complete")
    expect(complete.data.objectiveContext).toMatchObject({
      objectives: [{ status: "source_complete", publishVersion: 42 }],
    })

    const secondSession = GATE_PARSE_ID
    setUserMessages(secondSession, ["请核查 missing_source"])
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          data: { hits: [{ assetId: "metric:missing_source", entityType: "Metric", name: "missing_source" }] },
          meta: { publishVersion: 42 },
        }
      }
      if (url.pathname.endsWith("/assets/published")) {
        const ids = new URL(url).searchParams.get("assetIds")?.split(",") ?? []
        const records = ids.includes("metric:missing_source")
          ? [{ assetId: "metric:missing_source", entityType: "Metric", payload: { payload: {}, relations: {} } }]
          : []
        return { code: 200, data: { publishVersion: 42, records } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const missing = await host.call("data_check_metric_support", {
      action: "add", targetMetric: "missing_source", missingSources: ["缺失来源"], evidenceText: "missing_source",
    }, agentFor(secondSession)) as ToolCallResult
    expect(missing.data.decision).toBe("partial")
    expect(missing.data.sourceAssessment).toMatchObject({
      status: "partial",
      limitation: expect.stringContaining("精确 Metric 命中只证明定义存在"),
    })

    const thirdSession = GATE_DOWN_ID
    setUserMessages(thirdSession, ["请核查 read_error"])
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          data: { hits: [{ assetId: "metric:read_error", entityType: "Metric", name: "read_error" }] },
          meta: { publishVersion: 42 },
        }
      }
      if (url.pathname.endsWith("/assets/published")) {
        const ids = new URL(url).searchParams.get("assetIds")?.split(",") ?? []
        if (ids.includes("metric:read_error")) {
          return { code: 200, data: { publishVersion: 42, records: [
            { assetId: "metric:read_error", entityType: "Metric", payload: { payload: {}, relations: { fromField: fieldId } } },
          ] } }
        }
        return { code: 500, message: "published read unavailable", data: null }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const unavailable = await host.call("data_check_metric_support", {
      action: "add", targetMetric: "read_error", missingSources: ["读取失败"], evidenceText: "read_error",
    }, agentFor(thirdSession)) as ToolCallResult
    expect(unavailable.data.decision).toBe("unknown")
    expect((unavailable.data.objective as Record<string, unknown>).status).toBe("unknown")
  })

  it("无指标且无强相关来源时登记 unsupported，阻断目标 SQL 与取消率代理排名，允许覆盖核查和独立指标", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        const search = calls.at(-1)?.body as { query?: string; entityType?: string }
        if (search?.query === "return_rate" && search.entityType !== "Metric") {
          return { code: 200, data: { hits: [
            { assetId: "concept:commerce.metric.return_rate", entityType: "Concept", name: "退货率" },
          ] }, meta: { publishVersion: 42 } }
        }
        return {
          code: 200,
          data: { hits: [{ assetId: "table:product_photos_qty", entityType: "SourceField", name: "product_photos_qty" }] },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        const request = calls.at(-1)?.body as {
          sql: string
          purpose?: string
          datasource?: string
          publishVersion: number
          turnId: string
          objectiveContext: { mode: string; objectives: Array<{ objectiveId: string; status: string }> }
        }
        const sql = request.sql.toLowerCase()
        if (request.objectiveContext.mode !== "general_query") {
          expect(request.objectiveContext.objectives.map(item => item.status)).toContain("unsupported")
        }
        expect(request.publishVersion).toBe(42)
        expect(request.turnId).toBe("turn-1")
        expect(request).not.toHaveProperty("targetMetrics")
        expect(request.datasource).toBe("dw_hive_prod")
        if (sql.includes("return_rate")) {
          return {
            code: 200,
            data: {
              decision: "block", reason: "target_metric_reference:return_rate",
              columns: ["return_rate"], aliases: ["return_rate"], proxySignals: [],
            },
          }
        }
        if (sql.includes("product_category_name") && sql.includes("order_status")) {
          return {
            code: 200,
            data: {
              decision: "block",
              reason: request.purpose === "source-coverage-probe"
                ? "coverage_probe_contains_target_or_proxy_ranking"
                : "possible_proxy_ranking:cancel_status+category+group_or_rank",
              columns: ["product_category_name", "order_status"],
              groupBy: true, ordered: true,
              proxySignals: ["cancel_or_invalid_status", "product_category_dimension", "group_or_ranking"],
            },
          }
        }
        return { code: 200, data: { decision: "allow", reason: "independent_query" } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, issues: [] }, meta: { publishVersion: 42 } }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true, columns: ["cnt"], rows: [["1"]] } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const check = await host.call("data_check_metric_support", {
      action: "add", targetMetric: "return_rate", missingSources: ["退货", "退款", "return", "refund"], evidenceText: "退货率",
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }
    expect(check.data.decision).toBe("unsupported")
    expect(check.data.code).toBe("UNSUPPORTED_METRIC")

    const targetSql = await host.call("data_validate_sql", {
      sql: "SELECT category, return_rate FROM returns",
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown>; error?: { message: string } }
    expect(targetSql.ok).toBe(false)
    expect(targetSql.data.code).toBe("UNSUPPORTED_METRIC")

    const proxySql = `SELECT product_category_name, COUNT(*) AS cancel_rate
      FROM order_items JOIN orders USING(order_id)
      WHERE order_status='canceled' GROUP BY product_category_name ORDER BY cancel_rate DESC`
    const proxy = await host.call("data_run_sql", { sql: proxySql }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }
    expect(proxy.ok).toBe(false)
    expect(proxy.data.code).toBe("UNSUPPORTED_METRIC")
    expect(proxy.data.reason).toContain("possible_proxy_ranking")
    expect((proxy.data.semanticIntent as Record<string, unknown>).columns).toContain("order_status")
    expect(calls.some(c => c.url.includes("/development/execution/execute"))).toBe(false)

    const probe = await host.call("data_run_sql", {
      sql: "SELECT order_status, COUNT(*) AS cnt FROM orders GROUP BY order_status",
      purpose: "source-coverage-probe",
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }
    expect(probe.ok).toBe(true)
    const intentCall = calls.filter(c => c.url.includes("/sql/analyze-intent")).at(-1)
    expect(intentCall?.body).toMatchObject({ purpose: "source-coverage-probe", datasource: "dw_hive_prod" })

    appendUserMessage(ACP_ID, "独立数据问题")
    const generalRegistered = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "独立数据问题",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(generalRegistered, JSON.stringify(generalRegistered)).toMatchObject({ ok: true })
    const independent = await host.call("data_run_sql", {
      sql: "SELECT customer_state, COUNT(*) AS cnt FROM orders GROUP BY customer_state",
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }
    expect(independent, JSON.stringify(independent)).toMatchObject({ ok: true })
    expect(objectiveRequest().objectiveContext).toMatchObject({
      mode: "general_query",
      objectives: [{ objectiveId: "objective:return_rate", status: "suspended",
        gateStatus: "unsupported", targetNames: expect.arrayContaining(["return_rate"]) }],
    })

    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: {
          decision: "block", reason: "target_metric_reference", objectiveId: "objective:return_rate",
          policyId: "metric-policy:return", policyVersion: 7, ruleOrigin: "ontology",
          missingRequirements: ["return_fact: anyOf=[return]"],
          semanticEvidence: [{ bindingId: "binding-1", bindingVersion: 3, scope: "bentity:orders" }],
        } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const explicitOldTarget = await host.call("data_validate_sql", {
      sql: "SELECT COUNT(*) AS return_rate FROM orders",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(explicitOldTarget.ok).toBe(false)
    expect(explicitOldTarget.data).toMatchObject({
      code: "UNSUPPORTED_METRIC", objectiveId: "objective:return_rate", objectiveStatus: "suspended",
      gateStatus: "unsupported", policyVersion: 7, ruleOrigin: "ontology",
      missingRequirements: [expect.stringContaining("return_fact")],
      semanticIntent: { policyVersion: 7, ruleOrigin: "ontology" },
    })

    // 新用户轮次保留 unsupported 档案，但不自动激活；缺少本轮登记时由后端要求上下文。
    advanceTurn(ACP_ID, "继续分析")
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "review", reason: "objective_context_required" } }
      }
      throw new Error(`未预期请求: ${url.pathname}`)
    }
    const nextTurn = await host.call("data_validate_sql", {
      sql: "SELECT category, return_rate FROM returns",
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown> }
    expect(nextTurn.ok).toBe(false)
    expect(nextTurn.data.code).toBe("OBJECTIVE_CONTEXT_REQUIRED")
    expect(activeObjectiveRows()).toEqual([])
    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      expect(state.objectives.get("objective:return_rate")?.status).toBe("suspended")
      expect(state.objectives.get("objective:return_rate")?.sourceAssessment?.status).toBe("unsupported")
    })
  })

  it("后端无法解析 SQL 时返回待审查，不进入 validate/execute", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          data: { hits: [] },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return {
          code: 200,
          data: {
            decision: "parse_error", reason: "sql_parse_failed_requires_review",
            statements: [{ index: 0, kind: "SELECT", parseable: false, readOnly: true }],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_check_metric_support", {
      action: "add", targetMetric: "return_rate", missingSources: ["退货", "refund"], evidenceText: "当前数据目标",
    }, agentFor(GATE_PARSE_ID))
    const result = await host.call("data_validate_sql", {
      sql: "SELECT broken syntax FROM t",
    }, agentFor(GATE_PARSE_ID)) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ data: { code: "SQL_INTENT_REVIEW_REQUIRED" } })
    expect(calls.some(c => c.url.includes("/sql/validate"))).toBe(false)
  })

  it("已登记无来源指标时，not_readonly 交给 validate 的 skippedWrite，不误报指标违规", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return { code: 200, data: { hits: [] }, meta: { publishVersion: 42 } }
      }
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return {
          code: 200,
          data: {
            decision: "block",
            reason: "not_readonly",
            statements: [{ index: 0, kind: "INSERT", readOnly: false, parseable: true }],
          },
        }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return {
          code: 200,
          data: { ok: true, parseable: true, issues: [], guard: { status: "skipped", reason: "write" } },
          meta: { publishVersion: 42 },
        }
      }
      throw new Error(`未预期请求: ${url.pathname}`)
    }
    await host.call("data_check_metric_support", {
      action: "add", targetMetric: "return_rate", missingSources: ["退货", "refund"], evidenceText: "当前数据目标",
    }, agentFor(WRITE_GATE_ID))

    const result = await host.call("data_validate_sql", {
      sql: "insert overwrite table orders select * from returns",
    }, agentFor(WRITE_GATE_ID)) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(true)
    expect(result.data.code).toBeUndefined()
    expect(result.data.guard).toMatchObject({ status: "skipped", reason: "write" })
    expect(calls.filter(call => call.url.includes("/sql/validate"))).toHaveLength(1)
  })

  it("意图判定写场景但 validate 缺少 skippedWrite 时失败关闭", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return { code: 200, data: { hits: [] }, meta: { publishVersion: 42 } }
      }
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return {
          code: 200,
          data: {
            decision: "block",
            reason: "not_readonly",
            statements: [{ index: 0, kind: "INSERT", readOnly: false, parseable: true }],
          },
        }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, issues: [] }, meta: { publishVersion: 42 } }
      }
      throw new Error(`未预期请求: ${url.pathname}`)
    }
    await host.call("data_check_metric_support", {
      action: "add", targetMetric: "return_rate", missingSources: ["退货", "refund"], evidenceText: "当前数据目标",
    }, agentFor(WRITE_MISSING_GUARD_ID))

    const result = await host.call("data_run_sql", {
      sql: "insert overwrite table orders select * from returns",
    }, agentFor(WRITE_MISSING_GUARD_ID)) as { ok: boolean; error?: { code?: string; message?: string } }

    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_SQL_GUARD_UNAVAILABLE")
    expect(result.error?.message).toContain("skippedWrite")
    expect(calls.some(call => call.url.includes("/development/execution/execute"))).toBe(false)
  })

  it("意图分析服务不可用时失败关闭并明确提示，不静默退回正则放行", async () => {
    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return {
          code: 200,
          data: { hits: [] },
          meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
        }
      }
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 500, message: "analyzer unavailable", data: null }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_check_metric_support", {
      action: "add", targetMetric: "return_rate", missingSources: ["退货", "refund"], evidenceText: "当前数据目标",
    }, agentFor(GATE_DOWN_ID))
    const result = await host.call("data_run_sql", {
      sql: "SELECT customer_state, COUNT(*) FROM orders GROUP BY customer_state",
    }, agentFor(GATE_DOWN_ID)) as { ok: boolean; data: Record<string, unknown>; error?: { code: string } }

    expect(result.ok).toBe(false)
    expect(result.data.code).toBe("SQL_INTENT_ANALYSIS_UNAVAILABLE")
    expect(result.error?.code).toBe("E_SQL_GUARD_UNAVAILABLE")
    expect(calls.some(c => c.url.includes("/development/execution/execute"))).toBe(false)
  })
})

describe("data_validate_sql / data_run_sql", () => {
  it("数据源与 datasourceId 一律取会话上下文（选择框），不接受工具参数覆盖", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "independent_query" } }
      }
      return {
      code: 200,
      message: "ok",
      data: {
        ok: false,
        parseable: true,
        publishVersion: 42,
        mode: "enforce",
        statements: [{ index: 0, kind: "SELECT", parseable: true, ok: false }],
        issues: [
          {
            code: "R1_NO_RELATION_PATH",
            severity: "error",
            rule: "R1",
            statementIndex: 0,
            message: "orders 与 sellers 没有关系路径",
            suggestion: "改走 orders.customer_id → customers.id",
            sqlSnippet: "join sellers s on s.seller_id = o.seller_id",
            assetIds: ["bentity:orders"],
            impact: "笛卡尔放大",
          },
        ],
      },
        meta: { publishVersion: 42, currentPublishVersion: 42, stale: false },
      }
    }

    const result = (await host.call(
      "data_validate_sql",
      { sql: "select 1", datasource: "spoofed_source" },
      agentFor(ACP_ID),
    )) as { ok: boolean; data: Record<string, unknown> }
    expect(result.ok).toBe(true)
    expect((result.data.issues as Array<Record<string, unknown>>)[0]?.code).toBe("R1_NO_RELATION_PATH")
    expect(result.data.publishVersion).toBe(42)
    expect(result.data.mode).toBe("enforce")
    // 传了 datasource 也只认上下文里的选中项。
    expect(callBody()).toMatchObject({
      sql: "select 1",
      datasource: "dw_hive_prod",
      datasourceId: 7,
      publishVersion: 42,
    })
  })

  it("validate 成功结果保留 dimensions/filters 语义快照", async () => {
    const dimension = { queryBlockId: "qb-1", fieldId: "field:category", role: "group_dimension",
      semanticStatus: "resolved", concepts: ["concept:dim.category"], bindings: [{ assetId: "binding-dim" }] }
    const filter = { queryBlockId: "qb-1", fieldId: "field:status", role: "filter",
      operator: "IN", valueCode: "canceled", semanticStatus: "value_unmapped", concepts: [], bindings: [] }
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "independent_query",
          dimensions: [dimension], filters: [filter] } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, publishVersion: 42, issues: [] },
          meta: { publishVersion: 42 } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = (await host.call("data_validate_sql", { sql: "select 1" }, agentFor(ACP_ID))) as {
      ok: boolean; data: { semanticIntent?: { dimensions?: unknown[]; filters?: unknown[] } }
    }
    expect(result.ok).toBe(true)
    expect(result.data.semanticIntent?.dimensions).toEqual([dimension])
    expect(result.data.semanticIntent?.filters).toEqual([filter])
  })

  it("run 校验失败仍保留 dimensions/filters 语义证据", async () => {
    const dimensions = [{ column: "product_category_name", role: "group_dimension", semanticStatus: "resolved" }]
    const filters = [{ column: "order_status", operator: "=", valueCode: "canceled", semanticStatus: "resolved" }]
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "independent_query", dimensions, filters } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: false, parseable: true, publishVersion: 42,
          issues: [{ code: "R1", severity: "error", message: "blocked" }] },
          meta: { publishVersion: 42 } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_run_sql", { sql: "select 1" }, agentFor(ACP_ID)) as {
      ok: boolean; data: { semanticIntent?: { dimensions?: unknown[]; filters?: unknown[] } }
    }
    expect(result.ok).toBe(false)
    expect(result.data.semanticIntent?.dimensions).toEqual(dimensions)
    expect(result.data.semanticIntent?.filters).toEqual(filters)
    expect(calls.some(call => call.url.includes("/development/execution/execute"))).toBe(false)
  })

  it("会话没有选中数据源时明确要求先去数据源选择框选数据源", async () => {
    responder = () => {
      throw new Error("不应发起后端请求")
    }
    const missing = (await host.call("data_validate_sql", { sql: "select 1" }, agentFor(NO_DATASOURCE_ID))) as {
      ok: boolean
      error?: { code?: string; message?: string }
    }
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe("E_ARGS")
    expect(missing.error?.message).toContain("E_SQL_DATASOURCE")
    expect(missing.error?.message).toContain("数据源选择框")
  })

  it("数据源缺 engineType 时 fail closed，不猜执行引擎", async () => {
    responder = () => {
      throw new Error("不应发起后端请求")
    }
    const missing = (await host.call("data_run_sql", { sql: "select 1" }, agentFor(NO_ENGINE_ID))) as {
      ok: boolean
      error?: { code?: string; message?: string }
    }
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe("E_ARGS")
    expect(missing.error?.message).toContain("E_SESSION_CONTEXT_INVALID")
  })

  it("只读 SQL 先校验后执行（不可跳过），结果带 validation 标记", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/validate")) {
        return {
          code: 200,
          message: "ok",
          data: { ok: true, parseable: true, publishVersion: 42, mode: "enforce", statements: [{ index: 0, kind: "SELECT", parseable: true, ok: true }], issues: [] },
          meta: { publishVersion: 42 },
        }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, message: "ok", data: { success: true, executionId: "exec_1", status: "SUCCESS", affectedRows: 1, columns: ["c"], rows: [["1"]] } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const result = (await host.call("data_run_sql", { sql: "select 1" }, agentFor(ACP_ID))) as {
      ok: boolean
      data: Record<string, unknown>
    }
    expect(result.ok).toBe(true)
    expect(result.data.validation).toMatchObject({ performed: true, ok: true, source: "data_run_sql" })
    // 顺序：validate 必须早于 execute。
    const validateIndex = calls.findIndex(call => call.url.includes("/sql/validate"))
    const executeIndex = calls.findIndex(call => call.url.includes("/development/execution/execute"))
    expect(validateIndex).toBeGreaterThanOrEqual(0)
    expect(executeIndex).toBeGreaterThan(validateIndex)
  })

  it("校验通过后执行成功，并透传上下文引擎类型与数据源", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/validate")) {
        return {
          code: 200,
          message: "ok",
          data: {
            ok: true,
            parseable: true,
            publishVersion: 42,
            mode: "enforce",
            storageEngine: "kyuubi",
            statements: [{ index: 0, kind: "SELECT", parseable: true, ok: true }],
            issues: [
              {
                code: "R1_WEAK_RELATION_ONLY",
                severity: "warning",
                message: "仅有 business_inference 关系",
              },
            ],
          },
          meta: { publishVersion: 42, warnings: [{ code: "W_PUBLISH_VERSION_STALE", message: "版本落后" }] },
        }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return {
          code: 200,
          message: "ok",
          data: { success: true, executionId: "exec_1", status: "SUCCESS", affectedRows: 3, columns: ["c"], rows: [["1"]] },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const result = (await host.call("data_run_sql", { sql: "select 1" }, agentFor(ACP_ID))) as {
      ok: boolean
      data: Record<string, unknown>
    }
    expect(result.ok).toBe(true)
    expect(result.data.publishVersion).toBe(42)
    expect((result.data.execution as Record<string, unknown>).executionId).toBe("exec_1")
    expect((result.data.issues as Array<Record<string, unknown>>)[0]?.severity).toBe("warning")
    expect((result.data.warnings as Array<Record<string, unknown>>)[0]?.code).toBe("W_PUBLISH_VERSION_STALE")
    // 执行请求带上下文数据源 + 引擎类型（不取 validate 的 storageEngine）。
    const execute = calls.find(call => call.url.includes("/development/execution/execute"))
    expect(execute?.method).toBe("POST")
    expect(execute?.body).toMatchObject({ engineType: "hive", datasources: ["dw_hive_prod"] })
  })

  it("error 级 issue 不执行；连续 3 次后第 4 次返回 E_REPAIR_LIMIT", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "independent_query" } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return {
          code: 200,
          message: "ok",
          data: {
            ok: false,
            parseable: true,
            publishVersion: 42,
            mode: "enforce",
            statements: [{ index: 0, kind: "SELECT", parseable: true, ok: false }],
            issues: [{ code: "R1_JOIN_PAIR_MISMATCH", severity: "error", message: "join 列对不匹配" }],
          },
          meta: { publishVersion: 42 },
        }
      }
      throw new Error(`不应执行: ${url.pathname}`)
    }

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const rejected = (await host.call("data_run_sql", { sql: "select 1" }, agentFor(ACP_ID))) as {
        ok: boolean
        data: Record<string, unknown>
        error?: { code?: string }
      }
      expect(rejected.ok).toBe(false)
      expect(rejected.error?.code).toBe("E_SQL_ONTOLOGY_BLOCKED")
      expect((rejected.data.repair as Record<string, unknown>).attempts).toBe(attempt)
      expect((rejected.data.issues as Array<Record<string, unknown>>)[0]?.code).toBe("R1_JOIN_PAIR_MISMATCH")
    }

    const limited = (await host.call("data_run_sql", { sql: "select 1" }, agentFor(ACP_ID))) as {
      ok: boolean
      error?: { code?: string; message?: string }
    }
    expect(limited.ok).toBe(false)
    expect(limited.error?.code).toBe("E_REPAIR_LIMIT")
    expect(limited.error?.message).toContain("用户")
    expect(calls.some(call => call.url.includes("/development/execution/execute"))).toBe(false)
  })
})

describe("写场景（后端 AST/守卫显式标记跳过，交由 Ranger 鉴权）", () => {
  const skippedWriteValidation = {
    code: 200,
    data: {
      ok: true,
      parseable: true,
      issues: [],
      guard: { status: "skipped", reason: "write", statementIndexes: [0] },
    },
    meta: { publishVersion: 42 },
  }

  it("data_validate_sql 仍调用后端 validate，并透传权威 guard=skippedWrite", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "block", reason: "not_readonly", statements: [{ index: 0, kind: "INSERT", readOnly: false, parseable: true }] } }
      }
      if (url.pathname.endsWith("/sql/validate")) return skippedWriteValidation
      throw new Error(`未预期请求: ${url.pathname}`)
    }
    const result = (await host.call(
      "data_validate_sql",
      { sql: "insert overwrite table dwd_orders select * from ods_orders" },
      agentFor(WRITE_ID),
    )) as { ok: boolean; data: Record<string, unknown> }

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
    expect((result.data.guard as Record<string, unknown>).status).toBe("skipped")
    expect((result.data.guard as Record<string, unknown>).reason).toBe("write")
    expect(result.data.issues).toEqual([])
    expect(calls.filter(call => call.url.includes("/sql/validate"))).toHaveLength(1)
    expect(calls.filter(call => call.url.includes("/sql/analyze-intent"))).toHaveLength(1)
  })

  it("data_run_sql 以后端 skippedWrite 为准跳过本体修复循环，再执行", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "block", reason: "not_readonly", statements: [{ index: 0, kind: "UPDATE", readOnly: false, parseable: true }] } }
      }
      if (url.pathname.endsWith("/sql/validate")) return skippedWriteValidation
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, message: "ok", data: { success: true, executionId: "exec_w1", status: "SUCCESS", affectedRows: 10 } }
      }
      throw new Error(`未预期请求: ${url.pathname}`)
    }

    const result = (await host.call(
      "data_run_sql",
      { sql: "update dwd_orders set status = 'paid' where id = 1" },
      agentFor(WRITE_ID),
    )) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(true)
    expect((result.data.guard as Record<string, unknown>).status).toBe("skipped")
    expect(String(result.data.guardNotice)).toContain("Ranger")
    expect(calls.filter(call => call.url.includes("/sql/validate"))).toHaveLength(1)
    const execute = calls.find(call => call.url.includes("/development/execution/execute"))
    expect(execute?.body).toMatchObject({ engineType: "hive", datasources: ["dw_hive_prod"] })
  })

  it("写语句若仍返回 409，按执行失败交还用户且不计修复次数", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "block", reason: "not_readonly", statements: [{ index: 0, kind: "DELETE", readOnly: false, parseable: true }] } }
      }
      if (url.pathname.endsWith("/sql/validate")) return skippedWriteValidation
      if (url.pathname.endsWith("/development/execution/execute")) {
        return {
          code: 409,
          message: "blocked",
          data: {
            errorCode: "E_SQL_ONTOLOGY_BLOCKED",
            issues: [{ code: "R0_GUARD_UNAVAILABLE", severity: "error", message: "legacy guard" }],
          },
        }
      }
      throw new Error(`未预期请求: ${url.pathname}`)
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const rejected = (await host.call(
        "data_run_sql",
        { sql: "delete from dwd_orders where id = 1" },
        agentFor(WRITE_ID),
      )) as { ok: boolean; data: Record<string, unknown>; error?: { code?: string; message?: string } }

      expect(rejected.ok).toBe(false)
      expect(rejected.error?.code).toBe("E_SQL_ONTOLOGY_BLOCKED")
      expect(rejected.error?.message).toContain("Ranger")
      // 不计入只读修复循环，也不会退化成 E_REPAIR_LIMIT。
      expect(rejected.data.repair).toBeUndefined()
      expect((rejected.data.guard as Record<string, unknown>).status).toBe("skipped")
    }
    expect(calls.filter(call => call.url.includes("/sql/validate"))).toHaveLength(4)
  })
})

interface ToolCallResult {
  ok: boolean
  data: Record<string, unknown>
  error?: { code?: string; message?: string }
}

function supportSearchResponder(url: URL): unknown {
  if (url.pathname.endsWith("/search/resources")) {
    const request = calls.at(-1)?.body as { query?: string; entityType?: string } | undefined
    const names: Record<string, string> = { return_rate: "退货率", cancel_rate: "取消率" }
    const query = request?.query ?? ""
    const name = names[query]
    const hits = request?.entityType === "Metric" || !name ? [] : [{
      assetId: `concept:commerce.metric.${query}`, entityType: "Concept", name,
    }]
    return { code: 200, data: { hits }, meta: { publishVersion: 42 } }
  }
  if (url.pathname.endsWith("/assets/published")) {
    const names: Record<string, string> = { return_rate: "退货率", cancel_rate: "取消率" }
    const ids = url.searchParams.get("assetIds")?.split(",") ?? []
    return { code: 200, data: { publishVersion: 42, records: ids.flatMap(assetId => {
      const code = assetId.split(".").at(-1) ?? ""
      const name = names[code]
      return name ? [{ assetId, entityType: "Concept", name,
        payload: { canonicalName: name, aliases: [] } }] : []
    }) } }
  }
  if (url.pathname.endsWith("/sql/analyze-intent")) {
    return { code: 200, data: { decision: "allow", reason: "independent_query" } }
  }
  throw new Error(`unexpected path ${url.pathname}`)
}

async function registerObjective(
  target: string,
  evidenceText: string,
  extra: Record<string, unknown> = {},
  id = ACP_ID,
): Promise<ToolCallResult> {
  return await host.call("data_check_metric_support", {
    action: "add",
    targetMetric: target,
    missingSources: ["退货", "refund"],
    evidenceText,
    ...extra,
  }, agentFor(id)) as ToolCallResult
}

describe("多目标会话状态与防伪造证据", () => {
  it("跨 turn 保留并继续/切换/并存目标，记录来源与激活审计，general_query 挂起旧目标", async () => {
    setUserMessages(ACP_ID, ["我要看退货率和取消率"])
    responder = supportSearchResponder
    const returned = await registerObjective("return_rate", "退货率")
    const cancelled = await registerObjective("cancel_rate", "取消率")
    expect(returned.data.decision).toBe("unsupported")
    expect(cancelled.data.decision).toBe("unsupported")
    const returnId = String((returned.data.objective as Record<string, unknown>).objectiveId)
    const cancelId = String((cancelled.data.objective as Record<string, unknown>).objectiveId)
    expect(returnId).not.toBe(cancelId)
    const registeredContext = (cancelled.data.objectiveContext as { objectives: Array<Record<string, unknown>> }).objectives
    expect(registeredContext).toHaveLength(2)
    expect(registeredContext.map(row => row.userMessageEvidence)).toEqual(["退货率", "取消率"])

    advanceTurn(ACP_ID, "那继续退货率")
    const continued = await host.call("data_check_metric_support", {
      action: "continue", objectiveId: returnId, evidenceText: "继续退货率",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(continued.ok).toBe(true)
    expect(continued.data.decision).toBe("unsupported")
    expect((continued.data.objective as Record<string, unknown>).sourceTurnId).toBe("turn-1")
    expect((continued.data.objective as Record<string, unknown>).userMessageEvidence).toBe("退货率")
    expect(((continued.data.objectiveContext as { objectives: Array<Record<string, unknown>> }).objectives).map(row => row.objectiveId)).toEqual([returnId])

    advanceTurn(ACP_ID, "改问取消率")
    const switched = await host.call("data_check_metric_support", {
      action: "switch", objectiveId: returnId, targetMetric: "cancel_rate", evidenceText: "改问取消率",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(switched.ok).toBe(true)
    expect(((switched.data.objectiveContext as { objectives: Array<Record<string, unknown>> }).objectives).map(row => row.objectiveId)).toEqual([cancelId])
    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      expect(state.objectives.get(returnId)?.status).toBe("suspended")
      expect(state.objectives.get(returnId)?.suspendedFromStatus).toBe("unsupported")
      expect(state.objectives.get(cancelId)?.status).toBe("unsupported")
    })

    advanceTurn(ACP_ID, "顺便也看退货率和取消率")
    const addedAgain = await host.call("data_check_metric_support", {
      action: "add", targetMetric: "return_rate", evidenceText: "退货率",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(addedAgain.ok).toBe(true)
    const continuedCancel = await host.call("data_check_metric_support", {
      action: "continue", objectiveId: cancelId, evidenceText: "顺便也看退货率和取消率",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(continuedCancel.ok).toBe(true)
    expect(((continuedCancel.data.objectiveContext as { objectives: Array<Record<string, unknown>> }).objectives).map(row => row.objectiveId).sort()).toEqual([cancelId, returnId].sort())

    const ambiguousGeneral = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "顺便也看退货率和取消率",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(ambiguousGeneral.ok).toBe(false)
    expect(ambiguousGeneral.data.code).toBe("GENERAL_QUERY_NOT_EXPLICIT")
    // 被拒绝的 general_query 不得改变当前目标模式。
    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      expect(state.turnMode).toBe("objectives")
      expect(state.generalQuery).toBeUndefined()
      expect(activeObjectives(state)).toHaveLength(2)
    })

    appendUserMessage(ACP_ID, "查询客户城市分布")
    const independent = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "查询客户城市分布",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(independent.ok).toBe(true)
    expect(independent.data.objectiveContext).toMatchObject({
      mode: "general_query",
      objectives: expect.arrayContaining([
        expect.objectContaining({ objectiveId: returnId, status: "suspended", gateStatus: "unsupported" }),
        expect.objectContaining({ objectiveId: cancelId, status: "suspended", gateStatus: "unsupported" }),
      ]),
    })
    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      expect(state.turnMode).toBe("general_query")
      expect(state.objectives.get(returnId)?.activationHistory.map(item => item.action)).toEqual(["add", "continue", "add"])
      expect(state.objectives.get(cancelId)?.activationHistory.map(item => item.action)).toEqual(["add", "switch", "continue"])
      expect(state.objectives.get(returnId)?.sourceAssessment?.publishVersion).toBe(42)
      expect(state.objectives.get(returnId)?.sourceAssessment?.missingSources).toContain("refund")
    })
  })

  it("无关片段不能用于 switch，继续等顺承词不能登记 general_query，且 active 目标不变", async () => {
    setUserMessages(ACP_ID, ["请分析退货率"])
    responder = supportSearchResponder
    const returned = await registerObjective("return_rate", "退货率")
    const returnId = String((returned.data.objective as Record<string, unknown>).objectiveId)
    responder = supportSearchResponder

    appendUserMessage(ACP_ID, "查询客户分布")
    const switched = await host.call("data_check_metric_support", {
      action: "switch", objectiveId: returnId, targetMetric: "cancel_rate", evidenceText: "客户分布",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(switched.ok).toBe(false)
    expect(switched.data.code).toBe("OBJECTIVE_TARGET_NOT_IN_EVIDENCE")
    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      expect(state.objectives.get(returnId)?.status).toBe("unsupported")
      expect(activeObjectives(state).map(item => item.objectiveId)).toEqual([returnId])
    })

    appendUserMessage(ACP_ID, "查询客户分布，不要看取消率")
    const mixedEvidence = await host.call("data_check_metric_support", {
      action: "switch", objectiveId: returnId, targetMetric: "cancel_rate", evidenceText: "查询客户分布",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(mixedEvidence.ok).toBe(false)
    expect(mixedEvidence.data.code).toBe("OBJECTIVE_TARGET_NOT_IN_EVIDENCE")
    await runWithAgent(agentFor(ACP_ID), async () => {
      expect(activeObjectives(dataState(agentFor(ACP_ID)))).toHaveLength(1)
    })

    for (const [message, evidence] of [
      ["查询客户分布，不看取消率", "查询客户分布，不看取消率"],
      ["查询客户分布，取消率除外", "查询客户分布，取消率除外"],
    ] as const) {
      appendUserMessage(ACP_ID, message)
      const excluded = await host.call("data_check_metric_support", {
        action: "switch", objectiveId: returnId, targetMetric: "cancel_rate", evidenceText: evidence,
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(excluded.ok).toBe(false)
      expect(excluded.data.code).toBe("OBJECTIVE_TARGET_NOT_IN_EVIDENCE")
      await runWithAgent(agentFor(ACP_ID), async () => {
        expect(activeObjectives(dataState(agentFor(ACP_ID)))).toHaveLength(1)
      })
    }

    appendUserMessage(ACP_ID, "请分析当前数据目标")
    const oldEvidenceOnly = await host.call("data_check_metric_support", {
      action: "continue", objectiveId: returnId, evidenceText: "当前数据目标",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(oldEvidenceOnly.ok).toBe(false)
    expect(oldEvidenceOnly.data.code).toBe("OBJECTIVE_TARGET_NOT_IN_EVIDENCE")

    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      const objective = state.objectives.get(returnId)
      if (objective) objective.targetNames = ["退货比例"]
    })
    appendUserMessage(ACP_ID, "退货比例")
    const aliasGeneral = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "退货比例",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(aliasGeneral.ok).toBe(false)
    expect(aliasGeneral.data.code).toBe("GENERAL_QUERY_NOT_EXPLICIT")

    appendUserMessage(ACP_ID, "继续")
    const general = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "继续",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(general.ok).toBe(false)
    expect(general.data.code).toBe("GENERAL_QUERY_NOT_EXPLICIT")
    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      expect(state.turnMode).toBe("objectives")
      expect(activeObjectives(state)).toHaveLength(1)
    })
  })

  it("疑问、否定、转折和多目标原话不能登记 general_query", async () => {
    setUserMessages(ACP_ID, ["我想看客户分布，但是不要看退货率"])
    responder = supportSearchResponder
    const result = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "客户分布",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.data.code).toBe("GENERAL_QUERY_NOT_EXPLICIT")
    await runWithAgent(agentFor(ACP_ID), async () => {
      const state = dataState(agentFor(ACP_ID))
      expect(state.turnMode).toBeUndefined()
      expect(state.generalQuery).toBeUndefined()
    })
  })

  it("伪造 evidence、仅传 objectiveId/purpose 或在 switch 中引用历史消息均不能改变 active 目标", async () => {
    setUserMessages(ACP_ID, ["请分析退货率"])
    responder = supportSearchResponder
    const returned = await registerObjective("return_rate", "退货率")
    const returnId = String((returned.data.objective as Record<string, unknown>).objectiveId)

    const forged = await host.call("data_check_metric_support", {
      action: "switch", objectiveId: returnId, targetMetric: "cancel_rate", evidenceText: "用户要求改问取消率",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(forged.ok).toBe(false)
    expect(forged.data.code).toBe("OBJECTIVE_EVIDENCE_NOT_FOUND")
    expect(forged.data.needsClarification).toBe(true)
    const unchangedContext = (returned.data.objectiveContext as { objectives: Array<Record<string, unknown>> }).objectives
    expect(unchangedContext.map(row => row.objectiveId)).toEqual([returnId])

    const idOnly = await host.call("data_check_metric_support", {
      action: "continue", objectiveId: returnId, evidenceText: "不存在的原话", purpose: "source-coverage-probe",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(idOnly.ok).toBe(false)
    expect(idOnly.data.code).toBe("OBJECTIVE_EVIDENCE_NOT_FOUND")

    advanceTurn(ACP_ID, "继续")
    const historicalSwitch = await host.call("data_check_metric_support", {
      action: "switch", objectiveId: returnId, targetMetric: "cancel_rate", evidenceText: "退货率",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(historicalSwitch.ok).toBe(false)
    expect(historicalSwitch.data.code).toBe("OBJECTIVE_EVIDENCE_NOT_FOUND")
    expect(activeObjectiveRows()).toEqual([])

    // 即使工具参数声称 coverage，也不会自行激活或切换目标。
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "review", reason: "objective_context_required" } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const analyze = await host.call("data_validate_sql", {
      sql: "SELECT order_status, COUNT(*) FROM orders GROUP BY order_status", purpose: "source-coverage-probe",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(analyze, JSON.stringify(analyze)).toMatchObject({ ok: false, data: { code: "OBJECTIVE_CONTEXT_REQUIRED" } })
    expect(objectiveRequest().purpose).toBe("source-coverage-probe")
  })

  it("没有可靠用户消息事件时返回澄清，不接受模型提供的原文", async () => {
    const agent = agentFor(ACP_ID)
    const noEventsAgent = { session: { header: agent.session.header } }
    const result = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "任意伪造原话",
    }, noEventsAgent) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.data.code).toBe("USER_MESSAGE_EVIDENCE_UNAVAILABLE")
    await runWithAgent(agent, async () => {
      const state = dataState(agent)
      expect(state.turnMode).toBeUndefined()
      expect(state.generalQuery).toBeUndefined()
    })
  })

  it("合成 agent.inject 上下文不是用户证据", async () => {
    userMessages.set(ACP_ID, [{ id: "inject-1", text: "用户改问取消率", kind: "agent.inject" }])
    responder = supportSearchResponder
    const result = await registerObjective("cancel_rate", "取消率")
    expect(result.ok).toBe(false)
    expect(result.data.code).toBe("CURRENT_USER_MESSAGE_UNAVAILABLE")
  })

  it("重新核查 unknown 保留已有 unsupported 状态、版本和来源证据", async () => {
    setUserMessages(ACP_ID, ["请分析退货率"])
    responder = supportSearchResponder
    const unsupported = await registerObjective("return_rate", "退货率")
    const objective = unsupported.data.objective as Record<string, unknown>
    const originalAssessment = objective.sourceAssessment as Record<string, unknown>
    const returnId = String(objective.objectiveId)

    responder = url => {
      if (url.pathname.endsWith("/search/resources")) {
        return { code: 500, message: "search unavailable", data: null }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    advanceTurn(ACP_ID, "再查一次退货率")
    const rechecked = await host.call("data_check_metric_support", {
      action: "continue", objectiveId: returnId, evidenceText: "再查一次退货率", recheck: true,
      missingSources: ["退货", "refund"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(rechecked.ok, JSON.stringify(rechecked)).toBe(true)
    expect(rechecked.data.decision).toBe("unsupported")
    expect(rechecked.data.preservedUnsupported).toBe(true)
    expect((rechecked.data.objective as Record<string, unknown>).status).toBe("unsupported")
    expect((rechecked.data.objective as Record<string, unknown>).sourceAssessment).toMatchObject(originalAssessment)
  })
})

describe("每次 validate/run 强制 objectiveContext", () => {
  it("从未调用 metric_support 且 gaps 为空时，validate 和 run 仍发送空目标并接受后端 context_required review", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "review", reason: "objective_context_required" } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, issues: [] } }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }

    const validated = await host.call("data_validate_sql", {
      sql: "SELECT 1",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok).toBe(false)
    expect(validated.data.code).toBe("OBJECTIVE_CONTEXT_REQUIRED")
    expect(activeObjectiveRows()).toEqual([])
    expect(objectiveRequest().objectiveContext).toEqual({ mode: "objectives", objectives: [] })

    const executed = await host.call("data_run_sql", {
      sql: "SELECT 1",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(executed.ok).toBe(false)
    expect(executed.data.code).toBe("OBJECTIVE_CONTEXT_REQUIRED")
    const intents = calls.filter(call => call.url.includes("/sql/analyze-intent"))
    expect(intents).toHaveLength(2)
    for (const call of intents) {
      expect(call.body).toMatchObject({
        publishVersion: 42,
        turnId: "turn-1",
        datasource: "dw_hive_prod",
        objectiveContext: { mode: "objectives", objectives: [] },
      })
      expect(call.body).not.toHaveProperty("targetMetrics")
    }
    expect(calls.some(call => call.url.includes("/sql/validate"))).toBe(false)
    expect(calls.some(call => call.url.includes("/development/execution/execute"))).toBe(false)
  })

  it("objective_unchecked 与 unresolved 分别返回精确的待审查码，不本地放行", async () => {
    for (const [reason, code] of [
      ["objective_unchecked:return_rate", "OBJECTIVE_UNCHECKED_REVIEW_REQUIRED"],
      ["unresolved:unqualified_column", "SQL_INTENT_UNRESOLVED_REFERENCE"],
    ] as const) {
      responder = url => {
        if (url.pathname.endsWith("/sql/analyze-intent")) {
          return { code: 200, data: { decision: "review", reason } }
        }
        throw new Error(`unexpected path ${url.pathname}`)
      }
      const result = await host.call("data_run_sql", {
        sql: "SELECT status FROM orders",
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok).toBe(false)
      expect(result.data.code).toBe(code)
      expect(result.data.clarificationRequired, reason).toBe(true)
      expect(result.data.nextAction, reason).toBe("clarify")
    }
  })

  it("review 保留 semanticEvidence、unresolvedReferences 与 missingConcepts", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return {
          code: 200,
          data: {
            decision: "review",
            reason: "ambiguous:multiple_concept_bindings",
            objectiveId: "objective:return_rate",
            semanticEvidence: { queryBlockId: "select-1", role: "candidate_measure", bindingId: "binding-1" },
            unresolvedReferences: [{ column: "status", reason: "ambiguous" }],
            missingConcepts: [{ targetRaw: "退货率" }],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_validate_sql", {
      sql: "SELECT status FROM orders",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.data.code).toBe("SQL_INTENT_AMBIGUOUS")
    expect(result.data.clarificationRequired).toBe(true)
    expect(result.data.nextAction).toBe("clarify")
    expect(String(result.data.instruction)).toContain("data_clarification(action=create")
    expect(result.data.semanticEvidence).toMatchObject({ queryBlockId: "select-1", bindingId: "binding-1" })
    expect(result.data.unresolvedReferences).toHaveLength(1)
    expect(result.data.missingConcepts).toHaveLength(1)
  })
})

describe("data-agent 闭环会话对接（v1.27）", () => {
  it("validate 自动建立服务端会话、同步目标状态并绑定已确认计划，analyze 携带完整闭环字段", async () => {
    setUserMessages(ACP_ID, ["请分析退货率"])
    responder = supportSearchResponder
    const reg = await registerObjective("return_rate", "退货率")
    expect(reg.data.decision).toBe("unsupported")
    const objectiveId = String((reg.data.objective as Record<string, unknown>).objectiveId)
    // 闭环会话在真正预检前保持懒加载；metric_support 只改本地核查档案。
    expect(calls.some(call => call.url.includes("/sqlguard/sessions"))).toBe(false)

    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "block", reason: "target_metric_reference:return_rate" } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, issues: [] }, meta: { publishVersion: 42 } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_validate_sql", {
      sql: "SELECT return_rate FROM returns",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.data.code).toBe("UNSUPPORTED_METRIC")

    const analyze = calls.find(call => call.url.endsWith("/sql/analyze-intent"))
    expect(analyze?.body).toMatchObject({
      sessionContextId: expect.stringContaining("ctx-test-"),
      attemptId: expect.stringMatching(/^turn-1-a-/),
      objectiveRevision: 2,
      planId: expect.stringContaining("plan-test-"),
      planVersion: 1,
      planHash: expect.stringContaining("hash-test-"),
    })
    expect(analyze?.body).not.toHaveProperty("objectiveBindings")

    const transition = calls.find(call => call.url.includes(`/objectives/${encodeURIComponent(objectiveId)}/transitions`))
    expect(transition?.body).toMatchObject({ toStatus: "unsupported", objectiveRevision: 1 })
    const objectiveConfirm = calls.find(call => call.url.includes(`/objectives/${encodeURIComponent(objectiveId)}/confirmations`))
    expect(objectiveConfirm?.body).toMatchObject({
      confirmationId: expect.stringMatching(/^agent-uc-/),
      objectiveRevision: "2",
    })
    const planCreate = calls.find(call => /\/sqlguard\/plans\/[^/]+$/.test(call.url) && call.method === "POST")
    expect(planCreate?.body).toMatchObject({
      objectiveId,
      objectiveRevision: 2,
      publishVersion: 42,
      metric: { conceptId: "return_rate", origin: "user_explicit" },
    })
    const planConfirm = calls.find(call => call.url.includes("/plans/") && call.url.includes("/confirmations"))
    expect(planConfirm?.body).toMatchObject({
      expectedPlanHash: expect.stringContaining("hash-test-"),
      confirmationId: expect.stringMatching(/^agent-uc-/),
      confirmedObjectiveRevisions: ["2"],
    })
  })

  it("多目标走 objectiveBindings，执行请求按聚合分析不携带顶层计划字段", async () => {
    setUserMessages(ACP_ID, ["我要看退货率和取消率"])
    responder = supportSearchResponder
    await registerObjective("return_rate", "退货率")
    await registerObjective("cancel_rate", "取消率")

    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "independent_query",
          statements: [{ index: 0, kind: "SELECT", readOnly: true, parseable: true }] } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, issues: [] }, meta: { publishVersion: 42 } }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true, executionId: "exec_multi", columns: ["cnt"], rows: [["1"]] } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_run_sql", {
      sql: "SELECT COUNT(*) AS cnt FROM orders",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })

    const analyze = calls.find(call => call.url.endsWith("/sql/analyze-intent"))
    const intentBody = analyze?.body as Record<string, unknown>
    expect(Array.isArray(intentBody.objectiveBindings)).toBe(true)
    expect(intentBody.objectiveBindings as unknown[]).toHaveLength(2)
    expect(intentBody).not.toHaveProperty("planId")
    expect(intentBody).not.toHaveProperty("objectiveRevision")
    expect((intentBody.objectiveBindings as Array<Record<string, unknown>>)[0]).toMatchObject({
      objectiveRevision: 2,
      planId: expect.stringContaining("plan-test-"),
      planVersion: 1,
      planHash: expect.stringContaining("hash-test-"),
      statementIndexes: [],
    })

    const execute = calls.find(call => call.url.endsWith("/development/execution/execute"))
    expect(execute?.body).toMatchObject({
      sessionContextId: intentBody.sessionContextId,
      attemptId: intentBody.attemptId,
      turnId: "turn-1",
      publishVersion: 42,
      sqlHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect(execute?.body).not.toHaveProperty("planId")
    expect(execute?.body).not.toHaveProperty("objectiveRevision")
  })

  it("general_query 切换后端会话模式且不绑定目标/计划", async () => {
    setUserMessages(ACP_ID, ["请分析退货率"])
    responder = supportSearchResponder
    const reg = await registerObjective("return_rate", "退货率")
    expect(reg.data.decision).toBe("unsupported")

    appendUserMessage(ACP_ID, "查询客户城市分布")
    const general = await host.call("data_check_metric_support", {
      action: "general_query", evidenceText: "查询客户城市分布",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(general.ok).toBe(true)

    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "independent_query" } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, issues: [] }, meta: { publishVersion: 42 } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_validate_sql", {
      sql: "SELECT city, COUNT(*) FROM customers GROUP BY city",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)

    const modeCall = calls.find(call => /\/sessions\/[^/]+\/mode$/.test(call.url))
    expect(modeCall?.body).toMatchObject({ mode: "general_query", reason: "查询客户城市分布" })
    const analyze = calls.find(call => call.url.endsWith("/sql/analyze-intent"))
    const intentBody = analyze?.body as Record<string, unknown>
    expect(intentBody.sessionContextId).toEqual(expect.stringContaining("ctx-test-"))
    expect(intentBody).not.toHaveProperty("planId")
    expect(intentBody).not.toHaveProperty("objectiveBindings")
  })

  it("后端 objectives 会话无目标时映射为 objective_context_required 而非静默放行", async () => {
    setUserMessages(ACP_ID, ["SELECT 1"])
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 409, message: "query_context_conflict: objectives 会话没有目标" }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_validate_sql", { sql: "SELECT 1" }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.data.code).toBe("OBJECTIVE_CONTEXT_REQUIRED")
    expect(calls.some(call => call.url.includes("/sql/validate"))).toBe(false)
  })

  it("探查 run_sql 登记 probeId 并在执行请求中携带同一会话/目标/计划与 attempt", async () => {
    setUserMessages(ACP_ID, ["请分析退货率"])
    responder = supportSearchResponder
    const reg = await registerObjective("return_rate", "退货率")
    const objectiveId = String((reg.data.objective as Record<string, unknown>).objectiveId)

    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "coverage_probe",
          statements: [{ index: 0, kind: "SELECT", readOnly: true, parseable: true }] } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        return { code: 200, data: { ok: true, parseable: true, issues: [] }, meta: { publishVersion: 42 } }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true, executionId: "exec_probe" } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_run_sql", {
      sql: "SELECT COUNT(*) AS cnt FROM orders",
      purpose: "source-coverage-probe",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })

    const probeCall = calls.find(call => /\/sqlguard\/probes\/[^/]+$/.test(call.url) && call.method === "POST")
    expect(probeCall?.body).toMatchObject({
      objectiveId,
      purpose: "source-coverage-probe",
      planHash: expect.stringContaining("hash-test-"),
    })
    const execute = calls.find(call => call.url.endsWith("/development/execution/execute"))
    expect(execute?.body).toMatchObject({
      probeId: expect.stringContaining("probe-test-"),
      purpose: "source-coverage-probe",
      sessionContextId: expect.stringContaining("ctx-test-"),
      attemptId: expect.stringMatching(/^turn-1-a-/),
      planId: expect.stringContaining("plan-test-"),
      planHash: expect.stringContaining("hash-test-"),
    })
  })
})

describe("语义归一与来源推荐工具", () => {
  it("data_normalize_semantics 透传固定版本、会话与参数，并显式暴露 stale/complete=false/unknownTerms", async () => {
    setUserMessages(ACP_ID, ["上个月华东地区已支付订单的 GMV Top 10"])
    responder = url => {
      if (url.pathname.endsWith("/semantic/normalize")) {
        return {
          code: 200,
          message: "ok",
          data: {
            publishVersion: 42,
            currentPublishVersion: 43,
            stale: true,
            normalizedText: "上个月华东地区已支付订单的 gmv top 10",
            concepts: [{ conceptId: "concept:trade.gmv", conceptKind: "metric" }],
            candidateMetrics: [{ metricId: "metric:dw/gmv", conceptId: "concept:trade.gmv" }],
            dimensions: [],
            scope: { domainIds: ["bdomain:trade"] },
            bindings: [],
            literalCandidates: ["华东"],
            ambiguities: [],
            unknownTerms: ["华东大区"],
            resourceCandidates: [],
            warnings: ["resource_search_failed: timeout"],
            complete: false,
          },
          meta: {
            publishVersion: 42,
            currentPublishVersion: 43,
            stale: true,
            warnings: [{ code: "W_SEMANTIC_NORMALIZATION", message: "resource_search_failed: timeout" }],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_normalize_semantics", {
      text: "上个月华东地区已支付订单的 GMV Top 10",
      terms: ["GMV", "华东", "已支付"],
      limit: 20,
      filters: { layers: "dwd,dws" },
      includeResourceCandidates: true,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const normalizeCall = calls.find(call => call.url.endsWith("/semantic/normalize"))
    expect(normalizeCall?.body).toMatchObject({
      publishVersion: 42,
      sessionContextId: expect.stringContaining("ctx-test-"),
      text: "上个月华东地区已支付订单的 GMV Top 10",
      terms: ["GMV", "华东", "已支付"],
      limit: 20,
      filters: { layers: "dwd,dws" },
      includeResourceCandidates: true,
    })
    expect(calls.filter(call => /\/sqlguard\/sessions$/.test(call.url) && call.method === "POST")).toHaveLength(1)
    expect(result.data.complete).toBe(false)
    expect(result.data.ambiguities).toEqual([])
    expect(result.data.unknownTerms).toEqual(["华东大区"])
    expect(result.data.stale).toBe(true)
    expect(String(result.data.versionNotice)).toContain("42")
    expect(String(result.data.versionNotice)).toContain("43")
    expect(String(result.data.incompleteNotice)).toContain("complete=false")
    expect(String(result.data.evidenceNotice)).toContain("不代表目标已确认或来源完整")
    expect(result.data.warnings).toEqual([
      { code: "W_SEMANTIC_NORMALIZATION", message: "resource_search_failed: timeout" },
    ])
  })

  it("data_normalize_semantics 校验 text/terms 与长度限制，参数错误不发请求", async () => {
    setUserMessages(ACP_ID, ["请分析 GMV"])
    responder = () => {
      throw new Error("不应发起后端请求")
    }
    const empty = await host.call("data_normalize_semantics", {}, agentFor(ACP_ID)) as ToolCallResult
    expect(empty.ok).toBe(false)
    expect(empty.error?.code).toBe("E_ARGS")
    expect(empty.error?.message).toContain("text 与 terms 至少提供一个")
    const tooMany = await host.call("data_normalize_semantics", {
      terms: Array.from({ length: 65 }, (_, index) => `term-${index}`),
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(tooMany.ok).toBe(false)
    expect(tooMany.error?.code).toBe("E_ARGS")
    const tooLong = await host.call("data_normalize_semantics", {
      terms: ["x".repeat(201)],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(tooLong.ok).toBe(false)
    expect(tooLong.error?.code).toBe("E_ARGS")
    expect(calls.some(call => call.url.endsWith("/semantic/normalize"))).toBe(false)
  })

  it("data_recommend_sources 透传目标/维度/scope 并保留 ambiguity、截断与阻塞信息", async () => {
    setUserMessages(ACP_ID, ["请分析 GMV 按地区"])
    responder = url => {
      if (url.pathname.endsWith("/semantic/source-recommendations")) {
        return {
          code: 200,
          message: "ok",
          data: {
            publishVersion: 42,
            recommendations: [
              {
                rank: 1, sourceType: "metric", assetId: "metric:dw/gmv", tableId: null,
                fieldIds: ["table:dw/orders/paid_amount"], matchReasons: ["固定发布版明确指定的 Metric"],
                evidenceRefs: ["metric:dw/gmv"], coverageStatus: "declared",
                policyIds: ["policy:gmv"], requirementIds: ["req:1"], grain: null,
                missingConcepts: [], blockingReasons: [], warnings: [],
                freshness: null, assetVersion: 3, contentHash: "hash-metric",
              },
              {
                rank: 2, sourceType: "table", assetId: "table:dw/dws_gmv_daily", tableId: "table:dw/dws_gmv_daily",
                fieldIds: [], matchReasons: ["字段绑定覆盖目标: concept:gmv"],
                evidenceRefs: [], coverageStatus: "partial", policyIds: [], requirementIds: [],
                grain: "day", missingConcepts: ["concept:region"],
                blockingReasons: ["missing_required_concepts:concept:region"],
                warnings: ["no_policy_authority: 缺少 Policy/业务确认"],
                freshness: null, assetVersion: 1, contentHash: "hash-table",
              },
            ],
            ambiguities: [{
              type: "source", target: "concept:gmv", candidateIds: ["table:a", "table:b"],
              message: "存在多个可覆盖必要口径的物理实现，不能自动取第一项",
            }],
            warnings: ["recommendations_truncated: 仅返回前 5 个候选"],
            complete: false,
            truncated: true,
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_recommend_sources", {
      metricId: "metric:dw/gmv",
      dimensionConceptIds: ["concept:region"],
      scope: "scope:order",
      limit: 5,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const recommendCall = calls.find(call => call.url.endsWith("/semantic/source-recommendations"))
    expect(recommendCall?.body).toMatchObject({
      publishVersion: 42,
      sessionContextId: expect.stringContaining("ctx-test-"),
      metricId: "metric:dw/gmv",
      dimensionConceptIds: ["concept:region"],
      scope: "scope:order",
      datasource: "dw_hive_prod",
      limit: 5,
    })
    expect(recommendCall?.body).not.toHaveProperty("targetConceptId")
    expect(result.data.complete).toBe(false)
    expect(result.data.truncated).toBe(true)
    expect(result.data.recommendations as unknown[]).toHaveLength(2)
    expect(result.data.ambiguities as unknown[]).toHaveLength(1)
    expect(String(result.data.ambiguityNotice)).toContain("不能静默选择 rank=1")
    expect(String(result.data.truncationNotice)).toContain("truncated=true")
    expect(String(result.data.incompleteNotice)).toContain("complete=false")
    expect(String(result.data.evidenceNotice)).toContain("不代表 source_complete")
    expect(result.data.warnings).toEqual([
      { code: "W_SOURCE_RECOMMENDATION", message: "recommendations_truncated: 仅返回前 5 个候选" },
    ])
  })

  it("data_recommend_sources 可由唯一 active 目标推导 metricId/targetConceptId，无目标时拒绝", async () => {
    setUserMessages(ACP_ID, ["请分析 gmv"])
    const missing = await host.call("data_recommend_sources", {}, agentFor(ACP_ID)) as ToolCallResult
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe("E_ARGS")

    const registered = await host.call("data_check_metric_support", {
      action: "add",
      targetMetric: "gmv",
      evidenceText: "gmv",
      targetConceptId: "concept:gmv",
      targetAssetId: "metric:dw/gmv",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(registered.ok, JSON.stringify(registered)).toBe(true)

    responder = url => {
      if (url.pathname.endsWith("/semantic/source-recommendations")) {
        return { code: 200, data: { publishVersion: 42, recommendations: [], ambiguities: [], warnings: [], complete: true, truncated: false } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_recommend_sources", { limit: 3 }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const recommendCall = calls.find(call => call.url.endsWith("/semantic/source-recommendations"))
    expect(recommendCall?.body).toMatchObject({
      publishVersion: 42,
      metricId: "metric:dw/gmv",
      targetConceptId: "concept:gmv",
      limit: 3,
    })
    expect(String(result.data.emptyNotice)).toContain("未返回来源候选")
    expect(result.data.complete).toBe(true)
  })

  it("归一与来源推荐复用同一轮闭环会话；系统提示包含两个新工具及其约束", async () => {
    setUserMessages(ACP_ID, ["请分析 GMV"])
    responder = url => {
      if (url.pathname.endsWith("/semantic/normalize")) {
        return {
          code: 200,
          data: {
            publishVersion: 42, concepts: [], candidateMetrics: [], dimensions: [],
            scope: null, bindings: [], literalCandidates: [], ambiguities: [],
            unknownTerms: [], resourceCandidates: [], warnings: [], complete: true,
          },
        }
      }
      if (url.pathname.endsWith("/semantic/source-recommendations")) {
        return { code: 200, data: { publishVersion: 42, recommendations: [], ambiguities: [], warnings: [], complete: true, truncated: false } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_normalize_semantics", { text: "GMV" }, agentFor(ACP_ID))
    await host.call("data_recommend_sources", { targetConceptId: "concept:gmv" }, agentFor(ACP_ID))
    const sessionPosts = calls.filter(call => /\/sqlguard\/sessions$/.test(call.url) && call.method === "POST")
    expect(sessionPosts).toHaveLength(1)
    const normalizeBody = calls.find(call => call.url.endsWith("/semantic/normalize"))?.body as Record<string, unknown>
    const recommendBody = calls.find(call => call.url.endsWith("/semantic/source-recommendations"))?.body as Record<string, unknown>
    expect(recommendBody.sessionContextId).toBe(normalizeBody.sessionContextId)

    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("data_normalize_semantics")
    expect(prompt).toContain("data_recommend_sources")
    expect(prompt).toContain("不得按返回顺序任选")
    expect(prompt).toContain("不代表 source_complete")
    expect(prompt).toContain("data_semantic_package")
    expect(prompt).toContain("confirmed=false 或 planValid=false")
  })
})

describe("最小语义包工具", () => {
  it("data_semantic_package 自动同步目标/确认计划并绑定 planId/planHash，透传参数与限制提示", async () => {
    setUserMessages(ACP_ID, ["请分析 gmv"])
    const registered = await host.call("data_check_metric_support", {
      action: "add",
      targetMetric: "gmv",
      evidenceText: "gmv",
      targetConceptId: "concept:gmv",
      targetAssetId: "metric:dw/gmv",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(registered.ok, JSON.stringify(registered)).toBe(true)
    const objectiveId = String((registered.data.objective as Record<string, unknown>).objectiveId)

    responder = url => {
      if (url.pathname.endsWith("/semantic/packages")) {
        return {
          code: 200,
          message: "ok",
          data: {
            publishVersion: 42,
            objectiveIds: [objectiveId],
            planHash: "hash-test-1",
            confirmed: true,
            planValid: true,
            concepts: [{ conceptId: "concept:gmv" }],
            metrics: [{ metricId: "metric:dw/gmv", conceptId: "concept:gmv" }],
            bindings: [],
            sourceRecommendations: [],
            requiredFilters: [],
            dimensions: [],
            timeSemantics: null,
            joinPaths: [],
            policies: [],
            valueMappings: [],
            evidenceRefs: ["concept:concept:gmv"],
            truncated: true,
            warnings: ["policy_payload_truncated"],
            ambiguities: [{
              type: "scope", target: "concept:gmv", candidateIds: ["scope:a", "scope:b"],
              message: "存在多个 scope",
            }],
            reasoning: [{
              intent: "join-path", depth: 2, limit: 5, called: true,
              truncated: false, complete: true, resultCount: 1,
              evidenceRefs: ["basis:1"], warnings: [],
            }],
          },
          meta: {
            publishVersion: 42,
            currentPublishVersion: 42,
            stale: false,
            warnings: [{ code: "W_SEMANTIC_PACKAGE", message: "policy_payload_truncated" }],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_semantic_package", {
      includeReasoning: true,
      reasoningIntents: ["join-path"],
      maxPerSection: 30,
      depth: 2,
      limit: 5,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)

    const packageCall = calls.find(call => call.url.endsWith("/semantic/packages"))
    expect(packageCall?.body).toMatchObject({
      publishVersion: 42,
      sessionContextId: expect.stringContaining("ctx-test-"),
      objectiveIds: [objectiveId],
      planId: expect.stringContaining("plan-test-"),
      planVersion: 1,
      planHash: expect.stringContaining("hash-test-"),
      includeReasoning: true,
      reasoningIntents: ["join-path"],
      maxPerSection: 30,
      datasource: "dw_hive_prod",
      depth: 2,
      limit: 5,
    })
    expect(calls.filter(call => /\/sqlguard\/sessions$/.test(call.url) && call.method === "POST")).toHaveLength(1)

    expect(result.data.confirmed).toBe(true)
    expect(result.data.planValid).toBe(true)
    expect(result.data.truncated).toBe(true)
    expect(result.data.planNotice).toBeUndefined()
    expect(String(result.data.truncationNotice)).toContain("truncated=true")
    expect(String(result.data.ambiguityNotice)).toContain("必须向用户澄清或并列展示")
    expect(String(result.data.evidenceNotice)).toContain("不证明来源完整")
    expect(result.data.warnings).toEqual([
      { code: "W_SEMANTIC_PACKAGE", message: "policy_payload_truncated" },
    ])
    expect(result.data.reasoning as unknown[]).toHaveLength(1)
  })

  it("confirmed/planValid 为 false 或推理降级时给出明确草稿/降级提示", async () => {
    setUserMessages(ACP_ID, ["请分析 gmv"])
    const registered = await host.call("data_check_metric_support", {
      action: "add",
      targetMetric: "gmv",
      evidenceText: "gmv",
      targetConceptId: "concept:gmv",
      targetAssetId: "metric:dw/gmv",
    }, agentFor(ACP_ID)) as ToolCallResult
    const objectiveId = String((registered.data.objective as Record<string, unknown>).objectiveId)

    responder = url => {
      if (url.pathname.endsWith("/semantic/packages")) {
        return {
          code: 200,
          data: {
            publishVersion: 42,
            objectiveIds: [objectiveId],
            planHash: null,
            confirmed: false,
            planValid: false,
            concepts: [],
            metrics: [],
            bindings: [],
            sourceRecommendations: [],
            requiredFilters: [],
            dimensions: [],
            timeSemantics: null,
            joinPaths: [],
            policies: [],
            valueMappings: [],
            evidenceRefs: [],
            truncated: false,
            warnings: ["plan_confirmation_missing"],
            ambiguities: [],
            reasoning: [{
              intent: "join-path", depth: 1, limit: 10, called: false,
              truncated: false, complete: false, resultCount: 0,
              evidenceRefs: [], warnings: ["reasoning_unavailable"],
            }],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_semantic_package", {}, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data.confirmed).toBe(false)
    expect(result.data.planValid).toBe(false)
    expect(String(result.data.planNotice)).toContain("不能作为执行依据")
    expect(String(result.data.reasoningNotice)).toContain("不得声称已完成相关推理结论")
    expect(result.data.ambiguityNotice).toBeUndefined()
  })

  it("多目标语义包携带 objectiveIds 但不绑定单一计划；参数校验拒绝伪造目标与非法推理意图", async () => {
    setUserMessages(ACP_ID, ["请分析 metric_a 和 metric_b"])
    const first = await host.call("data_check_metric_support", {
      action: "add",
      targetMetric: "metric_a",
      evidenceText: "metric_a",
      targetConceptId: "concept:a",
      targetAssetId: "metric:dw/a",
    }, agentFor(ACP_ID)) as ToolCallResult
    const second = await host.call("data_check_metric_support", {
      action: "add",
      targetMetric: "metric_b",
      evidenceText: "metric_b",
      targetConceptId: "concept:b",
      targetAssetId: "metric:dw/b",
    }, agentFor(ACP_ID)) as ToolCallResult
    const idA = String((first.data.objective as Record<string, unknown>).objectiveId)
    const idB = String((second.data.objective as Record<string, unknown>).objectiveId)

    responder = url => {
      if (url.pathname.endsWith("/semantic/packages")) {
        return {
          code: 200,
          data: {
            publishVersion: 42, objectiveIds: [idA, idB], planHash: null,
            confirmed: false, planValid: false,
            concepts: [], metrics: [], bindings: [], sourceRecommendations: [],
            requiredFilters: [], dimensions: [], timeSemantics: null, joinPaths: [],
            policies: [], valueMappings: [], evidenceRefs: [],
            truncated: false, warnings: ["plan_not_bound"], ambiguities: [], reasoning: [],
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_semantic_package", {
      objectiveIds: [idA, idB],
      includeReasoning: false,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const packageCall = calls.find(call => call.url.endsWith("/semantic/packages"))
    const packageBody = packageCall?.body as Record<string, unknown>
    expect(packageBody.objectiveIds).toEqual([idA, idB])
    expect(packageBody).not.toHaveProperty("planId")
    expect(packageBody).not.toHaveProperty("planVersion")
    expect(packageBody).not.toHaveProperty("planHash")
    expect(packageBody.includeReasoning).toBe(false)

    const unknownObjective = await host.call("data_semantic_package", {
      objectiveIds: ["objective:forged"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(unknownObjective.ok).toBe(false)
    expect(unknownObjective.error?.code).toBe("E_ARGS")
    const badIntent = await host.call("data_semantic_package", {
      reasoningIntents: ["not-an-intent"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(badIntent.ok).toBe(false)
    expect(badIntent.error?.code).toBe("E_ARGS")
    const conflict = await host.call("data_semantic_package", {
      includeReasoning: false,
      reasoningIntents: ["join-path"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(conflict.ok).toBe(false)
    expect(conflict.error?.code).toBe("E_ARGS")
  })

  it("无 active 目标且未显式指定 objectiveIds 时失败关闭，不调用语义包接口", async () => {
    setUserMessages(ACP_ID, ["请随便看看"])
    responder = url => {
      throw new Error(`不应发起请求: ${url.pathname}`)
    }
    const result = await host.call("data_semantic_package", {}, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_ARGS")
    expect(result.error?.message).toContain("没有 active 目标")
    expect(calls.some(call => call.url.endsWith("/semantic/packages"))).toBe(false)
  })
})

describe("澄清状态机工具（WP4）", () => {
  const clarificationOptions = [
    { id: "concept:new", label: "口径A", conceptId: "concept:new" },
    { id: "concept:old", label: "口径B", conceptId: "concept:old" },
  ]

  function clarificationRow(objectiveId: string, overrides: Record<string, unknown> = {}) {
    return {
      clarificationId: "clr-1",
      sessionContextId: "ctx-test-1",
      turnId: "turn-1",
      sourceType: "normalization",
      sourceAnalysisId: "analysis-1",
      objectiveId,
      objectiveRevision: 2,
      planId: "plan-test-1",
      planVersion: 1,
      planHash: "hash-test-1",
      questionCode: "term_ambiguous",
      term: "gmv",
      ambiguityType: "concept",
      optionsJson: JSON.stringify({ options: clarificationOptions, multiSelect: false }),
      status: "open",
      expiresAt: "2099-01-01T00:00:00",
      createdAt: "2026-12-15T15:00:00",
      ...overrides,
    }
  }

  async function registerGmvObjective(): Promise<string> {
    setUserMessages(ACP_ID, ["请分析 gmv"])
    const registered = await host.call("data_check_metric_support", {
      action: "add",
      targetMetric: "gmv",
      evidenceText: "gmv",
      targetConceptId: "concept:gmv",
      targetAssetId: "metric:dw/gmv",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(registered.ok, JSON.stringify(registered)).toBe(true)
    return String((registered.data.objective as Record<string, unknown>).objectiveId)
  }

  it("create 自动绑定会话/目标/确认计划并保存候选；list 解析候选与状态", async () => {
    const objectiveId = await registerGmvObjective()
    const row = clarificationRow(objectiveId)
    responder = (url, init) => {
      if (url.pathname.endsWith("/sessions/ctx-test-1/clarifications")) {
        if ((init.method ?? "GET") === "POST") return { code: 200, data: row }
        return { code: 200, data: [row] }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const created = await host.call("data_clarification", {
      action: "create",
      sourceType: "normalization",
      sourceAnalysisId: "analysis-1",
      questionCode: "term_ambiguous",
      term: "gmv",
      ambiguityType: "concept",
      options: clarificationOptions,
      multiSelect: false,
      ttlHours: 12,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(created.ok, JSON.stringify(created)).toBe(true)
    const createCall = calls.find(call =>
      /\/sessions\/[^/]+\/clarifications$/.test(call.url) && call.method === "POST")
    expect(createCall?.body).toMatchObject({
      turnId: "turn-1",
      sourceType: "normalization",
      sourceAnalysisId: "analysis-1",
      objectiveId,
      objectiveRevision: 2,
      planId: "plan-test-1",
      planVersion: 1,
      planHash: "hash-test-1",
      questionCode: "term_ambiguous",
      term: "gmv",
      ambiguityType: "concept",
      options: clarificationOptions,
      multiSelect: false,
      ttlHours: 12,
      idempotencyKey: expect.stringContaining("data-agent-clarify:"),
    })
    expect(created.data.clarification).toMatchObject({
      clarificationId: "clr-1",
      status: "open",
      options: clarificationOptions,
      multiSelect: false,
    })
    expect(created.data.pendingCount).toBe(1)
    expect(String(created.data.nextAction)).toContain("不得替用户选择")

    const listed = await host.call("data_clarification", {
      action: "list", status: "open",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(listed.ok, JSON.stringify(listed)).toBe(true)
    expect(listed.data.clarifications as unknown[]).toHaveLength(1)
    expect((listed.data.clarifications as Array<Record<string, unknown>>)[0]).toMatchObject({
      clarificationId: "clr-1",
      options: clarificationOptions,
    })
    expect(listed.data.warnings).toEqual([])
  })

  it("跨 turn 自动匹配用户回复的候选并应用答案，更新本地目标并清理待回答状态", async () => {
    const objectiveId = await registerGmvObjective()
    const row = clarificationRow(objectiveId)
    responder = (url, init) => {
      if (/\/sessions\/[^/]+\/clarifications$/.test(url.pathname) && (init.method ?? "GET") === "POST") {
        return { code: 200, data: row }
      }
      if (url.pathname.endsWith("/clarifications/clr-1")) {
        return { code: 200, data: { ...row, status: "open" } }
      }
      if (url.pathname.endsWith("/clarifications/clr-1/answers")) {
        return {
          code: 200,
          data: {
            ...row,
            status: "answered",
            objectiveRevision: 3,
            answerJson: JSON.stringify({
              optionIds: ["concept:new"],
              freeText: null,
              requiresRenormalization: false,
              appliedConceptId: "concept:new",
              appliedAssetId: "metric:dw/gmv_new",
              appliedMetricId: "metric:dw/gmv_new",
              appliedObjectiveRevision: 3,
              planChangeRequired: true,
              answeredAt: "2026-12-15T15:05:00",
            }),
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const created = await host.call("data_clarification", {
      action: "create",
      sourceType: "normalization",
      questionCode: "term_ambiguous",
      term: "gmv",
      ambiguityType: "concept",
      options: clarificationOptions,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(created.ok, JSON.stringify(created)).toBe(true)

    advanceTurn(ACP_ID, "选口径A")
    const answered = await host.call("data_clarification", {
      action: "answer",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(answered.ok, JSON.stringify(answered)).toBe(true)
    const answerCall = calls.find(call => call.url.endsWith("/clarifications/clr-1/answers"))
    expect(answerCall?.body).toMatchObject({
      optionIds: ["concept:new"],
      expectedObjectiveRevision: 2,
      expectedPlanHash: "hash-test-1",
      createNewObjectiveRevision: true,
      idempotencyKey: expect.stringContaining("data-agent-answer:clr-1:"),
    })
    expect(answerCall?.body).not.toHaveProperty("freeText")
    expect(answered.data.recovered).toBe(true)
    expect(answered.data.applied).toMatchObject({
      objectiveId,
      objectiveRevision: 3,
      conceptId: "concept:new",
      assetId: "metric:dw/gmv_new",
      metricId: "metric:dw/gmv_new",
      planChangeRequired: true,
      requiresRenormalization: false,
    })
    expect(answered.data.objective).toMatchObject({
      objectiveId,
      targetConceptId: "concept:new",
      targetAssetId: "metric:dw/gmv_new",
      status: "unchecked",
      activatedTurnId: "turn-2",
    })
    expect(answered.data.pendingCount).toBe(0)
    expect(String(answered.data.nextAction)).toContain("重新完成目标核查")

    const again = await host.call("data_clarification", {
      action: "answer",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(again.ok).toBe(false)
    expect(again.error?.code).toBe("E_ARGS")
    expect(again.error?.message).toContain("E_CLARIFICATION_NOT_FOUND")
  })

  it("用户回复未命中候选且只有一个待回答问题时以 freeText 提交并要求重新归一", async () => {
    const objectiveId = await registerGmvObjective()
    const row = clarificationRow(objectiveId)
    responder = (url, init) => {
      if (/\/sessions\/[^/]+\/clarifications$/.test(url.pathname) && (init.method ?? "GET") === "POST") {
        return { code: 200, data: row }
      }
      if (url.pathname.endsWith("/clarifications/clr-1")) {
        return { code: 200, data: { ...row, status: "open" } }
      }
      if (url.pathname.endsWith("/clarifications/clr-1/answers")) {
        return {
          code: 200,
          data: {
            ...row,
            status: "answered",
            answerJson: JSON.stringify({
              optionIds: [],
              freeText: "我补充说明一下口径",
              requiresRenormalization: true,
              appliedConceptId: null,
              appliedAssetId: null,
              appliedMetricId: null,
              appliedObjectiveRevision: null,
              planChangeRequired: true,
              answeredAt: "2026-12-15T15:05:00",
            }),
          },
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_clarification", {
      action: "create",
      sourceType: "normalization",
      questionCode: "term_ambiguous",
      term: "gmv",
      ambiguityType: "concept",
      options: clarificationOptions,
    }, agentFor(ACP_ID))

    advanceTurn(ACP_ID, "我补充说明一下口径")
    const result = await host.call("data_clarification", {
      action: "answer",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const answerCall = calls.find(call => call.url.endsWith("/clarifications/clr-1/answers"))
    expect(answerCall?.body).toMatchObject({ freeText: "我补充说明一下口径" })
    expect(answerCall?.body).not.toHaveProperty("optionIds")
    expect(answerCall?.body).not.toHaveProperty("createNewObjectiveRevision")
    expect(result.data.answer).toMatchObject({
      requiresRenormalization: true,
      freeText: "我补充说明一下口径",
    })
    expect(result.data.applied).toMatchObject({ conceptId: null, requiresRenormalization: true })
    expect(String(result.data.nextAction)).toContain("data_normalize_semantics")
    expect(result.data.objective).toMatchObject({
      objectiveId,
      targetConceptId: "concept:gmv",
      targetAssetId: "metric:dw/gmv",
    })
  })

  it("创建参数与 review 引导校验：非法来源/缺问题码/空候选/重复候选被拒，系统提示包含澄清恢复规则", async () => {
    setUserMessages(ACP_ID, ["请分析 gmv"])
    const invalidCases: Array<Record<string, unknown>> = [
      { action: "create", sourceType: "unknown", questionCode: "q1", options: clarificationOptions },
      { action: "create", sourceType: "normalization", questionCode: "", options: clarificationOptions },
      { action: "create", sourceType: "normalization", questionCode: "q1", options: [] },
      { action: "create", sourceType: "normalization", questionCode: "q1", options: [{ id: "a" }, { id: "a" }] },
      { action: "unknown" },
    ]
    for (const args of invalidCases) {
      const result = await host.call("data_clarification", args, agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok, JSON.stringify(args)).toBe(false)
      expect(result.error?.code).toBe("E_ARGS")
    }
    expect(calls.some(call => /\/clarifications$/.test(call.url))).toBe(false)

    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("data_clarification(action=create)")
    expect(prompt).toContain("data_clarification(action=answer)")
    expect(prompt).toContain("clarificationRequired=true")
    expect(prompt).toContain("stale/expired")
  })
})
