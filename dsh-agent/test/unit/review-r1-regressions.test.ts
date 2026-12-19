import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { dataState } from "../../src/plugins/df-data-mode/state"
import { releaseSession } from "../../src/sdk/session-lifecycle"
import { createHost } from "../support/host"

const ACP = "review-r1-acp"
const DF = `df-${ACP}`
const METRIC_ID = "metric:trade.gmv@v4"
const SQL = "SELECT SUM(o.pay_amount) AS gmv FROM dwd.dwd_order_fact o"
const QUERY_SLOTS = {
  schema_version: "v1",
  intent: "metric_query",
  measure: { raw: "成交总额", head: "总额" },
  filters: [],
  dimensions: [],
  confidence: 0.9,
}

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Array<{ url: string; body: unknown }>
let responder: (url: URL, init: RequestInit) => { status?: number; body: unknown }
const originalFetch = globalThis.fetch

function agent() {
  return { id: ACP, session: { header: { id: ACP, cwd: root } } }
}

function writeContext(publishVersion = 77, turnId = "turn-review") {
  fs.writeFileSync(path.join(contextDir, `s-${encodeURIComponent(ACP)}.json`), JSON.stringify({
    schemaVersion: 3,
    acpSessionId: ACP,
    dataforgeSessionId: DF,
    turnId,
    mode: "data",
    workspace: root,
    taskProfile: "analysis",
    bridgeUrl: "http://bridge.test",
    datasource: { id: 7, name: "dw_hive_prod", engineType: "hive" },
    publishVersion,
  }))
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function searchBody(publishVersion = 77) {
  return {
    publish_version: publishVersion,
    query: "查订单",
    status: "ok",
    deny_reason: null,
    retrieval_mode: "graph",
    slot_resolution: {
      applied: true,
      graph: { ms: 5, candidates: 1, status: "HIT" },
      resolved_metric: METRIC_ID,
      resolved_metric_tier: 1,
      ambiguous: false,
      ambiguous_metrics: [],
      resolved_rule: null,
      resolved_dimensions: [],
      resolved_time_field: null,
      resolved_measure_fields: [],
      unresolved_terms: [],
      no_exact_metric: false,
      effective_keywords: ["成交总额"],
      keywords_source: "slots",
      warnings: [],
    },
    warnings: [],
    hits: [{
      asset_id: METRIC_ID,
      asset_version: 4,
      asset_type: "metric",
      score: 1,
      retrieval_mode: "graph",
      score_detail: { graph_match: true, graph_role: "metric", graph_tier: 1, graph_confidence: 1, graph_locked: true, exact_metric: true },
      chain: [{
        asset_id: METRIC_ID,
        asset_type: "metric",
        layer: "metric",
        name: "成交总额",
        remark: "成交金额汇总",
        sql_expression: "SUM(t.pay_amount)",
      }],
      edges: [],
    }],
    lane_stats: {},
  }
}

function publishedBody() {
  return {
    code: 200,
    message: "操作成功",
    data: {
      publishVersion: 77,
      records: [{
        assetId: METRIC_ID,
        entityType: "Metric",
        assetVersion: 4,
        publishVersion: 77,
        payload: {
          payload: { name: "成交总额", computationBasis: "SUM(t.pay_amount)", sourceTable: "dwd_order_fact" },
          relations: {},
        },
      }],
    },
  }
}

function validateBody(verdict = "PASS") {
  return {
    code: 200,
    message: "操作成功",
    data: {
      analysisId: "chk-r1",
      publishVersion: 77,
      validationMode: "metric",
      metricCompliant: verdict === "PASS",
      validationScope: ["structure", "metric_definition"],
      verdict,
      summary: { errors: verdict === "PASS" ? 0 : 1, warnings: 0, unverifiable: 0, deterministicFixable: 0 },
      targets: [{ metricId: METRIC_ID, statementIndex: 0, outputAlias: "gmv", verdict }],
      resolvedContracts: { metrics: [METRIC_ID], cleaningVersions: [], processes: [] },
      inferred: { metrics: [], processes: [], cleanings: [] },
      checks: [],
      issues: verdict === "PASS" ? [] : [{ code: "MD_FORMULA_MISMATCH", severity: "error", blocking: true, message: "计算式不匹配" }],
    },
  }
}

const resolveArgs = () => ({ query: "查订单", query_slots: QUERY_SLOTS })

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-review-r1-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "review-r1-token"
  host = createHost()
  plugin.apply(host, { workspaceRoot: root, apiHost: "http://backend.test" })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/run-context") return response({ apiHost: "http://backend.test" })
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    calls.push({ url: url.toString(), body })
    const reply = responder(url, init ?? {})
    return response(reply.body, reply.status ?? 200)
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
  responder = () => ({ body: {} })
  releaseSession({ acpSessionId: ACP, dataforgeSessionId: DF })
  writeContext()
})

