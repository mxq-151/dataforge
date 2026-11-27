/**
 * model-load 装载层回归测试（2026-11-27）。
 *
 * 背景：mapWithConcurrency 返回 { item: 清单摘要, value: 详情 }，此前消费端
 * 误读 entry.item.*（摘要上没有 payload/fields），导致所有表 fields 恒为空
 * （E_TABLE_NO_FIELD ×N）、指标详情 payload 全丢。这里用 mock HTTP 验证：
 * 详情数据必须真正进入 TableModel/MetricModel。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const ontologyMocks = vi.hoisted(() => ({
  getModelCurrent: vi.fn(),
  listAssets: vi.fn(),
  getAsset: vi.fn(),
  listBusinessDomains: vi.fn(),
  listBusinessProcesses: vi.fn(),
  listBusinessTerms: vi.fn(),
  searchResources: vi.fn(),
}))

vi.mock("../../shared/lib/ontology", () => ontologyMocks)

import { loadModel } from "./model-load"
import { buildDocView } from "./model"

beforeEach(() => {
  vi.clearAllMocks()
})

function ok<T>(data: T) {
  return { status: "ok", data, raw: {} }
}

const TABLE_SUMMARIES = [
  { assetId: "table:c1/_unset/dw/customer", entityType: "SourceEntity", versionNo: 1, state: "published" },
  { assetId: "table:c1/_unset/dw/orders", entityType: "SourceEntity", versionNo: 1, state: "published" },
]

type TableFixture = {
  assetId: string
  versionNo: number
  state: string
  payload?: Record<string, unknown> | null
  fields?: Array<{
    assetId: string
    payload?: Record<string, unknown> | null
    versionNo: number
    state: string
  }>
}

type TestAsset = {
  assetId: string
  entityType: string
  versionNo: number
  state: string
  payload?: Record<string, unknown> | null
  relations: Record<string, unknown>
  fields?: Array<{
    assetId: string
    entityType?: string
    versionNo: number
    state: string
    contentHash?: string | null
    payload?: Record<string, unknown> | null
  }>
}

const TABLE_DETAILS: Record<string, TableFixture> = {
  "table:c1/_unset/dw/customer": {
    assetId: "table:c1/_unset/dw/customer",
    versionNo: 1,
    state: "published",
    payload: { database: "dw", table: "customer", comment: "客户维度表", tableKind: "dim" },
    fields: [
      {
        assetId: "table:c1/_unset/dw/customer/customer_id",
        payload: { column: "customer_id", type: "bigint", comment: "客户ID", isPrimaryKey: true, ordinal: 1, nullable: false },
        versionNo: 1,
        state: "published",
      },
      {
        assetId: "table:c1/_unset/dw/customer/gender",
        payload: { column: "gender", type: "string", comment: "性别", ordinal: 2, nullable: true },
        versionNo: 1,
        state: "published",
      },
    ],
  },
  "table:c1/_unset/dw/orders": {
    assetId: "table:c1/_unset/dw/orders",
    versionNo: 1,
    state: "published",
    payload: { database: "dw", table: "orders", comment: "订单事实表", tableKind: "fact" },
    fields: [
      {
        assetId: "table:c1/_unset/dw/orders/amount",
        payload: { column: "amount", type: "decimal(18,2)", comment: "金额", ordinal: 1, nullable: true },
        versionNo: 1,
        state: "published",
      },
    ],
  },
}

const METRIC_PAYLOAD = {
  code: "GMV",
  name: "成交总额",
  caliber: "支付成功订单金额之和",
  unit: "元",
  refresh: "T+1",
  sourceTable: "orders",
  fields: ["amount"],
  computation: { kind: "agg", fn: "sum" },
}

function page<T>(records: T[], total = records.length) {
  return { records, total, current: 1, size: records.length, pages: 1 }
}

const METRIC_ASSET: TestAsset = {
  assetId: "metric:dw/gmv",
  entityType: "Metric",
  versionNo: 1,
  state: "published",
  payload: METRIC_PAYLOAD,
  relations: {},
}

/** 用 /assets 语义安装详情：表资产 relations.hasField 指向字段资产。 */
function installGetAsset(options: {
  tables?: Record<string, TableFixture>
  extras?: Record<string, TestAsset>
  failIds?: string[]
}) {
  const assets = new Map<string, TestAsset>(Object.entries(options.extras ?? {}))
  for (const detail of Object.values(options.tables ?? {})) {
    for (const field of detail.fields ?? []) {
      assets.set(field.assetId, {
        assetId: field.assetId,
        entityType: "SourceField",
        versionNo: field.versionNo,
        state: field.state,
        payload: field.payload ?? null,
        relations: {},
      })
    }
    assets.set(detail.assetId, {
      assetId: detail.assetId,
      entityType: "SourceEntity",
      versionNo: detail.versionNo,
      state: detail.state,
      payload: detail.payload ?? null,
      relations: { hasField: (detail.fields ?? []).map((field) => field.assetId) },
      fields: (detail.fields ?? []).map((field) => ({
        assetId: field.assetId,
        entityType: "SourceField",
        versionNo: field.versionNo,
        state: field.state,
        contentHash: null,
        payload: field.payload ?? null,
      })),
    })
  }
  const failed = new Set(options.failIds ?? [])
  ontologyMocks.getAsset.mockImplementation(async (assetId: string) => {
    if (failed.has(assetId)) {
      return { status: "error", code: "E500", message: "detail unavailable", retryable: false }
    }
    const asset = assets.get(assetId)
    return asset ? ok(asset) : { status: "error", code: "E404", message: "not found", retryable: false }
  })
}

