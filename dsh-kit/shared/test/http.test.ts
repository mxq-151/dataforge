/**
 * Phase 1 共享传输层：分类与信封解包。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  HttpError,
  classifyHttpFailure,
  isAuthFailure,
  requestJson,
  toolOk,
} from "../lib/http"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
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

describe("classifyHttpFailure", () => {
  it("业务 code 优先于 HTTP status", () => {
    expect(classifyHttpFailure(200, 401)).toBe("unauthenticated")
    expect(classifyHttpFailure(200, 403)).toBe("forbidden")
    expect(classifyHttpFailure(200, 404)).toBe("not_found")
    expect(classifyHttpFailure(200, 409)).toBe("conflict")
    expect(classifyHttpFailure(200, 400)).toBe("bad_request")
    expect(classifyHttpFailure(200, 500)).toBe("unavailable")
  })

  it("无业务 code 时按 HTTP status 分类", () => {
    expect(classifyHttpFailure(401)).toBe("unauthenticated")
    expect(classifyHttpFailure(403)).toBe("forbidden")
    expect(classifyHttpFailure(404)).toBe("not_found")
    expect(classifyHttpFailure(409)).toBe("conflict")
    expect(classifyHttpFailure(400)).toBe("bad_request")
    expect(classifyHttpFailure(502)).toBe("unavailable")
  })

  it("auth 兼容判断同时覆盖新旧状态", () => {
    expect(isAuthFailure("auth")).toBe(true)
    expect(isAuthFailure("unauthenticated")).toBe(true)
    expect(isAuthFailure("forbidden")).toBe(true)
    expect(isAuthFailure("not_found")).toBe(false)
    expect(isAuthFailure("unavailable")).toBe(false)
  })
})

describe("requestJson", () => {
  it("成功解包 data", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 200, message: "ok", data: { value: 1 } })))
    await expect(requestJson("/api/test")).resolves.toEqual({ value: 1 })
  })

  it("HTTP 200 + 业务 401 判 unauthenticated", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 401, message: "未登录" })))
    await expect(requestJson("/api/test")).rejects.toMatchObject({
      name: "HttpError",
      kind: "unauthenticated",
      status: 200,
      businessCode: 401,
    })
  })

  it("HTTP 403 无业务 code 判 forbidden", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply("", 403)))
    await expect(requestJson("/api/test")).rejects.toMatchObject({
      name: "HttpError",
      kind: "forbidden",
      status: 403,
    })
  })

  it("业务 404/409/400 分别归类", async () => {
    for (const [code, kind] of [
      [404, "not_found"],
      [409, "conflict"],
      [400, "bad_request"],
    ] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => reply({ code, message: "fail" })))
      const error = await requestJson("/api/test").catch((item) => item)
      expect(error).toBeInstanceOf(HttpError)
      expect(error.kind).toBe(kind)
      expect(error.businessCode).toBe(code)
    }
  })

  it("兼容服务端 msg 字段", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 409, msg: "正在变更" })))
    await expect(requestJson("/api/test")).rejects.toThrow(/正在变更/)
  })

  it("拒绝非 /api 路径", async () => {
    await expect(requestJson("http://evil.test/api/test")).rejects.toMatchObject({ kind: "bad_request" })
  })
})

describe("toolOk 收窄", () => {
  it("超过 8KB 时保留结构并标 truncated", () => {
    const payload = toolOk({ items: Array.from({ length: 100 }, (_, index) => ({ index, text: "x".repeat(300) })) })
    const parsed = JSON.parse(payload)
    expect(parsed.ok).toBe(true)
    expect(parsed.truncated).toBe(true)
    expect(parsed.items.length).toBeLessThanOrEqual(5)
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(8 * 1024)
  })

  it("收缩后仍超限时优先保留 issues 等可行动字段，大明细整体丢弃", () => {
    // req-20261203-123655：req-align 返回超限后只剩计数摘要，issues 全丢，
    // 模型只能去读套件源码反推 schema。这里锁定「issues 必须活下来」。
    const bulk = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`k${index}`, "x".repeat(120)]))
    const issues = Array.from({ length: 30 }, (_, index) => ({
      code: "E_METRIC_FIELD",
      path: `metrics[${index}].indicatorKind`,
      expected: "atomic | derived",
      message: "必填字段缺失",
    }))
    const payload = toolOk({ issues, items: bulk })
    const parsed = JSON.parse(payload)
    expect(parsed.ok).toBe(true)
    expect(parsed.truncated).toBe(true)
    // shrinkStrings 只留 5 条；优先字段版至少保留到 40 条，且字段内容完整
    expect(parsed.issues.length).toBe(30)
    expect(parsed.issues[0].expected).toContain("atomic")
    expect(parsed.items).toBeUndefined()
    expect(parsed.droppedKeys).toContain("items")
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(8 * 1024)
  })
})
