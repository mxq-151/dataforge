/**
 * df-data-mode：按 QaAgentController 新工作流对接
 * （metrics/resolve → 生成 SQL → sql/validate → 执行；解析/校验轮次上限与校验门禁）。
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

interface ToolCallResult {
  ok: boolean
  data?: Record<string, unknown>
  error?: { code?: string; message?: string; details?: unknown }
}

interface MockReply {
  status?: number
  body: unknown
}

const ACP_ID = "sess-data"
const UNPINNED_ID = "sess-unpinned"
const LOCKED_ID = "sess-locked"
const NO_DATASOURCE_ID = "sess-no-datasource"
const NO_ENGINE_ID = "sess-no-engine"

const METRIC_ID = "metric:trade.gmv@v4"
const CLEAN_ID = "clean:dwd_order_fact:rs_trade:v3:cln_filter_paid"
const METRIC_SQL = "SELECT SUM(o.pay_amount) AS gmv FROM dwd.dwd_order_fact o WHERE o.pay_time >= '2026-11-01' AND o.pay_time < '2026-12-01'"
const PASS_SQL = `${METRIC_SQL} AND UPPER(TRIM(o.order_status)) IN ('PAID')`

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Call[]
let responder: (url: URL, init: RequestInit, body: unknown) => MockReply

const originalFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function agentFor(id: string) {
  return { id, session: { header: { id, cwd: root } } }
}

function writeContext(
  acpSessionId: string,
  datasource?: { id?: number; name: string; engineType: string },
  publishVersion?: number,
  turnId = "turn-1",
): void {
  fs.writeFileSync(
    path.join(contextDir, `s-${encodeURIComponent(acpSessionId)}.json`),
    `${JSON.stringify({
      schemaVersion: 3,
      acpSessionId,
      dataforgeSessionId: `df-${acpSessionId}`,
      turnId,
      mode: "data",
      workspace: root,
      taskProfile: "analysis",
      bridgeUrl: "http://bridge.test",
      ...(datasource ? { datasource } : {}),
      ...(publishVersion !== undefined ? { publishVersion } : {}),
    }, null, 2)}\n`,
  )
}

function resolveResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    publishVersion: 42,
    candidate_metrics: [{
      asset_id: METRIC_ID,
      sql_define: METRIC_SQL,
      upstream_asset_ids: ["table:hive/dwd/dwd_order_fact", "clean:dwd_order_fact:rs_trade:v3", CLEAN_ID],
    }],
    candidate_cleanings: [{
      asset_id: CLEAN_ID,
      sql_define: "-- @cleaning_mode: inline_required\n-- @phase: filter-rows\n-- @order: 20\nUPPER(TRIM(dwd.dwd_order_fact.order_status)) IN ('PAID')",
      upstream_asset_ids: ["clean:dwd_order_fact:rs_trade:v3", "field:hive/dwd/dwd_order_fact/order_status"],
    }],
    unknownTerms: [],
    ...overrides,
  }
}

function validateResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    analysisId: "chk-pass-1",
    publishVersion: 42,
    sqlHash: "sha256:abc",
    validationMode: "metric",
    metricCompliant: true,
    validationScope: ["structure", "metric_definition", "cleaning_rule"],
    verdict: "PASS",
    summary: { errors: 0, warnings: 0, unverifiable: 0, deterministicFixable: 0 },
    targets: [{ metricId: METRIC_ID, statementIndex: 0, outputAlias: "gmv", verdict: "PASS" }],
    resolvedContracts: { metrics: [METRIC_ID], cleaningVersions: [], processes: [] },
    inferred: { metrics: [], processes: [], cleanings: [] },
    checks: [{ dimension: "structure", status: "pass", summary: "SQL 解析与表字段解析通过", evidenceRefs: [] }],
    issues: [],
    ...overrides,
  }
}

function failedValidateResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return validateResponse({
    analysisId: "chk-revise-1",
    metricCompliant: false,
    verdict: "REVISE",
    summary: { errors: 1, warnings: 0, unverifiable: 0, deterministicFixable: 1 },
    issues: [{
      issueId: "I-1",
      code: "CL_TRANSFORM_MISSING",
      severity: "error",
      blocking: true,
      category: "cleaning_rule",
      message: "缺少清洗规则要求的字段规范化",
      expected: { expression: "UPPER(TRIM(order_status))" },
      actual: { expression: "order_status" },
      evidenceRefs: [CLEAN_ID],
      suggestion: {
        type: "PATCH",
        action: "replace",
        confidence: "deterministic",
        patch: { start: 0, end: 3, replacement: "UPPER" },
        explanation: "补全 UPPER(TRIM()) 清洗",
      },
    }],
    ...overrides,
  })
}

function executionResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 200,
    message: "ok",
    data: {
      success: true,
      executionId: "exec_1",
      status: "SUCCESS",
      columns: ["gmv"],
      rows: [["10.00"]],
      durationMs: 12,
      ...overrides,
    },
  }
}

function callBodiesContaining(fragment: string): Record<string, unknown>[] {
  return calls
    .filter(call => call.url.includes(fragment))
    .map(call => call.body as Record<string, unknown>)
}

function lastBodyFor(fragment: string): Record<string, unknown> {
  const bodies = callBodiesContaining(fragment)
  if (bodies.length === 0) throw new Error(`没有捕获到请求：${fragment}`)
  return bodies.at(-1) as Record<string, unknown>
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-data-mode-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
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
    const reply = responder(url, init ?? {}, body)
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
  responder = () => ({ body: {} })
  writeContext(ACP_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 42)
  writeContext(UNPINNED_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" })
  writeContext(LOCKED_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" }, 77)
  writeContext(NO_DATASOURCE_ID)
  writeContext(NO_ENGINE_ID, { name: "dw_hive_prod", engineType: "" })
  for (const id of [ACP_ID, UNPINNED_ID, LOCKED_ID, NO_DATASOURCE_ID, NO_ENGINE_ID]) {
    releaseSession({ acpSessionId: id, dataforgeSessionId: `df-${id}` })
  }
})

describe("data-agent 输出约束与提示词", () => {
  it("要求比较级、合计和子集计数必须由已执行结果复核", () => {
    const prompt = host.promptSections.map(section => section.text).join("\n")
    expect(prompt).toContain("比较级/最高级")
    expect(prompt).toContain("不得凭印象写反")
    expect(prompt).toContain("合计、占比、率值、子集数量与差异拆解必须由对应结果行重算")
    expect(prompt).toContain("若发现总量与子集矛盾，先补执行一条核对 SQL")
  })

  it("系统提示描述新工作流与关键词限制，且不写死具体业务/数据集术语", () => {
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
    expect(prompt).toContain("data_resolve_metrics")
    expect(prompt).toContain("data_validate_sql")
    expect(prompt).toContain("data_run_sql")
    expect(prompt).toContain("/metrics/resolve")
    expect(prompt).toContain("/sql/validate")
    expect(prompt).toContain("中文关键词不超过 4 个字")
    expect(prompt).toContain("最多 3 轮")
    expect(prompt).not.toContain("data_prepare_query")
    expect(prompt).not.toContain("data_query_run")
    expect(prompt).not.toContain("data_clarification")
    expect(prompt).not.toContain("analyze-intent")
  })
})

describe("data_resolve_metrics（/metrics/resolve）", () => {
  it("转换意图为 metrics/resolve 请求并保存候选与发布版", async () => {
    responder = () => ({ body: resolveResponse() })
    const result = await host.call("data_resolve_metrics", {
      question: "统计月度成交总额",
      hints: { metricTerms: ["成交总额"], dimensions: ["月份"], time: { text: "2026年11月" } },
    }, agentFor(ACP_ID)) as ToolCallResult

    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.data).toMatchObject({
      ok: true,
      publishVersion: 42,
      datasource: "dw_hive_prod",
      round: 1,
      resolveAttempt: 1,
      remainingResolveAttempts: 2,
    })
    expect(result.data?.candidate_metrics).toEqual((resolveResponse().candidate_metrics as unknown[]))
    expect(result.data?.candidate_cleanings).toEqual((resolveResponse().candidate_cleanings as unknown[]))
    expect(String(result.data?.instruction)).toContain("candidate_metrics")
    expect(lastBodyFor("/qa-agent/v1/metrics/resolve")).toEqual({
      question: "统计月度成交总额",
      hints: {
        metricTerms: ["成交总额"],
        dimensions: ["月份"],
        time: { text: "2026年11月" },
      },
      context: { sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" },
      publishVersion: 42,
    })
  })

  it("中文关键词超过 4 个字被拒绝且不发起请求，调整后可继续", async () => {
    responder = () => ({ body: resolveResponse() })
    const rejected = await host.call("data_resolve_metrics", {
      question: "上个月各区域成交总额是多少",
      hints: { metricTerms: ["上个月各区域成交总额"] },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.code).toBe("E_ARGS")
    expect(rejected.error?.message).toContain("4 个字")
    expect(calls).toHaveLength(0)

    const retried = await host.call("data_resolve_metrics", {
      question: "上个月各区域成交总额是多少",
      hints: { metricTerms: ["成交总额"] },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(retried.ok).toBe(true)
    expect(calls.filter(call => call.url.includes("/qa-agent/v1/metrics/resolve"))).toHaveLength(1)
  })

  it("同一轮最多 3 次解析，第 4 次不再请求后端；进入下一轮后重置", async () => {
    responder = url => {
      if (url.pathname.endsWith("/metrics/resolve")) return { body: resolveResponse() }
      if (url.pathname.endsWith("/sql/validate")) return { body: failedValidateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await host.call("data_resolve_metrics", {
        question: "统计月度成交总额",
        hints: { metricTerms: [`成交${attempt}`] },
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(result.ok).toBe(true)
      expect(result.data?.resolveAttempt).toBe(attempt)
    }
    const before = calls.length
    const blocked = await host.call("data_resolve_metrics", {
      question: "统计月度成交总额",
      hints: { metricTerms: ["成交总额"] },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.code).toBe("E_METRIC_RESOLVE_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)

    // 校验失败后进入第 2 轮，解析次数重置。
    const failed = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(failed.ok).toBe(false)
    const nextRound = await host.call("data_resolve_metrics", {
      question: "统计月度成交总额",
      hints: { metricTerms: ["成交总额"] },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(nextRound.ok).toBe(true)
    expect(nextRound.data).toMatchObject({ round: 2, resolveAttempt: 1, remainingResolveAttempts: 2 })
  })

  it("首次解析回显 publishVersion 后钉版并用于后续请求；空结果返回 unknownTerms", async () => {
    responder = url => {
      if (url.pathname.endsWith("/metrics/resolve")) {
        return {
          body: resolveResponse({
            publishVersion: 55,
            candidate_metrics: [],
            candidate_cleanings: [
              { asset_id: CLEAN_ID, sql_define: "UPPER(TRIM(order_status))", upstream_asset_ids: [] },
            ],
            unknownTerms: ["未识别词"],
          }),
        }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const first = await host.call("data_resolve_metrics", { question: "商品分析" }, agentFor(UNPINNED_ID)) as ToolCallResult
    expect(first.ok).toBe(true)
    expect(first.data).toMatchObject({ publishVersion: 55, remainingResolveAttempts: 2 })
    expect((first.data?.unknownTerms as unknown[])).toEqual(["未识别词"])
    expect(String(first.data?.instruction)).toContain("无标准指标")
    const firstCall = lastBodyFor("/metrics/resolve")
    expect(firstCall).not.toHaveProperty("publishVersion")

    const second = await host.call("data_resolve_metrics", { question: "商品分析" }, agentFor(UNPINNED_ID)) as ToolCallResult
    expect(second.ok).toBe(true)
    expect(lastBodyFor("/metrics/resolve").publishVersion).toBe(55)
  })

  it("缺少数据源上下文时 fail closed，不发起请求", async () => {
    responder = () => ({ body: resolveResponse() })
    const result = await host.call("data_resolve_metrics", {
      question: "统计成交总额",
    }, agentFor(NO_DATASOURCE_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_ARGS")
    expect(result.error?.message).toContain("E_SQL_DATASOURCE")
    expect(calls).toHaveLength(0)
  })
})

describe("data_validate_sql / data_run_sql（/sql/validate + 执行）", () => {
  async function resolveOnce(agent = agentFor(ACP_ID), response = resolveResponse()) {
    responder = url => {
      if (url.pathname.endsWith("/metrics/resolve")) return { body: response }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", {
      question: "统计月度成交总额",
      hints: { metricTerms: ["成交总额"] },
    }, agent) as ToolCallResult
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true)
  }

  it("校验前必须先解析；资产必须来自本轮候选", async () => {
    responder = () => ({ body: validateResponse() })
    const noResolve = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(noResolve.ok).toBe(false)
    expect(noResolve.error?.message).toContain("E_RESOLVE_REQUIRED")
    expect(calls).toHaveLength(0)

    await resolveOnce()
    const before = calls.length
    const forged = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: ["metric:not-in-resolve"],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(forged.ok).toBe(false)
    expect(forged.error?.message).toContain("E_ASSET_NOT_FROM_RESOLVE")
    expect(calls.slice(before)).toHaveLength(0)

    const mixed = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
      cleaningAssetIds: [CLEAN_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(mixed.ok).toBe(false)
    expect(mixed.error?.message).toContain("互斥")
  })

  it("校验通过后执行 SQL，请求固定发布版/上下文/strict=true", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/qa-agent/v1/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/execute")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(validated.data).toMatchObject({
      ok: true,
      stage: "validate",
      passed: true,
      verdict: "PASS",
      publishVersion: 42,
      round: 1,
    })
    expect(lastBodyFor("/qa-agent/v1/sql/validate")).toEqual({
      publishVersion: 42,
      metricAssetIds: [METRIC_ID],
      sql: PASS_SQL,
      context: { sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" },
      options: { mode: "metric", strict: true, returnPatches: true },
    })

    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok, JSON.stringify(ran)).toBe(true)
    expect(ran.data).toMatchObject({
      ok: true,
      stage: "execute",
      datasource: "dw_hive_prod",
      engineType: "hive",
      publishVersion: 42,
      validation: { performed: true, ok: true, verdict: "PASS", source: "data_validate_sql" },
    })
    expect((ran.data?.execution as Record<string, unknown>).rows).toEqual([["10.00"]])
    expect(lastBodyFor("/development/execution/execute")).toMatchObject({
      codeContent: PASS_SQL,
      codeType: "sql",
      engineType: "hive",
      datasources: ["dw_hive_prod"],
      remark: "data-agent",
    })
  })

  it("未校验或 SQL 修改后直接执行被拒绝；PASS_WITH_WARNINGS 可执行", async () => {
    responder = () => ({ body: executionResponse() })
    const unvalidated = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(unvalidated.ok).toBe(false)
    expect(unvalidated.error?.code).toBe("E_SQL_VALIDATION_REQUIRED")
    expect(calls.filter(call => call.url.includes("/development/execution/execute"))).toHaveLength(0)

    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/qa-agent/v1/sql/validate")) {
        return {
          body: validateResponse({
            verdict: "PASS_WITH_WARNINGS",
            summary: { errors: 0, warnings: 1, unverifiable: 0, deterministicFixable: 0 },
            issues: [{ issueId: "I-w", code: "MD_PARTITION_PRUNE_MISSING", severity: "warn", message: "缺少分区裁剪" }],
          }),
        }
      }
      if (url.pathname.endsWith("/development/execution/execute")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.data?.passed).toBe(true)
    expect((validated.data?.issues as unknown[]).length).toBe(1)

    // 修改 SQL 后旧校验结论失效。
    const changed = await host.call("data_run_sql", {
      sql: `${PASS_SQL} AND o.is_test = 0`,
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(changed.ok).toBe(false)
    expect(changed.error?.code).toBe("E_SQL_VALIDATION_REQUIRED")

    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
    expect((ran.data?.validation as Record<string, unknown>).verdict).toBe("PASS_WITH_WARNINGS")
  })

  it("adhoc 模式使用全部 candidate_cleanings，通过后可执行", async () => {
    await resolveOnce(agentFor(ACP_ID), resolveResponse({
      candidate_metrics: [],
      candidate_cleanings: [{
        asset_id: CLEAN_ID,
        sql_define: "-- @cleaning_mode: inline_required\n-- @phase: filter-rows\n-- @order: 20\nUPPER(TRIM(dwd.dwd_order_fact.order_status)) IN ('PAID')",
        upstream_asset_ids: ["clean:dwd_order_fact:rs_trade:v3"],
      }],
    }))
    responder = url => {
      if (url.pathname.endsWith("/qa-agent/v1/sql/validate")) {
        return {
          body: validateResponse({
            validationMode: "adhoc",
            metricCompliant: false,
            validationScope: ["structure", "cleaning_rule"],
            targets: [],
          }),
        }
      }
      if (url.pathname.endsWith("/development/execution/execute")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      cleaningAssetIds: [CLEAN_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok, JSON.stringify(validated)).toBe(true)
    expect(lastBodyFor("/qa-agent/v1/sql/validate")).toMatchObject({
      cleaningAssetIds: [CLEAN_ID],
      options: { mode: "adhoc", strict: true, returnPatches: true },
    })
    expect(lastBodyFor("/qa-agent/v1/sql/validate")).not.toHaveProperty("metricAssetIds")
    const ran = await host.call("data_run_sql", { sql: PASS_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
    expect((ran.data?.validation as Record<string, unknown>).verdict).toBe("PASS")
  })

  it("校验未通过返回 issues 并从第 1 步重新开始；旧候选/校验失效，最多 3 轮后熔断", async () => {
    responder = (url) => {
      if (url.pathname.endsWith("/metrics/resolve")) return { body: resolveResponse() }
      if (url.pathname.endsWith("/qa-agent/v1/sql/validate")) return { body: failedValidateResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", {
      question: "统计月度成交总额",
      hints: { metricTerms: ["成交总额"] },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(resolved.ok).toBe(true)
    const firstFail = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(firstFail.ok).toBe(false)
    expect(firstFail.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(firstFail.data).toMatchObject({
      ok: false,
      stage: "validate",
      passed: false,
      verdict: "REVISE",
      round: 1,
      nextRound: 2,
      maxRounds: 3,
      repair: { attempts: 1, limit: 3 },
    })
    const issue = (firstFail.data?.issues as Array<Record<string, unknown>>)[0]
    expect(issue).toMatchObject({
      code: "CL_TRANSFORM_MISSING",
      severity: "error",
      blocking: true,
      suggestion: {
        type: "PATCH",
        patch: { start: 0, end: 3, replacement: "UPPER" },
        explanation: "补全 UPPER(TRIM()) 清洗",
      },
    })
    expect(String(firstFail.data?.nextAction)).toContain("data_resolve_metrics")
    expect(firstFail.data?.repairExhausted).toBeUndefined()

    // 校验失败后必须先重新解析；旧候选不可直接复用。
    const stale = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(stale.ok).toBe(false)
    expect(stale.error?.message).toContain("E_RESOLVE_REQUIRED")

    // 第 2、3 轮同样失败后熔断。
    for (const expectedRound of [2, 3]) {
      await host.call("data_resolve_metrics", { question: "统计月度成交总额" }, agentFor(ACP_ID))
      const fail = await host.call("data_validate_sql", {
        sql: METRIC_SQL,
        metricAssetIds: [METRIC_ID],
      }, agentFor(ACP_ID)) as ToolCallResult
      expect(fail.ok).toBe(false)
      expect(fail.data?.round).toBe(expectedRound)
      if (expectedRound === 3) {
        expect(fail.error?.code).toBe("E_REPAIR_LIMIT")
        expect(fail.data?.repairExhausted).toBe(true)
      } else {
        expect(fail.error?.code).toBe("E_SQL_VALIDATION_FAILED")
      }
    }

    const before = calls.length
    const blockedResolve = await host.call("data_resolve_metrics", {
      question: "统计月度成交总额",
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(blockedResolve.ok).toBe(false)
    expect(blockedResolve.error?.code).toBe("E_REPAIR_LIMIT")
    const blockedValidate = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(blockedValidate.ok).toBe(false)
    expect(blockedValidate.error?.code).toBe("E_REPAIR_LIMIT")
    const blockedRun = await host.call("data_run_sql", { sql: METRIC_SQL }, agentFor(ACP_ID)) as ToolCallResult
    expect(blockedRun.ok).toBe(false)
    expect(blockedRun.error?.code).toBe("E_REPAIR_LIMIT")
    expect(calls.slice(before)).toHaveLength(0)
  })

  it("受控 HTTP 错误（如 404 ASSET_NOT_FOUND）返回结构化诊断并触发重新解析", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/qa-agent/v1/sql/validate")) {
        return { status: 404, body: { code: "ASSET_NOT_FOUND", message: "metric asset 不存在" } }
      }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const result = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("E_SQL_VALIDATION_FAILED")
    expect(result.data).toMatchObject({
      passed: false,
      backendCode: "ASSET_NOT_FOUND",
      round: 1,
      nextRound: 2,
    })
    expect(String(result.data?.nextAction)).toContain("data_resolve_metrics")
  })

  it("会话锁定发布版优先，后续校验沿用锁定版本", async () => {
    responder = url => {
      if (url.pathname.endsWith("/metrics/resolve")) return { body: resolveResponse({ publishVersion: 99 }) }
      if (url.pathname.endsWith("/qa-agent/v1/sql/validate")) return { body: validateResponse({ publishVersion: 77 }) }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const resolved = await host.call("data_resolve_metrics", {
      question: "统计月度成交总额",
    }, agentFor(LOCKED_ID)) as ToolCallResult
    expect(resolved.ok).toBe(true)
    expect(resolved.data?.publishVersion).toBe(77)
    expect(lastBodyFor("/metrics/resolve").publishVersion).toBe(77)

    const validated = await host.call("data_validate_sql", {
      sql: METRIC_SQL,
      metricAssetIds: [METRIC_ID],
    }, agentFor(LOCKED_ID)) as ToolCallResult
    expect(validated.ok).toBe(true)
    expect(lastBodyFor("/qa-agent/v1/sql/validate").publishVersion).toBe(77)
  })

  it("数据源取会话上下文，args 中的 datasource 等伪字段不会进入请求", async () => {
    await resolveOnce()
    responder = url => {
      if (url.pathname.endsWith("/qa-agent/v1/sql/validate")) return { body: validateResponse() }
      if (url.pathname.endsWith("/development/execution/execute")) return { body: executionResponse() }
      throw new Error(`unexpected path ${url.pathname}`)
    }
    const validated = await host.call("data_validate_sql", {
      sql: PASS_SQL,
      metricAssetIds: [METRIC_ID],
      datasource: "spoofed",
      context: { sessionId: "spoofed", datasource: "spoofed" },
    }, agentFor(ACP_ID)) as ToolCallResult
    expect(validated.ok).toBe(true)
    const body = lastBodyFor("/qa-agent/v1/sql/validate")
    expect(body.context).toEqual({ sessionId: `df-${ACP_ID}`, datasource: "dw_hive_prod" })
    expect(body.options).toMatchObject({ strict: true })
    const ran = await host.call("data_run_sql", { sql: PASS_SQL, datasource: "spoofed", engineType: "spoofed" }, agentFor(ACP_ID)) as ToolCallResult
    expect(ran.ok).toBe(true)
    expect(lastBodyFor("/development/execution/execute")).toMatchObject({
      engineType: "hive",
      datasources: ["dw_hive_prod"],
    })
  })

  it("引擎类型缺失时 fail closed，不猜执行引擎", async () => {
    responder = () => {
      throw new Error("不应发起后端请求")
    }
    const missing = await host.call("data_resolve_metrics", {
      question: "统计成交总额",
    }, agentFor(NO_ENGINE_ID)) as ToolCallResult
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe("E_ARGS")
    expect(missing.error?.message).toContain("E_SESSION_CONTEXT_INVALID")
    expect(calls).toHaveLength(0)
  })
})
