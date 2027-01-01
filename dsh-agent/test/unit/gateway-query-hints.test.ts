/** /semspec/ask-data/query-hints 客户端：直接返回契约对象（不包 Result 信封）。 */
import { describe, expect, it } from "vitest"
import { SemspecClient } from "../../src/core/gateway/client"

function clientWith(response: { status: number; body: unknown }, calls: Array<{ method: string; pathname: string; body: unknown }>): SemspecClient {
  return new SemspecClient({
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

describe("SemspecClient.queryHints", () => {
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
      pathname: "/api/semspec/ask-data/query-hints",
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

describe("SemspecClient.searchAskData", () => {
  it("POST question + keywords + time + top_k_tables 并返回 v3 Top 表摘要、候选资源与 top_table_artifact", async () => {
    const calls: Array<{ method: string; pathname: string; body: unknown }> = []
    const body = {
      contract_version: "v3",
      publish_version: 42,
      top_tables: [{
        asset_id: "table:hive/olist_dwd/dwd_olist_order_fact_d",
        table: "olist_dwd.dwd_olist_order_fact_d",
        layer: "dwd",
        comment: "订单事实",
        score: 3,
        matched_keywords: ["成交总额"],
        related_tables: [{
          asset_id: "table:hive/olist_dim/dim_olist_customer",
          table: "olist_dim.dim_olist_customer",
          layer: "dim",
          table_kind: "dim",
          comment: "客户维表",
          relation_types: ["foreign_key"],
          join_keys: [{ local_fields: ["customer_id"], related_fields: ["customer_id"] }],
        }],
      }],
      candidate_resources: [{
        asset_id: "metric:demo",
        asset_type: "metric",
        name: "成交总额",
        matched_keywords: ["成交总额"],
      }],
      top_table_artifact: {
        asset_id: "table:hive/olist_dwd/dwd_olist_order_fact_d",
        table: "olist_dwd.dwd_olist_order_fact_d",
        layer: "dwd",
        comment: "订单事实",
        engine: "hive",
        table_kind: "fact",
        fields: [],
        etl_sql: "",
        quality_sql: [],
        constraints: { primary_key: [], unique_keys: [], partition_field: "dt" },
        metrics: [],
      },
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
      pathname: "/api/semspec/ask-data/search",
      body: request,
    }])
    expect(result.contract_version).toBe("v3")
    expect(result.top_tables[0].score).toBe(3)
    expect(result.top_tables[0].asset_id).toBe("table:hive/olist_dwd/dwd_olist_order_fact_d")
    expect(result.top_tables[0].related_tables).toEqual([{
      asset_id: "table:hive/olist_dim/dim_olist_customer",
      table: "olist_dim.dim_olist_customer",
      layer: "dim",
      table_kind: "dim",
      comment: "客户维表",
      relation_types: ["foreign_key"],
      join_keys: [{ local_fields: ["customer_id"], related_fields: ["customer_id"] }],
    }])
    expect(result.top_table_artifact?.asset_id).toBe("table:hive/olist_dwd/dwd_olist_order_fact_d")
    expect(result.candidate_resources[0].name).toBe("成交总额")
  })

  it("错误体 {error:{code,message}} 归一化为后端错误并保留 details.code", async () => {
    const client = clientWith({
      status: 400,
      body: { error: { code: "E_ASKDATA_TOPK_INVALID", message: "top_k_tables 取值范围 1–10" } },
    }, [])
    let failure: { code?: string; details?: { httpStatus?: number; code?: string } } | undefined
    try {
      await client.searchAskData({ keywords: [["评分"]], top_k_tables: 11 })
    } catch (error) {
      failure = error as { code?: string; details?: { httpStatus?: number; code?: string } }
    }
    expect(failure?.code).toBe("SEMSPEC_BACKEND_ERROR")
    expect(failure?.details).toMatchObject({ httpStatus: 400, code: "E_ASKDATA_TOPK_INVALID" })
  })
})

describe("SemspecClient.fetchTableContext", () => {
  it("POST table_asset_ids + tables + publish_version 并返回 v3 TableArtifact 响应", async () => {
    const calls: Array<{ method: string; pathname: string; body: unknown }> = []
    const body = {
      contract_version: "v3",
      publish_version: 42,
      tables: [{
        asset_id: "table:hive/olist_ods/olist_order_items",
        table: "olist_ods.olist_order_items",
        layer: "ods",
        comment: "订单商品明细",
        engine: "hive",
        table_kind: "fact",
        fields: [{ name: "price", type: "decimal", comment: "商品单价" }],
        etl_sql: "",
        quality_sql: [],
        constraints: { primary_key: [], unique_keys: [], partition_field: null },
        metrics: [],
      }],
      missing_table_ids: ["no_such.tbl"],
      warnings: [{ code: "W_ASKDATA_TABLE_CONTEXT_MISSING", message: "部分表不存在、未发布或无权访问：no_such.tbl" }],
    }
    const client = clientWith({ status: 200, body }, calls)
    const request = {
      table_asset_ids: ["table:hive/olist_ods/olist_order_items"],
      tables: ["no_such.tbl"],
      publish_version: 42,
    }
    const result = await client.fetchTableContext(request)
    expect(calls).toEqual([{
      method: "POST",
      pathname: "/api/semspec/ask-data/table-context",
      body: request,
    }])
    expect(result.contract_version).toBe("v3")
    expect(result.tables[0].fields[0].name).toBe("price")
    expect(result.missing_table_ids).toEqual(["no_such.tbl"])
    expect(result.warnings[0].code).toBe("W_ASKDATA_TABLE_CONTEXT_MISSING")
  })

  it("错误体 {error:{code,message}} 归一化为 SEMSPEC_BACKEND_ERROR 并保留 details.code", async () => {
    const client = clientWith({
      status: 403,
      body: { error: { code: "E_ASKDATA_SCOPE_DENIED", message: "数据权限 scope 不可用" } },
    }, [])
    let failure: { code?: string; details?: { httpStatus?: number; code?: string } } | undefined
    try {
      await client.fetchTableContext({ tables: ["a.b"] })
    } catch (error) {
      failure = error as { code?: string; details?: { httpStatus?: number; code?: string } }
    }
    expect(failure?.code).toBe("SEMSPEC_BACKEND_ERROR")
    expect(failure?.details).toMatchObject({ httpStatus: 403, code: "E_ASKDATA_SCOPE_DENIED" })
  })
})
