import { afterEach, describe, expect, it, vi } from "vitest"
import {
  getBusinessSchemaCardinality,
  getBusinessSchemaRelease,
  queryTargets,
  runQuery,
  semanticContext,
  validateQuery,
} from "../../shared/lib/ontology"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function envelope<T>(data: T) {
  return {
    code: 200,
    message: "ok",
    data,
    meta: { publishVersion: 9, currentPublishVersion: 9, stale: false, warnings: [], elapsedMs: 1 },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("问数客户端：N1 semantic/context", () => {
  it("POST 体只带显式字段，返回指标/实体/关系/warnings", async () => {
    const fetchMock = vi.fn(async () =>
      reply(
        envelope({
          publishVersion: 9,
          schemaVersion: "bs-9",
          metrics: [],
          entities: [],
          relations: [],
          warnings: ["枚举缺失"],
        }),
      ),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await semanticContext({ publishVersion: 9, metricCodes: ["gmv"], include: ["metric"], limit: 10 })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.warnings).toEqual(["枚举缺失"])
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v2/semantic/context")
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.method).toBe("POST")
    expect(JSON.parse(String(init.body))).toEqual({
      publishVersion: 9,
      metricCodes: ["gmv"],
      include: ["metric"],
      limit: 10,
    })
  })

  it("版本过期时保留 HTTP 失败分类", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 410, message: "evicted" }, 410)))
    const result = await semanticContext({ publishVersion: 3 })
    expect(result.status).not.toBe("ok")
    if (result.status !== "ok") expect(result.status).toBe("internal")
  })
})

describe("问数客户端：N2 query/targets", () => {
  it("GET 查询参数含 publishVersion", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ targets: [] })))
    vi.stubGlobal("fetch", fetchMock)
    const result = await queryTargets({ publishVersion: 9 })
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://localhost:8082/api/ontology/v2/query/targets?publishVersion=9",
    )
  })
})

describe("问数客户端：N3 query/validate + N4 query/run", () => {
  it("validate 只发送显式参数，业务码失败仍按信封解包", async () => {
    const fetchMock = vi.fn(async () =>
      reply(
        envelope({
          valid: false,
          readOnly: false,
          errors: [{ code: "E_QUERY_NOT_READONLY", message: "not select" }],
          warnings: [],
          referencedTables: [],
          referencedColumns: [],
        }),
      ),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await validateQuery({ publishVersion: 9, datasourceId: 2, sql: "DELETE FROM t", maxRows: 200 })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.readOnly).toBe(false)
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({
      publishVersion: 9,
      datasourceId: 2,
      sql: "DELETE FROM t",
      maxRows: 200,
    })
  })

  it("run 发送 queryId/maxRows/timeoutMs，返回结果集", async () => {
    const fetchMock = vi.fn(async () =>
      reply(
        envelope({
          queryId: "qa-1-q1",
          datasourceId: 2,
          columns: [{ name: "gmv" }],
          rows: [{ gmv: 1 }],
          rowCount: 1,
          truncated: false,
          elapsedMs: 5,
        }),
      ),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await runQuery({
      publishVersion: 9,
      datasourceId: 2,
      sql: "SELECT 1",
      maxRows: 200,
      timeoutMs: 30000,
      queryId: "qa-1-q1",
    })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.queryId).toBe("qa-1-q1")
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(init.body))).toMatchObject({
      publishVersion: 9,
      datasourceId: 2,
      sql: "SELECT 1",
      maxRows: 200,
      timeoutMs: 30000,
      queryId: "qa-1-q1",
    })
  })
})

describe("问数客户端：R6/R9 业务 Schema 头与基数校验", () => {
  it("按发布版读取 schema 头与 cardinality", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(envelope({ schemaVersion: "bs-9", sourcePublishVersion: 9, status: "READY", schema: null })))
      .mockResolvedValueOnce(
        reply(envelope({ schemaVersion: "bs-9", publishVersion: 9, entityCount: 3, relationCount: 2, violationCount: 0, violations: [] })),
      )
    vi.stubGlobal("fetch", fetchMock)
    const schema = await getBusinessSchemaRelease(9)
    expect(schema.status).toBe("ok")
    if (schema.status === "ok") expect(schema.data.schemaVersion).toBe("bs-9")
    const card = await getBusinessSchemaCardinality(9)
    expect(card.status).toBe("ok")
    if (card.status === "ok") expect(card.data.violationCount).toBe(0)
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v2/business-schema/releases/9")
    expect(fetchMock.mock.calls[1][0]).toBe(
      "http://localhost:8082/api/ontology/v2/business-schema/releases/9/cardinality-check",
    )
  })
})
