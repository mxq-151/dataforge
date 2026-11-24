import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoRelease from "./onto-release"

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
  return JSON.parse(String(await ontoRelease.execute(args as never, {} as never)))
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

describe("onto-release", () => {
  it("publish 用 POST /releases，请求体透传版本与约束", async () => {
    const calls = stubFetch(
      200,
      envelope({ outcome: "ok", retryable: false, data: { releaseVersion: "v1.2", status: "published" } }),
    )
    const result = await run({
      action: "publish",
      releaseVersion: "v1.2",
      vocabulary: { metricUnits: ["元"] },
      entityClassCount: 16,
      relationCount: 20,
    })
    expect(result.ok).toBe(true)
    expect(result.data.releaseVersion).toBe("v1.2")
    expect(calls[0].url).toBe("http://api.test/ontology/v1/releases")
    expect(calls[0].init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      releaseVersion: "v1.2",
      vocabulary: { metricUnits: ["元"] },
      entityClassCount: 16,
      relationCount: 20,
    })
  })

  it("latest/get/list/revoke 命中各自路径与方法", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: {} }))

    await run({ action: "latest" })
    expect(calls[0].url).toBe("http://api.test/ontology/v1/releases/latest")

    await run({ action: "get", version: "v1.2" })
    expect(calls[1].url).toBe("http://api.test/ontology/v1/releases/v1.2")

    await run({ action: "list", limit: 10, offset: 20 })
    expect(calls[2].url).toContain("/ontology/v1/releases?")
    expect(calls[2].url).toContain("offset=20")

    await run({ action: "revoke", version: "v1.2" })
    expect(calls[3].url).toBe("http://api.test/ontology/v1/releases/v1.2/revoke")
    expect(calls[3].init?.method).toBe("POST")
  })

  it("E_RELEASE_IMMUTABLE 保留原错误码并映射为 conflict", async () => {
    stubFetch(
      200,
      envelope({
        outcome: "failed",
        retryable: false,
        data: null,
        error: { code: "E_RELEASE_IMMUTABLE", message: "版本已发布不可改" },
      }),
    )
    const result = await run({ action: "publish", releaseVersion: "v1.2" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_RELEASE_IMMUTABLE")
    expect(result.status).toBe("conflict")
  })
})
