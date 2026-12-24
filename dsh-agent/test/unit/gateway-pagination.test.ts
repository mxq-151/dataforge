/** 发布快照翻页：/assets/published 单页上限 100（AssetReadService.publishedPage），
 * 放大 limit 不会多拿数据。这里验证全量翻页、末页判定与按 id 分批取全。
 */
import { describe, expect, it } from "vitest"
import { SemspecClient } from "../../src/core/gateway/client"

interface PageCall {
  assetIds?: string
  entityType?: string
  offset: number
  limit: number
  publishVersion?: string
}

/** 按 offset/limit 切片的假后端：records 全量数据，total 可控（缺省时不下发 total）。 */
function makeClient(records: Array<Record<string, unknown>>, opts: { total?: boolean; pageCap?: number } = {}) {
  const calls: PageCall[] = []
  const client = new SemspecClient({
    apiHost: "http://fake",
    fetchImpl: (async (url: string | URL) => {
      const u = new URL(String(url))
      const offset = Number(u.searchParams.get("offset") ?? 0)
      const requested = Number(u.searchParams.get("limit") ?? 100)
      const assetIds = u.searchParams.get("assetIds") ?? undefined
      const entityType = u.searchParams.get("entityType") ?? undefined
      const limit = Math.min(requested, opts.pageCap ?? 100)
      calls.push({
        assetIds,
        entityType,
        offset,
        limit,
        publishVersion: u.searchParams.get("publishVersion") ?? undefined,
      })
      const pool = assetIds
        ? records.filter((r) => assetIds.split(",").includes(String(r.assetId)))
        : records
      const rows = pool.slice(offset, offset + limit)
      return new Response(JSON.stringify({
        code: 0,
        data: {
          publishVersion: 3,
          ...(opts.total === false ? {} : { total: pool.length }),
          records: rows,
        },
      }), { status: 200 })
    }) as typeof fetch,
  })
  return { client, calls }
}

function fieldRows(count: number, prefix: string): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    assetId: `table:hive/db/${prefix}/col_${String(index).padStart(4, "0")}`,
    entityType: "SourceField",
    payload: { payload: { column: `col_${index}`, type: "STRING" }, relations: {} },
  }))
}

