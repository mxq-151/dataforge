/**
 * lookup-catalog 单测：只读、不可达不阻断、查不到明确指向第 9 章。
 *
 * 这里不起真服务：stub 全局 fetch，验证「请求路径/参数」与「失败时的指引」，
 * 后者才是防止模型编造的关键——失败信息必须说明「不要中断写作、不要编」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import lookupCatalog from "./lookup-catalog"

const ENV_HOST = "DATAFORGE_API_HOST"
const ENV_TOKEN = "DATAFORGE_AUTH_TOKEN"

function envelope(data: unknown, code = 200) {
  return { code, message: code === 200 ? "ok" : "fail", data }
}

/** 拦截 fetch，返回指定状态码与信封；同时记录调用。 */
function stubFetch(status: number, data: unknown) {
  const calls: { url: string; init?: RequestInit }[] = []
  const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(envelope(data, status === 200 ? 200 : status)),
    } as unknown as Response
  })
  vi.stubGlobal("fetch", fn)
  return calls
}

async function run(args: Record<string, unknown>) {
  return JSON.parse(String(await lookupCatalog.execute(args as never, {} as never)))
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

describe("lookup-catalog：指标检索", () => {
  it("命中时强调复用名称与口径，并带上负责人", async () => {
    const calls = stubFetch(200, [
      {
        id: 7,
        code: "trade_pay_amt",
        name: "支付金额",
        topic: "交易",
        businessDefinition: "支付成功且未全额退款的订单金额之和",
        businessOwner: "交易数据组",
        techOwner: "张三",
        refreshDesc: "T+1",
      },
    ])
    const result = await run({ action: "search_indicators", keyword: "支付" })

    expect(result.ok).toBe(true)
    expect(result.count).toBe(1)
    expect(result.items[0]).toMatchObject({ name: "支付金额", businessOwner: "交易数据组" })
    expect(result.note).toContain("复用")
    expect(calls[0].url).toContain("/api/metadata/indicators/filter")
    expect(calls[0].url).toContain("keyword=")
  })

  it("列表最多回 10 条，业务定义超长截断", async () => {
    const items = Array.from({ length: 14 }, (_, index) => ({
      id: index + 1,
      name: `指标${index}`,
      businessDefinition: "口径".repeat(200),
    }))
    stubFetch(200, items)
    const result = await run({ action: "search_indicators", keyword: "指标" })

    expect(result.count).toBe(14)
    expect(result.items).toHaveLength(10)
    expect(result.items[0].businessDefinition.endsWith("…")).toBe(true)
  })

  it("没有关键词时直接返回参数错误，不发请求", async () => {
    const calls = stubFetch(200, [])
    const result = await run({ action: "search_indicators" })

    expect(result.ok).toBe(false)
    expect(result.status).toBe("bad_request")
    expect(calls).toHaveLength(0)
  })

  it("没有命中时指向第 9 章，而不是另造指标", async () => {
    stubFetch(200, [])
    const result = await run({ action: "search_indicators", keyword: "从未登记的口径" })

    expect(result.ok).toBe(true)
    expect(result.count).toBe(0)
    expect(result.note).toContain("第 9 章")
  })
})

describe("lookup-catalog：库表检索", () => {
  it("只用业务词检索，回业务候选而不是全字段", async () => {
    const calls = stubFetch(200, {
      items: [
        { kind: "table", database: "dw", name: "dwd_trade_order_df", comment: "订单明细", layerCode: "DWD", score: 0.9 },
        { kind: "field", database: "dw", table: "ignored", comment: "字段命中" },
      ],
    })
    const result = await run({ action: "search_tables", keywords: ["订单"] })

    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({ name: "dwd_trade_order_df", comment: "订单明细" })
    expect(result.items[0].table).toBeUndefined()
    expect(result.note).toContain("R15")
    expect(calls[0].url).toContain("/api/agent/retrieval/tables")

    const body = JSON.parse(String(calls[0].init?.body))
    expect(body.keywords).toEqual(["订单"])
    expect(body.types).toEqual(["table"])
  })

  it("search_tables 尊重 limit，默认仍是 10", async () => {
    const items = Array.from({ length: 14 }, (_, index) => ({
      kind: "table",
      database: "dw",
      table: `t${index}`,
      comment: `表${index}`,
    }))
    stubFetch(200, { items })
    const limited = await run({ action: "search_tables", keywords: ["订单"], limit: 20 })

    expect(limited.count).toBe(14)
    expect(limited.returned).toBe(14)
    expect(limited.items).toHaveLength(14)
    expect(limited.items[0].name).toBe("t0")
  })

  it("表详情回字段，但明确禁止写进正文", async () => {
    const calls = stubFetch(200, {
      databaseName: "dw",
      tableName: "dwd_trade_order_df",
      tableComment: "订单明细",
      canRead: true,
      columns: [
        { columnName: "order_id", columnType: "bigint", columnComment: "订单号" },
        { columnName: "pay_amt", columnType: "decimal", columnComment: "支付金额" },
      ],
    })
    const result = await run({ action: "table_detail", databaseName: "dw", tableName: "dwd_trade_order_df" })

    expect(result.ok).toBe(true)
    expect(result.table.columnCount).toBe(2)
    expect(calls[0].url).toContain("/api/agent/retrieval/table-detail")
    expect(result.note).toContain("不得写进需求文档正文")
    expect(result.note).toContain("表级负责人")
  })

  it("缺库表名时不出请求", async () => {
    const calls = stubFetch(200, {})
    const result = await run({ action: "table_detail", databaseName: "dw" })

    expect(result.ok).toBe(false)
    expect(result.status).toBe("bad_request")
    expect(calls).toHaveLength(0)
  })
})

describe("lookup-catalog：不可达 / 无权限不阻断写作", () => {
  it("未注入 API host 时说明原因，并指向第 9 章", async () => {
    delete process.env[ENV_HOST]
    const result = await run({ action: "search_indicators", keyword: "支付" })

    expect(result.ok).toBe(false)
    expect(result.status).toBe("unavailable")
    expect(result.hint).toContain("不要因此中断写作")
    expect(result.hint).toContain("第 9 章")
  })

  it("401 归为未认证，提示重新登录而非权限不足", async () => {
    stubFetch(401, null)
    const result = await run({ action: "search_indicators", keyword: "支付" })

    expect(result.status).toBe("unauthenticated")
    expect(result.requirements.join()).toContain("重新登录")
    expect(result.requirements.join()).not.toContain("没有元数据读取权限")
  })

  it("403 归为无权限，提示申请授权", async () => {
    stubFetch(403, null)
    const result = await run({ action: "search_indicators", keyword: "支付" })

    expect(result.status).toBe("forbidden")
    expect(result.requirements.join()).toContain("没有元数据读取权限")
    expect(result.requirements.join()).toContain("申请")
  })

  it("404 归为未查到", async () => {
    stubFetch(404, null)
    const result = await run({ action: "indicator_detail", indicatorId: 999 })

    expect(result.status).toBe("not_found")
    expect(result.hint).toContain("不要编造")
  })
})
