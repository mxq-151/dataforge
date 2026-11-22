/**
 * Phase 1：data-analysis 把共享分类映射到 A 段，不再把 404/409 混成 A08。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { metadataGet, toolError } from "./client"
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

describe("data-analysis 传输分类", () => {
  it("401 → A13", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 401, message: "无权限" })))
    await expect(metadataGet("/api/metadata/table/columns")).rejects.toMatchObject({ code: CODES.AUTH_DENIED })
  })

  it("403 → A13（认证类失败仍聚合到 A13）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 403, message: "无权限" })))
    await expect(metadataGet("/api/metadata/table/columns")).rejects.toMatchObject({ code: CODES.AUTH_DENIED })
  })

  it("404 → A16", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "不存在" })))
    await expect(metadataGet("/api/metadata/table/columns")).rejects.toMatchObject({ code: CODES.NOT_FOUND })
  })

  it("409 → A17", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 409, message: "冲突" })))
    await expect(metadataGet("/api/metadata/table/columns")).rejects.toMatchObject({ code: CODES.CONFLICT })
  })

  it("400 → A06", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 400, message: "参数错误" })))
    await expect(metadataGet("/api/metadata/table/columns")).rejects.toMatchObject({ code: CODES.SCHEMA_INVALID })
  })

  it("toolError 输出 A 段错误码", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 409, message: "冲突" })))
    const error = await metadataGet("/api/metadata/table/columns").catch((item) => item)
    expect(JSON.parse(toolError(error))).toMatchObject({ ok: false, code: CODES.CONFLICT })
  })
})
