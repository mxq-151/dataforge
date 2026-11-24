/**
 * /ontology/v1 客户端单测：请求路径/请求体构造、四态外壳解析、错误码保留。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  commitInstances,
  diffRun,
  entityRevisions,
  getSemanticView,
  loadInstances,
  revokeRelease,
  validateGraph,
  type EntityCommit,
} from "./ontology"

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

function bodyOf(call: Call): unknown {
  return call.init?.body ? JSON.parse(String(call.init.body)) : undefined
}

const entity: EntityCommit = {
  entityId: "metric:test_db/sales_channel/catalog_return_amt",
  entityType: "Metric",
  scope: "project",
  status: "confirmed",
  expectedRevision: 2,
  entityRevision: 3,
  payload: { name: "退货金额", unit: "元" },
  relations: { inDomain: "domain:test_db/sales_channel", fromField: ["f_5a02"] },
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

describe("ontology 客户端", () => {
  it("commit：POST /instances/commit，带 projectKey/runId/entities/invalidate，并保留 closureEvaluated=false", async () => {
    const calls = stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: {
          instanceVersion: 7,
          results: [{ entityId: entity.entityId, outcome: "applied", revision: 3 }],
          committed: 1,
          rejected: 0,
        },
        meta: { instanceVersion: 7, closureEvaluated: false },
      }),
    )

    const result = await commitInstances("proj", [entity], {
      runId: "run-1",
      invalidate: [{ entityId: "metric:old", expectedRevision: 4 }],
    })

    expect(calls[0].url).toBe("http://api.test/ontology/v1/instances/commit")
    expect(calls[0].init?.method).toBe("POST")
    expect(bodyOf(calls[0])).toMatchObject({
      projectKey: "proj",
      runId: "run-1",
      entities: [entity],
      invalidate: [{ entityId: "metric:old", expectedRevision: 4 }],
    })
    expect(result.status).toBe("ok")
    if (result.status === "ok") {
      expect(result.data.instanceVersion).toBe(7)
      expect(result.meta?.closureEvaluated).toBe(false)
    }
  })

  it("commit：outcome=failed 时保留 E_CONFLICT_REVISION，不吞成笼统失败", async () => {
    stubFetch(
      200,
      envelope({
        outcome: "failed",
        retryable: false,
        data: null,
        error: { code: "E_CONFLICT_REVISION", message: "revision mismatch" },
        meta: { instanceVersion: 7 },
      }),
    )

    const result = await commitInstances("proj", [entity])
    expect(result.status).toBe("conflict")
    if (result.status !== "ok") {
      expect(result.code).toBe("E_CONFLICT_REVISION")
      expect(result.message).toBe("revision mismatch")
      expect(result.retryable).toBe(false)
    }
  })

  it("HTTP 401 且无 OntologyResponse 时映射为 unauthenticated，不丢状态", async () => {
    stubFetch(401, { code: 401, message: "unauthorized", data: null })
    const result = await commitInstances("proj", [entity])
    expect(result.status).toBe("unauthenticated")
    if (result.status !== "ok") {
      expect(result.code).toBe("E_HTTP_401")
      expect(result.retryable).toBe(false)
    }
  })

  it("load/revisions：body 与 query 字段按后端契约构造", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: { entities: [] } }))
    await loadInstances({ projectKey: "proj", entityTypes: ["Metric"], domainCode: "d1", includeShared: true, limit: 10 })
    expect(calls[0].url).toBe("http://api.test/ontology/v1/instances/load")
    expect(bodyOf(calls[0])).toEqual({
      projectKey: "proj",
      entityTypes: ["Metric"],
      domainCode: "d1",
      includeShared: true,
      limit: 10,
    })

    await entityRevisions("proj", "metric:1")
    expect(calls[1].url).toContain("/ontology/v1/instances/revisions?")
    expect(calls[1].url).toContain("projectKey=proj")
    expect(calls[1].url).toContain("entityId=metric%3A1")
  })

  it("validate：payload 模式原样带 entities，响应 notCovered 可解析", async () => {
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
          notCovered: ["SHACL 不覆盖 G9 闭包"],
        },
        meta: { enforced: false },
      }),
    )

    const result = await validateGraph({ projectKey: "proj", entities: [entity] })
    expect(calls[0].url).toBe("http://api.test/ontology/v1/graph/validate")
    expect(bodyOf(calls[0])).toMatchObject({ projectKey: "proj", entities: [entity] })
    expect(result.status).toBe("ok")
    if (result.status === "ok") {
      expect(result.data.resultState).toBe("ok")
      expect(result.data.notCovered).toEqual(["SHACL 不覆盖 G9 闭包"])
      expect(result.meta?.enforced).toBe(false)
    }
  })

  it("run-diff：diffStatus=unknown 原样返回，不伪造 findings", async () => {
    stubFetch(
      200,
      envelope({
        outcome: "ok",
        retryable: false,
        data: { diffStatus: "unknown", findings: [], summary: { added: 0 } },
      }),
    )
    const result = await diffRun("run-1")
    expect(result.status).toBe("ok")
    if (result.status === "ok") {
      expect(result.data.diffStatus).toBe("unknown")
      expect(result.data.findings).toEqual([])
    }
  })

  it("semantic view / release：路径参数与查询参数正确编码", async () => {
    const calls = stubFetch(200, envelope({ outcome: "ok", retryable: false, data: {} }))
    await getSemanticView(3, { database: "test_db", table: "catalog_sales", includeFields: true })
    expect(calls[0].url).toContain("/ontology/v1/semantic-views/3?")
    expect(calls[0].url).toContain("database=test_db")
    expect(calls[0].url).toContain("includeFields=true")

    await revokeRelease("v1.2")
    expect(calls[1].url).toBe("http://api.test/ontology/v1/releases/v1.2/revoke")
    expect(calls[1].init?.method).toBe("POST")
  })
})
