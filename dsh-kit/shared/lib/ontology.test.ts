import { afterEach, describe, expect, it, vi } from "vitest"
import {
  getLatestSchemaRelease,
  getPublishCurrent,
  listAssets,
  listBusinessDomains,
  listBusinessProcesses,
  listBusinessTerms,
  openRequirementRecord,
  publishRequirementRecord,
  saveRequirementDraft,
  submitRequirementProposals,
  queryGraph,
  resolveTerm,
} from "./ontology"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function envelope<T>(data: T, extra: Record<string, unknown> = {}) {
  return { code: 200, message: "ok", data, meta: { publishVersion: 7, currentPublishVersion: 7, stale: false, warnings: [], elapsedMs: 1 }, ...extra }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("本体只读客户端（v2 releases 读面）", () => {
  it("releases/current 走 v2 并返回完整性字段", async () => {
    const fetchMock = vi.fn(async () => reply({
      code: 200,
      message: "ok",
      data: {
        publishVersion: 7,
        stateRevision: 7,
        assetCount: 12,
        contentHash: "sha256:abc",
        schemaRelease: "v1.5",
        projectionState: "READY",
        status: "SUCCESS",
        graphRetained: true,
        assetDataRetained: true,
      },
    }))
    vi.stubGlobal("fetch", fetchMock)
    const result = await getPublishCurrent()
    expect(result.status).toBe("ok")
    if (result.status === "ok") {
      expect(result.data.assetCount).toBe(12)
      expect(result.data.contentHash).toBe("sha256:abc")
      expect(result.data.stateRevision).toBe(7)
      expect(result.data.status).toBe("SUCCESS")
    }
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v2/releases/current")
  })

  it("assets 走 releases 读面且查询参数用 publishVersion", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ records: [], total: 0, current: 1, size: 20, pages: 0 })))
    vi.stubGlobal("fetch", fetchMock)
    const result = await listAssets({ entityType: "SourceEntity", scope: "published", publishVersion: 7, size: 20 })
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://localhost:8082/api/ontology/v2/releases/assets?entityType=SourceEntity&scope=published&publishVersion=7&offset=0&limit=20",
    )
  })

  it("releases/schema/latest 走 v2", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ releaseVersion: "v1.5", vocabulary: { entityClasses: [] } })))
    vi.stubGlobal("fetch", fetchMock)
    const result = await getLatestSchemaRelease()
    expect(result.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v2/releases/schema/latest")
  })

  it("内层 failed 时保留后端错误码，不糊成统一失败", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({
      code: 200,
      data: {
        outcome: "failed",
        retryable: false,
        data: null,
        error: { code: "E_ASSET_NOT_IN_VERSION", message: "资产不在发布版" },
      },
    })))
    const result = await listAssets({ entityType: "SourceEntity", publishVersion: 3 })
    expect(result).toMatchObject({ status: "not_found", code: "E_ASSET_NOT_IN_VERSION", message: "资产不在发布版" })
  })

  it("HTTP 200 但外层业务 code=404 仍判 not_found", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "不存在" })))
    const result = await getPublishCurrent()
    expect(result).toMatchObject({ status: "not_found", code: "E_BUSINESS_404" })
  })

  it("图查询只放行 SELECT / ASK", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ kind: "ask", columns: [], rows: [], booleanValue: true, truncated: false })))
    vi.stubGlobal("fetch", fetchMock)

    const rejected = await queryGraph({ query: "DELETE WHERE { ?s ?p ?o }" })
    expect(rejected).toMatchObject({ status: "bad_request", code: "E_INVALID_REQUEST" })
    expect(fetchMock).not.toHaveBeenCalled()

    const accepted = await queryGraph({ query: "SELECT ?s WHERE { ?s ?p ?o } LIMIT 1" })
    expect(accepted.status).toBe("ok")
    expect(fetchMock.mock.calls[0][0]).toContain("/api/ontology/v2/graph/sparql")
  })

  it("未注入 DATAFORGE_API_HOST 时给出可操作错误", async () => {
    const saved = process.env.DATAFORGE_API_HOST
    delete process.env.DATAFORGE_API_HOST
    const result = await getPublishCurrent()
    process.env.DATAFORGE_API_HOST = saved
    expect(result).toMatchObject({ status: "unavailable", code: "E_UNAVAILABLE" })
  })
})

