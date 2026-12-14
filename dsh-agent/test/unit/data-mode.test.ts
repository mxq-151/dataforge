/** df-data-mode：data-agent 工具链（检索/校验/执行 + 修复上限 + meta 合并 + 数据源上下文）。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import plugin from "../../src/plugins/df-data-mode"
import { createHost } from "../support/host"

interface Call {
  url: string
  method: string
  body: unknown
}

interface TestAgent {
  session: { header: { id: string; cwd: string } }
}

const ACP_ID = "sess-data"
const NO_DATASOURCE_ID = "sess-no-datasource"
const NO_ENGINE_ID = "sess-no-engine"
const WRITE_ID = "sess-write"

let root: string
let contextDir: string
let host: ReturnType<typeof createHost>
let calls: Call[]
let responder: (url: URL, init: RequestInit) => unknown

const originalFetch = globalThis.fetch

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
}

function agentFor(id: string): TestAgent {
  return { session: { header: { id, cwd: root } } }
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
  writeContext(WRITE_ID, { id: 7, name: "dw_hive_prod", engineType: "hive" })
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
    return jsonResponse(responder(url, init ?? {}))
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
    expect(hint).toContain("未命中已发布语义资产")
    expect(hint).toContain("口径由本次查询定义")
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
              { assetId: "term:repeat", entityType: "BusinessTerm" },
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

describe("data_validate_sql / data_run_sql", () => {
  it("数据源与 datasourceId 一律取会话上下文（选择框），不接受工具参数覆盖", async () => {
    responder = () => ({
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
    })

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

describe("写场景（不再由本体守卫拦截，交由 Ranger 鉴权）", () => {
  it("data_validate_sql 对写语句不做后端校验，返回 guard=skipped", async () => {
    responder = () => {
      throw new Error("写语句不应调用 validate")
    }
    const result = (await host.call(
      "data_validate_sql",
      { sql: "insert overwrite table dwd_orders select * from ods_orders" },
      agentFor(WRITE_ID),
    )) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(true)
    expect((result.data.guard as Record<string, unknown>).status).toBe("skipped")
    expect((result.data.guard as Record<string, unknown>).reason).toBe("write")
    expect(result.data.issues).toEqual([])
    expect(calls.some(call => call.url.includes("/sql/validate"))).toBe(false)
  })

  it("data_run_sql 对写语句跳过 validate 直接执行，且不进入修复上限", async () => {
    responder = url => {
      if (url.pathname.endsWith("/development/execution/execute")) {
        return { code: 200, message: "ok", data: { success: true, executionId: "exec_w1", status: "SUCCESS", affectedRows: 10 } }
      }
      throw new Error(`写语句不应调用: ${url.pathname}`)
    }

    const result = (await host.call(
      "data_run_sql",
      { sql: "update dwd_orders set status = 'paid' where id = 1" },
      agentFor(WRITE_ID),
    )) as { ok: boolean; data: Record<string, unknown> }

    expect(result.ok).toBe(true)
    expect((result.data.guard as Record<string, unknown>).status).toBe("skipped")
    expect(String(result.data.guardNotice)).toContain("Ranger")
    expect(calls.some(call => call.url.includes("/sql/validate"))).toBe(false)
    const execute = calls.find(call => call.url.includes("/development/execution/execute"))
    expect(execute?.body).toMatchObject({ engineType: "hive", datasources: ["dw_hive_prod"] })
  })

  it("写语句若仍返回 409，按执行失败交还用户且不计修复次数", async () => {
    responder = url => {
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
      throw new Error(`写语句不应调用: ${url.pathname}`)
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
    expect(calls.some(call => call.url.includes("/sql/validate"))).toBe(false)
  })
})