describe("Review R1 新工作流回归", () => {
  it("锁定 77 时即使检索响应 99，后续请求仍固定 77", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchBody(99) }
      if (url.pathname.endsWith("/ontology/v2/assets/published")) return { body: publishedBody() }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) return { body: validateBody("PASS") }
      throw new Error(`unexpected ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", resolveArgs(), agent()) as {
      ok: boolean
      data?: Record<string, unknown>
    }
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
    expect(resolved.data?.publishVersion).toBe(77)
    expect(dataState(agent() as never).pinnedPublishVersion).toBe(77)

    const validated = await host.call("data_validate_sql", {
      sql: SQL,
      metricAssetIds: [METRIC_ID],
    }, agent()) as { ok: boolean }
    expect(validated.ok).toBe(true)
    const resolveCall = calls.find(call => call.url.endsWith("/ontology/v2/ask-data/search"))
    const validateCall = calls.find(call => call.url.endsWith("/ontology/v2/sql/validate"))
    expect((resolveCall?.body as Record<string, unknown>).publish_version).toBe(77)
    expect((validateCall?.body as Record<string, unknown>).publishVersion).toBe(77)
  })

  it("受控 409 PROCESS_SELECTION_REQUIRED 透传候选过程并进入下一轮", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchBody(77) }
      if (url.pathname.endsWith("/ontology/v2/assets/published")) return { body: publishedBody() }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) {
        return {
          status: 409,
          body: {
            code: "PROCESS_SELECTION_REQUIRED",
            message: "存在多个关联过程候选且未指定",
            details: {
              targets: [{ metricId: METRIC_ID, candidateProcessIds: ["bp:trade_paid_order@v2", "bp:trade_order@v1"] }],
            },
          },
        }
      }
      throw new Error(`unexpected ${url.pathname}`)
    }
    await host.call("data_resolve_metrics", resolveArgs(), agent())
    const result = await host.call("data_validate_sql", {
      sql: SQL,
      metricAssetIds: [METRIC_ID],
    }, agent()) as {
      ok: boolean
      data?: Record<string, unknown>
      error?: { code?: string }
    }
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(result.data).toMatchObject({
      backendCode: "PROCESS_SELECTION_REQUIRED",
      round: 1,
      nextRound: 2,
      details: {
        targets: [{ metricId: METRIC_ID, candidateProcessIds: ["bp:trade_paid_order@v2", "bp:trade_order@v1"] }],
      },
    })
    expect(String(result.data?.nextAction)).toContain("data_resolve_metrics")
  })

  it("同一轮校验连续失败 3 轮后第 4 次调用不再请求后端", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) return { body: searchBody(77) }
      if (url.pathname.endsWith("/ontology/v2/assets/published")) return { body: publishedBody() }
      if (url.pathname.endsWith("/ontology/v2/sql/validate")) return { body: validateBody("REVISE") }
      throw new Error(`unexpected ${url.pathname}`)
    }
    for (let round = 1; round <= 3; round += 1) {
      const resolved = await host.call("data_resolve_metrics", resolveArgs(), agent()) as { ok: boolean }
      expect(resolved.ok).toBe(true)
      const failed = await host.call("data_validate_sql", {
        sql: SQL,
        metricAssetIds: [METRIC_ID],
      }, agent()) as { ok: boolean; data?: Record<string, unknown>; error?: { code?: string } }
      expect(failed.ok).toBe(false)
      expect(failed.data?.round).toBe(round)
      if (round === 3) {
        expect(failed.error?.code).toBe("E_REPAIR_LIMIT")
        expect(failed.data?.repairExhausted).toBe(true)
      }
    }
    const before = calls.length
    const resolveAgain = await host.call("data_resolve_metrics", resolveArgs(), agent()) as {
      ok: boolean
      error?: { code?: string }
    }
    expect(resolveAgain.ok).toBe(false)
    expect(resolveAgain.error?.code).toBe("E_REPAIR_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("检索服务失败时不执行也不消耗后续执行门禁", async () => {
    responder = url => {
      if (url.pathname.endsWith("/ontology/v2/ask-data/search")) {
        return { status: 500, body: { error: { code: "INTERNAL_ERROR", message: "破坏" } } }
      }
      throw new Error(`unexpected ${url.pathname}`)
    }
    const result = await host.call("data_resolve_metrics", resolveArgs(), agent()) as {
      ok: boolean
      error?: { code?: string }
    }
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("ONT_BACKEND_ERROR")
    expect(calls.some(call => call.url.includes("/development/execution/agent/sql"))).toBe(false)
  })
})
