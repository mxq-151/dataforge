import { afterEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  collectReferencedAssetIds,
  normalizeAssetIds,
  selectAssetsById,
  selectRelevantTables,
} from "../docs-agent/lib/resource-selection"
import { discoverContextTool } from "../docs-agent/tools/discover-context"
import {
  DOC_CONTRACT_GROUPS,
  contractValidationState,
  docsStageContract,
  type ServerContract,
} from "../../shared/lib/server-contract"
import { clearDocsContractRunCacheForTest, loadDocsStageContract } from "../docs-agent/lib/contract-context"

function table(assetId: string, domain: string, name = assetId): { assetId: string; domain: string; name: string } {
  return { assetId, domain, name }
}

afterEach(() => {
  vi.unstubAllGlobals()
  clearDocsContractRunCacheForTest()
})

describe("discover-context 纯选择/展开", () => {
  it("关系闭包保留全部相关表，弱相关只留摘要，指定域排除其他域", () => {
    const tables = [
      table("table:order", "order", "orders"),
      table("table:payment", "order", "payments"),
      table("table:customer", "order", "customers"),
      table("table:log", "order", "order_logs"),
      table("table:product", "product", "products"),
    ]
    const result = selectRelevantTables({
      tables,
      query: "订单金额",
      hitAssetIds: ["table:order"],
      relations: [
        { assetId: "brelation:order_payment", tableIds: ["table:order", "table:payment"] },
        { assetId: "brelation:order_customer", tableIds: ["table:order", "table:customer"] },
      ],
    })

    // 关系闭包必须迭代到不动点；这里不限制跳数或相关集合大小。
    expect([...result.relevant.map((item) => item.assetId)].sort()).toEqual([
      "table:customer",
      "table:order",
      "table:payment",
    ])
    expect(result.reasons["table:payment"]).toContain("relation")
    expect(result.weak.map((item) => item.assetId)).toEqual(["table:log", "table:product"])

    const scoped = selectRelevantTables({ tables, query: "订单金额", domain: "order", hitAssetIds: ["table:order"] })
    expect(scoped.relevant.map((item) => item.assetId).sort()).toEqual([
      "table:customer",
      "table:log",
      "table:order",
      "table:payment",
    ])
    expect(scoped.weak.map((item) => item.assetId)).toEqual(["table:product"])
    expect(scoped.excludedByDomain).toBe(1)
    expect(scoped.relevant.some((item) => item.domain === "product")).toBe(false)
  })

  it("显式 domain 与 query 取并集，其他域只保留 weak 摘要", () => {
    const tables = [table("table:a", "order"), table("table:b", "order"), table("table:c", "product")]
    const allInDomain = selectRelevantTables({ tables, domain: "order" })
    expect(allInDomain.relevant).toHaveLength(2)
    expect(allInDomain.weak.map((item) => item.assetId)).toEqual(["table:c"])

    const narrowed = selectRelevantTables({
      tables,
      domain: "order",
      query: "只点名 a",
      hitAssetIds: ["table:a"],
    })
    expect(narrowed.relevant.map((item) => item.assetId)).toEqual(["table:a", "table:b"])
    expect(narrowed.weak.map((item) => item.assetId)).toEqual(["table:c"])
  })

  it("相关命中不设 top-k，assetIds 批量展开保持请求顺序并报告缺失", () => {
    const many = Array.from({ length: 240 }, (_, index) => table(`table:t${index}`, "order"))
    const selected = selectRelevantTables({
      tables: many,
      query: "q",
      hitAssetIds: many.map((item) => item.assetId),
    })
    expect(selected.relevant).toHaveLength(240)

    const expanded = selectAssetsById(
      ["metric:b", "metric:a", "missing:1", "metric:b"],
      [{ assetId: "metric:a", full: { formula: "a" } }, { assetId: "metric:b", full: { formula: "b" } }],
    )
    expect(expanded.selected.map((item) => item.assetId)).toEqual(["metric:b", "metric:a"])
    expect(expanded.missing).toEqual(["missing:1"])
    expect(normalizeAssetIds([" metric:a ", "metric:a", "", "metric:b"])).toEqual(["metric:a", "metric:b"])
  })

  it("从已有指标/字段 payload 收集显式表、字段、指标依赖", () => {
    const refs = collectReferencedAssetIds({
      formula: "metric:base / table:order/amount",
      sources: [{ tableAssetId: "table:order", fieldIds: ["field:order/amount"] }],
      nested: { again: "metric:base" },
    })
    expect(refs).toEqual(new Set(["metric:base", "table:order", "table:order/amount", "field:order/amount"]))
  })
})

