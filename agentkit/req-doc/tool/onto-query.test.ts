import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoQuery, { isReadOnlySparql } from "./onto-query"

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
  return JSON.parse(String(await ontoQuery.execute(args as never, {} as never)))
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

describe("onto-query", () => {
  it("entity 用 GET /graph/entities，projectKey/entityId/format 走 query", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: { triples: [] } }))
    const result = await run({ action: "entity", projectKey: "proj", entityId: "metric:a/b", format: "ttl" })
    expect(result.ok).toBe(true)
    expect(calls[0].url).toContain("/ontology/v1/graph/entities?")
    expect(calls[0].url).toContain("entityId=metric%3Aa%2Fb")
    expect(calls[0].url).toContain("format=ttl")
  })

  it("query 只放行 SELECT/ASK；PREFIX 前缀不影响判定", async () => {
    expect(isReadOnlySparql("SELECT * WHERE { ?s ?p ?o }")).toBe(true)
    expect(isReadOnlySparql("PREFIX ex: <http://ex/>\nASK { ?s ?p ?o }")).toBe(true)
    expect(isReadOnlySparql("INSERT DATA { <a> <b> <c> }")).toBe(false)

    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: { rows: [] } }))
    const rejected = await run({ action: "query", query: "DELETE WHERE { ?s ?p ?o }" })
    expect(rejected.ok).toBe(false)
    expect(rejected.code).toBe("E_INVALID_REQUEST")
    expect(calls).toHaveLength(0)

    const accepted = await run({ action: "query", projectKey: "proj", query: "SELECT * WHERE { ?s ?p ?o }", limit: 20 })
    expect(accepted.ok).toBe(true)
    expect(accepted.readOnly).toBe(true)
    expect(calls[0].url).toBe("http://api.test/ontology/v1/graph/query")
    expect(calls[0].init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({ projectKey: "proj", limit: 20 })
  })

  it("shapes/graphs 命中各自路径", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: [] }))
    await run({ action: "shapes", releaseVersion: "v1.2" })
    expect(calls[0].url).toBe("http://api.test/ontology/v1/graph/shapes/v1.2")

    await run({ action: "graphs" })
    expect(calls[1].url).toBe("http://api.test/ontology/v1/graph/graphs")
  })
})
