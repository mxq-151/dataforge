/**
 * data-inventory 单测：有界、只读、可降级、预览只落聚合。
 *
 * 不起真服务：stub 全局 fetch，按 URL 路由返回信封。
 * 重点验证：
 * - table 命中用 id、column 命中用 tableMetadataId、indicator 命中不用于表接口；
 * - 质量摘要默认开启、预览默认关闭；
 * - 预览失败是 failed，不是「表为空」；预览原始值不落盘；
 * - 调用上限与 auth/业务错误的降级语义。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { seedRun } from "../test-helpers"
import dataInventory from "./data-inventory"

let root: string

function context() {
  return { directory: root } as any
}

function reply(data: unknown, code = 200, httpStatus = 200) {
  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    text: async () => JSON.stringify({ code, message: code === 200 ? "ok" : "fail", data }),
  } as unknown as Response
}

type Handler = (url: URL) => Response | null

function stubFetch(handler: Handler) {
  const calls: string[] = []
  const fn = vi.fn(async (input: unknown) => {
    const url = new URL(String(input))
    calls.push(`${url.pathname}${url.search}`)
    const response = handler(url)
    if (response) return response
    return reply(null, 404)
  })
  vi.stubGlobal("fetch", fn)
  return calls
}

async function run(args: Record<string, unknown>) {
  const raw = await dataInventory.execute(args as any, context())
  return JSON.parse(String(raw)) as Record<string, any>
}

function readFile() {
  return JSON.parse(fs.readFileSync(path.join(root, ".work", "data-inventory.json"), "utf8"))
}

const SEARCH_RESULT = {
  tables: [
    {
      assetType: "table",
      id: 101,
      title: "订单明细",
      subtitle: "test_db.order_detail",
      ownerName: "交易数据组",
      layerCode: "DWD",
      domainCode: "trade",
    },
  ],
  columns: [
    {
      assetType: "column",
      id: 9001,
      tableMetadataId: 102,
      title: "refund_amt",
      subtitle: "test_db.order_refund.refund_amt",
      ownerName: "交易数据组",
    },
  ],
  indicators: [
    { assetType: "indicator", id: 7, title: "订单履约超时率", ownerName: "履约组" },
  ],
}

const DETAIL: Record<number, unknown> = {
  101: {
    id: 101,
    databaseName: "test_db",
    tableName: "order_detail",
    tableComment: "订单明细表",
    businessOwner: "交易数据组",
    topic: "交易",
    layerCode: "DWD",
    domainCode: "trade",
    rowCount: 123456,
    partitionColumns: ["dt"],
    columns: [
      { columnName: "order_id", columnType: "bigint", columnComment: "订单号", isPrimaryKey: true },
      { columnName: "timeout_flag", columnType: "int", columnComment: "是否超时", isPartition: true },
      { columnName: "status", columnType: "string", columnComment: "订单状态" },
    ],
  },
  102: {
    id: 102,
    databaseName: "test_db",
    tableName: "order_refund",
    tableComment: "订单退款表",
    businessOwner: "交易数据组",
    columns: [{ columnName: "refund_amt", columnType: "decimal", columnComment: "退款金额" }],
  },
}

/** 常规成功路由：检索/详情/指标/质量/预览。 */
function happyHandler(url: URL): Response | null {
  if (url.pathname === "/api/asset/search") return reply(SEARCH_RESULT)
  const preview = url.pathname.match(/^\/api\/asset\/table\/(\d+)\/preview$/)
  if (preview) {
    return reply({
      columns: ["order_id", "status"],
      rows: [
        [1001, "PAID"],
        [1002, null],
        [1003, "PAID"],
      ],
    })
  }
  const indicators = url.pathname.match(/^\/api\/asset\/table\/(\d+)\/indicators$/)
  if (indicators) {
    return reply([{ id: 11, code: "order_timeout_rate", name: "订单超时率", topic: "交易", businessOwner: "履约组" }])
  }
  const quality = url.pathname.match(/^\/api\/asset\/table\/(\d+)\/quality$/)
  if (quality) return reply({ ruleCount: 0, enabledRuleCount: 0 })
  const detail = url.pathname.match(/^\/api\/asset\/table\/(\d+)$/)
  if (detail) return reply(DETAIL[Number(detail[1])] ?? null)
  return null
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-inventory-"))
  process.env.DATAFORGE_API_HOST = "http://api.test"
  process.env.DATAFORGE_AUTH_TOKEN = "token-xxx"
  seedRun(root)
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.DATAFORGE_API_HOST
  delete process.env.DATAFORGE_AUTH_TOKEN
  fs.rmSync(root, { recursive: true, force: true })
})

