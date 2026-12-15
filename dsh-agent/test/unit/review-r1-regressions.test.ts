import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { dataState } from "../../src/plugins/df-data-mode/state"
import { runWithAgent } from "../../src/sdk/execution"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { createHost } from "../support/host"

const ACP = "review-r1-acp"
const DF = "df-review-r1-acp"
let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Array<{ url: string; body: unknown }>
let responder: (url: URL) => unknown
let closureObjectives: Map<string, { revision: number; status: string; gateStatus?: string }>
let closurePlanSeq: number
const originalFetch = globalThis.fetch

function defaultClosedLoop(url: URL, method: string, body: Record<string, unknown>): unknown | undefined {
  const path = url.pathname
  if (!path.startsWith("/api/ontology/v2/sqlguard/")) return undefined
  const segments = path.slice("/api/ontology/v2/sqlguard/".length).split("/").filter(Boolean)
  if (segments[0] === "sessions" && segments.length === 1 && method === "POST") {
    return { code: 200, data: { sessionContextId: "ctx-review-1", sessionId: body.sessionId, turnId: body.turnId,
      publishVersion: body.publishVersion, datasource: body.datasource, mode: "objectives", status: "active" } }
  }
  if (segments[0] === "sessions" && segments[2] === "mode" && method === "POST") {
    return { code: 200, data: { sessionContextId: segments[1], mode: body.mode, status: "active" } }
  }
  if (segments[0] === "sessions" && segments[2] === "objectives" && segments.length === 3 && method === "POST") {
    const key = `${segments[1]}|${String(body.objectiveId)}`
    if (!closureObjectives.has(key)) closureObjectives.set(key, { revision: 1, status: "candidate" })
    const row = closureObjectives.get(key) as { revision: number; status: string }
    return { code: 200, data: { objectiveId: body.objectiveId, objectiveRevision: row.revision,
      status: row.status, sessionContextId: segments[1] } }
  }
  if (segments[0] === "sessions" && segments[2] === "objectives" && segments[4] === "transitions" && method === "POST") {
    const key = `${segments[1]}|${segments[3]}`
    const current = closureObjectives.get(key) ?? { revision: 1, status: "candidate" }
    const next = { revision: Number(body.objectiveRevision) + 1, status: String(body.toStatus),
      ...(String(body.toStatus) === "suspended" ? { gateStatus: current.status } : {}) }
    closureObjectives.set(key, next)
    return { code: 200, data: { objectiveId: segments[3], objectiveRevision: next.revision,
      status: next.status, sessionContextId: segments[1] } }
  }
  if (segments[0] === "sessions" && segments[2] === "objectives" && segments[4] === "confirmations" && method === "POST") {
    return { code: 200, data: { transitionType: "user_confirmed", confirmationId: body.confirmationId,
      objectiveRevision: Number(body.objectiveRevision) } }
  }
  if (segments[0] === "plans" && segments.length === 2 && method === "POST") {
    closurePlanSeq += 1
    return { code: 200, data: { planId: `plan-review-${closurePlanSeq}`, planVersion: 1,
      planHash: `hash-review-${closurePlanSeq}`, status: "draft", objectiveId: body.objectiveId,
      objectiveRevision: body.objectiveRevision, publishVersion: body.publishVersion } }
  }
  if (segments[0] === "plans" && segments[4] === "confirmations" && method === "POST") {
    return { code: 200, data: { confirmationId: "pc-review", status: "active" } }
  }
  if (segments[0] === "probes" && segments.length === 2 && method === "POST") {
    return { code: 200, data: { probeId: "probe-review-1", status: "registered" } }
  }
  return undefined
}
const previousBridgeToken = process.env.DATAFORGE_DSH_BRIDGE_TOKEN
const previousContextDir = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR

function agent() {
  return { id: ACP, session: { id: ACP, header: { id: ACP, cwd: root } } }
}

function writeContext(publishVersion = 77) {
  fs.writeFileSync(path.join(contextDir, `s-${encodeURIComponent(ACP)}.json`), JSON.stringify({
    schemaVersion: 3,
    acpSessionId: ACP,
    dataforgeSessionId: DF,
    turnId: "turn-review",
    mode: "data",
    workspace: root,
    taskProfile: "analysis",
    bridgeUrl: "http://bridge.test",
    datasource: { id: 7, name: "dw_hive_prod", engineType: "hive" },
    publishVersion,
  }))
}

function response(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-review-r1-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  writeContext()
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "review-r1-token"
  host = createHost()
  plugin.apply(host, { workspaceRoot: root, apiHost: "http://backend.test" })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/run-context") return response({ apiHost: "http://backend.test" })
    let body: unknown
    if (typeof init?.body === "string") body = JSON.parse(init.body)
    else if (init?.body instanceof FormData) body = JSON.parse(await (init.body.get("request") as Blob).text())
    calls.push({ url: url.toString(), body })
    const method = init?.method ?? "GET"
    const bodyRecord = body && typeof body === "object" ? body as Record<string, unknown> : {}
    const closedLoop = defaultClosedLoop(url, method, bodyRecord)
    if (closedLoop !== undefined) return response(closedLoop)
    return response(responder(url))
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  if (previousBridgeToken === undefined) delete process.env.DATAFORGE_DSH_BRIDGE_TOKEN
  else process.env.DATAFORGE_DSH_BRIDGE_TOKEN = previousBridgeToken
  if (previousContextDir === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = previousContextDir
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  calls = []
  closureObjectives = new Map()
  closurePlanSeq = 0
  // prepare 状态/目标档案按会话缓存；不释放会残留到下一个用例。
  releaseSession({ dataforgeSessionId: DF })
  writeContext()
})

