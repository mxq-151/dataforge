/** /asset-contract/ask-data/canonical-fields 客户端：直接返回契约对象（不包 Result 信封）。 */
import { describe, expect, it } from "vitest"
import { OntologyClient } from "../../src/core/gateway/client"

function clientWith(response: { status: number; body: unknown }, calls: Array<{ method: string; pathname: string }>): OntologyClient {
  return new OntologyClient({
    apiHost: "http://fake",
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url))
      calls.push({ method: String(init?.method ?? "GET"), pathname: u.pathname })
      return new Response(JSON.stringify(response.body), { status: response.status })
    }) as typeof fetch,
  })
}

describe("OntologyClient.canonicalFields", () => {
  it("解析 {version, dimensions} 原始响应并规整字段清单", async () => {
    const calls: Array<{ method: string; pathname: string }> = []
    const client = clientWith({
      status: 200,
      body: {
        version: "v2",
        dimensions: {
          商品品类: ["product_category_en", " product_category ", ""],
          客户州: ["customer_state", "seller_state"],
        },
      },
    }, calls)
    const config = await client.canonicalFields()
    expect(calls).toEqual([{ method: "GET", pathname: "/api/asset-contract/ask-data/canonical-fields" }])
    expect(config).toEqual({
      version: "v2",
      dimensions: {
        商品品类: ["product_category_en", "product_category"],
        客户州: ["customer_state", "seller_state"],
      },
    })
  })

  it("错误体 {error:{code,message}} 归一化为后端错误", async () => {
    const client = clientWith({
      status: 500,
      body: { error: { code: "E_ASKDATA_FORBIDDEN", message: "无权限" } },
    }, [])
    await expect(client.canonicalFields()).rejects.toThrow(/E_ASKDATA_FORBIDDEN.*无权限/)
  })

  it("缺少 dimensions 对象时明确报错，不伪造空配置", async () => {
    const client = clientWith({ status: 200, body: { version: "v2" } }, [])
    await expect(client.canonicalFields()).rejects.toThrow(/缺少 dimensions/)
  })
})