describe("需求记录新五段式写面", () => {
  const payload = {
    filePath: "requirements/sales.md",
    reqContent: "# 需求",
    indicators: [],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: null,
    deliveryObjects: null,
  }

  it("open/drafts/publish/submit 使用 records 与 proposals 新路径", async () => {
    const fetchMock = vi.fn(async () => reply(envelope({ record: { filePath: payload.filePath, reqVersion: 1 }, changed: true })))
    vi.stubGlobal("fetch", fetchMock)

    await openRequirementRecord(payload)
    await saveRequirementDraft({ ...payload, expectedVersion: 1 })
    await publishRequirementRecord({ filePath: payload.filePath, expectedVersion: 2 })
    await submitRequirementProposals(payload.filePath, 2)

    const urls = fetchMock.mock.calls.map(call => String(call[0]))
    expect(urls).toEqual([
      "http://localhost:8082/api/ontology/v2/requirements/records/open",
      "http://localhost:8082/api/ontology/v2/requirements/records/drafts",
      "http://localhost:8082/api/ontology/v2/requirements/records/publish",
      "http://localhost:8082/api/ontology/v2/requirements/proposals/submit",
    ])
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body ?? "{}")))
    expect(bodies[0]).toEqual(payload)
    expect(bodies[1]).toMatchObject({ ...payload, expectedVersion: 1 })
    expect(bodies[3]).toEqual({ filePath: payload.filePath, reqVersion: 2 })
    expect(urls.some(url => /\/requirements(?:\/\d+)?$/.test(url))).toBe(false)
  })
})

describe("业务域/术语/流程列表走 /v2/assets", () => {
  type Fixture = { summary: Record<string, unknown>; detail: Record<string, unknown> }

  const fixture = (
    assetId: string,
    entityType: string,
    payload: Record<string, unknown>,
    relations: Record<string, unknown> = {},
    state = "published",
  ): Fixture => ({
    summary: { assetId, entityType, assetVersion: 2, state, contentHash: "h", publishVersion: 3 },
    detail: {
      assetId,
      entityType,
      assetVersion: 2,
      state,
      contentHash: "h",
      publishVersion: 3,
      payload: { payload, relations },
      relations,
    },
  })

  const businessFetch = (fixtures: Fixture[]) =>
    vi.fn(async (url: string) => {
      const parsed = new URL(url)
      const assetId = parsed.searchParams.get("assetId")
      if (assetId) {
        const found = fixtures.find((item) => item.summary.assetId === assetId)
        if (!found) return reply({ code: 404, message: "not found" }, 404)
        return reply(envelope(found.detail))
      }
      const entityType = parsed.searchParams.get("entityType")
      const records = fixtures
        .filter((item) => item.summary.entityType === entityType)
        .map((item) => item.summary)
      return reply(envelope({ records, total: records.length, current: 1, size: 500, pages: 1 }))
    })

  it("术语列表：展开详情、关系域、别名与关键词筛选", async () => {
    const fetchMock = businessFetch([
      fixture(
        "term:t_credit",
        "BusinessTerm",
        {
          termCode: "t_credit",
          canonicalName: "信用额度",
          locale: "zh-CN",
          status: "active",
          owner: "张数",
          aliases: [{ aliasId: "a1", alias: "授信额度" }],
        },
        { inBusinessDomain: "bdomain:customer" },
      ),
      fixture(
        "term:t_risk",
        "BusinessTerm",
        { termCode: "t_risk", canonicalName: "风险敞口", status: "draft", owner: "李风控" },
        { inBusinessDomain: "bdomain:risk" },
        "draft",
      ),
    ])
    vi.stubGlobal("fetch", fetchMock)

    const all = await listBusinessTerms({ size: 200 })
    expect(all.status).toBe("ok")
    if (all.status !== "ok") return
    expect(all.data.total).toBe(2)
    expect(all.data.records[0]).toMatchObject({ termCode: "t_credit", domainCode: "customer", status: "active" })
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://localhost:8082/api/ontology/v2/releases/assets?entityType=BusinessTerm&offset=0&limit=100",
    )

    const byAlias = await listBusinessTerms({ keyword: "授信" })
    expect(byAlias.status).toBe("ok")
    if (byAlias.status === "ok") expect(byAlias.data.records.map((item) => item.termCode)).toEqual(["t_credit"])

    const byStatus = await listBusinessTerms({ status: "draft" })
    if (byStatus.status === "ok") expect(byStatus.data.records.map((item) => item.termCode)).toEqual(["t_risk"])

    const byDomain = await listBusinessTerms({ domainCode: "customer" })
    if (byDomain.status === "ok") expect(byDomain.data.records.map((item) => item.termCode)).toEqual(["t_credit"])

    const secondPage = await listBusinessTerms({ current: 2, size: 1 })
    if (secondPage.status === "ok") {
      expect(secondPage.data.records.map((item) => item.termCode)).toEqual(["t_risk"])
      expect(secondPage.data.pages).toBe(2)
    }
  })

  it("流程列表：participatesInBusinessDomain / hasTermAnchor / producesMetric 映射到原字段", async () => {
    vi.stubGlobal(
      "fetch",
      businessFetch([
        fixture(
          "process:p_review",
          "BusinessProcess",
          { processCode: "p_review", name: "信用复核", status: "active", participantRoles: ["sales_rep"] },
          {
            participatesInBusinessDomain: ["bdomain:customer", "bdomain:risk"],
            hasTermAnchor: ["t_credit"],
            producesMetric: ["metric:warehouse.credit_limit"],
          },
        ),
      ]),
    )

    const result = await listBusinessProcesses({ keyword: "复核", domainCode: "risk" })
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.data.total).toBe(1)
    expect(result.data.records[0]).toMatchObject({
      processCode: "p_review",
      domainCodes: ["customer", "risk"],
      termAnchors: ["t_credit"],
      producesMetrics: ["metric:warehouse.credit_limit"],
    })
  })

  it("域列表：从 payload 映射且 assetId 使用 bdomain: 前缀", async () => {
    const fetchMock = businessFetch([
      fixture("bdomain:customer", "BusinessDomain", {
        domainCode: "customer",
        name: "客户域",
        locale: "zh-CN",
        status: "active",
        owner: "张数",
      }),
    ])
    vi.stubGlobal("fetch", fetchMock)

    const result = await listBusinessDomains({ keyword: "客户" })
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.data.records[0]).toMatchObject({ id: "customer", domainCode: "customer", name: "客户域" })
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("assetId=bdomain%3Acustomer"))).toBe(true)
  })
})

