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
      "data_run_sql",
      { sql: "select 1", datasource: "spoofed_source" },
      agentFor(ACP_ID),
    )) as { ok: boolean; data: Record<string, unknown> }
    expect(result.ok).toBe(false)
    expect((result.data.issues as Array<Record<string, unknown>>)[0]?.code).toBe("R1_NO_RELATION_PATH")
    // 传了 datasource 也只认上下文里的选中项。
    expect(callBody()).toMatchObject({
      sql: "select 1",
      datasource: "dw_hive_prod",
      datasourceId: 7,
      publishVersion: 42,
    })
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

describe("每次 validate/run 强制 objectiveContext", () => {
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
    const previous = responder
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) {
        return { code: 200, data: { sessionContextId: "ctx-clr-1", sessionId: "df-sess-data",
          turnId: "turn-1", publishVersion: 42, datasource: "dw_hive_prod", mode: "objectives",
          status: "source_complete",
          targets: [{ objectiveId: "objective:gmv", objectiveRevision: 1, targetRaw: "gmv",
            status: "source_complete", metricId: "metric:dw/gmv", conceptId: "concept:gmv",
            planId: "plan-clr-1", planVersion: 1, planHash: "hash-clr-1",
            planStatus: "confirmed", decision: "ready" }],
          sources: [], warnings: [] } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const registered = await host.call("data_prepare_query", {
      question: "请分析 gmv",
      targets: ["gmv"],
    }, agentFor(ACP_ID)) as ToolCallResult
    responder = previous
    expect(registered.ok, JSON.stringify(registered)).toBe(true)
    // 澄清 answer 恢复依赖本地目标档案；prepare 后注入与 prepare 目标一致的目标记录。
    const state = dataState(agentFor(ACP_ID) as never)
    state.objectives.set("objective:gmv", {
      objectiveId: "objective:gmv",
      targetRaw: "gmv",
      targetKey: "gmv",
      targetConceptId: "concept:gmv",
      targetAssetId: "metric:dw/gmv",
      status: "source_complete",
      sourceTurnId: state.turnId,
      userMessageEvidence: "请分析 gmv",
      userMessageId: "test-user-message",
      activatedTurnId: state.turnId,
      activationHistory: [],
    })
    return "objective:gmv"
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
    expect(String(result.data.nextAction)).toContain("data_prepare_query")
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

describe("标准问数快速路径 query flow", () => {
  const preparedResponse = {
    code: 200,
    data: {
      sessionContextId: "ctx-flow-1",
      sessionId: "df-sess-data",
      turnId: "turn-1",
      publishVersion: 42,
      datasource: "dw_hive_prod",
      mode: "objectives",
      status: "ready",
      targets: [{
        objectiveId: "objective:gmv",
        objectiveRevision: 3,
        targetRaw: "GMV",
        status: "source_complete",
        metricId: "metric:olist_m01_gmv",
        conceptId: "concept:olist.m01_gmv",
        metricName: "交易总额（GMV）",
        fromFields: ["table:hive/ads/sales/gmv"],
        planId: "plan-1",
        planVersion: 1,
        planHash: "hash-1",
        planStatus: "confirmed",
        decision: "ready",
      }],
      sources: [{
        objectiveId: "objective:gmv",
        recommendations: [{ rank: 1, sourceType: "metric", assetId: "metric:olist_m01_gmv",
          fieldIds: ["table:hive/ads/sales/gmv"], coverageStatus: "declared", policyIds: ["policy-1"] }],
        ambiguities: [], complete: true, truncated: false,
      }],
      warnings: [],
    },
  }

  it("data_prepare_query 一次请求返回紧凑 brief，并保存 prepared 状态", async () => {
    setUserMessages(ACP_ID, ["统计每月交易总额"])
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return preparedResponse
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_prepare_query", {
      question: "统计每月交易总额",
      targets: ["GMV"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    expect(result.data.status).toBe("ready")
    expect(result.data.queryHandle).toBe("ctx-flow-1")
    expect((result.data.targets as Array<Record<string, unknown>>)[0].metricId).toBe("metric:olist_m01_gmv")
    const prepareCall = calls.find(call => call.url.endsWith("/sql/prepare"))
    expect(prepareCall?.body).toMatchObject({
      turnId: "turn-1", publishVersion: 42, datasource: "dw_hive_prod",
      evidenceText: "统计每月交易总额", targets: [{ targetRaw: "GMV" }],
    })
    const state = dataState(agentFor(ACP_ID) as never)
    expect(state.prepared?.sessionContextId).toBe("ctx-flow-1")
  })

  it("data_query_run 合并 analyze-intent 与执行，直接返回紧凑结果且不调用旧 validate", async () => {
    setUserMessages(ACP_ID, ["统计每月交易总额"])
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return preparedResponse
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "all_objectives_satisfied",
          closure: { analysisId: "ana-flow-1" }, publishVersion: 42 } }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true, executionId: "EXEC-flow-1", status: "SUCCESS",
          columns: ["order_month", "gmv"], rows: [["2018-01", "10.00"]], durationMs: 12 } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const prepared = await host.call("data_prepare_query", {
      question: "统计每月交易总额", targets: ["GMV"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(prepared.ok).toBe(true)
    const before = calls.length
    const run = await host.call("data_query_run", {
      queryHandle: "ctx-flow-1",
      sql: "SELECT order_month, SUM(gmv) AS gmv FROM ads_sales GROUP BY order_month",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(run.ok).toBe(true)
    expect(run.data.ok).toBe(true)
    expect(run.data.result).toMatchObject({ success: true, columns: ["order_month", "gmv"],
      rows: [["2018-01", "10.00"]] })
    expect(run.data).not.toHaveProperty("semanticIntent")
    const newCalls = calls.slice(before)
    expect(newCalls.map(call => new URL(call.url).pathname)).toEqual([
      "/api/ontology/v2/sql/analyze-intent",
      "/api/development/execution/execute",
    ])
    const intentBody = newCalls[0].body as Record<string, unknown>
    expect(intentBody).toMatchObject({
      sessionContextId: "ctx-flow-1", turnId: "turn-1", publishVersion: 42,
      objectiveRevision: 3, planId: "plan-1", planVersion: 1, planHash: "hash-1",
    })
  })

  it("data_query_run 的 review 只返回精简诊断，不返回大段 semanticIntent", async () => {
    setUserMessages(ACP_ID, ["统计每月交易总额"])
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return preparedResponse
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "review", reason: "ambiguous",
          errors: ["关键歧义引用: [x]"], objectiveId: "objective:gmv",
          closure: { analysisId: "ana-review-1" },
          semanticIntent: { huge: "should-not-be-forwarded" } } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_prepare_query", { question: "统计每月交易总额", targets: ["GMV"] },
      agentFor(ACP_ID))
    const before = calls.length
    const run = await host.call("data_query_run", {
      queryHandle: "ctx-flow-1", sql: "SELECT bad_ref FROM ads_sales",
    }, agentFor(ACP_ID)) as { ok: boolean; data: Record<string, unknown>; error?: { code: string } }
    expect(run.ok).toBe(false)
    expect(run.data).toMatchObject({ stage: "intent", code: "SQL_INTENT_REVIEW_REQUIRED",
      reason: "ambiguous", analysisId: "ana-review-1" })
    expect(JSON.stringify(run.data).length).toBeLessThan(1200)
    expect(calls.slice(before).some(call => call.url.endsWith("/development/execution/execute"))).toBe(false)
  })

  it("data_query_run 覆盖探查登记 probeId 并在执行请求透传", async () => {
    setUserMessages(ACP_ID, ["统计每月交易总额"])
    closedLoopResponder = url => url.pathname.includes("/sqlguard/probes/")
      ? { code: 200, data: { probeId: "probe-flow-1", status: "registered" } }
      : undefined
    const unsupportedPrepared = {
      code: 200,
      data: { ...preparedResponse.data, status: "unsupported",
        targets: [{ ...preparedResponse.data.targets[0], status: "unsupported", decision: "unsupported",
          metricId: null, conceptId: null }] },
    }
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return unsupportedPrepared
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "coverage_probe",
          closure: { analysisId: "ana-probe-1" } } }
      }
      if (url.pathname.includes("/sqlguard/probes/")) {
        return { code: 200, data: { probeId: "probe-flow-1", status: "registered" } }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true, executionId: "EXEC-probe-1", status: "SUCCESS",
          columns: ["order_status", "cnt"], rows: [["delivered", "1"]], durationMs: 5 } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_prepare_query", { question: "统计每月交易总额", targets: ["GMV"] },
      agentFor(ACP_ID))
    const run = await host.call("data_query_run", {
      queryHandle: "ctx-flow-1",
      sql: "SELECT order_status, COUNT(*) AS cnt FROM orders GROUP BY order_status",
      purpose: "source-coverage-probe",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(run.ok).toBe(true)
    expect(run.data.probeId).toBe("probe-flow-1")
    const execCall = calls.find(call => call.url.endsWith("/development/execution/execute"))
    expect(execCall?.body).toMatchObject({ probeId: "probe-flow-1", purpose: "source-coverage-probe",
      sessionContextId: "ctx-flow-1" })
  })

  it("prepare 成功后 data_run_sql 直接拒绝并指向 data_query_run，不发起网络请求", async () => {
    setUserMessages(ACP_ID, ["统计每月交易总额"])
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return preparedResponse
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_prepare_query", { question: "统计每月交易总额", targets: ["GMV"] },
      agentFor(ACP_ID))
    const before = calls.length
    const legacy = await host.call("data_run_sql", { sql: "SELECT 1" }, agentFor(ACP_ID)) as ToolCallResult
    expect(legacy.ok).toBe(false)
    expect(legacy.data).toMatchObject({ code: "E_PREPARED_QUERY_REQUIRED", queryHandle: "ctx-flow-1" })
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("data_query_run 连续 3 次未通过预检后第 4 次熔断返回 E_REPAIR_LIMIT", async () => {
    setUserMessages(ACP_ID, ["统计每月交易总额"])
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return preparedResponse
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "review", reason: "ambiguous", errors: ["关键歧义引用: [x]"] } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_prepare_query", { question: "统计每月交易总额", targets: ["GMV"] },
      agentFor(ACP_ID))
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const run = await host.call("data_query_run", {
        queryHandle: "ctx-flow-1", sql: "SELECT bad_ref FROM ads_sales",
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(run.ok).toBe(false)
      expect(run.data).toMatchObject({ stage: "intent", code: "SQL_INTENT_REVIEW_REQUIRED",
        repair: { attempts: attempt, limit: 3 } })
    }
    const before = calls.length
    const fourth = await host.call("data_query_run", {
      queryHandle: "ctx-flow-1", sql: "SELECT bad_ref FROM ads_sales",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(fourth.ok).toBe(false)
    expect(fourth.data).toMatchObject({ stage: "intent", code: "E_REPAIR_LIMIT",
      repair: { attempts: 3, limit: 3 }, repairExhausted: true })
    expect(calls.slice(before).some(call => call.url.endsWith("/sql/analyze-intent"))).toBe(false)
  })

  it("unsupported 目标的候选指标随 targets 返回，并在 instruction 提示精确重试", async () => {
    setUserMessages(ACP_ID, ["统计支付金额"])
    const candidatePrepared = {
      code: 200,
      data: { ...preparedResponse.data, status: "unsupported",
        targets: [{ ...preparedResponse.data.targets[0], targetRaw: "支付金额", status: "unsupported",
          metricId: null, conceptId: null,
          candidates: [{ metricId: "metric:olist_m22_customer_paid_amt", name: "客户实付金额", score: 0.45 }] }] },
    }
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return candidatePrepared
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_prepare_query", { question: "统计支付金额", targets: ["支付金额"] },
      agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    const target = (result.data.targets as Array<Record<string, unknown>>)[0]
    expect(target.candidates).toEqual([
      { metricId: "metric:olist_m22_customer_paid_amt", name: "客户实付金额", score: 0.45 },
    ])
    expect(String(result.data.instruction)).toContain("targetAssetId")
    expect(result.data.candidateTargets).toEqual(["支付金额"])
  })

  it("targets 支持对象形式并用 targetAssetId 精确绑定候选指标", async () => {
    setUserMessages(ACP_ID, ["统计客户实付金额"])
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return preparedResponse
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_prepare_query", {
      question: "统计客户实付金额",
      targets: [{ targetRaw: "客户实付金额", targetAssetId: "metric:olist_m22_customer_paid_amt" }],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(true)
    const prepareCall = calls.find(call => call.url.endsWith("/sql/prepare"))
    expect((prepareCall?.body as Record<string, unknown>)).toMatchObject({
      targets: [{ targetRaw: "客户实付金额", targetAssetId: "metric:olist_m22_customer_paid_amt" }],
    })
  })

  it("多目标 prepare 后 query_run 传 objectiveBindings 且不携带顶层计划字段", async () => {
    setUserMessages(ACP_ID, ["统计退货率和取消率"])
    const targetA = { ...preparedResponse.data.targets[0], targetRaw: "退货率",
      objectiveId: "objective:退货率", metricId: "metric:olist_m06_cancel_rate" }
    const targetB = { ...preparedResponse.data.targets[0], targetRaw: "取消率",
      objectiveId: "objective:取消率", metricId: "metric:olist_m06_cancel_rate" }
    const multiPrepared = { code: 200,
      data: { ...preparedResponse.data, targets: [targetA, targetB] } }
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) return multiPrepared
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return { code: 200, data: { decision: "allow", reason: "independent_query",
          closure: { analysisId: "ana-multi" } } }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true, executionId: "EXEC-multi",
          columns: ["cnt"], rows: [["1"]] } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    await host.call("data_prepare_query", { question: "统计退货率和取消率",
      targets: ["退货率", "取消率"] }, agentFor(ACP_ID))
    const run = await host.call("data_query_run", {
      queryHandle: "ctx-flow-1", sql: "SELECT COUNT(*) AS cnt FROM orders",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(run.ok, JSON.stringify(run)).toBe(true)
    const analyze = calls.find(call => call.url.endsWith("/sql/analyze-intent"))
    const intentBody = analyze?.body as Record<string, unknown>
    expect(Array.isArray(intentBody.objectiveBindings)).toBe(true)
    expect(intentBody.objectiveBindings as unknown[]).toHaveLength(2)
    expect(intentBody).not.toHaveProperty("planId")
    expect(intentBody).not.toHaveProperty("objectiveRevision")
    expect((intentBody.objectiveBindings as Array<Record<string, unknown>>)[0]).toMatchObject({
      objectiveRevision: 3, planId: "plan-1", planVersion: 1, planHash: "hash-1",
      statementIndexes: [],
    })
    const execute = calls.find(call => call.url.endsWith("/development/execution/execute"))
    expect(execute?.body).toMatchObject({ sessionContextId: intentBody.sessionContextId,
      attemptId: intentBody.attemptId, turnId: "turn-1" })
    expect(execute?.body).not.toHaveProperty("planId")
  })
})
