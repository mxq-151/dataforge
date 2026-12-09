import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocs } from "../../src/plugins/df-docs-mode"
import { loadVerifiedRequirementModel } from "../../src/core/requirement-model/store"
import { mapRequirementModelRecords } from "../../../theia-ext/src/common/requirement-submission/requirement-model-records"
import { mapEntitiesToRequirementModel } from "../../src/core/requirement-model/mapping"
import type { RequirementModelItem } from "../../../theia-ext/src/common/requirement-model"

let root: string
let host: TestHost
const config = { apiHost: "http://127.0.0.1:9" }
const agent = { name: "docs-agent" }

const metric: RequirementModelItem = {
  code: "M_GMV",
  proposedId: "metric:metric_gmv",
  name: "成交总额",
  fields: {
    name: "成交总额", meaning: "已支付订单金额", domain: "销售", caliber: "SUM(pay_amt)",
    grain: "订单", time: "pay_time", drill: "区域", filter: "pay_status='PAID'",
    source: "dwd_order", unit: "元", precision: "2", owner: "data", sourceTable: "dwd_order",
    refresh: "daily", additivity: "additive",
  },
}
const cleaning: RequirementModelItem = {
  code: "c_dedupe", name: "订单去重",
  proposedId: "cleaning:v1/c_dedupe",
  fields: { name: "订单去重", phase: "dwd", action: "dedupe", target: "dwd_order", expression: "row_number=1", exception: "保留最新", priority: "10", version: "v1", sourceTable: "ods_order", targetTable: "dwd_order", sourceFields: "order_id", targetFields: "order_id", targetLevel: "row", params: JSON.stringify({ keys: ["order_id"], keep: "latest" }) },
}
const quality: RequirementModelItem = {
  code: "Q_PAY_NOT_NULL", name: "支付金额非空",
  proposedId: "quality:q_pay_not_null",
  fields: { name: "支付金额非空", type: "NOT_NULL", target: "dwd_order.pay_amt", severity: "P0", expression: "pay_amt IS NOT NULL", handling: "reject", owner: "data", targetKind: "SourceField", trigger: "on-load" },
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-req-model-workflow-"))
  host = createHost()
  const workspaceConfig = { ...config, workspaceRoot: root }
  applyVds(host, workspaceConfig)
  applyGateway(host, workspaceConfig)
  applyCompiler(host, workspaceConfig)
  applyDocs(host, workspaceConfig)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

async function scaffold(): Promise<string> {
  const result = await host.call("docs_scaffold", { kind: "requirement", domain: "ORDER" }, agent) as { ok: boolean; data: { artifact: string } }
  if (!result.ok) console.log('SCAFFOLD_ERROR', JSON.stringify(result))
  expect(result.ok).toBe(true)
  return result.data.artifact
}

describe("docs requirement-model 闭环", () => {
  it("scaffold + upsert 五类条目后通过严格校验和现有提交映射", async () => {
    const docPath = await scaffold()
    const upserted = await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
        { collection: "acceptanceItems", items: [{ code: "A1", name: "核对 GMV", fields: { criteria: "与财务日报一致" } }] },
        { collection: "deliveryObjects", items: [{ code: "D1", name: "GMV SQL", fields: { path: "sql/hive/dws/dws_order_gmv.sql" } }] },
      ],
      openQuestions: [],
    }, agent)
    expect(upserted).toMatchObject({ ok: true })

    const verified = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(verified.model?.documentHash).toHaveLength(64)
    const mapped = mapRequirementModelRecords(verified.model!)
    expect(mapped.issues).toEqual([])
    expect(mapped.indicators).toHaveLength(1)
    expect(mapped.cleaningRules).toHaveLength(1)
    expect(mapped.qualityRules).toHaveLength(1)

    const firstHash = verified.documentHash
    const again = await host.call("docs_requirementModel", { operation: "upsert", docPath, changes: [] }, agent)
    expect(again).toMatchObject({ ok: true })
    expect(loadVerifiedRequirementModel({ workspace: root, docPath }).documentHash).toBe(firstHash)

    const updated = await host.call("docs_requirementModel", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, unit: "千元" } }],
    }, agent)
    expect(updated).toMatchObject({ ok: true })
    const after = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(after.model?.indicators[0]?.proposedId).toBe("metric:metric_gmv")
    expect(after.model?.indicators[0]?.changeStatus).toBe("changed")
  })

  it("removed 条目保留 changeStatus 并进入现有提交/删除影响门禁", async () => {
    const docPath = await scaffold()
    await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const removed = await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      collection: "indicators",
      items: [{ ...metric, changeStatus: "removed" }],
    }, agent)
    expect(removed).toMatchObject({ ok: true })
    const verified = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]).toMatchObject({ code: metric.code, changeStatus: "removed" })
    const mapped = mapRequirementModelRecords(verified.model!)
    expect(mapped.indicators).toHaveLength(1)
    expect(mapped.indicators[0]).toMatchObject({ proposedId: metric.proposedId, changeStatus: "removed" })
  })

  it("EntityCommit 映射生成类型化 proposedId，且不随机生成 code", () => {
    const mapped = mapEntitiesToRequirementModel([
      { entityId: "metric_gmv", entityType: "Metric", payload: { name: "GMV", caliber: "SUM(pay_amt)" } },
      { entityId: "q_pay_null", entityType: "QualityRule", payload: { ruleType: "NOT_NULL" } },
    ])
    expect(mapped.items.indicators?.[0]).toMatchObject({ code: "metric_gmv", proposedId: "metric:metric_gmv" })
    expect(mapped.items.qualityRules?.[0]).toMatchObject({ code: "q_pay_null", proposedId: "quality:q_pay_null" })
  })

  it("缺失、hash 过期、投影篡改和记录不完整均阻断", async () => {
    const missingPath = "requirement-docs/NONE/NONE_开发需求.md"
    fs.mkdirSync(path.join(root, "requirement-docs/NONE"), { recursive: true })
    fs.writeFileSync(path.join(root, missingPath), "## 1. 文档信息\n", "utf8")
    const missing = loadVerifiedRequirementModel({ workspace: root, docPath: missingPath })
    expect(missing.code).toBe("E_REQUIREMENT_MODEL_REQUIRED")

    const docPath = await scaffold()
    await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const modelPath = path.join(root, "docs/ORDER/ORDER_需求模型.json")
    const documentPath = path.join(root, docPath)
    const original = fs.readFileSync(documentPath, "utf8")

    fs.appendFileSync(documentPath, "\n外部修改\n")
    const stale = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(["E_REQUIREMENT_MODEL_STALE", "E_REQUIREMENT_MODEL_DOC_HASH"]).toContain(stale.code)
    const blockedUpsert = await host.call("docs_requirementModel", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent)
    expect(blockedUpsert).toMatchObject({ ok: true, data: { ok: false, code: stale.code } })
    expect(fs.readFileSync(documentPath, "utf8")).toContain("外部修改")
    fs.writeFileSync(documentPath, original, "utf8")

    const originalModelRaw = fs.readFileSync(modelPath, "utf8")
    const model = JSON.parse(originalModelRaw)
    model.indicators[0].fields.caliber = "COUNT(1)"
    fs.writeFileSync(modelPath, JSON.stringify(model), "utf8")
    const tampered = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(tampered.ok).toBe(false)
    fs.writeFileSync(modelPath, originalModelRaw, "utf8")

    // 恢复合法模型后，缺少清洗/质检必要字段的记录预检仍不得通过。
    await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [{ code: "C_BAD", fields: {} }] },
      ],
    }, agent)
    const finalize = await host.call("docs_requirementModel", { operation: "finalize", docPath }, agent) as { ok: boolean; data?: { passed: boolean; preflight: { ok: boolean; issues: unknown[] } } }
    expect(finalize.ok).toBe(true)
    expect(finalize.data?.passed).toBe(false)
    expect(finalize.data?.preflight.ok).toBe(false)
    expect(finalize.data?.preflight.issues.length).toBeGreaterThan(0)
  })
})
