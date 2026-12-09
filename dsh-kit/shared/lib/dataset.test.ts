import { afterEach, describe, expect, it, vi } from "vitest"
import { datasetGate, datasetSummary, loadDataset, type DatasetManifest } from "./dataset"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function outer<T>(data: T) {
  return { code: 200, message: "ok", data }
}

function inner<T>(data: T) {
  return outer({ outcome: "ok", retryable: false, data, meta: { publishVersion: 7, currentPublishVersion: 7, stale: false, warnings: [], elapsedMs: 1 } })
}

const DOM = "dom:sales"
const ORDERS = "table:c1/_unset/dw/orders"
const CUSTOMERS = "table:c1/_unset/dw/customers"
const ORDER_ID = `${ORDERS}/order_id`
const AMOUNT = `${ORDERS}/amount`
const CUSTOMER_ID = `${CUSTOMERS}/customer_id`

const ENTITY_CLASSES = [
  { name: "SubjectDomain" },
  { name: "SourceEntity" },
  { name: "SourceField" },
  { name: "Rule", abstract: true },
]

const SUMMARY: Record<string, Array<Record<string, unknown>>> = {
  SubjectDomain: [{ assetId: DOM, entityType: "SubjectDomain", assetVersion: 1, state: "published", publishVersion: 7 }],
  SourceEntity: [
    { assetId: ORDERS, entityType: "SourceEntity", assetVersion: 1, state: "published", publishVersion: 7 },
    { assetId: CUSTOMERS, entityType: "SourceEntity", assetVersion: 1, state: "published", publishVersion: 7 },
  ],
  SourceField: [
    { assetId: ORDER_ID, entityType: "SourceField", assetVersion: 1, state: "published", publishVersion: 7 },
    { assetId: AMOUNT, entityType: "SourceField", assetVersion: 1, state: "published", publishVersion: 7 },
    { assetId: CUSTOMER_ID, entityType: "SourceField", assetVersion: 1, state: "published", publishVersion: 7 },
  ],
}

const DETAILS: Record<string, Record<string, unknown>> = {
  [DOM]: {
    assetId: DOM,
    entityType: "SubjectDomain",
    assetVersion: 1,
    state: "published",
    publishVersion: 7,
    payload: { db: "dw", domainCode: "sales", name: "销售", weak: false, weakReasons: [], basis: "approval" },
    relations: { contains: [ORDERS, CUSTOMERS] },
    fields: [],
  },
  [ORDERS]: {
    assetId: ORDERS,
    entityType: "SourceEntity",
    assetVersion: 1,
    state: "published",
    publishVersion: 7,
    payload: { db: "dw", table: "orders", tableKind: "fact", comment: "订单事实" },
    relations: { hasField: [ORDER_ID, AMOUNT] },
    fields: [
      { assetId: ORDER_ID, entityType: "SourceField", assetVersion: 1, state: "published", payload: { column: "order_id" } },
      { assetId: AMOUNT, entityType: "SourceField", assetVersion: 1, state: "published", payload: { column: "amount" } },
    ],
  },
  [CUSTOMERS]: {
    assetId: CUSTOMERS,
    entityType: "SourceEntity",
    assetVersion: 1,
    state: "published",
    publishVersion: 7,
    payload: { db: "dw", table: "customers", tableKind: "dim" },
    relations: { hasField: [CUSTOMER_ID] },
    fields: [
      { assetId: CUSTOMER_ID, entityType: "SourceField", assetVersion: 1, state: "published", payload: { column: "customer_id" } },
    ],
  },
  [ORDER_ID]: {
    assetId: ORDER_ID,
    entityType: "SourceField",
    assetVersion: 1,
    state: "published",
    publishVersion: 7,
    payload: { column: "order_id" },
    relations: {},
    fields: [],
  },
  [AMOUNT]: {
    assetId: AMOUNT,
    entityType: "SourceField",
    assetVersion: 1,
    state: "published",
    publishVersion: 7,
    payload: { column: "amount" },
    relations: {},
    fields: [],
  },
  [CUSTOMER_ID]: {
    assetId: CUSTOMER_ID,
    entityType: "SourceField",
    assetVersion: 1,
    state: "published",
    publishVersion: 7,
    payload: { column: "customer_id" },
    relations: {},
    fields: [],
  },
}

const TOTAL_ASSETS = 6

