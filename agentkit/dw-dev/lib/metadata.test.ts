/**
 * Phase 1：dw-dev 元数据访问复用共享传输层，并保留 auth/not_found/conflict/bad_request 分类。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fetchTableColumns, fetchTableDetail, mapFailure } from "./metadata"
import { HttpError } from "../../shared/lib/http"
import { CODES } from "./constants"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

beforeEach(() => {
  process.env.DATAFORGE_API_HOST = "http://api.test"
  process.env.DATAFORGE_AUTH_TOKEN = "token"
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.DATAFORGE_API_HOST
  delete process.env.DATAFORGE_AUTH_TOKEN
})

describe("dw-dev 元数据分类", () => {
  it.each([
    [401, "unauthenticated", CODES.METADATA_AUTH],
    [403, "forbidden", CODES.METADATA_AUTH],
    [404, "not_found", CODES.METADATA_NOT_FOUND],
    [409, "conflict", CODES.METADATA_CONFLICT],
    [400, "bad_request", CODES.METADATA_BAD_REQUEST],
    [500, "unavailable", CODES.METADATA_UNAVAILABLE],
  ])("业务 code=%s 映射为 %s", async (code, status, expectedCode) => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code, message: "fail" })))
    const result = await fetchTableColumns("dw", "t")
    expect(result.status).toBe(status)
    expect(result.code).toBe(expectedCode)
  })

  it("HTTP 403 即使没有业务 code 也判 forbidden", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply("", 403)))
    const result = await fetchTableColumns("dw", "t")
    expect(result.status).toBe("forbidden")
    expect(result.code).toBe(CODES.METADATA_AUTH)
  })

  it("历史 auth 状态仍映射 METADATA_AUTH", () => {
    const result = mapFailure(new HttpError("auth", "legacy"))
    expect(result.status).toBe("auth")
    expect(result.code).toBe(CODES.METADATA_AUTH)
  })

  it("表详情走修正后的 retrieval 路径", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 200, data: { id: 1 } })))
    const result = await fetchTableDetail("dw", "t")
    expect(result.status).toBe("ok")
    expect(result.url).toContain("/api/agent/retrieval/table-detail")
    expect(result.url).not.toContain("/api/metadata/agent/table-detail")
  })
})