describe("Review R1 修复回归", () => {
  it("锁定 77 时即使 prepare 响应 99，后续请求仍固定 77", async () => {
    responder = url => {
      if (url.pathname.endsWith("/sql/prepare")) {
        return { code: 200, data: { sessionContextId: "ctx-pin-1", sessionId: "df-sess-data",
          turnId: "turn-1", publishVersion: 99, datasource: "dw_hive_prod", mode: "objectives",
          status: "ready",
          targets: [{ objectiveId: "objective:x", objectiveRevision: 1, targetRaw: "订单量",
            status: "source_complete", planId: "plan-p", planVersion: 1, planHash: "hash-p",
            planStatus: "confirmed", decision: "ready" }],
          sources: [], warnings: [] } }
      }
      throw new Error(`unexpected ${url.pathname}`)
    }
    const first = await host.call("data_prepare_query", { question: "查订单", targets: ["订单量"] }, agent()) as { ok: boolean; data: Record<string, unknown> }
    const second = await host.call("data_prepare_query", { question: "查订单", targets: ["订单量"] }, agent()) as { ok: boolean; data: Record<string, unknown> }
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true })
    expect(second.ok).toBe(true)
    // 会话锁定的 77 不被响应中的 99 改写，后续请求继续钉 77。
    expect(calls.filter(call => call.url.endsWith("/sql/prepare"))
      .every(call => (call.body as Record<string, unknown>).publishVersion === 77)).toBe(true)
    await runWithAgent(agent(), async () => {
      expect(dataState(agent()).pinnedPublishVersion).toBe(77)
    })
  })

  it("intent block/review 的顶层与 objective 版本保持 pinned，原始证据不被改写", async () => {
    await runWithAgent(agent(), async () => {
      const state = dataState(agent())
      state.objectives.set("obj-1", {
        objectiveId: "obj-1",
        targetRaw: "return_rate",
        targetKey: "return_rate",
        status: "unsupported",
        activatedTurnId: "turn-review",
        lastActiveTurnId: "turn-review",
        sourceTurnId: "turn-review",
        userMessageEvidence: "退货率",
        userMessageId: "msg-1",
        publishVersion: 77,
        activationHistory: [],
      })
    })
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        return {
          code: 200,
          data: {
            decision: "block",
            reason: "target_metric_reference:return_rate",
            objectiveId: "obj-1",
            publishVersion: 99,
            semanticEvidence: { objectiveId: "obj-1", publishVersion: 99 },
          },
        }
      }
      throw new Error(`unexpected ${url.pathname}`)
    }
    const blocked = await host.call("data_run_sql", { sql: "select return_rate from t" }, agent()) as {
      ok: boolean
      data: Record<string, unknown>
    }
    expect(blocked.ok).toBe(false)
    expect(blocked.data.publishVersion).toBe(77)
    expect(blocked.data.objectiveId).toBe("obj-1")
    expect(blocked.data.semanticEvidence).toMatchObject({ publishVersion: 99 })
    await runWithAgent(agent(), async () => {
      expect(dataState(agent()).objectives.get("obj-1")?.publishVersion).toBe(77)
    })
  })

  it("连续只读拒绝达到上限后，写 SQL 仍先取得 skippedWrite 并可执行", async () => {
    let readOnlyRejections = 0
    responder = url => {
      if (url.pathname.endsWith("/sql/analyze-intent")) {
        const body = calls.at(-1)?.body as { sql: string }
        return body.sql.startsWith("insert")
          ? { code: 200, data: { decision: "block", reason: "not_readonly", statements: [{ index: 0, kind: "INSERT", readOnly: false, parseable: true }] } }
          : { code: 200, data: { decision: "allow", reason: "independent_query" } }
      }
      if (url.pathname.endsWith("/sql/validate")) {
        const body = calls.at(-1)?.body as { sql: string }
        if (body.sql.startsWith("insert")) {
          return { code: 200, data: { ok: true, parseable: true, issues: [], guard: { status: "skipped", reason: "write" } }, meta: { publishVersion: 77 } }
        }
        readOnlyRejections += 1
        return {
          code: 200,
          data: { ok: false, parseable: true, statements: [{ index: 0, kind: "SELECT", parseable: true, ok: false }], issues: [{ code: "R1", severity: "error", message: "bad join" }] },
          meta: { publishVersion: 77 },
        }
      }
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, data: { success: true, status: "SUCCESS" } }
      }
      throw new Error(`unexpected ${url.pathname}`)
    }
    for (let i = 0; i < 3; i += 1) {
      const rejected = await host.call("data_run_sql", { sql: `select ${i}` }, agent()) as { ok: boolean; error?: { code: string } }
      expect(rejected.ok, JSON.stringify(rejected)).toBe(false)
      expect(rejected.error?.code, JSON.stringify(rejected)).toBe("E_SQL_ONTOLOGY_BLOCKED")
      expect(readOnlyRejections).toBe(i + 1)
    }
    // 当前实现在 validate 后检查上限：第 4 次只读仍记录拒绝，但返回 E_REPAIR_LIMIT 且不执行。
    const limited = await host.call("data_run_sql", { sql: "select 99" }, agent()) as { ok: boolean; error?: { code: string } }
    expect(limited.ok).toBe(false)
    expect(limited.error?.code).toBe("E_REPAIR_LIMIT")
    expect(readOnlyRejections).toBe(4)

    const write = await host.call("data_run_sql", { sql: "insert overwrite table t select 1" }, agent()) as { ok: boolean; data: Record<string, unknown> }
    expect(write).toMatchObject({ ok: true })
    expect(write.data.guard).toMatchObject({ status: "skipped", reason: "write" })
    expect(calls.some(call => call.url.includes("/development/execution/execute"))).toBe(true)
  })
})
