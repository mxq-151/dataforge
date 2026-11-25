import { afterEach, describe, expect, it, vi } from "vitest"
import {
  answerContext,
  applyApproval,
  decideApproval,
  getSnapshot,
  listApprovals,
  listGenerations,
  loadInstances,
  propose,
  queryGraph,
  resolveTerm,
} from "./ontology"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function envelope<T>(data: T, extra: Record<string, unknown> = {}) {
  return { code: 200, message: "ok", data: { outcome: "ok", retryable: false, data, meta: { instanceVersion: 7 }, ...extra } }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("本体只读客户端", () => {
  it("拼上后端 context-path /api 后请求快照", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ snapshotId: "snap-1", entities: [] })))
    vi.stubGlobal("fetch", fetchMock)
    const result = await getSnapshot("snap-1")
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v1/snapshots/snap-1")
  })

  it("内层 failed 时保留后端错误码，不糊成统一失败", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({
      code: 200,
      data: {
        outcome: "failed",
        retryable: false,
        data: null,
        error: { code: "E_SNAPSHOT_NOT_FOUND", message: "快照不存在" },
      },
    })))
    const result = await getSnapshot("missing")
    expect(result).toMatchObject({ status: "not_found", code: "E_SNAPSHOT_NOT_FOUND", message: "快照不存在" })
  })

  it("HTTP 200 但外层业务 code=404 仍判 not_found", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "不存在" })))
    const result = await getSnapshot("missing")
    expect(result).toMatchObject({ status: "not_found", code: "E_BUSINESS_404" })
  })

  it("generation 列表接口没有内层信封，按外层 Result 解", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({
      code: 200,
      data: [{ generationId: "g1", projectKey: "p", status: "succeeded", snapshotId: "s1" }],
    })))
    const result = await listGenerations("p", 5)
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data[0].generationId).toBe("g1")
  })

  it("图查询只放行 SELECT / ASK", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ kind: "ask", columns: [], rows: [], booleanValue: true, truncated: false })))
    vi.stubGlobal("fetch", fetchMock)

    const rejected = await queryGraph({ query: "DELETE WHERE { ?s ?p ?o }" })
    expect(rejected).toMatchObject({ status: "bad_request", code: "E_INVALID_REQUEST" })
    expect(fetchMock).not.toHaveBeenCalled()

    const accepted = await queryGraph({ query: "SELECT ?s WHERE { ?s ?p ?o } LIMIT 1" })
    expect(accepted.status).toBe("ok")
  })

  it("未注入 DATAFORGE_API_HOST 时给出可操作错误", async () => {
    const saved = process.env.DATAFORGE_API_HOST
    delete process.env.DATAFORGE_API_HOST
    const result = await getSnapshot("snap-1")
    process.env.DATAFORGE_API_HOST = saved
    expect(result).toMatchObject({ status: "unavailable", code: "E_UNAVAILABLE" })
  })
})

