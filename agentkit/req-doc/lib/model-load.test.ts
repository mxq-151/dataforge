/**
 * model-load 装载层回归测试（2026-11-27）。
 *
 * 背景：mapWithConcurrency 返回 { item: 清单摘要, value: 详情 }，此前消费端
 * 误读 entry.item.*（摘要上没有 payload/fields），导致所有表 fields 恒为空
 * （E_TABLE_NO_FIELD ×N）、指标详情 payload 全丢。这里用 mock HTTP 验证：
 * 详情数据必须真正进入 TableModel/MetricModel。
 */
import { describe, expect, it, vi } from "vitest"

const ontologyMocks = vi.hoisted(() => ({
  getModelCurrent: vi.fn(),
  listTables: vi.fn(),
  getTableDetail: vi.fn(),
  listAssets: vi.fn(),
  getAsset: vi.fn(),
  listBusinessDomains: vi.fn(),
  listBusinessProcesses: vi.fn(),
  listBusinessTerms: vi.fn(),
}))

vi.mock("../../shared/lib/ontology", () => ontologyMocks)

import { loadModel } from "./model-load"
import { buildDocView } from "./model"

function ok<T>(data: T) {
  return { status: "ok", data, raw: {} }
}

const TABLE_SUMMARIES = [
  { assetId: "table:c1/_unset/dw/customer", entityType: "SourceEntity", versionNo: 1, state: "published" },
  { assetId: "table:c1/_unset/dw/orders", entityType: "SourceEntity", versionNo: 1, state: "published" },
]

const TABLE_DETAILS: Record<string, unknown> = {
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

function installBaseMocks() {
  ontologyMocks.getModelCurrent.mockResolvedValue(
    ok({ modelVersion: 1, manifestHash: "sha256:abc", entryCount: 10, publishedAt: null }),
  )
  ontologyMocks.listTables.mockResolvedValue(ok(page(TABLE_SUMMARIES)))
  ontologyMocks.getTableDetail.mockImplementation(async (assetId: string) => {
    const detail = TABLE_DETAILS[assetId]
    return detail ? ok(detail) : { status: "error", code: "E500", message: "boom", retryable: false }
  })
  ontologyMocks.listAssets.mockImplementation(async (params: { entityType?: string }) => {
    if (params.entityType === "Metric") {
      return ok(page([{ assetId: "metric:dw/gmv", entityType: "Metric", versionNo: 1, state: "published" }]))
    }
    return ok(page([]))
  })
  ontologyMocks.getAsset.mockResolvedValue(
    ok({
      assetId: "metric:dw/gmv",
      entityType: "Metric",
      versionNo: 1,
      state: "published",
      payload: METRIC_PAYLOAD,
      relations: {},
    }),
  )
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

  it("端到端：字段装载成功后不再派生 E_TABLE_NO_FIELD 缺口", async () => {
    installBaseMocks()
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
    ontologyMocks.getTableDetail.mockImplementation(async (assetId: string) => {
      if (assetId === "table:c1/_unset/dw/orders") {
        return { status: "error", code: "E500", message: "detail unavailable", retryable: false }
      }
      return ok(TABLE_DETAILS[assetId])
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
    ontologyMocks.getTableDetail.mockImplementation(async (assetId: string) => {
      detailCalls.push(assetId)
      return ok(TABLE_DETAILS[assetId])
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
    ontologyMocks.listTables.mockResolvedValue(ok(page(bulk, 70)))
    ontologyMocks.getTableDetail.mockImplementation(async (assetId: string) =>
      ok({
        assetId,
        versionNo: 1,
        state: "published",
        payload: { database: "dw", table: assetId.split("/").pop(), comment: "bulk" },
        fields: [],
      }),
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
    ontologyMocks.getTableDetail.mockImplementation(async (assetId: string) =>
      ok({
        assetId,
        versionNo: 1,
        state: "published",
        payload: { database: "dw", table: assetId.split("/").pop(), comment: "no fields" },
        fields: [],
      }),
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
