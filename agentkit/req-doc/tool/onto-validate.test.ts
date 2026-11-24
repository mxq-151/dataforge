import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoValidate from "./onto-validate"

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
  return JSON.parse(String(await ontoValidate.execute(args as never, {} as never)))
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

describe("onto-validate", () => {
  it("建议性校验：enforced=false，notCovered 非空时 fullyCovered=false", async () => {
    const calls = stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: {
          mode: "payload",
          resultState: "ok",
          violations: [],
          requirements: [],
          notCovered: ["G9 闭包"],
        },
        meta: { enforced: false },
      }),
    )

    const result = await run({ mode: "payload", projectKey: "proj", entities: [{ entityId: "m1" }] })
    expect(result.ok).toBe(true)
    expect(result.advisory).toBe(true)
    expect(result.enforced).toBe(false)
    expect(result.passed).toBe(true)
    expect(result.fullyCovered).toBe(false)
    expect(result.notCovered).toEqual(["G9 闭包"])
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      projectKey: "proj",
      entities: [{ entityId: "m1" }],
    })
  })

  it("resultState=unknown 时 passed=false，不把 unknown 当通过", async () => {
    stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: { mode: "stored", resultState: "unknown", violations: [], requirements: ["缺少 shapes"], notCovered: [] },
        meta: { enforced: false },
      }),
    )
    const result = await run({ mode: "stored", projectKey: "proj" })
    expect(result.ok).toBe(true)
    expect(result.resultState).toBe("unknown")
    expect(result.passed).toBe(false)
  })

  it("stored 模式缺 projectKey 时本地拒绝，不发请求", async () => {
    const calls = stubFetch(200, envelope({}))
    const result = await run({ mode: "stored" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVALID_REQUEST")
    expect(calls).toHaveLength(0)
  })
})
