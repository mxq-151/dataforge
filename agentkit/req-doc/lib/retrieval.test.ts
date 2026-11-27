/**
 * 检索词构建与摘要归一（2026-11-27）。
 *
 * 后端对 query 只按空格切分，中文整句会被当成一个长词；这里锁住「标点切段 +
 * 英文 token + 中文短语」的归一规则，避免回归成把 200 字需求整段送去检索。
 */
import { describe, expect, it } from "vitest"
import { buildRetrievalTerms, toRetrievalSummary, assetIdsOf, fieldParentTables, pinnedRetrievalSummary } from "./retrieval"

describe("buildRetrievalTerms", () => {
  it("显式 keywords 优先，去重并限制 8 个", () => {
    const terms = buildRetrievalTerms("按客户统计成交额", ["客户", "客户", "GMV", "order_detail", "so", "dp", "etl", "dws", "ads", "dim"])
    expect(terms).toEqual(["客户", "GMV", "order_detail", "so", "dp", "etl", "dws", "ads"])
  })

  it("无显式词时按标点切段，保留中文短语与英文表名词根", () => {
    const terms = buildRetrievalTerms("做一个客户行为分析看板，统计 customer_behavior 的复购率；按门店维度拆分。")
    expect(terms).toContain("客户行为分析看板")
    expect(terms).toContain("customer_behavior")
    expect(terms).toContain("复购率")
    expect(terms).toContain("门店维度拆分")
    expect(terms).not.toContain("统计")
    expect(terms.length).toBeLessThanOrEqual(8)
  })

  it("剔除纯功能词，保留可能出现在指标名里的领域词", () => {
    const terms = buildRetrievalTerms("帮我写一份需求文档，需要支持数据分析")
    expect(terms).not.toContain("帮我")
    expect(terms).not.toContain("需求文档")
    expect(terms.some((term) => term.includes("数据分析"))).toBe(true)
  })

  it("无标点短句剥动作词/介词/结构后缀，得到可检索的业务短语（req-20261127-150959-2rb8 教训）", () => {
    // 此前该句只剥「帮我」，整句「找用于客户行为分析的表」送检，
    // L2 bigram 弱匹配 24 张表全部同分命中（AMBIGUOUS）。
    expect(buildRetrievalTerms("帮我找用于客户行为分析的表")).toEqual(["客户行为分析"])
    expect(buildRetrievalTerms("找一下客户行为分析的指标")).toEqual(["客户行为分析"])
  })

  it("空需求与全功能词返回空数组（由工具层报 E_RETRIEVAL_NO_TERMS）", () => {
    expect(buildRetrievalTerms(undefined, undefined)).toEqual([])
    expect(buildRetrievalTerms("   ", [])).toEqual([])
  })
})

describe("toRetrievalSummary", () => {
  it("按 kind 计数、保留证据并裁剪条数", () => {
    const items = Array.from({ length: 35 }, (_, index) => ({
      kind: index % 2 === 0 ? "table" : "metric",
      assetId: `table:c1/db/t${index}`,
      displayName: `表${index}`,
      score: 0.9,
      matchedBy: "name",
      state: "published",
      gaps: [],
      evidence: { field: "name", snippet: `命中片段${index}`, path: [] },
    }))
    const summary = toRetrievalSummary(
      {
        status: "RESOLVED",
        items,
        relaxed: ["env"],
        tried: [{ layer: "L2", hits: 35, reason: "文本召回命中" }],
        gaps: [],
        next: ["用更具体的业务词"],
        truncated: true,
        scanCapped: false,
        stale: false,
        modelVersion: 3,
        indexVersion: 3,
      },
      ["客户"],
      "deep",
    )
    expect(summary.status).toBe("RESOLVED")
    expect(summary.counts).toEqual({ table: 18, metric: 17 })
    expect(summary.items).toHaveLength(30)
    expect(summary.items[0].snippet).toBe("命中片段0")
    expect(summary.relaxed).toEqual(["env"])
    expect(summary.truncated).toBe(true)
    expect(summary.terms).toEqual(["客户"])
  })

  it("displayName 缺失时按 assetId 末段降级，不返回空名", () => {
    const summary = toRetrievalSummary(
      {
        status: "PARTIAL",
        items: [{ kind: "table", assetId: "table:c1/db/orders", score: 0.8, gaps: ["displayNameUnresolved"] }],
        truncated: false,
        scanCapped: false,
        stale: false,
      },
      [],
      "fast",
    )
    expect(summary.items[0].name).toBe("orders")
    expect(summary.items[0].gaps).toEqual(["displayNameUnresolved"])
  })
})

describe("assetIdsOf / fieldParentTables / pinnedRetrievalSummary", () => {
  it("按 kind 提取 assetId 并去重保序", () => {
    const ids = assetIdsOf(
      {
        status: "RESOLVED",
        items: [
          { kind: "table", assetId: "table:a", score: 1 },
          { kind: "metric", assetId: "metric:x", score: 1 },
          { kind: "table", assetId: "table:a", score: 1 },
          { kind: "cleaning", assetId: "cleaning:z", score: 1 },
        ],
        truncated: false,
        scanCapped: false,
        stale: false,
      },
      ["table", "metric"],
    )
    expect(ids).toEqual(["table:a", "metric:x"])
  })

  it("字段命中归并到父表：行为事实表靠外键字段注释召回（req-20261127-153955-ugx3 教训）", () => {
    const parents = fieldParentTables({
      status: "RESOLVED",
      items: [
        // 字段 assetId 沿用父表 `table:` 前缀（SourceField entityId = 父表 id + /{column}），
        // 不是 `field:` 前缀——req-20261127-160417-6duj 实测按 field: 处理会拼出 table:table: 双前缀。
        { kind: "table", assetId: "table:c1/cat/db/customer", score: 0.7 },
        { kind: "field", assetId: "table:c1/cat/db/store_sales/ss_customer_sk", score: 0.542 },
        { kind: "field", assetId: "table:c1/cat/db/store_sales/ss_sold_date_sk", score: 0.4 },
        { kind: "field", assetId: "table:c1/cat/db/web_sales/ws_bill_customer_sk", score: 0.542 },
        { kind: "field", assetId: "table:c1/cat/db/bad", score: 0.9 }, // 段数不足：不归并
        { kind: "field", assetId: "", score: 0.9 }, // 空 id：跳过
      ],
      truncated: false,
      scanCapped: false,
      stale: false,
    })
    expect(parents).toEqual(["table:c1/cat/db/store_sales", "table:c1/cat/db/web_sales"])
  })

  it("钉定摘要只带计数，不伪造检索证据", () => {
    const summary = pinnedRetrievalSummary(["客户"], { table: 2, metric: 1 })
    expect(summary.status).toBe("PINNED")
    expect(summary.items).toEqual([])
    expect(summary.counts).toEqual({ table: 2, metric: 1 })
  })
})
