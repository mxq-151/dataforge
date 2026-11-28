import { afterEach, describe, expect, it, vi } from "vitest"
import {
  getDatasetSnapshot,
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
    const result = await getDatasetSnapshot("snap-1")
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v1/dataset-snapshots/snap-1")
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
    const result = await getDatasetSnapshot("missing")
    expect(result).toMatchObject({ status: "not_found", code: "E_SNAPSHOT_NOT_FOUND", message: "快照不存在" })
  })

  it("HTTP 200 但外层业务 code=404 仍判 not_found", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "不存在" })))
    const result = await getDatasetSnapshot("missing")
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
  })

  it("未注入 DATAFORGE_API_HOST 时给出可操作错误", async () => {
    const saved = process.env.DATAFORGE_API_HOST
    delete process.env.DATAFORGE_API_HOST
    const result = await getDatasetSnapshot("snap-1")
    process.env.DATAFORGE_API_HOST = saved
    expect(result).toMatchObject({ status: "unavailable", code: "E_UNAVAILABLE" })
  })
})

describe("agent 对接计划 §3.1 术语/实例函数", () => {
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
})
