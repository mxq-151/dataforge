import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoLoad from "./onto-load"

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
  return JSON.parse(String(await ontoLoad.execute(args as never, {} as never)))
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

describe("onto-load", () => {
  it("load 用 POST，请求体字段与后端 InstanceLoadRequest 对齐", async () => {
    const calls = stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: { instanceVersion: 5, entities: [{ entityId: "metric:1" }], relations: [], truncated: false },
      }),
    )
    const result = await run({
      action: "load",
      projectKey: "proj",
      entityTypes: ["Metric"],
      domainCode: "d1",
      includeShared: true,
      limit: 10,
    })
    expect(result.ok).toBe(true)
    expect(result.instanceVersion).toBe(5)
    expect(calls[0].url).toBe("http://api.test/ontology/v1/instances/load")
    expect(calls[0].init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      projectKey: "proj",
      entityTypes: ["Metric"],
      domainCode: "d1",
      includeShared: true,
      limit: 10,
    })
  })

  it("revisions 用 GET，projectKey/entityId 走 query 且正确编码", async () => {
    const calls = stubFetch(
      200,
      envelope({ outcome: "ok", retryable: false, data: [{ revision: 2, status: "confirmed" }] }),
    )
    const result = await run({ action: "revisions", projectKey: "proj", entityId: "metric:a/b" })
    expect(result.ok).toBe(true)
    expect(result.revisions).toHaveLength(1)
    expect(calls[0].url).toContain("/ontology/v1/instances/revisions?")
    expect(calls[0].url).toContain("entityId=metric%3Aa%2Fb")
    expect(calls[0].init?.method ?? "GET").toBe("GET")
  })

  it("revisions 缺 entityId 时不发请求", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: [] }))
    const result = await run({ action: "revisions", projectKey: "proj" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVALID_REQUEST")
    expect(calls).toHaveLength(0)
  })
})
