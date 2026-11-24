import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoRun from "./onto-run"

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
  return JSON.parse(String(await ontoRun.execute(args as never, {} as never)))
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

describe("onto-run", () => {
  it("commits 用 GET /runs/{runId}/commits", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: [] }))
    const result = await run({ action: "commits", runId: "run-1" })
    expect(result.ok).toBe(true)
    expect(calls[0].url).toBe("http://api.test/ontology/v1/runs/run-1/commits")
    expect(calls[0].init?.method ?? "GET").toBe("GET")
  })

  it("finish 用 POST，body 为 {status}", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: { runId: "run-1" } }))
    const result = await run({ action: "finish", runId: "run-1", status: "committed" })
    expect(result.ok).toBe(true)
    expect(calls[0].url).toBe("http://api.test/ontology/v1/runs/run-1/finish")
    expect(calls[0].init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ status: "committed" })
  })

  it("diffStatus=unknown 时明确提示 findings 为空不代表没有变化", async () => {
    stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: { diffStatus: "unknown", baselineVersion: 3, findings: [] },
      }),
    )
    const result = await run({ action: "diff", runId: "run-1" })
    expect(result.ok).toBe(true)
    expect(result.diffStatus).toBe("unknown")
    expect(result.note).toContain("不代表没有变化")
  })
})