describe("publishedAll 翻页拉全量", () => {
  it("多页拼接：345 条按 100/页翻 4 次，assetId 不重不漏", async () => {
    const rows = fieldRows(345, "t")
    const { client, calls } = makeClient(rows)
    const all = await client.publishedAll({ entityType: "SourceField", includePayload: true })
    expect(all.list).toHaveLength(345)
    expect(new Set(all.list.map((r) => r.entityId)).size).toBe(345)
    expect(all.total).toBe(345)
    expect(all.publishVersion).toBe(3)
    expect(calls.map((c) => c.offset)).toEqual([0, 100, 200, 300])
    // 不放大 limit：即便服务端上限变化，客户端也不会用 >100 的页长请求
    expect(calls.every((c) => c.limit === 100)).toBe(true)
    // 首页拿到的发布版本钉住后续翻页
    expect(calls.slice(1).every((c) => c.publishVersion === "3")).toBe(true)
  })

  it("恰好整页：200 条两页取完，不再多发空页请求", async () => {
    const { client, calls } = makeClient(fieldRows(200, "t"))
    const all = await client.publishedAll({ entityType: "SourceField" })
    expect(all.list).toHaveLength(200)
    expect(calls.map((c) => c.offset)).toEqual([0, 100])
    expect(all.total).toBe(200)
  })

  it("后端不下发 total 时以空页终止：恰好 200 条需要第 3 次空页确认", async () => {
    const { client, calls } = makeClient(fieldRows(200, "t"), { total: false })
    const all = await client.publishedAll({ entityType: "SourceField" })
    expect(all.list).toHaveLength(200)
    expect(calls.map((c) => c.offset)).toEqual([0, 100, 200])
    expect(all.total).toBe(200)
  })

  it("后端不下发 total 且末页不足一页时直接收尾", async () => {
    const { client, calls } = makeClient(fieldRows(30, "t"), { total: false })
    const all = await client.publishedAll({ entityType: "SourceField" })
    expect(all.list).toHaveLength(30)
    expect(calls).toHaveLength(1)
  })

  it("跨页重复 assetId 去重，不会重复拼进字段清单", async () => {
    const rows = fieldRows(150, "t")
    // 第 2 页重复返回第 1 页的最后一条（模拟服务端排序不稳定）
    const { client } = makeClient([...rows, rows[99]!])
    const all = await client.publishedAll({ entityType: "SourceField" })
    expect(all.list).toHaveLength(150)
    expect(new Set(all.list.map((r) => r.entityId)).size).toBe(150)
  })

  it("空结果：唯一一页为空 → 返回空清单而不是报错", async () => {
    const { client, calls } = makeClient([])
    const all = await client.publishedAll({ entityType: "SourceField" })
    expect(all.list).toEqual([])
    expect(all.total).toBe(0)
    expect(calls).toHaveLength(1)
  })

  it("整页都重复（后端忽略 offset）→ 明确报错，不静默当成已取全", async () => {
    const rows = fieldRows(100, "t")
    let served = 0
    const client = new SemspecClient({
      apiHost: "http://fake",
      fetchImpl: (async () => {
        served += 1
        return new Response(JSON.stringify({
          code: 0,
          data: { publishVersion: 3, total: 300, records: served === 1 ? rows : rows },
        }), { status: 200 })
      }) as typeof fetch,
    })
    await expect(client.publishedAll({ entityType: "SourceField" })).rejects.toMatchObject({
      code: "SEMSPEC_BACKEND_ERROR",
      message: expect.stringContaining("无进展"),
    })
  })

  it("翻页中途后端失败 → 抛 SEMSPEC_BACKEND_ERROR（不吞成空字段）", async () => {
    let served = 0
    const client = new SemspecClient({
      apiHost: "http://fake",
      fetchImpl: (async () => {
        served += 1
        if (served === 1) {
          return new Response(JSON.stringify({
            code: 0,
            data: { publishVersion: 3, total: 200, records: fieldRows(100, "t") },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 500, message: "内部错误" }), { status: 500 })
      }) as typeof fetch,
    })
    await expect(client.publishedAll({ entityType: "SourceField" })).rejects.toMatchObject({ code: "SEMSPEC_BACKEND_ERROR" })
  })
})

describe("publishedByIdsAll 按 id 取全字段", () => {
  const rows = Array.from({ length: 120 }, (_, index) => ({
    assetId: `table:hive/db/t/col_${String(index).padStart(4, "0")}`,
    entityType: "SourceField",
    payload: { payload: { column: `col_${index}` } },
  }))

  it("120 个 id 按 50/批切分，三批全部命中", async () => {
    const { client, calls } = makeClient(rows)
    const ids = rows.map((r) => String(r.assetId))
    const out = await client.publishedByIdsAll(ids, 3)
    expect(out.list).toHaveLength(120)
    expect(out.list.map((r) => r.entityId)).toEqual(ids)
    expect(calls.map((c) => c.assetIds!.split(",").length)).toEqual([50, 50, 20])
    expect(calls.every((c) => c.publishVersion === "3")).toBe(true)
  })

  it("id 去重，重复 id 不会重复分批", async () => {
    const { client, calls } = makeClient(rows)
    const ids = [...rows.map((r) => String(r.assetId)), String(rows[0]!.assetId)]
    const out = await client.publishedByIdsAll(ids)
    expect(out.list).toHaveLength(120)
    expect(calls).toHaveLength(3)
  })

  it("publishedByIds 超过 50 个 id 直接报错，禁止静默截断", async () => {
    const { client } = makeClient(rows)
    await expect(client.publishedByIds(rows.map((r) => String(r.assetId)))).rejects.toMatchObject({ code: "E_ARGS" })
  })
})
