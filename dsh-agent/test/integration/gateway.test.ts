/** 网关客户端集成测试：mock /api/semspec/* 响应，验证发布态读面与信封错误处理。 */
import { describe, expect, it } from "vitest"
import { SemspecClient } from "../../src/core/gateway/client"

describe("发布态读面", () => {
  it("发布列表 assetId + 嵌套 payload 归一化为 entityId + 扁平字段", async () => {
    const client = new SemspecClient({
      apiHost: "http://127.0.0.1:9",
      fetchImpl: (async () => new Response(JSON.stringify({
        code: 0,
        data: {
          total: 1,
          assets: [{
            assetId: "table:hive/olist_ods/olist_orders",
            entityType: "SourceEntity",
            payload: { payload: { table: "olist_orders", engine: "hive" }, relations: { hasField: ["f1"] } },
          }],
        },
      }), { status: 200 })) as typeof fetch,
    })
    const page = await client.publishedAssets({ entityType: "SourceEntity", includePayload: true })
    expect(page.list[0]).toMatchObject({
      entityId: "table:hive/olist_ods/olist_orders",
      payload: { table: "olist_orders", engine: "hive" },
      relations: { hasField: ["f1"] },
    })
  })

  it("旧后端 /assets/published 返回 405 时回退 /releases/assets", async () => {
    const seen: string[] = []
    const client = new SemspecClient({
      apiHost: "http://127.0.0.1:9",
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname
        seen.push(path)
        if (path.endsWith("/assets/published")) {
          return new Response(JSON.stringify({ code: 405, message: "请求方法不支持" }), { status: 405 })
        }
        return new Response(JSON.stringify({
          code: 200,
          data: { total: 1, publishVersion: 2, assets: [{ assetId: "table:hive/olist_ods/olist_orders", entityType: "SourceEntity", payload: { table: "olist_orders" } }] },
        }), { status: 200 })
      }) as typeof fetch,
    })
    const page = await client.publishedAssets({ entityType: "SourceEntity", includePayload: true })
    expect(page.list[0]).toMatchObject({ entityId: "table:hive/olist_ods/olist_orders", payload: { table: "olist_orders" } })
    expect(page.publishVersion).toBe(2)
    expect(seen.some(p => p.endsWith("/releases/assets"))).toBe(true)
  })

  it("401 → SEMSPEC_403_ROLE", async () => {
    const client = new SemspecClient({ apiHost: "http://127.0.0.1:9", fetchImpl: (async () => new Response(JSON.stringify({ code: 401, message: "未登录" }), { status: 401 })) as typeof fetch })
    await expect(client.publishCurrent()).rejects.toMatchObject({ code: "SEMSPEC_403_ROLE" })
  })

  it("envelope 业务失败 → SEMSPEC_BACKEND_ERROR", async () => {
    const client = new SemspecClient({
      apiHost: "http://127.0.0.1:9",
      fetchImpl: (async () => new Response(JSON.stringify({ code: 500, message: "内部错误", data: null }), { status: 200 })) as typeof fetch,
    })
    await expect(client.publishCurrent()).rejects.toMatchObject({ code: "SEMSPEC_BACKEND_ERROR" })
  })
})
