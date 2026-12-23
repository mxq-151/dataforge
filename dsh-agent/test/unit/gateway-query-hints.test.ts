/** /ontology/v2/ask-data/query-hints 客户端：直接返回契约对象（不包 Result 信封）。 */
import { describe, expect, it } from "vitest"
import { OntologyClient } from "../../src/core/gateway/client"

function clientWith(response: { status: number; body: unknown }, calls: Array<{ method: string; pathname: string; body: unknown }>): OntologyClient {
  return new OntologyClient({
    apiHost: "http://fake",
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      const raw = init?.body
      calls.push({
        method: String(init?.method ?? "GET"),
        pathname: new URL(String(url)).pathname,
        body: typeof raw === "string" ? JSON.parse(raw) : undefined,
      })
      return new Response(JSON.stringify(response.body), { status: response.status })
    }) as typeof fetch,
  })
}

describe("OntologyClient.queryHints", () => {
  it("POST keywords 与 publish_version 并返回 related_words 规范词汇", async () => {
    const calls: Array<{ method: string; pathname: string; body: unknown }> = []
    const body = {
      version: "v2",
      publish_version: 42,
      related_words: ["交易总额（GMV）", "有效订单量", "product_category_en"],
      warnings: [],
    }
    const client = clientWith({ status: 200, body }, calls)
    const result = await client.queryHints({ keywords: ["GMV", "有效订单", "品类"], publish_version: 42 })
    expect(calls).toEqual([{
      method: "POST",
      pathname: "/api/ontology/v2/ask-data/query-hints",
      body: { keywords: ["GMV", "有效订单", "品类"], publish_version: 42 },
    }])
    expect(result).toEqual(body)
  })

  it("错误体 {error:{code,message}} 归一化为后端错误", async () => {
    const client = clientWith({
      status: 400,
      body: { error: { code: "E_ASKDATA_INVALID_KEYWORDS", message: "keywords 必填且不能为空" } },
    }, [])
    await expect(client.queryHints({ keywords: [] }))
      .rejects.toThrow(/E_ASKDATA_INVALID_KEYWORDS.*keywords 必填且不能为空/)
  })
})
