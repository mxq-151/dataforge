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
  it("按 entityType 归一 kind、计数并裁剪条数", () => {
    const hits = Array.from({ length: 35 }, (_, index) => ({
      assetId: `table:c1/db/t${index}`,
      assetVersion: 2,
      entityType: index % 2 === 0 ? "SourceEntity" : "Metric",
      name: `表${index}`,
      score: 0.9,
    }))
    const summary = toRetrievalSummary(
      {
        publishVersion: 3,
        query: "客户",
        hits,
        relaxed: true,
        tokenizerVersion: 1,
        rankingVersion: 1,
      },
      ["客户"],
      "deep",
    )
    expect(summary.status).toBe("RESOLVED")
    expect(summary.counts).toEqual({ table: 18, metric: 17 })
    expect(summary.items).toHaveLength(30)
    expect(summary.items[0].name).toBe("表0")
    expect(summary.items[0].assetVersion).toBe(2)
    expect(summary.relaxed).toBe(true)
    expect(summary.truncated).toBe(true)
    // 发布版号属于 run 内部状态，检索摘要不携带。
    expect(summary).not.toHaveProperty("publishVersion")
    expect(summary.terms).toEqual(["客户"])
  })

  it("name 缺失时按 assetId 末段降级，不返回空名", () => {
    const summary = toRetrievalSummary(
      {
        publishVersion: 1,
        query: "订单",
        hits: [{ assetId: "table:c1/db/orders", assetVersion: 1, entityType: "SourceEntity", name: null, score: 0.8 }],
        relaxed: false,
        tokenizerVersion: 1,
        rankingVersion: 1,
      },
      [],
      "fast",
    )
    expect(summary.items[0].name).toBe("orders")
  })

  it("无命中即 NOT_FOUND，并给出可操作的 next", () => {
    const summary = toRetrievalSummary(
      { publishVersion: 1, query: "不存在", hits: [], relaxed: false, tokenizerVersion: 1, rankingVersion: 1 },
      ["不存在"],
      "fast",
    )
    expect(summary.status).toBe("NOT_FOUND")
    expect(summary.gaps.length).toBeGreaterThan(0)
    expect(summary.next.length).toBeGreaterThan(0)
  })
})

describe("assetIdsOf / fieldParentTables / pinnedRetrievalSummary", () => {
  it("按 kind 提取 assetId 并去重保序", () => {
    const ids = assetIdsOf(
      {
        publishVersion: 1,
        query: "",
        hits: [
          { assetId: "table:a", assetVersion: 1, entityType: "SourceEntity", score: 1 },
          { assetId: "metric:x", assetVersion: 1, entityType: "Metric", score: 1 },
          { assetId: "table:a", assetVersion: 1, entityType: "SourceEntity", score: 1 },
          { assetId: "cleaning:z", assetVersion: 1, entityType: "CleaningRule", score: 1 },
        ],
        relaxed: false,
        tokenizerVersion: 1,
        rankingVersion: 1,
      },
      ["table", "metric"],
    )
    expect(ids).toEqual(["table:a", "metric:x"])
  })

  it("字段命中归并到父表：行为事实表靠外键字段注释召回", () => {
    const parents = fieldParentTables({
      publishVersion: 1,
      query: "",
      hits: [
        // 字段 assetId 沿用父表 `table:` 前缀（SourceField entityId = 父表 id + /{column}），
        // 不是 `field:` 前缀——按 field: 处理会拼出 table:table: 双前缀。
        { assetId: "table:c1/cat/db/customer", assetVersion: 1, entityType: "SourceEntity", score: 0.7 },
        { assetId: "table:c1/cat/db/store_sales/ss_customer_sk", assetVersion: 1, entityType: "SourceField", score: 0.542 },
        { assetId: "table:c1/cat/db/store_sales/ss_sold_date_sk", assetVersion: 1, entityType: "SourceField", score: 0.4 },
        { assetId: "table:c1/cat/db/web_sales/ws_bill_customer_sk", assetVersion: 1, entityType: "SourceField", score: 0.542 },
        { assetId: "table:c1/cat/db/bad", assetVersion: 1, entityType: "SourceField", score: 0.9 }, // 段数不足：不归并
        { assetId: "", assetVersion: 1, entityType: "SourceField", score: 0.9 }, // 空 id：跳过
      ],
      relaxed: false,
      tokenizerVersion: 1,
      rankingVersion: 1,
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