describe("data-inventory：检索与证据", () => {
  it("table 用 id、column 用 tableMetadataId，indicator 不拿去查表接口", async () => {
    const calls = stubFetch(happyHandler)
    const result = await run({ businessName: "订单域", requestText: "关注履约与退款" })

    expect(result.ok).toBe(true)
    expect(result.status).toBe("ok")
    expect(result.source).toBe("asset-catalog")
    expect(result.tables.map((item: any) => item.id)).toEqual([101, 102])
    expect(result.tables.find((item: any) => item.id === 102).via).toBe("column")
    expect(result.indicators).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 7, source: "search" }),
        expect.objectContaining({ id: 11, source: "table", tableRef: "test_db.order_detail" }),
      ]),
    )
    expect(calls.some((item) => item.startsWith("/api/asset/search"))).toBe(true)
    expect(calls.some((item) => item === "/api/asset/table/7")).toBe(false)
    expect(readFile().tables).toHaveLength(2)
    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "table", id: 101 }),
        expect.objectContaining({ kind: "indicator", name: "订单履约超时率" }),
      ]),
    )
  })

  it("默认不传 env，避免无后缀库被整体筛掉", async () => {
    const calls = stubFetch(happyHandler)
    await run({ businessName: "订单域" })
    const search = calls.find((item) => item.startsWith("/api/asset/search"))
    expect(search).toBeTruthy()
    expect(search).not.toContain("env=")
  })

  it("显式 env 且无命中时提示后缀过滤，不判定为无数据", async () => {
    stubFetch((url) => (url.pathname === "/api/asset/search" ? reply({ tables: [], columns: [], indicators: [] }) : null))
    const result = await run({ businessName: "订单域", env: "prod" })
    expect(result.status).toBe("ok")
    expect(result.gaps.join("\n")).toContain("后缀")
    expect(result.tables).toHaveLength(0)
  })
})

describe("data-inventory：质量摘要与预览默认值", () => {
  it("质量摘要默认开启，预览默认关闭", async () => {
    const calls = stubFetch(happyHandler)
    const result = await run({ businessName: "订单域" })
    expect(calls.some((item) => item.includes("/quality"))).toBe(true)
    expect(calls.some((item) => item.includes("/preview"))).toBe(false)
    expect(result.stats.qualityCount).toBe(2)
    expect(result.stats.previewCount).toBe(0)
  })

  it("预览只在显式开启时读取，且只落聚合不落原始值", async () => {
    const calls = stubFetch(happyHandler)
    const result = await run({ businessName: "订单域", includePreview: true })

    expect(calls.some((item) => item.includes("/preview?limit=20"))).toBe(true)
    expect(result.previews[0]).toMatchObject({ status: "ok", rowCount: 3, columnCount: 2 })
    expect(result.previews[0].columnStats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "status", nullCount: 1, distinctCount: 1 }),
      ]),
    )
    const raw = fs.readFileSync(path.join(root, ".work", "data-inventory.json"), "utf8")
    expect(raw).not.toContain("PAID")
    expect(raw).not.toContain("1001")
  })
})

describe("data-inventory：降级语义", () => {
  it("预览业务失败记为 failed，不当作表为空", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/asset/search") return reply(SEARCH_RESULT)
      if (url.pathname.endsWith("/preview")) return reply(null, 409)
      return happyHandler(url)
    })
    const result = await run({ businessName: "订单域", includePreview: true })

    expect(result.status).toBe("partial")
    expect(result.previews[0].status).toBe("failed")
    expect(result.previews[0].error).toMatch(/业务失败|fail/)
    expect(result.note).toContain("第 9 章")
  })

  it("检索业务 401 时整体 unauthenticated，不继续查详情", async () => {
    const calls = stubFetch((url) => (url.pathname === "/api/asset/search" ? reply(null, 401) : null))
    const result = await run({ businessName: "订单域" })

    expect(result.ok).toBe(false)
    expect(result.status).toBe("unauthenticated")
    expect(result.requirements.join("\n")).toContain("重新登录")
    expect(result.requirements.join("\n")).not.toContain("当前账号没有资产目录读取权限")
    expect(calls.some((item) => item.includes("/api/asset/table/"))).toBe(false)
    expect(readFile().status).toBe("unauthenticated")
  })

  it("检索业务 403 时整体 forbidden，提示申请授权", async () => {
    const calls = stubFetch((url) => (url.pathname === "/api/asset/search" ? reply(null, 403) : null))
    const result = await run({ businessName: "订单域" })

    expect(result.ok).toBe(false)
    expect(result.status).toBe("forbidden")
    expect(result.requirements.join("\n")).toContain("资产目录读取权限")
    expect(result.requirements.join("\n")).toContain("申请")
    expect(calls.some((item) => item.includes("/api/asset/table/"))).toBe(false)
    expect(readFile().status).toBe("forbidden")
  })

  it("指标/质量返回空是正常，不算接口失败", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/asset/search") return reply(SEARCH_RESULT)
      if (url.pathname.endsWith("/indicators")) return reply(null)
      if (url.pathname.endsWith("/quality")) return reply(null)
      return happyHandler(url)
    })
    const result = await run({ businessName: "订单域" })

    expect(result.status).toBe("ok")
    expect(result.quality[0]).toMatchObject({ ruleCount: 0, status: "ok" })
    expect(result.errors).toHaveLength(0)
  })

  it("单表详情 404 时保留表条目并标记 partial", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/asset/search") return reply(SEARCH_RESULT)
      if (url.pathname === "/api/asset/table/102") return reply(null, 404)
      return happyHandler(url)
    })
    const result = await run({ businessName: "订单域" })

    expect(result.status).toBe("partial")
    expect(result.tables.find((item: any) => item.id === 102).detailStatus).toBe("not_found")
    expect(result.errors.length).toBeGreaterThan(0)
  })
})

