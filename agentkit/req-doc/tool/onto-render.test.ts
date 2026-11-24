import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoRender from "./onto-render"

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
  return JSON.parse(String(await ontoRender.execute(args as never, {} as never)))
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

describe("onto-render", () => {
  it("weak 域默认拒绝，返回 E_WEAK_DOMAIN 且不写快照", async () => {
    const calls = stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: {
          entities: [
            {
              entityId: "domain:test_db/other",
              entityType: "SubjectDomain",
              payload: { code: "domain:test_db/other", weak: true, weakReasons: ["fallback"] },
            },
          ],
        },
      }),
    )

    const result = await run({ projectKey: "proj", domainCode: "domain:test_db/other" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_WEAK_DOMAIN")
    expect(result.weakReasons).toEqual(["fallback"])
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("http://api.test/ontology/v1/instances/load")
  })

  it("非 weak 域通过后创建 render 快照并构建语义视图", async () => {
    const calls = stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: {
          entities: [
            {
              entityId: "domain:test_db/sales_channel",
              entityType: "SubjectDomain",
              payload: { code: "domain:test_db/sales_channel", weak: false },
            },
            { entityId: "dim:test_db/date", entityType: "Dimension", relations: { inDomain: "domain:test_db/sales_channel" } },
            { entityId: "scene:1", entityType: "AnalyticScene", relations: { usesDimension: ["dim:test_db/date"] } },
          ],
        },
      }),
    )

    const result = await run({ projectKey: "proj", domainCode: "domain:test_db/sales_channel", label: "render-1" })
    expect(result.ok).toBe(true)
    expect(result.closureEvaluated).toBe(false)
    expect(result.gatesEvaluated).toContain("E_WEAK_DOMAIN")
    expect(calls.map((call) => call.url)).toEqual([
      "http://api.test/ontology/v1/instances/load",
      "http://api.test/ontology/v1/snapshots",
      "http://api.test/ontology/v1/semantic-views/build",
    ])
    expect(JSON.parse(String(calls[1].init?.body))).toMatchObject({ projectKey: "proj", purpose: "render" })
  })
})
