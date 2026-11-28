import { afterEach, describe, expect, it, vi } from "vitest"
import {
  getLatestSchemaRelease,
  getStateCurrent,
  listAssets,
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
  return { code: 200, message: "ok", data: { outcome: "ok", retryable: false, data, meta: { publishVersion: 7, currentPublishVersion: 7, stale: false, warnings: [], elapsedMs: 1 }, ...extra } }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("本体只读客户端（v1/v2 前缀）", () => {
  it("state/current 走 v2 且直接解外层 Result（无内层信封）", async () => {
    const fetchMock = vi.fn(async () => reply({
      code: 200,
      message: "ok",
      data: { stateRevision: 7, publishVersion: 7, assetCount: 12, contentHash: "sha256:abc", schemaRelease: "v1.5" },
    }))
    vi.stubGlobal("fetch", fetchMock)
    const result = await getStateCurrent()
    expect(result.status).toBe("ok")
    if (result.status === "ok") {
      expect(result.data.assetCount).toBe(12)
      expect(result.data.contentHash).toBe("sha256:abc")
    }
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v2/state/current")
  })

  it("assets 走 v2 且查询参数用 publishVersion", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ records: [], total: 0, current: 1, size: 20, pages: 0 })))
    vi.stubGlobal("fetch", fetchMock)
    const result = await listAssets({ entityType: "SourceEntity", scope: "published", publishVersion: 7, size: 20 })
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://localhost:8082/api/ontology/v2/assets?entityType=SourceEntity&scope=published&publishVersion=7&size=20",
    )
  })

  it("schema-releases/latest 仍走 v1", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ releaseVersion: "v1.5", vocabulary: { entityClasses: [] } })))
    vi.stubGlobal("fetch", fetchMock)
    const result = await getLatestSchemaRelease()
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v1/schema-releases/latest")
  })

  it("内层 failed 时保留后端错误码，不糊成统一失败", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({
      code: 200,
      data: {
        outcome: "failed",
        retryable: false,
        data: null,
        error: { code: "E_ASSET_NOT_IN_VERSION", message: "资产不在发布版" },
      },
    })))
    const result = await listAssets({ entityType: "SourceEntity", publishVersion: 3 })
    expect(result).toMatchObject({ status: "not_found", code: "E_ASSET_NOT_IN_VERSION", message: "资产不在发布版" })
  })

  it("HTTP 200 但外层业务 code=404 仍判 not_found", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "不存在" })))
    const result = await getStateCurrent()
    expect(result).toMatchObject({ status: "not_found", code: "E_BUSINESS_404" })
  })

  it("图查询只放行 SELECT / ASK", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ kind: "ask", columns: [], rows: [], booleanValue: true, truncated: false })))
    vi.stubGlobal("fetch", fetchMock)

    const rejected = await queryGraph({ query: "DELETE WHERE { ?s ?p ?o }" })
    expect(rejected).toMatchObject({ status: "bad_request", code: "E_INVALID_REQUEST" })
    expect(fetchMock).not.toHaveBeenCalled()

    const accepted = await queryGraph({ query: "SELECT ?s WHERE { ?s ?p ?o } LIMIT 1" })
    expect(accepted.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toContain("/api/ontology/v1/graph/query")
  })

  it("未注入 DATAFORGE_API_HOST 时给出可操作错误", async () => {
    const saved = process.env.DATAFORGE_API_HOST
    delete process.env.DATAFORGE_API_HOST
    const result = await getStateCurrent()
    process.env.DATAFORGE_API_HOST = saved
    expect(result).toMatchObject({ status: "unavailable", code: "E_UNAVAILABLE" })
  })
})

describe("agent 对接计划 §3.1 术语函数", () => {
  it("resolveTerm 命中返回 RESOLVED（仍走 v1）", async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        code: 200,
        message: "ok",
        data: { status: "RESOLVED", matchedBy: "canonicalName", term: { termCode: "T1", canonicalName: "净销售额" }, candidates: [] },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await resolveTerm({ q: "净销售额" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.status).toBe("RESOLVED")
    expect(fetchMock.mock.calls[0][0]).toContain("/api/ontology/v1/business-terms/resolve")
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
})