describe("data-inventory：枚举上限与截断标记", () => {
  function manyTables(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      assetType: "table",
      id: 200 + index,
      title: `表${index}`,
      subtitle: `test_db.t${index}`,
    }))
  }

  it("按库枚举可读到 25 张表，并明确标记候选截断", async () => {
    const calls = stubFetch((url) => {
      if (url.pathname === "/api/asset/search") {
        return reply({ tables: manyTables(30), columns: [], indicators: [] })
      }
      const detail = url.pathname.match(/^\/api\/asset\/table\/(\d+)$/)
      if (detail) return reply(DETAIL[101])
      if (url.pathname.endsWith("/indicators")) return reply([])
      if (url.pathname.endsWith("/quality")) return reply({ ruleCount: 0 })
      return null
    })

    const result = await run({ businessName: "test_db", maxTables: 25 })

    expect(result.tables).toHaveLength(25)
    expect(result.truncation).toMatchObject({
      searchSize: 50,
      maxSearches: 5,
      maxTables: 25,
      candidateCount: 30,
      returnedTableCount: 25,
      candidatesReturned: 30,
      candidatesTruncated: false,
      tablesTruncated: true,
      httpCallLimit: 32,
    })
    expect(result.gaps.join("\n")).toContain("候选表")
    expect(result.gaps.join("\n")).toContain("maxTables=25")
    expect(calls.some((item) => item.includes("size=50"))).toBe(true)
  })

  it("按库枚举走 retrieval 接口，databaseName=test_db 可列出 25 张表", async () => {
    const items = Array.from({ length: 25 }, (_, index) => ({
      kind: "table",
      id: index + 1,
      database: "test_db",
      table: `t_${index + 1}`,
      name: `t_${index + 1}`,
      comment: `表${index + 1}`,
    }))
    const calls = stubFetch((url) => {
      if (url.pathname === "/api/agent/retrieval/tables") return reply({ items, total: items.length })
      const detail = url.pathname.match(/^\/api\/asset\/table\/(\d+)$/)
      if (detail) return reply(DETAIL[101])
      if (url.pathname.endsWith("/indicators")) return reply([])
      if (url.pathname.endsWith("/quality")) return reply({ ruleCount: 0 })
      return null
    })

    const result = await run({ businessName: "test_db", databaseName: "test_db", maxTables: 25 })

    expect(result.tables).toHaveLength(25)
    expect(result.candidates).toHaveLength(25)
    expect(result.truncation).toMatchObject({
      databaseName: "test_db",
      databaseVia: "retrieval",
      databaseDetailAvailable: true,
      databaseItemsWithoutId: 0,
      candidateCount: 25,
      returnedTableCount: 25,
    })
    expect(calls.some((item) => item.startsWith("/api/agent/retrieval/tables"))).toBe(true)
    expect(calls.some((item) => item.startsWith("/api/asset/search"))).toBe(false)
  })

  it("按库枚举成功后不再重复关键词检索（业务名不同也不多打）", async () => {
    const items = Array.from({ length: 25 }, (_, index) => ({
      kind: "table",
      id: index + 1,
      database: "test_db",
      table: `t_${index + 1}`,
      name: `t_${index + 1}`,
      comment: `表${index + 1}`,
    }))
    const calls = stubFetch((url) => {
      if (url.pathname === "/api/agent/retrieval/tables") return reply({ items, total: items.length })
      if (/^\/api\/asset\/table\/\d+$/.test(url.pathname)) return reply(DETAIL[101])
      if (url.pathname.endsWith("/indicators")) return reply([])
      if (url.pathname.endsWith("/quality")) return reply({ ruleCount: 0 })
      return null
    })

    const result = await run({
      businessName: "零售业务",
      databaseName: "test_db",
      keywords: ["销售"],
      maxTables: 25,
    })

    expect(calls.some((item) => item.startsWith("/api/asset/search"))).toBe(false)
    expect(result.stats.httpCalls).toBe(32)
    expect(result.stats.budgetExhausted).toBe(false)
  })

  it("指标与质量抽样优先事实表，避免落到维度表", async () => {
    const items = [
      { kind: "table", id: 1, database: "test_db", table: "dim_store", comment: "门店维度表" },
      { kind: "table", id: 2, database: "test_db", table: "dim_customer", comment: "客户维度表" },
      { kind: "table", id: 3, database: "test_db", table: "dim_date", comment: "日期维度表" },
      { kind: "table", id: 4, database: "test_db", table: "store_sales", comment: "门店销售事实表" },
      { kind: "table", id: 5, database: "test_db", table: "store_returns", comment: "门店退货事实表" },
      { kind: "table", id: 6, database: "test_db", table: "inventory", comment: "库存快照事实表" },
    ]
    const calls = stubFetch((url) => {
      if (url.pathname === "/api/agent/retrieval/tables") return reply({ items })
      const detail = url.pathname.match(/^\/api\/asset\/table\/(\d+)$/)
      if (detail) {
        const id = Number(detail[1])
        const item = items.find((entry) => entry.id === id)!
        return reply({
          id,
          databaseName: "test_db",
          tableName: item.table,
          tableComment: item.comment,
          columns: Array.from({ length: id >= 4 ? 12 : 3 }, (_, index) => ({
            columnName: `c${index}`,
            columnType: "string",
          })),
        })
      }
      if (url.pathname.endsWith("/indicators")) return reply([])
      if (url.pathname.endsWith("/quality")) return reply({ ruleCount: 0 })
      return null
    })

    await run({ businessName: "零售业务", databaseName: "test_db" })

    expect(calls.filter((item) => item.endsWith("/indicators"))).toEqual([
      "/api/asset/table/4/indicators",
      "/api/asset/table/5/indicators",
      "/api/asset/table/6/indicators",
    ])
    expect(calls.filter((item) => item.endsWith("/quality"))).toEqual([
      "/api/asset/table/4/quality",
      "/api/asset/table/5/quality",
      "/api/asset/table/6/quality",
    ])
  })

  it("按库检索返回缺 id 时只列名并明确标记，不静默降级", async () => {
    const items = Array.from({ length: 3 }, (_, index) => ({
      kind: "table",
      database: "test_db",
      table: `t_${index + 1}`,
      comment: `表${index + 1}`,
    }))
    stubFetch((url) => {
      if (url.pathname === "/api/agent/retrieval/tables") return reply({ items })
      return null
    })

    const result = await run({ businessName: "test_db", databaseName: "test_db" })

    expect(result.tables).toHaveLength(0)
    expect(result.truncation).toMatchObject({
      databaseName: "test_db",
      databaseVia: "retrieval",
      databaseDetailAvailable: false,
      databaseItemsWithoutId: 3,
    })
    expect(result.gaps.join("\n")).toContain("缺少 asset id")
    expect(result.gaps.join("\n")).toContain("不要用关键词猜表名")
  })

  it("HTTP 调用总数不超过 32，预算耗尽写入 gaps", async () => {
    const calls = stubFetch((url) => {
      if (url.pathname === "/api/asset/search") {
        return reply({ tables: manyTables(30), columns: [], indicators: [] })
      }
      const detail = url.pathname.match(/^\/api\/asset\/table\/(\d+)$/)
      if (detail) return reply(DETAIL[101])
      if (url.pathname.endsWith("/indicators")) return reply([])
      if (url.pathname.endsWith("/quality")) return reply({ ruleCount: 0 })
      if (url.pathname.endsWith("/preview")) return reply({ columns: ["a"], rows: [[1]] })
      return null
    })

    // 1 次检索 + 25 次详情 + 3 次指标 + 3 次质量 = 32，预览触发上限。
    const result = await run({ businessName: "test_db", maxTables: 25, includePreview: true })
    expect(calls.length).toBeLessThanOrEqual(32)
    expect(result.stats.httpCalls).toBe(32)
    expect(result.stats.budgetExhausted).toBe(true)
    expect(result.gaps.join("\n")).toContain("上限")

    expect(result.previews.every((item: any) => item.status === "skipped")).toBe(true)
  })
})
