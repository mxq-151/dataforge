/** /asset-contract/ask-data/query-hints 客户端：直接返回契约对象（不包 Result 信封）。 */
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
      pathname: "/api/asset-contract/ask-data/query-hints",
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

describe("OntologyClient.searchAskData", () => {
  it("POST question + keywords + time + top_k_tables 并返回 top_tables 与 candidate_resources", async () => {
    const calls: Array<{ method: string; pathname: string; body: unknown }> = []
    const body = {
      publish_version: 42,
      top_tables: [{
        score: 3,
        table: {
          asset_id: "table:hive/olist_dwd/dwd_olist_order_fact_d",
          fields: [],
          metrics: [],
          cleaning_rules: [],
          lineage: {},
        },
      }],
      candidate_resources: [{
        asset_id: "metric:demo",
        asset_type: "metric",
        matched_keywords: ["成交总额"],
      }],
      warnings: [],
    }
    const client = clientWith({ status: 200, body }, calls)
    const request = {
      question: "上个月成交总额是多少",
      keywords: [["成交总额"]],
      time: { range_text: "上个月" },
      top_k_tables: 5,
      publish_version: 42,
    }
    const result = await client.searchAskData(request)
    expect(calls).toEqual([{
      method: "POST",
      pathname: "/api/asset-contract/ask-data/search",
      body: request,
    }])
    expect(result.top_tables[0].score).toBe(3)
    expect(result.top_tables[0].table.asset_id).toBe("table:hive/olist_dwd/dwd_olist_order_fact_d")
    expect(result.candidate_resources[0].asset_id).toBe("metric:demo")
  })
})