function manifest(overrides: Partial<DatasetManifest> = {}) {
  return {
    generationId: "gen-legacy",
    projectKey: "proj",
    releaseVersion: "v1.1",
    counts: { entities: TOTAL_ASSETS },
    gate: { blocking: 0, warnings: 0, unverified: 0, quarantined: 0, committed: TOTAL_ASSETS, skipped: 0, shapesUnknown: false },
    quarantined: [],
    warnings: [],
    notCovered: [],
    checked: [],
    unverifiedScope: [],
    ...overrides,
  }
}

type Routes = {
  state?: unknown
  stateStatus?: number
  schema?: unknown
  schemaStatus?: number
  version?: unknown
  summaries?: Record<string, Array<Record<string, unknown>>>
  details?: Record<string, Record<string, unknown>>
  failDetails?: string[]
  detailOverrides?: Record<string, Record<string, unknown>>
}

function install(routes: Routes = {}) {
  const summaries = routes.summaries ?? SUMMARY
  const details = routes.details ?? DETAILS
  const failDetails = new Set(routes.failDetails ?? [])
  const fetchMock = vi.fn(async (input: string) => {
    const url = String(input)
    if (url.includes("/api/ontology/v2/releases/current")) {
      const body = routes.state ?? outer({
        stateRevision: 7,
        publishVersion: 7,
        assetCount: TOTAL_ASSETS,
        contentHash: "sha256:abc",
        schemaRelease: "v1.5",
      })
      return reply(body, routes.stateStatus ?? 200)
    }
    if (url.match(/\/api\/ontology\/v2\/publish\/versions\/\d+/)) {
      const body = routes.version ?? {
        publishVersion: 6,
        status: "SUCCESS",
        assetCount: TOTAL_ASSETS,
        contentHash: "sha256:old",
        schemaRelease: "v1.5",
      }
      return reply(outer(body), 200)
    }
    if (url.includes("/api/ontology/v2/releases/schema/latest")) {
      const body = routes.schema
        ?? inner({ releaseVersion: "v1.5", entityClassCount: 3, vocabulary: { entityClasses: ENTITY_CLASSES } })
      return reply(body, routes.schemaStatus ?? 200)
    }
    if (url.includes("/api/ontology/v2/releases/assets")) {
      const parsed = new URL(url)
      const assetId = parsed.searchParams.get("assetId")
      if (assetId) {
        if (failDetails.has(assetId)) return reply({ code: 404, message: "不在发布版" }, 404)
        const detail = routes.detailOverrides?.[assetId] ?? details[assetId]
        if (!detail) return reply({ code: 404, message: "不在发布版" }, 404)
        return reply(inner(detail))
      }
      const entityType = parsed.searchParams.get("entityType") ?? ""
      const records = summaries[entityType] ?? []
      return reply(inner({ records, total: records.length, current: 1, size: 500, pages: 1 }))
    }
    return reply({ code: 404, message: `no route ${url}` }, 404)
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("数据集完整性断言（发布版口径）", () => {
  it("显式发布版 + manifest：完整数据集可读，域表关系以 contains 为准", async () => {
    install()
    const result = await loadDataset("proj", { publishVersion: 7, manifest: manifest() })
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.data.status).toBe("ok")
    expect(result.data.usable).toBe(true)
    expect(result.data.resolvedBy).toBe("explicit")
    expect(result.data.publishVersion).toBe(7)
    expect(result.data.contentHash).toBe("sha256:abc")
    expect(result.data.assetCount).toBe(TOTAL_ASSETS)
    expect(result.data.entities).toHaveLength(TOTAL_ASSETS)
    expect(result.data.domains).toHaveLength(1)
    expect(result.data.domains[0]).toMatchObject({
      code: "sales",
      name: "销售",
      tableIds: [ORDERS, CUSTOMERS],
    })
  })

  it("抽象实体类不参与枚举", async () => {
    const fetchMock = install()
    await loadDataset("proj", { publishVersion: 7 })
    const requested = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.includes("entityType="))
      .map((url) => new URL(url).searchParams.get("entityType"))
    expect(requested).not.toContain("Rule")
  })

  it("实际资产数与发布版 assetCount 不一致：整份读面 unknown 且不可用", async () => {
    install({ state: outer({ stateRevision: 7, publishVersion: 7, assetCount: 99, contentHash: "sha256:abc" }) })
    const result = await loadDataset("proj", { publishVersion: 7 })
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.data.integrity).toBe("unknown")
    expect(result.data.usable).toBe(false)
    expect(result.data.issues.map((issue) => issue.code)).toContain("E_ASSET_COUNT_MISMATCH")
    expect(datasetGate(result.data).ok).toBe(false)
  })

  it("contentHash 缺失：按 unknown，不降级为部分可用", async () => {
    install({ state: outer({ stateRevision: 7, publishVersion: 7, assetCount: TOTAL_ASSETS, contentHash: null }) })
    const result = await loadDataset("proj", { publishVersion: 7 })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.status).toBe("unknown")
    expect(result.data.issues.map((issue) => issue.code)).toContain("E_CONTENT_HASH_MISSING")
  })

  it("manifest 缺失：门禁保持 ok，仅记 warning", async () => {
    install()
    const result = await loadDataset("proj", { publishVersion: 7 })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.gating).toBe("ok")
    expect(result.data.status).toBe("ok")
    expect(result.data.usable).toBe(true)
    expect(result.data.issues.map((issue) => issue.code)).toContain("E_MANIFEST_MISSING")
    expect(datasetSummary(result.data).manifestGate).toBeNull()
  })

  it("manifest 的 unverifiedScope 不吞掉：partial 并带实体清单", async () => {
    install()
    const result = await loadDataset("proj", {
      publishVersion: 7,
      manifest: manifest({
        unverifiedScope: ["table:orders（失效暂缓）"],
        gate: { blocking: 0, warnings: 1, unverified: 1, quarantined: 0, committed: TOTAL_ASSETS, skipped: 0, shapesUnknown: false },
      }),
    })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.gating).toBe("partial")
    expect(result.data.status).toBe("partial")
    const issue = result.data.issues.find((item) => item.code === "E_UNVERIFIED_SCOPE")
    expect(issue?.entityIds).toEqual(["table:orders"])
  })

  it("未显式指定时取 publish/current 的发布版并标注来源 current", async () => {
    install()
    const result = await loadDataset("proj")
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.resolvedBy).toBe("current")
    expect(result.data.publishVersion).toBe(7)
    expect(result.data.generationId).toBeUndefined()
  })

  it("publish/current 不可用时明确报 E_DATASET_NOT_FOUND，不返回空集", async () => {
    install({ state: { code: 404, message: "没有发布版" }, stateStatus: 404 })
    const result = await loadDataset("proj")
    expect(result).toMatchObject({ status: "not_found", code: "E_DATASET_NOT_FOUND" })
    if (result.status !== "not_found") return
    expect(result.message).toContain("发布本体")
  })

  it("模式版本不可用直接报 E_SCHEMA_UNAVAILABLE", async () => {
    install({ schema: { code: 500, message: "schema down" }, schemaStatus: 500 })
    const result = await loadDataset("proj")
    expect(result).toMatchObject({ code: "E_SCHEMA_UNAVAILABLE" })
  })

  it("资产详情读取失败使读面不完整（blocking）", async () => {
    install({ failDetails: [ORDERS] })
    const result = await loadDataset("proj", { publishVersion: 7 })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.integrity).toBe("unknown")
    const issue = result.data.issues.find((item) => item.code === "E_ASSET_DETAIL_UNAVAILABLE")
    expect(issue?.entityIds).toEqual([ORDERS])
  })

  it("详情状态非 published：按 unknown", async () => {
    install({
      detailOverrides: {
        [ORDERS]: { ...DETAILS[ORDERS], state: "draft" },
      },
    })
    const result = await loadDataset("proj", { publishVersion: 7 })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.integrity).toBe("unknown")
    expect(result.data.issues.find((item) => item.code === "E_ASSET_VERSION_MISMATCH")?.entityIds).toEqual([ORDERS])
  })

  it("表有域归属但缺 SubjectDomain：保留表并把缺口记成 warning", async () => {
    const orphan = [
      {
        assetId: "table:c1/_unset/dw/orphan",
        entityType: "SourceEntity",
        assetVersion: 1,
        state: "published",
        publishVersion: 7,
      },
    ]
    const orphanDetail = {
      assetId: "table:c1/_unset/dw/orphan",
      entityType: "SourceEntity",
      assetVersion: 1,
      state: "published",
      publishVersion: 7,
      payload: { db: "dw", table: "orphan", domainCode: "ops" },
      relations: { hasField: [] },
      fields: [],
    }
    install({
      state: outer({ stateRevision: 7, publishVersion: 7, assetCount: 1, contentHash: "sha256:abc" }),
      summaries: { SubjectDomain: [], SourceEntity: orphan, SourceField: [] },
      details: { "table:c1/_unset/dw/orphan": orphanDetail },
    })
    const result = await loadDataset("proj", { publishVersion: 7, manifest: manifest() })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.domains[0]).toMatchObject({ code: "ops", hasDomainEntity: false })
    expect(result.data.issues.find((issue) => issue.code === "E_DOMAIN_ENTITY_MISSING")?.severity).toBe("warning")
  })
})
