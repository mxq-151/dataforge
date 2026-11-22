/**
 * Phase 1：task-diag 兼容层保持 D 段行为不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { requestJson, toolError } from "./http"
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

describe("task-diag http 兼容层", () => {
  it("业务 400 仍映射 D07", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 400, message: "参数错误" })))
    await expect(requestJson("/api/test")).rejects.toMatchObject({ code: CODES.SCHEMA })
  })

  it("业务 401 保持原有 D09（不在本 kit 引入新码）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 401, message: "无权限" })))
    await expect(requestJson("/api/test")).rejects.toMatchObject({ code: CODES.API_UNAVAILABLE })
  })

  it("业务 403 仍归 D09，detail 保留具体分类", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 403, message: "无权限" })))
    await expect(requestJson("/api/test")).rejects.toMatchObject({
      code: CODES.API_UNAVAILABLE,
      detail: { kind: "forbidden" },
    })
  })

  it("toolError 能把 HttpError 映射回 D 段", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "不存在" })))
    const error = await requestJson("/api/test").catch((item) => item)
    const parsed = JSON.parse(toolError(error))
    expect(parsed).toMatchObject({ ok: false, code: CODES.API_UNAVAILABLE })
  })
})