describe("agent 对接计划 §3.1 术语函数", () => {
  it("resolveTerm 命中返回 RESOLVED（走 v2）", async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        code: 200,
        message: "ok",
        data: { status: "RESOLVED", matchedBy: "canonicalName", term: { termCode: "T1", canonicalName: "净销售额" }, candidates: [] },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await resolveTerm({ q: "净销售额" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.status).toBe("RESOLVED")
    expect(fetchMock.mock.calls[0][0]).toContain("/api/ontology/v2/business/terms/resolve")
  })

  it("resolveTerm 兼容 Result<OntologyResponse<VO>> 信封", async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        code: 200,
        message: "ok",
        data: { outcome: "ok", data: { status: "RESOLVED", matchedBy: "canonicalName", candidates: [] }, meta: null },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await resolveTerm({ q: "净销售额" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.status).toBe("RESOLVED")
    expect(fetchMock.mock.calls[0][0]).toContain("/api/ontology/v2/business/terms/resolve")
  })

  it("resolveTerm 歧义（外层 409）不是失败：返回带 candidates 的领域答案", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      reply({
        code: 409,
        message: "TERM_AMBIGUOUS",
        data: {
          status: "TERM_AMBIGUOUS",
          candidates: [{ termCode: "T1", canonicalName: "华东大区" }, { termCode: "T2", canonicalName: "华东省群" }],
        },
      }),
    ))
    const result = await resolveTerm({ q: "华东" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") {
      expect(result.data.status).toBe("TERM_AMBIGUOUS")
      expect(result.data.candidates.length).toBeGreaterThanOrEqual(2)
    }
  })

  it("resolveTerm 未命中（外层 404）返回 TERM_UNRESOLVED 而非报错", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      reply({ code: 404, message: "TERM_UNRESOLVED", data: { status: "TERM_UNRESOLVED", candidates: [] } }),
    ))
    const result = await resolveTerm({ q: "不存在的术语" })
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.data.status).toBe("TERM_UNRESOLVED")
  })

  it("resolveTerm 超时归一为 E_TIMEOUT（retryable）", async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: unknown, init: { signal: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
          }),
        ),
      )
      const pending = resolveTerm({ q: "华东" })
      await vi.advanceTimersByTimeAsync(30_000)
      const result = await pending
      expect(result).toMatchObject({ status: "unavailable", code: "E_TIMEOUT", retryable: true })
    } finally {
      vi.useRealTimers()
    }
  })
})
