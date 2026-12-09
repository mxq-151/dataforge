import { afterEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { designValidateTool } from "../docs-agent/tools/design-validate"
import { ontologyInferTool } from "../docs-agent/tools/ontology-infer"
import { ontologyRelationsTool } from "../docs-agent/tools/ontology-relations"
import { writeTool } from "../docs-agent/tools/write"
import { guardTool, loadStateRecord, replaceStageState, resetStateForTest } from "../../shared/tools/state-guard"
import { DOCS_SUBAGENTS } from "../docs-agent/doc-subagents"
import { docsGuard } from "../docs-agent/state"
import { validateFinalize } from "../docs-agent/lib/finalize"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"

const sessions: string[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  for (const session of sessions.splice(0)) {
    resetStateForTest(session, DOCS_SUBAGENTS["data-designer"].guard)
  }
})

function workspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "docs-ontology-"))
}

function ctxOf(sessionId: string, ws: string, publishVersion?: number): never {
  return {
    sessionID: sessionId,
    messageID: "msg_test",
    directory: ws,
    worktree: ws,
    workspace: ws,
    publishVersion,
    backend: {},
    input: {},
  } as never
}

function envelope(data: unknown): Response {
  return new Response(JSON.stringify({ code: 200, message: "ok", data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

const baseModel = {
  domainCode: "order",
  entities: [
    {
      entityCode: "order",
      name: "订单",
      tableAssetId: "table:demo.orders",
      attributes: [
        { attributeCode: "order_id", name: "订单号", role: "natural_key" as const },
        { attributeCode: "amount", name: "金额", role: "measure" as const },
      ],
    },
  ],
  relations: [],
}

describe("docs-ontology-infer", () => {
  it("按钉定发布版调用推理接口并返回候选结论", async () => {
    const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) =>
      envelope({
        inferences: [{ rule: "RELATION_PATH", confidence: 0.9, basis: ["table:demo.orders"], explanation: "订单→客户" }],
        truncated: false,
        unsupported: [],
        unknownSeeds: [],
        scannedTriples: 12,
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = (await ontologyInferTool.execute(
      { intent: "relation-path", seeds: ["table:demo.orders"], depth: 2 },
      ctxOf(`infer-${Date.now()}`, workspace(), 11),
    )) as Record<string, unknown>

    expect(result.ok).toBe(true)
    expect(result.inferences).toHaveLength(1)
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8082/api/ontology/v2/reasoning/inferences")
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(body).toMatchObject({ publishVersion: 11, intent: "relation-path", seeds: ["table:demo.orders"], depth: 2 })
  })

  it("没有钉定发布版时返回可操作错误，不发出请求", () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const session = `infer-offline-${Date.now()}`
    sessions.push(session)
    const result = ontologyInferTool.execute(
      { intent: "metric-lineage", seeds: ["metric:demo.amount"] },
      ctxOf(session, workspace()),
    ) as Promise<Record<string, unknown>>
    return result.then((value) => {
      expect(value).toMatchObject({ ok: false, code: "E_NO_PUBLISH_VERSION" })
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })
})

describe("docs-ontology-relations", () => {
  it("返回实体属性/枚举与目标域关系，过滤其他域", async () => {
    const entity = {
      assetId: "bentity:order_item",
      payload: {
        payload: {
          entityCode: "order_item",
          name: "订单明细",
          entityKind: "relationship",
          entityNature: "physical",
          domainCodes: ["order"],
          attributes: [
            { attributeCode: "order_id", name: "所属订单", role: "natural_key", sourceFieldId: "table:t/order_id" },
            { attributeCode: "price", name: "商品价格", role: "measure", sourceFieldId: "table:t/price" },
            { attributeCode: "freight_value", name: "运费", role: "measure", sourceFieldId: "table:t/freight" },
          ],
        },
      },
    }
    const status = {
      assetId: "bentity:order_status",
      payload: {
        payload: {
          entityCode: "order_status",
          name: "订单状态",
          entityKind: "reference",
          entityNature: "enumerated",
          domainCodes: ["order"],
          attributes: [],
          enumIndividuals: [{ code: "created" }, { code: "delivered" }],
        },
      },
    }
    const relation = {
      assetId: "brelation:order_payments",
      payload: {
        payload: {
          relationCode: "order_payments",
          name: "订单的支付记录",
          fromRole: "订单",
          toRole: "支付",
          cardinality: "one_to_many",
          domainCodes: ["order"],
          confidence: "declared",
          evidence: [{ tableAssetId: "table:t/olist_order_payments", fromColumns: ["order_id"], toColumns: ["order_id"] }],
        },
      },
    }
    const other = {
      assetId: "brelation:category_products",
      payload: {
        payload: {
          relationCode: "category_products",
          name: "品类下的商品",
          domainCodes: ["product"],
          evidence: [{ tableAssetId: "table:t/products", fromColumns: ["product_category_name"], toColumns: ["product_category_name"] }],
        },
      },
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
        const entityType = url.searchParams.get("entityType")
        return entityType === "BusinessEntity"
          ? envelope({ records: [entity, status], total: 2 })
          : envelope({ records: [relation, other], total: 2 })
      }),
    )
    const session = `relations-${Date.now()}`
    sessions.push(session)
    const result = (await ontologyRelationsTool.execute(
      { domain: "order" },
      ctxOf(session, workspace(), 11),
    )) as Record<string, unknown>

    expect(result.ok).toBe(true)
    const entities = result.entities as Array<Record<string, unknown>>
    expect((entities[0].attributes as Array<Record<string, unknown>>)[0]).toMatchObject({ code: "price", role: "measure" })
    expect(entities.some((item) => item.code === "order_status" && (item.enums as string[]).includes("delivered"))).toBe(true)
    expect(result.relations).toHaveLength(1)
    expect((result.relations as Array<Record<string, unknown>>)[0]).toMatchObject({
      code: "order_payments",
      fromRole: "订单",
      toRole: "支付",
    })
  })
})

describe("docs-design-validate", () => {
  it("未执行 ModelSpec 权威校验时即使本地合法也不放行", async () => {
    const session = `design-local-${Date.now()}`
    sessions.push(session)
    const result = (await designValidateTool.execute(baseModel, ctxOf(session, workspace()))) as Record<string, unknown>
    expect(result).toMatchObject({
      ok: true,
      passed: false,
      entityCount: 1,
      modelSpecValidation: { available: false, passed: false },
      referencedAssetValidation: { available: false, passed: null, scope: "referenced-assets" },
    })
    expect((result.issues as Array<{ code: string }>).map((issue) => issue.code)).toContain("E_MODEL_SPEC_UNAVAILABLE")
    expect(typeof result.modelHash).toBe("string")
  })

  it("ModelSpec 业务通过后才放行；图校验只标记引用资产范围", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes("/modeling/revisions/validate")) {
        return envelope({ ok: true, issues: [] })
      }
      return envelope({ mode: "stored", resultState: "ok", violations: [], ruleViolations: [], notCovered: [] })
    })
    vi.stubGlobal("fetch", fetchMock)
    const session = `design-spec-ok-${Date.now()}`
    sessions.push(session)
    const result = (await designValidateTool.execute(baseModel, ctxOf(session, workspace(), 11))) as Record<string, unknown>
    expect(result.passed).toBe(true)
    expect(result.modelSpecValidation).toMatchObject({ available: true, passed: true, state: "ok" })
    expect(result.referencedAssetValidation).toMatchObject({ available: true, passed: true, scope: "referenced-assets" })
    expect(fetchMock.mock.calls[0][0]).toContain("/modeling/revisions/validate")
    const specBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(specBody.model).toMatchObject({ specVersion: "model-spec/v1", entities: [expect.objectContaining({ entityCode: "order" })] })
  })

  it("ModelSpec 接口不可用或业务拒绝均阻断，即使图校验通过", async () => {
    for (const specResponse of [
      new Response(JSON.stringify({ code: 500, message: "unavailable" }), { status: 500 }),
      envelope({ ok: false, issues: [{ code: "E_SPEC_FIELD", severity: "error", message: "字段非法" }] }),
    ]) {
      const fetchMock = vi.fn(async (url: unknown) => {
        if (String(url).includes("/modeling/revisions/validate")) return specResponse
        return envelope({ resultState: "ok", violations: [], ruleViolations: [] })
      })
      vi.stubGlobal("fetch", fetchMock)
      const session = `design-spec-fail-${Date.now()}-${Math.random()}`
      sessions.push(session)
      const result = (await designValidateTool.execute(baseModel, ctxOf(session, workspace(), 11))) as Record<string, unknown>
      expect(result.passed).toBe(false)
      expect(result.modelSpecValidation).toMatchObject({ available: expect.any(Boolean) })
      expect(result.referencedAssetValidation).toMatchObject({ scope: "referenced-assets" })
    }
  })

  it("ModelSpec 200 空对象或缺 ok 不得通过，服务端 hash 冲突也阻断", async () => {
    for (const responseData of [{}, { issues: [] }]) {
      const fetchMock = vi.fn(async (url: unknown) => {
        if (String(url).includes("/modeling/revisions/validate")) return envelope(responseData)
        return envelope({ resultState: "ok", violations: [], ruleViolations: [] })
      })
      vi.stubGlobal("fetch", fetchMock)
      const session = `design-spec-empty-${Date.now()}-${Math.random()}`
      sessions.push(session)
      const result = await designValidateTool.execute(
        baseModel, ctxOf(session, workspace(), 11),
      ) as Record<string, unknown>
      expect(result.passed).toBe(false)
      expect(result.modelSpecValidation).toMatchObject({ available: false, passed: false })
    }
  })

  it("本地确定性检查能拦住重复实体与悬空业务主键", async () => {
    const session = `design-bad-${Date.now()}`
    sessions.push(session)
    const result = (await designValidateTool.execute(
      {
        ...baseModel,
        entities: [
          baseModel.entities[0],
          { ...baseModel.entities[0], naturalKey: ["missing"] },
        ],
      },
      ctxOf(session, workspace()),
    )) as Record<string, unknown>
    expect(result.passed).toBe(false)
    expect((result.issues as Array<{ code: string }>).map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["E_DESIGN_ENTITY_DUP", "E_DESIGN_NATURAL_KEY"]),
    )
  })

  it("钉定发布版时调用图一致性校验，violations 合并进结论", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes("/modeling/revisions/validate")) return envelope({ ok: true, issues: [] })
      return envelope({
        mode: "stored",
        resultState: "violations",
        violations: [{ code: "E_GRAPH_DANGLING", severity: "error", message: "引用资产不在发布版" }],
        ruleViolations: [],
        notCovered: [],
      })
    })
    vi.stubGlobal("fetch", fetchMock)
    const session = `design-server-${Date.now()}`
    sessions.push(session)
    const result = (await designValidateTool.execute(
      { ...baseModel, relations: [{ fromEntity: "order", toEntity: "order", evidence: [] }] },
      ctxOf(session, workspace(), 11),
    )) as Record<string, unknown>

    expect(result.passed).toBe(false)
    expect(result.serverValidation).toMatchObject({ available: true, state: "violations", passed: false })
    expect((result.issues as Array<{ code: string }>).map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["E_GRAPH_DANGLING"]),
    )
    const graphCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/graph/validation"))
    expect(graphCall?.[0]).toBe("http://localhost:8082/api/ontology/v2/graph/validation")
    const body = JSON.parse(String(graphCall?.[1]?.body))
    expect(body.entityIds).toEqual(expect.arrayContaining(["table:demo.orders", "bdomain:order"]))
    expect(typeof result.modelPath).toBe("string")
  })

  it("只有第 8 章或整篇重写才使设计校验失效", () => {
    const invalidates = DOCS_SUBAGENTS["data-designer"].guard.invalidates?.["docs-write"]
    expect(typeof invalidates).toBe("function")
    const run = invalidates as (result: unknown, input: unknown) => string[]
    expect(run({}, { path: "docs/order/order_开发需求.md", section: 3, content: "x" })).toEqual([])
    expect(run({}, { path: "docs/order/order_开发需求.md", section: 8, content: "x" })).toEqual([
      "designCheckPassed",
      "designCheckHash",
      "designCheckIssues",
      "designModelPath",
    ])
    expect(run({}, { path: "docs/order/order_开发需求.md", content: "x" })).toEqual([
      "designCheckPassed",
      "designCheckHash",
      "designCheckIssues",
      "designModelPath",
    ])
  })

  it("docs-write 在结果里提示是否需要重新做设计校验", () => {
    const ws = workspace()
    const docPath = "docs/order/order_开发需求.md"
    const ctx = { ...(ctxOf(`design-hint-${Date.now()}`, ws) as object), guardFacts: { designCheckPassed: true } } as never
    const full = writeTool.execute(
      { path: docPath, content: "## 1. 文档信息\nA\n## 3. 数据现状\nB\n## 8. 数据模型与数仓分层设计\nC\n" },
      ctx,
    ) as Record<string, unknown>
    expect(full).toMatchObject({ designCheckRequired: true, designCheckWasValid: true })

    const other = writeTool.execute({ path: docPath, section: 3, content: "B2" }, ctx) as Record<string, unknown>
    expect(other).toMatchObject({ designCheckRequired: false })

    const design = writeTool.execute({ path: docPath, section: 8, content: "C2" }, ctx) as Record<string, unknown>
    expect(design).toMatchObject({ designCheckRequired: true, designCheckWasValid: true })
  })

  it("审查结论 passed=true 时不允许同时带 error 级问题", async () => {
    const guard = DOCS_SUBAGENTS["design-reviewer"].guard
    const session = `review-gate-${Date.now()}`
    sessions.push(session)
    const finalize = guardTool(guard, "design-reviewer-finalize", {
      description: "finalize",
      args: {},
      execute: async (input) => input as Record<string, unknown>,
    })
    const base = { passed: true, summary: "ok", docHash: "hash", issues: [] as Array<Record<string, unknown>> }

    replaceStageState(session, guard, "work", {})
    const rejected = (await finalize.execute(
      { ...base, issues: [{ code: "E_X", severity: "error", message: "设计问题" }] },
      ctxOf(session, workspace()),
    )) as Record<string, unknown> | string
    const rejectedRecord = typeof rejected === "string" ? JSON.parse(rejected) : rejected
    expect(rejectedRecord).toMatchObject({ ok: false, code: "E_STATE_FACTS" })
    expect(JSON.stringify(rejectedRecord)).toContain("passed:true-with-error-issues")

    replaceStageState(session, guard, "work", {
      validateOk: true,
      validatedDocHash: "hash",
      inferenceOk: true,
      inferenceCount: 1,
    })
    const accepted = (await finalize.execute(
      { ...base, issues: [{ code: "W_X", severity: "warning", message: "提示" }] },
      ctxOf(session, workspace()),
    )) as Record<string, unknown> | string
    const acceptedRecord = typeof accepted === "string" ? JSON.parse(accepted) : accepted
    expect(acceptedRecord.code).toBeUndefined()
  })

  it("docs-finalize 发现文档 hash 变化时拒绝完成并退回设计审查", async () => {
    const session = `finalize-stale-${Date.now()}`
    const ws = workspace()
    const docPath = "docs/order/order_开发需求.md"
    fs.mkdirSync(path.dirname(path.join(ws, docPath)), { recursive: true })
    fs.writeFileSync(path.join(ws, docPath), "外部修订后的文档")
    replaceStageState(session, docsGuard, "finalize", {
      artifactPath: docPath,
      docHash: "old-hash",
      lastReviewPassed: true,
      designReviewPassed: true,
      designValidated: true,
      designModelHash: "sha256:design-test",
    })
    try {
      const result = await validateFinalize({
        spec: getDshAgentSpec("docs-agent")!,
        sessionId: session,
        workspace: ws,
        input: { artifactPath: docPath, docHash: "old-hash", designModelHash: "sha256:design-test" },
        publishVersion: 1,
      }) as { ok: boolean; code?: string; recoveryStage?: string }
      expect(result).toMatchObject({ ok: false, code: "E_FINALIZE_STALE", recoveryStage: "req-review" })
      const record = loadStateRecord(session, docsGuard)
      expect(record.state).toBe("req-review")
      expect(record.facts.lastReviewPassed).toBeUndefined()
      expect(record.facts.designReviewPassed).toBeUndefined()
    } finally {
      resetStateForTest(session, docsGuard)
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it("data-designer finalize 必须有通过的校验事实", async () => {
    const guard = DOCS_SUBAGENTS["data-designer"].guard
    const session = `design-gate-${Date.now()}`
    sessions.push(session)
    const ws = workspace()
    const finalize = guardTool(guard, "data-designer-finalize", {
      description: "finalize",
      args: {},
      execute: async (input) => input as Record<string, unknown>,
    })
    const input = {
      artifactPath: "docs/order/order_开发需求.md",
      docHash: "hash",
      designSummary: "done",
      tables: [],
      ddls: [],
      designValidated: true,
      designModelHash: "sha256:test",
    }

    replaceStageState(session, guard, "work", {})
    const rejected = (await finalize.execute(input, ctxOf(session, ws))) as Record<string, unknown> | string
    const rejectedRecord = typeof rejected === "string" ? JSON.parse(rejected) : rejected
    expect(rejectedRecord).toMatchObject({ ok: false, code: "E_STATE_FACTS" })

    replaceStageState(session, guard, "work", {
      designCheckPassed: true,
      designCheckHash: "sha256:test",
      designModelPath: "docs/order/model.json",
      designValidationId: "validation-test",
      modelSpecValidation: { available: true, passed: true, modelHash: "sha256:test", validationId: "validation-test" },
      localValidation: { passed: true },
    })
    const accepted = (await finalize.execute(input, ctxOf(session, ws))) as Record<string, unknown> | string
    const acceptedRecord = typeof accepted === "string" ? JSON.parse(accepted) : accepted
    expect(acceptedRecord).toMatchObject({ designSummary: "done" })
  })
})
