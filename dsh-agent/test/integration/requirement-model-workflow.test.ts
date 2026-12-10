import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocs } from "../../src/plugins/df-docs-mode"
import { emptyRequirementModel, loadVerifiedRequirementModel, normalizeRequirementModel, sha256Text, writeRequirementModel } from "../../src/core/requirement-model/store"
import { projectRequirementModel } from "../../../theia-ext/src/common/requirement-model"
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
    expect(fs.readFileSync(path.join(root, docPath), "utf8")).not.toContain(`| ${metric.code} |`)
    const mapped = mapRequirementModelRecords(verified.model!)
    expect(mapped.indicators).toHaveLength(1)
    expect(mapped.indicators[0]).toMatchObject({ proposedId: metric.proposedId, changeStatus: "removed" })
  })

  it("条目顶层业务字段与常见别名会归一化到 fields，不再投影为空列", async () => {
    const docPath = await scaffold()
    const result = await host.call("docs_requirementModel", {
      operation: "upsert",
      docPath,
      changes: [{
        collection: "qualityRules",
        items: [{
          code: "Q_TOP_LEVEL",
          name: "非空校验",
          proposedId: "quality:q_top_level",
          ruleType: "NOT_NULL",
          targetType: "字段",
          target: "olist_orders.order_id",
          severity: "P0",
          expression: "order_id IS NOT NULL",
          handling: "reject",
        }],
      }],
    }, agent)
    expect(result).toMatchObject({ ok: true, data: { ok: true } })
    const verified = loadVerifiedRequirementModel({ workspace: root, docPath })
    const item = verified.model?.qualityRules[0]
    expect(item?.fields.type).toBe("NOT_NULL")
    expect(item?.fields.targetKind).toBe("字段")
    expect(fs.readFileSync(path.join(root, docPath), "utf8")).toContain("NOT_NULL")
  })

  it("design 轮写入分层与表映射并重写单文档第 2 部分；分层只在数仓设计部分定义", async () => {
    const docPath = await scaffold()
    const scaffolded = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(scaffolded).toContain("## 1. 分析需求")
    expect(scaffolded).toContain("## 2. 数仓设计")
    expect(scaffolded).toContain("### 1.4 指标定义")

    await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{
          code: "DLV_ORDER", name: "订单明细交付",
          fields: { grain: "订单明细行", materializes: "M_GMV" },
        }] },
      ],
    }, agent)

    const invalid = await host.call("docs_requirementModel", {
      operation: "design", docPath,
      layers: [{ code: "dwd", purpose: "明细" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "ads", table: "ads_order" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string } }
    expect(invalid.data.ok).toBe(false)
    expect(invalid.data.code).toBe("E_DESIGN_INVALID")

    const designed = await host.call("docs_requirementModel", {
      operation: "design", docPath,
      layers: [
        { code: "ods", purpose: "贴源" },
        { code: "dwd", purpose: "明细" },
        { code: "dws", purpose: "主题汇总" },
        { code: "ads", purpose: "应用" },
        { code: "dim", purpose: "维度" },
      ],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order_detail", engine: "hive", materializes: ["M_GMV"] },
      ],
    }, agent) as { ok: boolean; data: { ok: boolean; design: { layers: unknown[]; tableMappings: unknown[] }; document: { artifact: string; migrated: boolean } } }
    expect(designed.data.ok).toBe(true)
    expect((designed.data.design.layers as Array<{ code: string }>).map(l => l.code)).toEqual(["ods", "dwd", "dws", "ads", "dim"])
    expect(designed.data.document.artifact).toBe(docPath)
    expect(designed.data.document.migrated).toBe(false)
    // 单文档路径为 docs/<域>/<域>_数仓设计.md，不再额外生成第二份文档
    expect(docPath).toBe("docs/ORDER/ORDER_数仓设计.md")

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("### 2.1 数仓分层")
    expect(text).toContain("### 2.5 交付对象与血缘")
    // 物理表只出现在第 2 部分「数仓设计」
    expect(text.indexOf("## 2. 数仓设计")).toBeLessThan(text.indexOf("dwd.dwd_order_detail"))
    expect(text.slice(0, text.indexOf("## 2. 数仓设计"))).not.toContain("dwd.dwd_order_detail")

    const verified = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.tableMappings[0]).toMatchObject({ layer: "dwd", table: "dwd_order_detail" })
    // 需求侧交付对象不再携带物理字段
    expect(verified.model?.deliveryObjects[0].fields.layer).toBeUndefined()
  })

  it("design 轮 purpose 缺省时自动回填标准分层定义，第 2 部分携带层定义与选层判据", async () => {
    const docPath = await scaffold()
    await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const designed = await host.call("docs_requirementModel", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dws" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order_detail", materializes: ["M_GMV"] },
      ],
    }, agent) as { ok: boolean; data: { ok: boolean; design: { layers: Array<{ code: string; purpose?: string }> } } }
    expect(designed.data.ok).toBe(true)

    const purposes = Object.fromEntries(designed.data.design.layers.map(layer => [layer.code, layer.purpose]))
    // 标准 DWD/DWS/ADS 定义已回填
    expect(purposes.dwd).toContain("业务过程")
    expect(purposes.dws).toContain("轻度聚合")
    expect(purposes.ads).toContain("应用")
    expect(purposes.dim).toContain("维度")

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    expect(text).toContain("职责定义")
    expect(text).toContain("选层判据")
    expect(text).toContain("≥2 个指标或 ≥2 个应用共享同一聚合口径")
  })

  it("旧 9 章文档在设计轮自动升级为单文档两部分，并搬运自由章节", async () => {
    const docPath = "docs/LEGACY9/LEGACY9_开发需求.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const base = [
      "## 1. 文档信息", "", "业务域：LEGACY9",
      "## 2. 背景与目标", "", "把订单数据接入数仓。",
      "## 3. 数据现状与数据探索", "", "源表 olist_orders。",
      "## 4. 数据源与指标体系", "", "订单主题。",
      "## 5. 指标定义", "", "（由结构化需求模型投影）",
      "## 6. 数据清洗规则", "", "（由结构化需求模型投影）",
      "## 7. 数据质量规则", "", "（由结构化需求模型投影）",
      "## 8. 时效、口径与假设", "", "T+1。",
      "## 9. 验收与交付", "", "（由结构化需求模型投影）",
    ].join("\n\n")
    let model = emptyRequirementModel()
    model.indicators = [{ ...metric }]
    model.deliveryObjects = [{ code: "DLV_ORDER", name: "订单明细交付", fields: { grain: "订单明细行", materializes: "M_GMV" } }]
    const legacyDoc = projectRequirementModel(model, base)
    model = normalizeRequirementModel(model, { documentHash: sha256Text(legacyDoc) })
    const finalDoc = projectRequirementModel(model, legacyDoc)
    fs.writeFileSync(absolute, finalDoc, "utf8")
    writeRequirementModel(root, docPath, model)

    const designed = await host.call("docs_requirementModel", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "dim" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order_detail", materializes: ["M_GMV"] }],
    }, agent) as { ok: boolean; data: { ok: boolean; document?: { migrated: boolean }; code?: string; issues?: unknown } }
    if (!designed.data.ok) console.log('LEGACY_DESIGN_ERROR', JSON.stringify(designed))
    expect(designed.data.ok).toBe(true)
    expect(designed.data.document?.migrated).toBe(true)

    const text = fs.readFileSync(absolute, "utf8")
    expect(text).toContain("## 1. 分析需求")
    expect(text).toContain("把订单数据接入数仓。")
    expect(text).toContain("T+1。")
    expect(text).toContain("### 2.1 数仓分层")
    // 旧格式章节标题不再存在
    expect(text).not.toContain("## 5. 指标定义")
    expect(loadVerifiedRequirementModel({ workspace: root, docPath }).ok).toBe(true)
  })

  it("旧 deliveryObjects 物理字段读取时自动迁移到 design.tableMappings", async () => {
    const docPath = await scaffold()
    const upserted = await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [{ collection: "deliveryObjects", items: [{
        code: "DLV_LEGACY", name: "旧交付对象",
        fields: { grain: "订单", layer: "dwd", deliveredTable: "dwd.dwd_order_old", engine: "hive", materializes: "M_A, M_B" },
      }] }],
    }, agent)
    if (!(upserted as { ok?: boolean }).ok) console.log('LEGACY_UPSERT_ERROR', JSON.stringify(upserted))
    expect(upserted).toMatchObject({ ok: true })
    const verified = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.tableMappings).toEqual([expect.objectContaining({
      code: "TM_01", deliveryCode: "DLV_LEGACY", layer: "dwd", table: "dwd_order_old",
      engine: "hive", materializes: ["M_A", "M_B"],
    })])
    expect(verified.model?.design?.layers.map(layer => layer.code)).toContain("dwd")
    expect(verified.model?.deliveryObjects[0].fields.deliveredTable).toBeUndefined()
  })

  it("旧 requirement-docs 文档与 docs/<域>/<域>_需求模型.json 仍可读取", async () => {
    const docPath = "requirement-docs/LEGACY/LEGACY_开发需求.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const scaffold = await host.call("docs_scaffold", { kind: "requirement", domain: "LEGACY" }, agent) as {
      data: { artifact: string }
    }
    // scaffold 新路径在 docs/；把同一份文档复制到旧路径模拟历史产物。
    const generated = path.join(root, scaffold.data.artifact)
    fs.copyFileSync(generated, absolute)
    const model = loadVerifiedRequirementModel({ workspace: root, docPath: scaffold.data.artifact }).model!
    const legacyModel = path.join(root, "docs/LEGACY/LEGACY_需求模型.json")
    fs.mkdirSync(path.dirname(legacyModel), { recursive: true })
    fs.copyFileSync(path.join(root, ".vds/requirement-models/LEGACY.json"), legacyModel)
    fs.rmSync(path.join(root, ".vds/requirement-models/LEGACY.json"))
    const verified = loadVerifiedRequirementModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.schemaVersion).toBe(model.schemaVersion)
  })

  it("EntityCommit 映射生成类型化 proposedId，且不随机生成 code", () => {
    const mapped = mapEntitiesToRequirementModel([
      { entityId: "metric_gmv", entityType: "Metric", payload: { name: "GMV", caliber: "SUM(pay_amt)" } },
      { entityId: "q_pay_null", entityType: "QualityRule", payload: { ruleType: "NOT_NULL" } },
    ])
    expect(mapped.items.indicators?.[0]).toMatchObject({ code: "metric_gmv", proposedId: "metric:metric_gmv" })
    expect(mapped.items.qualityRules?.[0]).toMatchObject({ code: "q_pay_null", proposedId: "quality:q_pay_null" })
  })

  it("受管 Agent 修改非托管章节后自动推进 hash，可继续写入结构化条目", async () => {
    const docPath = await scaffold()
    const found = await host.call("vds_searchBlocks", { artifact: docPath, pattern: "请描述业务背景" }, agent) as {
      ok: boolean; data: Array<{ blockId: string; docLine: number }>
    }
    expect(found.ok).toBe(true)
    const background = found.data[0]!
    const patched = await host.call("vds_patchLines", {
      patches: [{
        blockId: background.blockId,
        op: "replace",
        lineStart: background.docLine,
        lineEnd: background.docLine,
        newContent: ["背景说明由 Agent 经行级工具写入；不涉及托管表格。"],
      }],
    }, agent)
    expect(patched).toMatchObject({ ok: true })

    const upserted = await host.call("docs_requirementModel", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    expect(upserted).toMatchObject({ ok: true, data: { ok: true } })
    expect(loadVerifiedRequirementModel({ workspace: root, docPath }).ok).toBe(true)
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
    const modelPath = path.join(root, ".vds/requirement-models/ORDER.json")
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
