import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { apiHost, authToken, hasApiAccess, httpRequestScope, requestJson } from "../../shared/lib/http"
import { BackendContext, sanitizeForLlm } from "../../shared/lib/backend"
import { canonicalToolValue } from "../../shared/dsh-runtime/tool-output"
import { PUBLISH_VERSION_UNAVAILABLE_MESSAGE, publishVersionUnavailableResult } from "../../shared/lib/ontology"

const originalHost = process.env.DATAFORGE_API_HOST
const originalToken = process.env.DATAFORGE_AUTH_TOKEN

beforeEach(() => {
  process.env.DATAFORGE_API_HOST = "http://env-host"
  process.env.DATAFORGE_AUTH_TOKEN = "env-token"
})

afterEach(() => {
  if (originalHost === undefined) delete process.env.DATAFORGE_API_HOST
  else process.env.DATAFORGE_API_HOST = originalHost
  if (originalToken === undefined) delete process.env.DATAFORGE_AUTH_TOKEN
  else process.env.DATAFORGE_AUTH_TOKEN = originalToken
  vi.restoreAllMocks()
})

function envelope(data: unknown) {
  return new Response(JSON.stringify({ code: 200, data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

describe("backend request scope", () => {
  it("keeps concurrent host/token pairs isolated and does not fall back to env", async () => {
    const calls: Array<{ url: string; token: string | null }> = []
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), token: new Headers(init?.headers).get("authorization") })
      await new Promise((resolve) => setTimeout(resolve, 5))
      return envelope({ ok: true })
    })

    await Promise.all([
      httpRequestScope({ apiHost: "http://host-a", authToken: "token-a" }, () => requestJson("/api/test")),
      httpRequestScope({ apiHost: "http://host-b", authToken: "token-b" }, () => requestJson("/api/test")),
    ])
    expect(calls).toHaveLength(2)
    expect(calls).toContainEqual({ url: "http://host-a/api/test", token: "Bearer token-a" })
    expect(calls).toContainEqual({ url: "http://host-b/api/test", token: "Bearer token-b" })

    // run 结束后恢复外层 env，不把任一会话的配置带回进程全局。
    expect(apiHost()).toBe("http://env-host")
    expect(authToken()).toBe("env-token")
  })

  it("uses env only without a scope and does not leak a finished scope", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => envelope({}))

    await httpRequestScope(
      { apiHost: "http://scoped-host", authToken: "scoped-token" },
      () => requestJson("/api/test"),
    )
    expect(apiHost()).toBe("http://env-host")
    expect(authToken()).toBe("env-token")

    await requestJson("/api/test")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[1]
    expect(String(url)).toBe("http://env-host/api/test")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer env-token")
    expect(hasApiAccess()).toBe(true)

    // 作用域是完整凭据边界：缺省 token 不回退 env，避免串用其他会话凭据。
    await httpRequestScope({ apiHost: "http://scoped-host" }, () => requestJson("/api/test"))
    const [fallbackUrl, fallbackInit] = fetchMock.mock.calls[2]
    expect(String(fallbackUrl)).toBe("http://scoped-host/api/test")
    expect(new Headers(fallbackInit?.headers).get("authorization")).toBeNull()

    // 显式空 host 是当前作用域的完整覆盖，不会让 hasApiAccess 误读 env。
    httpRequestScope({ apiHost: "" }, () => {
      expect(hasApiAccess()).toBe(false)
      expect(() => apiHost()).toThrow(/DATAFORGE_API_HOST/)
    })
  })

  it("supports explicit host/publishVersion without writing process env", () => {
    const context = new BackendContext({
      host: "http://isolated/",
      authToken: "secret",
      publishVersion: 42,
      writeProcessEnv: false,
    })
    expect(context.publishVersion).toBe(42)
    expect(process.env.DATAFORGE_API_HOST).toBe("http://env-host")
    expect(process.env.DATAFORGE_AUTH_TOKEN).toBe("env-token")
  })

  it("keeps the legacy default of writing process env", () => {
    const context = new BackendContext({
      apiHost: "http://legacy/",
      authToken: "legacy-token",
      publishVersion: 7,
    })
    expect(context.publishVersion).toBe(7)
    expect(process.env.DATAFORGE_API_HOST).toBe("http://legacy")
    expect(process.env.DATAFORGE_AUTH_TOKEN).toBe("legacy-token")
  })

  it("统一工具出口递归移除发布版字段、令牌和连接串", () => {
    const output = canonicalToolValue(JSON.stringify({
      ok: false,
      publishVersion: 123,
      nested: { publicVersion: 456, token: "abc", message: "failed at publishVersion=123" },
      jdbcUrl: "jdbc:hive2://user:pass@host/db",
    }))
    const text = JSON.stringify(output)
    expect(text).not.toContain("publishVersion")
    expect(text).not.toContain("publicVersion")
    expect(text).not.toContain("123")
    expect(text).not.toContain("456")
    expect(text).not.toContain("abc")
    expect(text).not.toContain("user:pass")
    expect(sanitizeForLlm({ currentPublishVersion: 9 })).toEqual({})
    const errorText = JSON.stringify(sanitizeForLlm({
      ok: false,
      code: "E_PUBLISH_VERSION_NOT_FOUND",
      message: "GET /ontology/v2/publish/versions/12345 failed: publishVersion=12345 not found; token=abcdef123456",
      detail: { connectionString: "jdbc:postgresql://u:p@host/db" },
    }))
    expect(errorText).not.toContain("12345")
    expect(errorText).not.toContain("publishVersion")
    expect(errorText).not.toContain("abcdef123456")
    expect(errorText).not.toContain("u:p")
  })

  it("常见 token、纯 userinfo URI 与英文/中文自然语言发布版本均脱敏", () => {
    const text = JSON.stringify(sanitizeForLlm({
      access: "access_token=abcdef123456",
      uri: "https://TOKEN@example.com/y",
      english: "publish version 71 not found",
      chinese: "发布版本 71 已固定",
    }))
    expect(text).not.toContain("abcdef123456")
    expect(text).not.toContain("TOKEN@")
    expect(text).not.toContain("publish version 71")
    expect(text).not.toContain("发布版本 71")
    expect(text).not.toContain("71")
  })

  it("固定版本不可用错误统一为无版本号提示", () => {
    const mapped = publishVersionUnavailableResult({
      status: "not_found",
      code: "E_PUBLISH_VERSION_NOT_FOUND",
      message: `publishVersion=12345 not found; only latest 10 retained`,
      retryable: false,
    })
    expect(mapped.message).toBe(PUBLISH_VERSION_UNAVAILABLE_MESSAGE)
    expect(mapped.message).not.toMatch(/(?:publishVersion|发布版本?号?)\s*[:：#=]?\s*\d+/i)
    expect(mapped.message).not.toContain("12345")
    expect(mapped.message).toContain("最近 10 个")
  })
})