describe("agent 对接计划 §3.1 三函数", () => {
  it("answerContext 走 /answer-context/{kind} 且带 projectKey/entityId", async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        code: 200,
        message: "ok",
        data: {
          entityId: "metric:mall/gmv",
          entityType: "Metric",
          payload: { code: "gmv" },
          dimensions: [],
          cleaningVersions: [],
          tasks: [],
          answerability: [{ analysis: "trend", answerable: false, reason: "缺 timeBinding" }],
          gaps: ["timeBinding"],
        },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await answerContext("metric", { projectKey: "mall", entityId: "metric:mall/gmv" })
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v1/answer-context/metric?projectKey=mall&entityId=metric%3Amall%2Fgmv")
    if (result.status === "ok" && "gaps" in result.data) {
      expect(result.data.gaps).toEqual(["timeBinding"])
    }
  })

  it("answerContext 404（实体不存在/未 confirmed）→ not_found，按缺口处理而非错误", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "实体不存在或未 confirmed: metric:x/y", data: null })))
    const result = await answerContext("metric", { projectKey: "mall", entityId: "metric:x/y" })
    expect(result).toMatchObject({ status: "not_found", code: "E_BUSINESS_404" })
  })

  it("resolveTerm 命中返回 RESOLVED", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      reply({
        code: 200,
        message: "ok",
        data: { status: "RESOLVED", matchedBy: "canonicalName", term: { termCode: "T1", canonicalName: "净销售额" }, candidates: [] },
      }),
    ))
    const result = await resolveTerm({ q: "净销售额" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.status).toBe("RESOLVED")
  })

  it("resolveTerm 歧义（外层 409）不是失败：返回带 candidates 的领域答案", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      reply({
        code: 409,
        message: "TERM_AMBIGUOUS",
        data: {
          status: "TERM_AMBIGUOUS",
          candidates: [{ termCode: "T1", canonicalName: "华东大区" }, { termCode: "T2", canonicalName: "华东省群" }],
        },
      }),
    ))
    const result = await resolveTerm({ q: "华东" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") {
      expect(result.data.status).toBe("TERM_AMBIGUOUS")
      expect(result.data.candidates.length).toBeGreaterThanOrEqual(2)
    }
  })

  it("resolveTerm 未命中（外层 404）返回 TERM_UNRESOLVED 而非报错", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      reply({ code: 404, message: "TERM_UNRESOLVED", data: { status: "TERM_UNRESOLVED", candidates: [] } }),
    ))
    const result = await resolveTerm({ q: "不存在的术语" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.status).toBe("TERM_UNRESOLVED")
  })

  it("resolveTerm 超时归一为 E_TIMEOUT（retryable）", async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: unknown, init: { signal: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
          }),
        ),
      )
      const pending = resolveTerm({ q: "华东" })
      await vi.advanceTimersByTimeAsync(30_000)
      const result = await pending
      expect(result).toMatchObject({ status: "unavailable", code: "E_TIMEOUT", retryable: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it("loadInstances POST /instances/load，limit 默认 200 且必带 projectKey", async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        code: 200,
        data: {
          outcome: "ok",
          retryable: false,
          data: { instanceVersion: 3, entities: [], relations: [], truncated: false },
        },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await loadInstances({ projectKey: "mall", entityTypes: ["DataTask"] })
    expect(result.status).toBe("ok")
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }]
    expect(url).toBe("http://localhost:8082/api/ontology/v1/instances/load")
    expect(init.method).toBe("POST")
    const body = JSON.parse(init.body) as Record<string, unknown>
    expect(body.projectKey).toBe("mall")
    expect(body.limit).toBe(200)
  })

  it("loadInstances 缺 projectKey 直接拒绝；limit 超上限收敛到 500", async () => {
    const missing = await loadInstances({ projectKey: " " })
    expect(missing).toMatchObject({ status: "bad_request", code: "E_INVALID_REQUEST" })

    const fetchMock = vi.fn(async () =>
      reply({ code: 200, data: { outcome: "ok", retryable: false, data: { entities: [], relations: [], truncated: false } } }),
    )
    vi.stubGlobal("fetch", fetchMock)
    await loadInstances({ projectKey: "mall", limit: 10000 })
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body) as Record<string, unknown>
    expect(body.limit).toBe(500)
  })
})

describe("builder 提案通道（唯一写面）", () => {
  it("propose 走 /ingest/proposals/{domain}，outcome 原样透传", async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        code: 200,
        data: { projectKey: "mall", skipped: false, skipReason: null, written: 1, rejected: 1, items: ["gmv: 已写提案（approval#9，待签核）", "x: 拒绝——R-M1: ..."] },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await propose("metrics", { projectKey: "mall", requirement: "统计每日 GMV" })
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v1/ingest/proposals/metrics")
    const init = fetchMock.mock.calls[0][1] as { method: string; body: string }
    expect(init.method).toBe("POST")
    const body = JSON.parse(init.body) as Record<string, unknown>
    expect(body).toEqual({ projectKey: "mall", requirement: "统计每日 GMV" })
    if (result.status === "ok") expect(result.data.items).toHaveLength(2)
  })

  it("propose 拒绝非法域与空需求（不发请求）", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const badDomain = await propose("ghost" as never, { projectKey: "mall", requirement: "x" })
    expect(badDomain).toMatchObject({ status: "bad_request", code: "E_INVALID_REQUEST" })
    const emptyReq = await propose("metrics", { projectKey: "mall", requirement: " " })
    expect(emptyReq).toMatchObject({ status: "bad_request" })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("apply 走 /approvals/{id}/apply 并透传结果", async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        code: 200,
        data: {
          approvalId: 9,
          decision: "applied",
          applied: true,
          entities: [{ entityId: "metric:mall/gmv", entityType: "Metric", outcome: "created", revision: 1 }],
          violations: [],
        },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const applied = await applyApproval(9)
    expect(applied.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v1/ingest/approvals/9/apply")
  })

  it("decideApproval 非法 decision（如 auto_accept）在客户端即拒", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const result = await decideApproval(9, "auto_accept" as never)
    expect(result).toMatchObject({ status: "bad_request", code: "E_INVALID_REQUEST" })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("listApprovals 默认 kind/decision 可选、limit 默认 50", async () => {
    const fetchMock = vi.fn(async () => reply({ code: 200, data: [] }))
    vi.stubGlobal("fetch", fetchMock)
    await listApprovals({ kind: "proposal", decision: "pending" })
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://localhost:8082/api/ontology/v1/ingest/approvals?kind=proposal&decision=pending&limit=50",
    )
  })
})
