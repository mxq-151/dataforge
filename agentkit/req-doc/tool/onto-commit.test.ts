import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ontoCommit from "./onto-commit"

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

function envelope(data: unknown, code = 200) {
  return { code, message: code === 200 ? "ok" : "fail", data }
}

const okEntity = {
  entityId: "metric:test_db/sales_channel/catalog_return_amt",
  entityType: "Metric",
  status: "confirmed",
  expectedRevision: 1,
  entityRevision: 2,
  payload: { name: "退货金额", unit: "元" },
  relations: { inDomain: "domain:test_db/sales_channel", fromField: ["f_5a02"] },
}

async function run(args: Record<string, unknown>) {
  return JSON.parse(String(await ontoCommit.execute(args as never, {} as never)))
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

describe("onto-commit", () => {
  it("请求体按 EntityCommit 构造，并回传 closureEvaluated=false", async () => {
    const calls = stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: {
          instanceVersion: 9,
          results: [{ entityId: okEntity.entityId, outcome: "applied", revision: 2 }],
          committed: 1,
          rejected: 0,
        },
        meta: { instanceVersion: 9, closureEvaluated: false },
      }),
    )

    const result = await run({ projectKey: "proj", runId: "run-1", entities: [okEntity] })
    expect(result.ok).toBe(true)
    expect(result.closureEvaluated).toBe(false)
    expect(result.results[0].outcome).toBe("applied")
    expect(calls[0].url).toBe("http://api.test/ontology/v1/instances/commit")
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      projectKey: "proj",
      runId: "run-1",
      entities: [okEntity],
      invalidate: [],
    })
  })

  it("派生指标 formula 占位符数不匹配时本地拒绝，不发请求", async () => {
    const calls = stubFetch(200, envelope({}))
    const result = await run({
      projectKey: "proj",
      entities: [
        {
          ...okEntity,
          entityId: "metric:derived",
          payload: { name: "损失率", unit: "%", formula: "{ref0} / {ref1}" },
          relations: { inDomain: "domain:d", derivedFrom: ["metric:a", "metric:b", "metric:c"] },
        },
      ],
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVALID_REQUEST")
    expect(result.requirements.join("\n")).toContain("formula")
    expect(calls).toHaveLength(0)
  })

  it("status 不是 confirmed 时本地拒绝", async () => {
    stubFetch(200, envelope({}))
    const result = await run({ projectKey: "proj", entities: [{ ...okEntity, status: "draft" }] })
    expect(result.ok).toBe(false)
    expect(result.requirements.join("\n")).toContain("confirmed")
  })

  it("SubjectDomain.shares 未获用户确认时本地拒绝，不发请求", async () => {
    const calls = stubFetch(200, envelope({}))
    const result = await run({
      projectKey: "proj",
      entities: [
        {
          entityId: "domain:test_db/sales_channel",
          entityType: "SubjectDomain",
          status: "confirmed",
          payload: { code: "sales_channel" },
          relations: { shares: ["table:test_db/customer"] },
        },
      ],
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_INVALID_REQUEST")
    expect(result.requirements.join("\n")).toContain("模型不得自行写 shares")
    expect(calls).toHaveLength(0)
  })

  it("shares 命中用户确认清单且目标是 dim 表时放行", async () => {
    const calls = stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: { instanceVersion: 10, results: [], committed: 1, rejected: 0 },
        meta: { instanceVersion: 10, closureEvaluated: false },
      }),
    )
    const result = await run({
      projectKey: "proj",
      confirmedSharedTables: ["table:test_db/date_dim"],
      entities: [
        {
          entityId: "domain:test_db/sales_channel",
          entityType: "SubjectDomain",
          status: "confirmed",
          relations: { shares: ["table:test_db/date_dim"] },
        },
        {
          entityId: "table:test_db/date_dim",
          entityType: "SourceEntity",
          status: "confirmed",
          payload: { tableKind: "dim", columnInventory: "unknown" },
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    const body = JSON.parse(String(calls[0].init?.body))
    expect(body.entities[0]).toMatchObject({
      entityId: "domain:test_db/sales_channel",
      relations: { shares: ["table:test_db/date_dim"] },
    })
  })
})
