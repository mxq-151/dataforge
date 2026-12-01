/**
 * assets-load 装载层回归测试（2026-11-27）。
 *
 * 背景：mapWithConcurrency 返回 { item: 清单摘要, value: 详情 }，此前消费端
 * 误读 entry.item.*（摘要上没有 payload/fields），导致所有表 fields 恒为空
 * （E_TABLE_NO_FIELD ×N）、指标详情 payload 全丢。这里用 mock HTTP 验证：
 * 详情数据必须真正进入 TableModel/MetricModel。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const ontologyMocks = vi.hoisted(() => ({
  getPublishCurrent: vi.fn(),
  getPublishVersion: vi.fn(),
  listAssets: vi.fn(),
  getAsset: vi.fn(),
  listBusinessDomains: vi.fn(),
  listBusinessTerms: vi.fn(),
  searchResources: vi.fn(),
}))

vi.mock("../../shared/lib/ontology", () => ontologyMocks)

import { loadModel } from "./assets-load"
import { buildDocView } from "./model"

beforeEach(() => {
  vi.clearAllMocks()
})

function ok<T>(data: T) {
  return { status: "ok", data, raw: {} }
}

const TABLE_SUMMARIES = [
  { assetId: "table:c1/_unset/dw/customer", entityType: "SourceEntity", assetVersion: 1, state: "published" },
  { assetId: "table:c1/_unset/dw/orders", entityType: "SourceEntity", assetVersion: 1, state: "published" },
]

type TableFixture = {
  assetId: string
  assetVersion: number
  state: string
  payload?: Record<string, unknown> | null
  fields?: Array<{
    assetId: string
    payload?: Record<string, unknown> | null
    assetVersion: number
    state: string
  }>
}

type TestAsset = {
  assetId: string
  entityType: string
  assetVersion: number
  state: string
  payload?: Record<string, unknown> | null
  relations: Record<string, unknown>
  fields?: Array<{
    assetId: string
    entityType?: string
    assetVersion: number
    state: string
    contentHash?: string | null
    payload?: Record<string, unknown> | null
  }>
}

const TABLE_DETAILS: Record<string, TableFixture> = {
  "table:c1/_unset/dw/customer": {
    assetId: "table:c1/_unset/dw/customer",
    assetVersion: 1,
    state: "published",
    payload: { database: "dw", table: "customer", comment: "客户维度表", tableKind: "dim" },
    fields: [
      {
        assetId: "table:c1/_unset/dw/customer/customer_id",
        payload: { column: "customer_id", type: "bigint", comment: "客户ID", isPrimaryKey: true, ordinal: 1, nullable: false },
        assetVersion: 1,
        state: "published",
      },
      {
        assetId: "table:c1/_unset/dw/customer/gender",
        payload: { column: "gender", type: "string", comment: "性别", ordinal: 2, nullable: true },
        assetVersion: 1,
        state: "published",
      },
    ],
  },
  "table:c1/_unset/dw/orders": {
    assetId: "table:c1/_unset/dw/orders",
    assetVersion: 1,
    state: "published",
    payload: { database: "dw", table: "orders", comment: "订单事实表", tableKind: "fact" },
    fields: [
      {
        assetId: "table:c1/_unset/dw/orders/amount",
        payload: { column: "amount", type: "decimal(18,2)", comment: "金额", ordinal: 1, nullable: true },
        assetVersion: 1,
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
  // v1.22：时间字段权威表示是 payload.timeBinding，timeField 关系已下线。
  timeBinding: { eventTimeField: "dt" },
  indicatorKind: "derived",
  computation: { kind: "agg", fn: "sum" },
}

function page<T>(records: T[], total = records.length) {
  return { records, total, current: 1, size: records.length, pages: 1 }
}

const METRIC_ASSET: TestAsset = {
  assetId: "metric:dw/gmv",
  entityType: "Metric",
  assetVersion: 1,
  state: "published",
  payload: METRIC_PAYLOAD,
  // hasDimension 在 v1.22 已下线，装载层必须只认 sliceableBy。
  relations: { sliceableBy: ["dimension:dw/customer"], hasDimension: ["dimension:dw/legacy"] },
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
        assetVersion: field.assetVersion,
        state: field.state,
        payload: field.payload ?? null,
        relations: {},
      })
    }
    assets.set(detail.assetId, {
      assetId: detail.assetId,
      entityType: "SourceEntity",
      assetVersion: detail.assetVersion,
      state: detail.state,
      payload: detail.payload ?? null,
      relations: { hasField: (detail.fields ?? []).map((field) => field.assetId) },
      fields: (detail.fields ?? []).map((field) => ({
        assetId: field.assetId,
        entityType: "SourceField",
        assetVersion: field.assetVersion,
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
  ontologyMocks.getPublishCurrent.mockResolvedValue(
    ok({ stateRevision: 1, publishVersion: 1, assetCount: 10, contentHash: "sha256:abc" }),
  )
  ontologyMocks.getPublishVersion.mockImplementation(async (publishVersion: number) =>
    ok({ publishVersion, status: "SUCCESS", assetCount: 10, contentHash: "sha256:abc" }),
  )
  ontologyMocks.listAssets.mockImplementation(async (params: { entityType?: string }) => {
    if (params.entityType === "SourceEntity") return ok(page(TABLE_SUMMARIES))
    if (params.entityType === "Metric") {
      return ok(page([{ assetId: "metric:dw/gmv", entityType: "Metric", assetVersion: 1, state: "published" }]))
    }
    return ok(page([]))
  })
  installGetAsset({ tables: TABLE_DETAILS, extras: { "metric:dw/gmv": METRIC_ASSET } })
  ontologyMocks.listBusinessDomains.mockResolvedValue(
    ok(page([{ domainCode: "customer", name: "客户域", description: "客户主体与行为" }])),
  )
  ontologyMocks.listBusinessTerms.mockResolvedValue(ok(page([])))
}

describe("assets-load 装载（item/value 消费回归）", () => {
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
    // v1.22 关系收敛：timeBinding 提供时间字段；可切分维度只读 sliceableBy。
    expect(gmv.timeField).toBe("dt")
    expect(gmv.dimensionIds).toEqual(["dimension:dw/customer"])
    expect(gmv.indicatorKind).toBe("derived")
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

describe("assets-load 内容双包解包（2026-11 后端 assets_info.asset_payload 形态）", () => {
  it("详情 payload 为 {payload,relations} 时，表/字段/关系仍能进入模型", async () => {
    installBaseMocks()
    const tableId = "table:c1/_unset/dw/customer"
    const fieldId = `${tableId}/customer_id`
    ontologyMocks.getAsset.mockImplementation(async (assetId: string) => {
      if (assetId === tableId) {
        return ok({
          assetId,
          entityType: "SourceEntity",
          assetVersion: 1,
          state: "published",
          payload: {
            payload: {
              db: "dw",
              table: "customer",
              comment: "客户维度表",
              tableKind: "fact",
              layerCode: "dim",
              businessDomains: ["customer"],
            },
            relations: { hasField: [fieldId], belongsToBusinessDomain: ["bdomain:customer"] },
          },
          relations: { hasField: [fieldId], belongsToBusinessDomain: ["bdomain:customer"] },
          fields: [
            {
              assetId: fieldId,
              entityType: "SourceField",
              assetVersion: 1,
              state: "published",
              payload: { payload: { column: "customer_id", type: "bigint", isPrimaryKey: true, comment: "客户ID" }, relations: {} },
            },
          ],
        })
      }
      return { status: "error", code: "E404", message: "not found", retryable: false }
    })

    const result = await loadModel({ keyword: "customer" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const table = result.model.tables[0]
    expect(table.display).toBe("dw.customer")
    expect(table.layerCode).toBe("dim")
    expect(table.businessDomains).toEqual(["customer"])
    expect(table.fields.map((field) => field.column)).toEqual(["customer_id"])
    expect(table.fields[0].isPrimaryKey).toBe(true)
  })
})

describe("assets-load 关键词装载（两阶段：摘要全量、详情按需）", () => {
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
      assetVersion: 1,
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
            assetVersion: 1,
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
            assetVersion: 1,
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

describe("assets-load 检索装载（2026-11-27 统一检索）", () => {
  const ORDERS = "table:c1/_unset/dw/orders"
  const CUSTOMER = "table:c1/_unset/dw/customer"
  const PRODUCT = "table:c1/_unset/dw/product"
  const GMV = "metric:c1/_unset/dw/gmv"
  const CLEANING = "cleaning:c1/_unset/dw/orders/ruleset/v1/amount_not_null"

  const ENTITY_TYPE: Record<string, string> = {
    table: "SourceEntity",
    field: "SourceField",
    metric: "Metric",
    cleaning: "CleaningRule",
  }

  function item(kind: string, assetId: string, name: string, score = 0.9) {
    return {
      assetId,
      assetVersion: 1,
      entityType: ENTITY_TYPE[kind] ?? kind,
      name,
      score,
    }
  }

  function retrievalResponse(hits: ReturnType<typeof item>[], extra: Record<string, unknown> = {}) {
    return {
      status: "ok",
      data: {
        publishVersion: 1,
        query: "需求",
        hits,
        relaxed: false,
        tokenizerVersion: 1,
        rankingVersion: 1,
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
          assetVersion: 1,
          state: "published",
          payload: { database: "dw", table: "orders", comment: "订单事实表", tableKind: "fact" },
          fields: [
            {
              assetId: `${ORDERS}/amount`,
              payload: { column: "amount", type: "decimal(18,2)", comment: "金额", ordinal: 1 },
              assetVersion: 1,
              state: "published",
            },
          ],
        },
        [CUSTOMER]: {
          assetId: CUSTOMER,
          assetVersion: 1,
          state: "published",
          payload: { database: "dw", table: "customer", comment: "客户维度表", tableKind: "dim" },
          fields: [
            {
              assetId: `${CUSTOMER}/customer_id`,
              payload: { column: "customer_id", type: "bigint", comment: "客户ID", ordinal: 1, isPrimaryKey: true },
              assetVersion: 1,
              state: "published",
            },
          ],
        },
        [PRODUCT]: {
          assetId: PRODUCT,
          assetVersion: 1,
          state: "published",
          payload: { database: "dw", table: "product", comment: "商品维度表", tableKind: "dim" },
          fields: [
            {
              assetId: `${PRODUCT}/price`,
              payload: { column: "price", type: "decimal(18,2)", comment: "价格", ordinal: 2 },
              assetVersion: 1,
              state: "published",
            },
          ],
        },
      },
      extras: {
        [GMV]: {
          assetId: GMV,
          entityType: "Metric",
          assetVersion: 1,
          state: "published",
          payload: METRIC_PAYLOAD,
          relations: { fromField: [`${ORDERS}/amount`] },
        },
        [CLEANING]: {
          assetId: CLEANING,
          entityType: "CleaningRule",
          assetVersion: 1,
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

  it("relaxed 命中记 warning 但不阻断（AND 降级为 OR）", async () => {
    installBaseMocks()
    installRetrievalDetails()
    ontologyMocks.searchResources.mockResolvedValue(
      retrievalResponse([item("table", ORDERS, "订单事实表"), item("table", CUSTOMER, "客户维度表")], { relaxed: true }),
    )

    const result = await loadModel({ query: "订单客户分析" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.retrieval?.status).toBe("RESOLVED")
    expect(result.model.retrieval?.relaxed).toBe(true)
    expect(result.model.issues.some((issue) => issue.code === "E_RETRIEVAL_RELAXED" && issue.severity === "warning")).toBe(true)
    expect(result.model.issues.some((issue) => issue.severity === "blocking")).toBe(false)
  })

  it("NOT_FOUND 记 blocking，不产生任何装载范围", async () => {
    installBaseMocks()
    ontologyMocks.searchResources.mockResolvedValue(retrievalResponse([]))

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

describe("发布版钉定（2026-11-30 读控制下放客户端）", () => {
  it("给定 publishVersion 时只校验该版本，不再解析当前版本", async () => {
    installBaseMocks()
    const result = await loadModel({ publishVersion: 1 })
    expect(result.ok).toBe(true)
    expect(ontologyMocks.getPublishCurrent).not.toHaveBeenCalled()
    expect(ontologyMocks.getPublishVersion).toHaveBeenCalledWith(1)
    if (!result.ok) return
    expect(result.model.publishVersion).toBe(1)
  })

  it("钉定版本被服务端回收（只保留最近 10 个发布版）时返回 E_PINNED_VERSION_EXPIRED", async () => {
    installBaseMocks()
    ontologyMocks.getPublishVersion.mockResolvedValue({
      status: "not_found",
      code: "E_PUBLISH_VERSION_NOT_FOUND",
      message: "发布版本不存在：1",
      retryable: false,
    })
    const result = await loadModel({ publishVersion: 1 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("E_PINNED_VERSION_EXPIRED")
    expect(result.message).toContain("最近 10 个发布版本")
    expect(result.message).toContain("新建一次运行")
    // 提示里不得出现版本号本身。
    expect(result.message).not.toContain("：1")
  })
})

describe("loadFromRun 检索范围回放", () => {
  it("run 未记录固定发布版时拒绝续跑（不猜当前版本）", async () => {
    installBaseMocks()
    const { loadFromRun } = await import("./access")
    const state = {
      version: 2,
      kit: "req-doc",
      runId: "req-legacy",
      businessName: "客户域",
      createdAt: "2026-11-30T00:00:00.000Z",
      updatedAt: "2026-11-30T00:00:00.000Z",
      model: { filters: {}, summary: {} },
    }
    const loaded = await loadFromRun("/tmp/req-doc-test", state as never)
    expect(loaded.ok).toBe(false)
    if (loaded.ok) return
    expect(loaded.failure).toContain("E_PINNED_VERSION_EXPIRED")
    expect(ontologyMocks.getPublishCurrent).not.toHaveBeenCalled()
  })

  it("按 run 里的 assetIds 重载，回挂 S0 检索摘要与告警，不重新检索", async () => {
    installBaseMocks()
    installGetAsset({
      tables: {
        "table:c1/_unset/dw/customer": {
          assetId: "table:c1/_unset/dw/customer",
          assetVersion: 1,
          state: "published",
          payload: { database: "dw", table: "customer", comment: "客户维度表" },
          fields: [
            {
              assetId: "table:c1/_unset/dw/customer/id",
              payload: { column: "id", type: "bigint" },
              assetVersion: 1,
              state: "published",
            },
          ],
        },
      },
      extras: {
        "metric:c1/_unset/dw/gmv": {
          assetId: "metric:c1/_unset/dw/gmv",
          entityType: "Metric",
          assetVersion: 1,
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
        publishVersion: 1,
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
          relaxed: false,
          tried: [],
          gaps: [],
          next: [],
          counts: { table: 1, metric: 1 },
          items: [],
        },
      },
    }
    const loaded = await loadFromRun("/tmp/req-doc-test", state as never)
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