function installBaseMocks() {
  ontologyMocks.getModelCurrent.mockResolvedValue(
    ok({ modelVersion: 1, manifestHash: "sha256:abc", entryCount: 10, publishedAt: null }),
  )
  ontologyMocks.listAssets.mockImplementation(async (params: { entityType?: string }) => {
    if (params.entityType === "SourceEntity") return ok(page(TABLE_SUMMARIES))
    if (params.entityType === "Metric") {
      return ok(page([{ assetId: "metric:dw/gmv", entityType: "Metric", versionNo: 1, state: "published" }]))
    }
    return ok(page([]))
  })
  installGetAsset({ tables: TABLE_DETAILS, extras: { "metric:dw/gmv": METRIC_ASSET } })
  ontologyMocks.listBusinessDomains.mockResolvedValue(
    ok(page([{ domainCode: "customer", name: "客户域", description: "客户主体与行为" }])),
  )
  ontologyMocks.listBusinessProcesses.mockResolvedValue(ok(page([])))
  ontologyMocks.listBusinessTerms.mockResolvedValue(ok(page([])))
}

describe("model-load 装载（item/value 消费回归）", () => {
  it("表详情 payload/fields 必须进入 TableModel（修复前恒为空）", async () => {
    installBaseMocks()
    const result = await loadModel()
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const customer = result.model.tables.find((table) => table.name === "customer")
    expect(customer).toBeDefined()
    expect(customer!.fields.map((field) => field.column)).toEqual(["customer_id", "gender"])
    expect(customer!.fields[0].isPrimaryKey).toBe(true)
    expect(customer!.comment).toBe("客户维度表")
    expect(customer!.kind).toBe("dim")
    expect(customer!.db).toBe("dw")

    const orders = result.model.tables.find((table) => table.name === "orders")
    expect(orders!.fields.map((field) => field.column)).toEqual(["amount"])
  })

  it("表详情内联 fields：每张表只发一次 getAsset，不再逐字段点查", async () => {
    installBaseMocks()
    const calls: string[] = []
    const base = ontologyMocks.getAsset.getMockImplementation()!
    ontologyMocks.getAsset.mockImplementation(async (assetId: string, modelVersion?: number) => {
      calls.push(assetId)
      return base(assetId, modelVersion)
    })

    const result = await loadModel({ keyword: "customer" })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(calls.filter((assetId) => assetId.startsWith("table:"))).toEqual([
      "table:c1/_unset/dw/customer",
    ])
    expect(calls.some((assetId) => assetId.endsWith("/customer_id"))).toBe(false)
    expect(result.model.tables[0].fields.map((field) => field.column)).toEqual([
      "customer_id",
      "gender",
    ])
  })

  it("端到端：字段装载成功后不再派生 E_TABLE_NO_FIELD 缺口", async () => {    installBaseMocks()
    const result = await loadModel()
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const view = buildDocView(result.model, "客户域")
    const noFieldGaps = view.gaps.filter((gap) => gap.code === "E_TABLE_NO_FIELD")
    expect(noFieldGaps).toEqual([])
  })

  it("指标详情必须来自 getAsset 的 payload（修复前存成摘要、口径全空）", async () => {
    installBaseMocks()
    const result = await loadModel()
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.model.metrics).toHaveLength(1)
    const gmv = result.model.metrics[0]
    expect(gmv.code).toBe("GMV")
    expect(gmv.caliber).toBe("支付成功订单金额之和")
    expect(gmv.sourceFields).toEqual(["amount"])
    expect(gmv.computation).toMatchObject({ kind: "agg", agg: "sum" })
  })

  it("详情读取失败的表记 E_TABLE_DETAIL_UNAVAILABLE，不阻断其他表", async () => {
    installBaseMocks()
    installGetAsset({
      tables: TABLE_DETAILS,
      extras: { "metric:dw/gmv": METRIC_ASSET },
      failIds: ["table:c1/_unset/dw/orders"],
    })
    const result = await loadModel()
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.model.tables).toHaveLength(1)
    expect(result.model.tables[0].name).toBe("customer")
    const unavailable = result.model.issues.filter((issue) => issue.code === "E_TABLE_DETAIL_UNAVAILABLE")
    expect(unavailable).toHaveLength(1)
    expect(unavailable[0].assetIds).toEqual(["table:c1/_unset/dw/orders"])
  })
})

