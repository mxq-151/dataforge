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
  it("POST query 与 publish_version 并返回术语/意图/建议槽位", async () => {
    const calls: Array<{ method: string; pathname: string; body: unknown }> = []
    const body = {
      version: "v2",
      publish_version: 42,
      query: "2018上半年有效订单商品数怎么算",
      intent_candidates: [{ intent: "metric_query", score: 0.85, reasons: ["命中指标术语"] }],
      term_matches: [{
        category: "metric",
        matched_text: "商品数",
        canonical: "商品件数",
        score: 0.87,
        match_type: "measure_phrase_inferred",
        slot: "measure.canonical_name",
        asset_id: "metric:olist_m10_item_qty",
        unit: "件",
        grain: "订单商品行",
      }],
      suggested_slots: {
        intent: "metric_query",
        measure: { raw: "商品数", object: "商品", grain: "订单商品行", unit: "件", canonical_name: "商品件数" },
        filters: ["有效订单"],
        time: { range_text: "2018上半年", start: "2018-01-01", end: "2018-06-30" },
        dimensions: [],
      },
      unresolved_terms: [],
      warnings: [],
    }
    const client = clientWith({ status: 200, body }, calls)
    const result = await client.queryHints({ query: "2018上半年有效订单商品数怎么算", publish_version: 42 })
    expect(calls).toEqual([{
      method: "POST",
      pathname: "/api/ontology/v2/ask-data/query-hints",
      body: { query: "2018上半年有效订单商品数怎么算", publish_version: 42 },
    }])
    expect(result).toEqual(body)
  })

  it("错误体 {error:{code,message}} 归一化为后端错误", async () => {
    const client = clientWith({
      status: 400,
      body: { error: { code: "E_ASKDATA_INVALID_QUERY", message: "query 必填且不能为空" } },
    }, [])
    await expect(client.queryHints({ query: "" }))
      .rejects.toThrow(/E_ASKDATA_INVALID_QUERY.*query 必填且不能为空/)
  })
})