describe("discover-context 工具", () => {
  it("相关表完整返回 120 个字段；弱相关无 fields；已有指标默认去重并可 includeExisting/assetIds 展开", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "docs-discover-"))
    const docPath = "docs/order/order_开发需求.md"
    fs.mkdirSync(path.dirname(path.join(ws, docPath)), { recursive: true })
    fs.writeFileSync(
      path.join(ws, docPath),
      "## 5. 指标定义\n| 指标编码 |\n| --- |\n| M_EXISTING |\nmetric:existing\n",
    )

    const orderFields = Array.from({ length: 120 }, (_, index) => ({
      assetId: `table:order/col_${String(index).padStart(3, "0")}`,
      entityType: "SourceField",
      payload: {
        column: `col_${String(index).padStart(3, "0")}`,
        type: index % 2 ? "decimal(18,2)" : "string",
        comment: `字段 ${index}`,
      },
    }))
    const assetsByType: Record<string, Array<Record<string, unknown>>> = {
      SourceEntity: [
        { assetId: "table:order", payload: { payload: { table: "fact_order", domainCode: "order", comment: "订单事实" } } },
        { assetId: "table:payment", payload: { payload: { table: "fact_payment", domainCode: "order" } } },
        { assetId: "table:customer", payload: { payload: { table: "dim_customer", domainCode: "order" } } },
        { assetId: "table:product", payload: { payload: { table: "dim_product", domainCode: "product" } } },
      ],
      SourceField: [
        ...orderFields,
        { assetId: "table:payment/order_id", payload: { column: "order_id", type: "bigint" } },
      ],
      Metric: [
        {
          assetId: "metric:existing",
          payload: {
            payload: {
              metricCode: "M_EXISTING",
              name: "已有金额",
              domainCode: "order",
              formula: "SUM(table:order/amount)",
              filter: "status='paid'",
              publishVersion: 999,
            },
          },
        },
        { assetId: "metric:new", payload: { payload: { metricCode: "M_NEW", name: "新指标", domainCode: "order" } } },
      ],
      BusinessRelation: [
        {
          assetId: "brelation:order_payment",
          payload: { payload: { relationCode: "order_payment", domainCodes: ["order"], evidence: [{ tableAssetId: "table:order" }, { tableAssetId: "table:payment" }] } },
        },
      ],
      BusinessDomain: [],
      BusinessTerm: [],
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
        if (url.pathname.endsWith("/retrieval/search")) {
          const body = JSON.parse(String(init?.body ?? "{}"))
          return new Response(
            JSON.stringify({ code: 200, data: { hits: body.offset ? [] : [{ assetId: "table:order", entityType: "SourceEntity", score: 1 }], total: 1 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        const entityType = url.searchParams.get("entityType") ?? ""
        const records = assetsByType[entityType] ?? []
        const offset = Number(url.searchParams.get("offset") ?? 0)
        const limit = Number(url.searchParams.get("limit") ?? 100)
        const page = records.slice(offset, offset + limit)
        return new Response(JSON.stringify({ code: 200, data: { records: page, assets: page, total: records.length } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }),
    )

    const ctx = {
      sessionID: `discover-${Date.now()}`,
      workspace: ws,
      directory: ws,
      publishVersion: 11,
      input: { requestText: "订单金额", artifactPath: docPath },
      guardFacts: {},
    } as never

    try {
      const result = (await discoverContextTool.execute({ domain: "order" }, ctx)) as Record<string, unknown>
      const tables = result.tables as Array<Record<string, unknown>>
      const order = tables.find((item) => item.assetId === "table:order")
      const payment = tables.find((item) => item.assetId === "table:payment")
      expect(order?.fields).toHaveLength(120)
      expect(payment?.fields).toHaveLength(1)
      expect(tables.some((item) => item.assetId === "table:product")).toBe(false)
      expect(tables.some((item) => item.assetId === "table:customer")).toBe(true)
      const weakTables = result.weakTables as Array<Record<string, unknown>>
      expect(weakTables.map((item) => item.assetId)).toEqual(["table:product"])
      expect(weakTables.every((item) => !("fields" in item))).toBe(true)
      expect(result.totals).toMatchObject({ relevantTables: 3, excludedTablesByDomain: 1 })
      expect((result.metrics as Array<Record<string, unknown>>).map((item) => item.assetId)).toEqual(["metric:new"])
      expect(result.existingMetrics).toEqual([expect.objectContaining({ assetId: "metric:existing" })])
      expect(JSON.stringify(result)).not.toContain("publishVersion")

      const expanded = (await discoverContextTool.execute(
        { assetIds: ["metric:existing", "table:order", "table:order/col_000"] },
        ctx,
      )) as Record<string, unknown>
      const assets = expanded.assets as Array<Record<string, unknown>>
      expect(assets.map((item) => item.assetId)).toEqual([
        "metric:existing",
        "table:order",
        "table:order/col_000",
      ])
      expect(assets[0]).toMatchObject({ formula: "SUM(table:order/amount)", filter: "status='paid'" })
      expect((assets[1].fields as unknown[]).length).toBe(120)
      expect(JSON.stringify(expanded)).not.toContain("publishVersion")

      const included = (await discoverContextTool.execute({ includeExisting: true }, ctx)) as Record<string, unknown>
      expect((included.metrics as Array<Record<string, unknown>>).some((item) => item.assetId === "metric:existing")).toBe(true)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

function fullContract(): ServerContract {
  return {
    vocabulary: Object.fromEntries(DOC_CONTRACT_GROUPS["req-writer"].map((key) => [key, [`${key}-a`, `${key}-b`]])),
    entityClasses: ["SourceEntity"],
    relations: ["hasField"],
    warnings: [],
  }
}

describe("阶段服务端契约状态", () => {
  it("writer/reviewer 与 designer 使用不同词表子集，且不包含发布版号", () => {
    const writer = docsStageContract("req-writer", fullContract())
    const designer = docsStageContract("data-designer", fullContract())
    const reqReviewer = docsStageContract("req-reviewer", fullContract())
    const designReviewer = docsStageContract("design-reviewer", fullContract())
    expect(writer.contractValidation.status).toBe("available")
    expect(writer.vocabulary.metricUnits).toBeDefined()
    expect(reqReviewer.vocabulary.qualityRuleTypes).toBeDefined()
    expect(designer.vocabulary.metricUnits).toBeUndefined()
    expect(designReviewer.vocabulary.metricUnits).toBeUndefined()
    expect(designer.vocabulary.cleaningActions).toBeDefined()
    expect(writer.prompt).not.toMatch(/publishVersion|\b11\b/)
    expect(designer.contractValidation.requiredGroups).toEqual([...DOC_CONTRACT_GROUPS["data-designer"]])
  })

  it("缺关键组为 partial，空词表/读取失败为 unavailable，并给出明确 warning", () => {
    const partial = fullContract()
    delete partial.vocabulary.qualityRuleTypes
    const partialState = contractValidationState(partial, DOC_CONTRACT_GROUPS["req-writer"], { stage: "req-reviewer" })
    expect(partialState.status).toBe("partial")
    expect(partialState.missingGroups).toEqual(["qualityRuleTypes"])
    expect(partialState.warnings.join("\n")).toContain("contractValidation=partial")

    const empty = contractValidationState(
      { vocabulary: {}, entityClasses: ["SourceEntity"], relations: [], warnings: [] },
      DOC_CONTRACT_GROUPS["req-writer"],
    )
    expect(empty.status).toBe("unavailable")
    expect(empty.warnings.join("\n")).toContain("不得声称契约校验通过")

    const failed = docsStageContract("req-writer", fullContract(), { readFailed: true })
    expect(failed.contractValidation.status).toBe("unavailable")
    expect(failed.warnings.join("\n")).toContain("contractValidation=unavailable")
  })

  it("同一 run 的多个阶段共享一次读取；失败也只重试一次", async () => {
    const loader = vi.fn(async () => fullContract())
    const first = await loadDocsStageContract({ cacheKey: "run:1", stage: "req-writer", loadContract: loader })
    const second = await loadDocsStageContract({ cacheKey: "run:1", stage: "data-designer", loadContract: loader })
    expect(first.stage).toBe("req-writer")
    expect(second.stage).toBe("data-designer")
    expect(loader).toHaveBeenCalledTimes(1)

    clearDocsContractRunCacheForTest()
    const failing = vi.fn(async () => {
      throw new Error("network down")
    })
    const failedA = await loadDocsStageContract({ cacheKey: "run:2", stage: "req-writer", loadContract: failing })
    const failedB = await loadDocsStageContract({ cacheKey: "run:2", stage: "req-reviewer", loadContract: failing })
    expect(failedA.contractValidation.status).toBe("unavailable")
    expect(failedB.contractValidation.status).toBe("unavailable")
    expect(failing).toHaveBeenCalledTimes(1)
  })
})