describe("model-load 关键词装载（两阶段：摘要全量、详情按需）", () => {
  it("keyword 大小写不敏感单表命中：详情只拉命中表，tableTotal 保留全库总数", async () => {
    installBaseMocks()
    const detailCalls: string[] = []
    const baseGetAsset = ontologyMocks.getAsset.getMockImplementation()!
    ontologyMocks.getAsset.mockImplementation(async (assetId: string, modelVersion?: number) => {
      if (assetId in TABLE_DETAILS) detailCalls.push(assetId)
      return baseGetAsset(assetId, modelVersion)
    })

    const result = await loadModel({ keyword: "CUSTOMER" })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.model.tables).toHaveLength(1)
    expect(result.model.tables[0].name).toBe("customer")
    expect(detailCalls).toEqual(["table:c1/_unset/dw/customer"])
    expect(result.model.tableTotal).toBe(2)
    expect(result.model.filters.keyword).toBe("CUSTOMER")

    const filtered = result.model.issues.find((issue) => issue.code === "E_KEYWORD_FILTERED")
    expect(filtered?.message).toContain("1/2")
    expect(result.model.issues.some((issue) => issue.code === "E_SCOPE_WIDE")).toBe(false)
  })

  it("keyword 空格多词 OR 与逗号等价", async () => {
    installBaseMocks()
    const spaceResult = await loadModel({ keyword: "customer orders" })
    const commaResult = await loadModel({ keyword: "customer,orders" })
    expect(spaceResult.ok && commaResult.ok).toBe(true)
    if (!spaceResult.ok || !commaResult.ok) return
    expect(spaceResult.model.tables.map((table) => table.name).sort()).toEqual(["customer", "orders"])
    expect(commaResult.model.tables.map((table) => table.name).sort()).toEqual(["customer", "orders"])
  })

  it("keyword 0 命中记 E_KEYWORD_NO_MATCH（blocking），不得静默产出空范围", async () => {
    installBaseMocks()
    const result = await loadModel({ keyword: "客户" })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.model.tables).toHaveLength(0)
    const noMatch = result.model.issues.find((issue) => issue.code === "E_KEYWORD_NO_MATCH")
    expect(noMatch?.severity).toBe("blocking")
    expect(noMatch?.message).toContain("客户")
  })

  it("未给 keyword 且全库表数超阈值时记 E_SCOPE_WIDE", async () => {
    installBaseMocks()
    const bulk = Array.from({ length: 70 }, (_, index) => ({
      assetId: `table:c1/_unset/dw/t${String(index).padStart(3, "0")}`,
      entityType: "SourceEntity",
      versionNo: 1,
      state: "published",
    }))
    const baseList = ontologyMocks.listAssets.getMockImplementation()!
    ontologyMocks.listAssets.mockImplementation(async (params: { entityType?: string }) => {
      if (params.entityType === "SourceEntity") return ok(page(bulk, 70))
      return baseList(params)
    })
    const baseGetAsset = ontologyMocks.getAsset.getMockImplementation()!
    ontologyMocks.getAsset.mockImplementation(async (assetId: string, modelVersion?: number) =>
      assetId.startsWith("table:")
        ? ok({
            assetId,
            entityType: "SourceEntity",
            versionNo: 1,
            state: "published",
            payload: { database: "dw", table: assetId.split("/").pop(), comment: "bulk" },
            relations: { hasField: [] },
          })
        : baseGetAsset(assetId, modelVersion),
    )

    const result = await loadModel()
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.model.tableTotal).toBe(70)
    const wide = result.model.issues.find((issue) => issue.code === "E_SCOPE_WIDE")
    expect(wide?.severity).toBe("warning")
    expect(wide?.message).toContain("70")
  })

  it("命中表 100% 无字段时记 E_TABLE_FIELDS_ALL_EMPTY（sanity 自检，防装载缺陷被误读为数据缺失）", async () => {
    installBaseMocks()
    const baseGetAsset = ontologyMocks.getAsset.getMockImplementation()!
    ontologyMocks.getAsset.mockImplementation(async (assetId: string, modelVersion?: number) =>
      assetId.startsWith("table:")
        ? ok({
            assetId,
            entityType: "SourceEntity",
            versionNo: 1,
            state: "published",
            payload: { database: "dw", table: assetId.split("/").pop(), comment: "no fields" },
            relations: { hasField: [] },
          })
        : baseGetAsset(assetId, modelVersion),
    )

    const result = await loadModel({ keyword: "customer" })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.model.tables).toHaveLength(1)
    const sanity = result.model.issues.find((issue) => issue.code === "E_TABLE_FIELDS_ALL_EMPTY")
    expect(sanity?.severity).toBe("warning")
    expect(sanity?.message).toContain("全部没有字段信息")
    expect(sanity?.message).toContain("1 张表")
  })

  it("命中表存在字段时不触发 sanity 告警", async () => {
    installBaseMocks()
    const result = await loadModel({ keyword: "customer" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.issues.some((issue) => issue.code === "E_TABLE_FIELDS_ALL_EMPTY")).toBe(false)
  })
})

