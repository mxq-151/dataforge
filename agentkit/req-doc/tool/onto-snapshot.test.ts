import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoSnapshot from "./onto-snapshot"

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
  return JSON.parse(String(await ontoSnapshot.execute(args as never, {} as never)))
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

describe("onto-snapshot", () => {
  it("create 用 POST，body 带 projectKey/purpose/label", async () => {
    const calls = stubFetch(
      200,
      envelope({ outcome: "ok", retryable: false, data: { snapshotId: "snap-1", purpose: "render" } }),
    )
    const result = await run({ action: "create", projectKey: "proj", purpose: "render", label: "r1" })
    expect(result.ok).toBe(true)
    expect(result.data.snapshotId).toBe("snap-1")
    expect(calls[0].url).toBe("http://api.test/ontology/v1/snapshots")
    expect(calls[0].init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      projectKey: "proj",
      purpose: "render",
      label: "r1",
    })
  })

  it("get 用 GET /snapshots/{id}，snapshotId 正确编码", async () => {
    const calls = stubFetch(
      200,
      envelope({ outcome: "ok", retryable: false, data: { snapshotId: "a/b", entities: [] } }),
    )
    const result = await run({ action: "get", snapshotId: "a/b" })
    expect(result.ok).toBe(true)
    expect(calls[0].url).toBe("http://api.test/ontology/v1/snapshots/a%2Fb")
  })

  it("create 缺 projectKey 时不发请求", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: {} }))
    const result = await run({ action: "create" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVALID_REQUEST")
    expect(calls).toHaveLength(0)
  })
})
