import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoSemanticView from "./onto-semantic-view"

const ENV_HOST = "DATAFORGE_API_HOST"
const ENV_TOKEN = "DATAFORGE_AUTH_TOKEN"
type Call = { url: string; init?: RequestInit }

function stubFetch(status: number, body: unknown): Call[] {
  const calls: Call[] = []
  const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    } as unknown as Response
  })
  vi.stubGlobal("fetch", fn)
  return calls
}

function envelope(data: unknown) {
  return { code: 200, message: "ok", data }
}

async function run(args: Record<string, unknown>) {
  return JSON.parse(String(await ontoSemanticView.execute(args as never, {} as never)))
}

beforeEach(() => {
  process.env[ENV_HOST] = "http://api.test"
  process.env[ENV_TOKEN] = "token-xxx"
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env[ENV_HOST]
  delete process.env[ENV_TOKEN]
})

describe("onto-semantic-view", () => {
  it("build 用 POST /semantic-views/build", async () => {
    const calls = stubFetch(
      200,
      envelope({ outcome: "ok", retryable: false, data: { viewVersion: 4 } }),
    )
    const result = await run({ action: "build", label: "v4", providerId: "p1" })
    expect(result.ok).toBe(true)
    expect(result.data.viewVersion).toBe(4)
    expect(calls[0].url).toBe("http://api.test/ontology/v1/semantic-views/build")
    expect(calls[0].init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ label: "v4", providerId: "p1" })
  })

  it("latest/get/list 各自命中后端路径并带查询参数", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: [] }))

    await run({ action: "latest", database: "test_db", table: "catalog_sales", includeFields: true })
    expect(calls[0].url).toContain("/ontology/v1/semantic-views/latest?")
    expect(calls[0].url).toContain("includeFields=true")

    await run({ action: "get", viewVersion: 3, database: "test_db" })
    expect(calls[1].url).toContain("/ontology/v1/semantic-views/3?")
    expect(calls[1].url).toContain("database=test_db")

    await run({ action: "list", limit: 5 })
    expect(calls[2].url).toContain("/ontology/v1/semantic-views?")
    expect(calls[2].url).toContain("limit=5")
  })

  it("get 缺 viewVersion 时不发请求", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: {} }))
    const result = await run({ action: "get" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVALID_REQUEST")
    expect(calls).toHaveLength(0)
  })
})
