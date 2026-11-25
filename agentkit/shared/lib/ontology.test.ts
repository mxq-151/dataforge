import { afterEach, describe, expect, it, vi } from "vitest"
import { getSnapshot, listGenerations, queryGraph } from "./ontology"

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