describe("model-load 检索装载（2026-11-27 统一检索）", () => {
  const ORDERS = "table:c1/_unset/dw/orders"
  const CUSTOMER = "table:c1/_unset/dw/customer"
  const PRODUCT = "table:c1/_unset/dw/product"
  const GMV = "metric:c1/_unset/dw/gmv"
  const CLEANING = "cleaning:c1/_unset/dw/orders/ruleset/v1/amount_not_null"

  function item(kind: string, assetId: string, name: string, score = 0.9) {
    return {
      kind,
      assetId,
      displayName: name,
      score,
      matchedBy: "name",
      state: "published",
      deprecated: false,
      source: "ontology",
      gaps: [],
      evidence: { field: "name", snippet: name, path: [assetId] },
    }
  }

  function retrievalResponse(items: ReturnType<typeof item>[], status = "RESOLVED", extra: Record<string, unknown> = {}) {
    return {
      status: "ok",
      data: {
        status,
        items,
        candidates: null,
        relaxed: null,
        tried: [{ layer: "L2", hits: items.length, reason: "文本召回命中" }],
        gaps: null,
        next: null,
        truncated: false,
        scanCapped: false,
        modelVersion: 1,
        indexVersion: 1,
        stale: false,
        permissionFiltered: true,
        backend: "memory",
        mode: "deep",
        appliedFilters: null,
        ...extra,
      },
      raw: {},
    }
  }

  function installRetrievalDetails() {
    installGetAsset({
      tables: {
        [ORDERS]: {
          assetId: ORDERS,
          versionNo: 1,
          state: "published",
          payload: { database: "dw", table: "orders", comment: "订单事实表", tableKind: "fact" },
          fields: [
            {
              assetId: `${ORDERS}/amount`,
              payload: { column: "amount", type: "decimal(18,2)", comment: "金额", ordinal: 1 },
              versionNo: 1,
              state: "published",
            },
          ],
        },
        [CUSTOMER]: {
          assetId: CUSTOMER,
          versionNo: 1,
          state: "published",
          payload: { database: "dw", table: "customer", comment: "客户维度表", tableKind: "dim" },
          fields: [
            {
              assetId: `${CUSTOMER}/customer_id`,
              payload: { column: "customer_id", type: "bigint", comment: "客户ID", ordinal: 1, isPrimaryKey: true },
              versionNo: 1,
              state: "published",
            },
          ],
        },
        [PRODUCT]: {
          assetId: PRODUCT,
          versionNo: 1,
          state: "published",
          payload: { database: "dw", table: "product", comment: "商品维度表", tableKind: "dim" },
          fields: [
            {
              assetId: `${PRODUCT}/price`,
              payload: { column: "price", type: "decimal(18,2)", comment: "价格", ordinal: 2 },
              versionNo: 1,
              state: "published",
            },
          ],
        },
      },
      extras: {
        [GMV]: {
          assetId: GMV,
          entityType: "Metric",
          versionNo: 1,
          state: "published",
          payload: METRIC_PAYLOAD,
          relations: { fromField: [`${ORDERS}/amount`] },
        },
        [CLEANING]: {
          assetId: CLEANING,
          entityType: "CleaningRule",
          versionNo: 1,
          state: "published",
          payload: { ruleCode: "amount_not_null", action: "非空校验" },
          relations: { appliesToField: [`${PRODUCT}/price`] },
        },
      },
    })
  }

  it("按需求检索后只读命中资产详情，并从指标/清洗关系补齐来源表", async () => {
    installBaseMocks()
    installRetrievalDetails()
    const sourceListCalls: unknown[] = []
    const baseList = ontologyMocks.listAssets.getMockImplementation()!
    ontologyMocks.listAssets.mockImplementation(async (params: { entityType?: string }) => {
      if (params.entityType === "SourceEntity") sourceListCalls.push(params)
      return baseList(params)
    })
    ontologyMocks.searchResources.mockResolvedValue(
      retrievalResponse([item("table", ORDERS, "订单事实表"), item("table", CUSTOMER, "客户维度表", 0.86), item("metric", GMV, "成交总额"), item("cleaning", CLEANING, "amount_not_null")]),
    )

    const result = await loadModel({ query: "按客户维度统计成交总额", keywords: ["客户", "成交总额"] })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    // 不再拉全量清单；详情仍按 assetId 读
    expect(sourceListCalls).toHaveLength(0)
    expect(result.model.tables.map((table) => table.name)).toEqual(["customer", "orders", "product"])
    const orders = result.model.tables.find((table) => table.name === "orders")!
    expect(orders.fields.map((field) => field.column)).toEqual(["amount"])
    expect(result.model.metrics[0].code).toBe("GMV")
    expect(result.model.cleaningRules[0].entityType).toBe("CleaningRule")
    expect(result.model.filters.scope).toBe("retrieval")
    expect(result.model.filters.assetIds).toEqual([CUSTOMER, ORDERS, PRODUCT, GMV, CLEANING])
    expect(result.model.retrieval?.status).toBe("RESOLVED")
    expect(result.model.retrieval?.counts).toEqual({ table: 2, metric: 1, cleaning: 1 })
  })

  it("AMBIGUOUS 记 warning 但不阻断（候选交给用户/写手确认）", async () => {
    installBaseMocks()
    installRetrievalDetails()
    ontologyMocks.searchResources.mockResolvedValue(
      retrievalResponse([item("table", ORDERS, "订单事实表"), item("table", CUSTOMER, "客户维度表")], "AMBIGUOUS", {
        candidates: [item("table", ORDERS, "订单事实表"), item("table", CUSTOMER, "客户维度表")],
      }),
    )

    const result = await loadModel({ query: "订单客户分析" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.issues.some((issue) => issue.code === "E_RETRIEVAL_AMBIGUOUS" && issue.severity === "warning")).toBe(true)
    expect(result.model.issues.some((issue) => issue.severity === "blocking")).toBe(false)
  })

  it("NOT_FOUND 记 blocking，不产生任何装载范围", async () => {
    installBaseMocks()
    ontologyMocks.searchResources.mockResolvedValue(
      retrievalResponse([], "NOT_FOUND", { next: ["改用指标口径或编码中的业务词重试"] }),
    )

    const result = await loadModel({ query: "支付订单核对" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.tables).toHaveLength(0)
    expect(result.model.metrics).toHaveLength(0)
    const notFound = result.model.issues.find((issue) => issue.code === "E_RETRIEVAL_NOT_FOUND")
    expect(notFound?.severity).toBe("blocking")
    expect(notFound?.message).toContain("支付订单核对")
    expect(result.model.retrieval?.status).toBe("NOT_FOUND")
    expect(result.model.retrieval?.next.length).toBeGreaterThan(0)
  })

  it("检索不可用时回退全量清单，记 warning 而非整体失败", async () => {
    installBaseMocks()
    ontologyMocks.searchResources.mockResolvedValue({
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: "索引尚未建立",
      retryable: true,
    })

    const result = await loadModel({ query: "客户分析" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.tables.map((table) => table.name)).toEqual(["customer", "orders"])
    expect(result.model.retrieval?.status).toBe("UNAVAILABLE")
    expect(result.model.filters.scope).toBe("catalog")
    const warning = result.model.issues.find((issue) => issue.code === "E_RETRIEVAL_UNAVAILABLE")
    expect(warning?.severity).toBe("warning")
  })

  it("assetIds 钉定重载：只按 id 读详情，不重新检索、不拉清单", async () => {
    installBaseMocks()
    installRetrievalDetails()
    const baseList = ontologyMocks.listAssets.getMockImplementation()!
    ontologyMocks.listAssets.mockImplementation(async (params: { entityType?: string }) => {
      if (params.entityType === "SourceEntity") throw new Error("pinned 模式不应拉清单")
      return baseList(params)
    })
    const result = await loadModel({ assetIds: [CUSTOMER, GMV, CLEANING] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(ontologyMocks.searchResources).not.toHaveBeenCalled()
    expect(result.model.tables.map((table) => table.name)).toEqual(["customer"])
    expect(result.model.metrics).toHaveLength(1)
    expect(result.model.cleaningRules).toHaveLength(1)
    expect(result.model.retrieval?.status).toBe("PINNED")
  })
})

describe("loadFromRun 检索范围回放", () => {
  it("按 run 里的 assetIds 重载，回挂 S0 检索摘要与告警，不重新检索", async () => {
    installBaseMocks()
    installGetAsset({
      tables: {
        "table:c1/_unset/dw/customer": {
          assetId: "table:c1/_unset/dw/customer",
          versionNo: 1,
          state: "published",
          payload: { database: "dw", table: "customer", comment: "客户维度表" },
          fields: [
            {
              assetId: "table:c1/_unset/dw/customer/id",
              payload: { column: "id", type: "bigint" },
              versionNo: 1,
              state: "published",
            },
          ],
        },
      },
      extras: {
        "metric:c1/_unset/dw/gmv": {
          assetId: "metric:c1/_unset/dw/gmv",
          entityType: "Metric",
          versionNo: 1,
          state: "published",
          payload: { code: "GMV", name: "成交总额" },
          relations: {},
        },
      },
    })
    const sourceListCalls: unknown[] = []
    const baseList = ontologyMocks.listAssets.getMockImplementation()!
    ontologyMocks.listAssets.mockImplementation(async (params: { entityType?: string }) => {
      if (params.entityType === "SourceEntity") sourceListCalls.push(params)
      return baseList(params)
    })
    const { loadFromRun } = await import("./access")
    const state = {
      version: 2,
      kit: "req-doc",
      runId: "req-test",
      businessName: "客户域",
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z",
      model: {
        modelVersion: 1,
        filters: {
          query: "客户成交分析",
          keywords: ["客户", "成交"],
          assetIds: ["table:c1/_unset/dw/customer", "metric:c1/_unset/dw/gmv"],
          scope: "retrieval" as const,
        },
        summary: {},
        scopeIssues: [
          { code: "E_RETRIEVAL_AMBIGUOUS", severity: "warning" as const, message: "检索命中多个同分候选" },
        ],
        retrieval: {
          status: "RESOLVED",
          mode: "deep" as const,
          terms: ["客户", "成交"],
          stale: false,
          truncated: false,
          scanCapped: false,
          relaxed: [],
          tried: [],
          gaps: [],
          next: [],
          counts: { table: 1, metric: 1 },
          items: [],
        },
      },
    }
    const loaded = await loadFromRun("/tmp/req-doc-test", state)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return

    expect(ontologyMocks.searchResources).not.toHaveBeenCalled()
    expect(sourceListCalls).toHaveLength(0)
    expect(loaded.model.tables.map((table) => table.name)).toEqual(["customer"])
    expect(loaded.model.metrics.map((metric) => metric.code)).toEqual(["GMV"])
    expect(loaded.model.retrieval?.status).toBe("RESOLVED")
    expect(loaded.model.retrieval?.terms).toEqual(["客户", "成交"])
    expect(loaded.model.issues.some((issue) => issue.code === "E_RETRIEVAL_AMBIGUOUS")).toBe(true)
  })
})
