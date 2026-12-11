import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocs } from "../../src/plugins/df-docs-mode"
import { emptyDesignDocModel, loadVerifiedDesignDocModel, normalizeDesignDocModel, sha256Text, writeDesignDocModel } from "../../src/core/design-doc-model/store"
import { projectDesignDocModel } from "../../../theia-ext/src/common/design-doc-model"
import { designDocRecordGateIssues } from "../../src/core/design-doc-model/record-gate"
import { mapEntitiesToDesignDocModel } from "../../src/core/design-doc-model/mapping"
import type { DesignDocItem } from "../../../theia-ext/src/common/design-doc-model"

let root: string
let host: TestHost
const config = { apiHost: "http://127.0.0.1:9" }
const agent = { name: "docs-agent" }

const metric: DesignDocItem = {
  code: "M_GMV",
  proposedId: "metric:M_GMV",
  name: "成交总额",
  fields: {
    name: "成交总额", meaning: "已支付订单金额", domain: "销售", caliber: "SUM(pay_amt)", dependsOnCleaning: "-",
    grain: "订单", time: "pay_time", drill: "区域", filter: "pay_status='PAID'",
    source: "dwd_order", unit: "元", precision: "2", owner: "data", sourceTable: "dwd_order",
    refresh: "daily", additivity: "additive", caliberVersion: "v1",
  },
}
const cleaning: DesignDocItem = {
  code: "c_dedupe", name: "订单去重",
  proposedId: "cleaning:v1/c_dedupe",
  fields: { name: "订单去重", phase: "dwd", action: "dedupe", target: "dwd_order", expression: "row_number=1", exception: "保留最新", priority: "10", version: "v1", sourceTable: "ods_order", targetTable: "dwd_order", sourceFields: "order_id", targetFields: "order_id", targetLevel: "row", params: JSON.stringify({ keys: ["order_id"], keep: "latest" }), cleaningVersion: "v1" },
}
const quality: DesignDocItem = {
  code: "Q_PAY_NOT_NULL", name: "支付金额非空",
  proposedId: "quality:Q_PAY_NOT_NULL",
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
  const result = await host.call("docs_scaffold", { kind: "design", domain: "ORDER" }, agent) as { ok: boolean; data: { artifact: string } }
  if (!result.ok) console.log('SCAFFOLD_ERROR', JSON.stringify(result))
  expect(result.ok).toBe(true)
  return result.data.artifact
}

describe("docs design-doc 闭环", () => {
  it("scaffold + upsert 五类条目后通过严格校验和现有提交映射", async () => {
    const docPath = await scaffold()
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "qualityRules", items: [quality] },
        { collection: "acceptanceItems", items: [{ code: "A1", name: "核对 GMV", proposedId: "acceptance:olist/A1", fields: { criteria: "与财务日报一致" } }] },
        { collection: "deliveryObjects", items: [{ code: "D1", name: "GMV SQL", proposedId: "delivery:olist/D1", fields: { grain: "订单", path: "sql/hive/dws/dws_order_gmv.sql" } }] },
      ],
      openQuestions: [],
    }, agent)
    expect(upserted).toMatchObject({ ok: true })

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(verified.model?.documentHash).toHaveLength(64)
    expect(designDocRecordGateIssues(verified.model!)).toEqual([])

    const firstHash = verified.documentHash
    const again = await host.call("docs_designDoc", { operation: "upsert", docPath, changes: [] }, agent)
    expect(again).toMatchObject({ ok: true })
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).documentHash).toBe(firstHash)

    const updated = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, unit: "千元", caliberVersion: "v2" } }],
    }, agent)
    expect(updated).toMatchObject({ ok: true })
    const after = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(after.model?.indicators[0]?.proposedId).toBe("metric:M_GMV")
    expect(after.model?.indicators[0]?.changeStatus).toBe("changed")
  })

  it("removed 条目保留 changeStatus 并进入现有提交/删除影响门禁", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const removed = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      collection: "indicators",
      items: [{ ...metric, changeStatus: "removed" }],
    }, agent)
    expect(removed).toMatchObject({ ok: true })
    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators[0]).toMatchObject({ code: metric.code, changeStatus: "removed" })
    expect(fs.readFileSync(path.join(root, docPath), "utf8")).not.toContain(`| ${metric.code} |`)
    // removed 墓碑不产生门禁 issues；记录映射已随需求中心前端下线
    expect(designDocRecordGateIssues(verified.model!)).toEqual([])
  })

  it("条目顶层业务字段与常见别名会归一化到 fields，不再投影为空列", async () => {
    const docPath = await scaffold()
    const result = await host.call("docs_designDoc", {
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
    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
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

    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{
          code: "DLV_ORDER", name: "订单明细交付",
          fields: { grain: "订单明细行", materializes: "M_GMV" },
        }] },
      ],
    }, agent)

    const invalid = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd", purpose: "明细" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "ads", table: "ads_order" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string } }
    expect(invalid.data.ok).toBe(false)
    expect(invalid.data.code).toBe("E_DESIGN_INVALID")

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [
        { code: "ods", purpose: "贴源" },
        { code: "dwd", purpose: "明细" },
        { code: "dws", purpose: "主题汇总" },
        { code: "ads", purpose: "应用" },
        { code: "dim", purpose: "维度" },
      ],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", engine: "hive", materializes: ["M_GMV"] },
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
    expect(text.indexOf("## 2. 数仓设计")).toBeLessThan(text.indexOf("dwd.dwd_olist_order_detail_d"))
    expect(text.slice(0, text.indexOf("## 2. 数仓设计"))).not.toContain("dwd.dwd_olist_order_detail_d")

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.tableMappings[0]).toMatchObject({ layer: "dwd", table: "dwd_olist_order_detail_d" })
    // 需求侧交付对象不再携带物理字段
    expect(verified.model?.deliveryObjects[0].fields.layer).toBeUndefined()
  })

  it("design 轮 purpose 缺省时自动回填标准分层定义，第 2 部分携带层定义与选层判据", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dws" }, { code: "ads" }, { code: "dim" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"] },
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

  it("design 轮写入清洗/质检物理映射，2.3/2.4 按物理实现渲染并阻断未知规则", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        // 两条独立清洗规则必须各有身份：沿用同一条目的 proposedId 会被归并（见 mergeModelItems 身份去重）
        { collection: "cleaningRules", items: [cleaning, {
          ...cleaning,
          code: "c_fillna",
          name: "金额空值补零",
          proposedId: "cleaning:v1/c_fillna",
          fields: { ...cleaning.fields, name: "金额空值补零" },
        }] },
        { collection: "qualityRules", items: [quality] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行" } }] },
      ],
    }, agent)

    // 未知 ruleCode 阻断
    const invalid = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
      cleaningMappings: [{ ruleCode: "c_ghost", targetLayer: "dwd", targetTable: "dwd_ghost" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string; issues?: string[] } }
    expect(invalid.data.ok).toBe(false)
    expect(invalid.data.code).toBe("E_DESIGN_INVALID")
    expect((invalid.data.issues ?? []).join()).toContain("c_ghost")

    // 目标层未在 layers 声明阻断
    const invalidLayer = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
      cleaningMappings: [{ ruleCode: "c_dedupe", targetLayer: "ads", targetTable: "ads_x" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string; issues?: string[] } }
    expect(invalidLayer.data.ok).toBe(false)
    expect((invalidLayer.data.issues ?? []).join()).toContain("未在 layers 中声明")

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
      cleaningMappings: [{
        ruleCode: "c_dedupe",
        sourceTable: "ods.ods_order",
        targetLayer: "dwd",
        targetTable: "dwd.dwd_olist_order_dedupe_d",
        engine: "hive",
        expression: "row_number() over(partition by order_id) = 1",
      }],
      qualityMappings: [{
        ruleCode: "Q_PAY_NOT_NULL",
        targetTable: "dwd_olist_order_dedupe_d",
        targetField: "pay_amt",
        ruleType: "NOT_NULL",
        severity: "P0",
        handling: "reject",
        trigger: "on-load",
      }],
    }, agent) as { ok: boolean; data: { ok: boolean; warnings?: string[]; design?: { cleaningMappings?: unknown[]; qualityMappings?: unknown[] } } }
    expect(designed.data.ok).toBe(true)
    // 未覆盖的清洗规则产生告警
    expect((designed.data.warnings ?? []).join()).toContain("c_fillna")

    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    // 2.3/2.4 按物理实现渲染；目标表层前缀规范化不重复
    expect(text).toContain("dwd.dwd_olist_order_dedupe_d")
    expect(text).toContain("dwd_olist_order_dedupe_d.pay_amt")
    expect(text).toContain("row_number() over(partition by order_id) = 1")
    expect(text).toContain("未映射（待设计轮补充）")
    // 物理映射不出现在第 1 部分「分析需求」
    expect(text.slice(0, text.indexOf("## 2. 数仓设计"))).not.toContain("dwd.dwd_olist_order_dedupe_d")

    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.cleaningMappings?.[0]).toMatchObject({ ruleCode: "c_dedupe", targetLayer: "dwd", targetTable: "dwd_olist_order_dedupe_d" })
    expect(verified.model?.design?.qualityMappings?.[0]).toMatchObject({ ruleCode: "Q_PAY_NOT_NULL", targetTable: "dwd_olist_order_dedupe_d", targetField: "pay_amt" })
  })

  it("design 轮缺 layers 拒绝、响应携带内联预检；finalize 门禁阻断引用不可解析的定稿", async () => {
    const docPath = await scaffold()
    const metricRegion: DesignDocItem = {
      ...metric,
      code: "M_REGION_GMV",
      proposedId: "metric:M_REGION_GMV",
      fields: { ...metric.fields, drill: "dim_olist_region" },
    }
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metricRegion] },
        { collection: "deliveryObjects", items: [
          { code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_REGION_GMV" } },
          { code: "DLV_REGION", name: "区域维度交付", proposedId: "delivery:olist/DLV_REGION", fields: { grain: "区域" } },
        ] },
      ],
    }, agent)

    // layers 为空确定性拒绝，不允许投影器隐式推断分层
    const noLayers = await host.call("docs_designDoc", {
      operation: "design", docPath,
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d" }],
    }, agent) as { ok: boolean; data: { ok: boolean; code?: string; issues?: string[] } }
    expect(noLayers.data.ok).toBe(false)
    expect(noLayers.data.code).toBe("E_DESIGN_INVALID")
    expect((noLayers.data.issues ?? []).join()).toContain("layers 为空")

    // design #1：暂无 dim 映射时 drill 校验降级跳过，响应携带内联预检
    const tableMappingsBase = [
      {
        deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d",
        materializes: ["M_REGION_GMV"], expression: "SUM(ods_order_pay.pay_amt)", sources: ["ods.ods_order_pay"],
      },
    ]
    const designed1 = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dim" }],
      tableMappings: tableMappingsBase,
    }, agent) as { ok: boolean; data: { ok: boolean; preflight?: { ok: boolean }; preflightPassed?: boolean } }
    expect(designed1.data.ok).toBe(true)
    expect(designed1.data.preflight).toBeDefined()
    expect(designed1.data.preflightPassed).toBe(true)

    // design #2：dim 映射表名与 drill 不匹配 → 内联预检报错但不阻断写盘
    const designed2 = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dim" }],
      tableMappings: [...tableMappingsBase, { deliveryCode: "DLV_REGION", layer: "dim", table: "dim_olist_geo" }],
    }, agent) as { ok: boolean; data: { ok: boolean; preflightPassed?: boolean } }
    expect(designed2.data.ok).toBe(true)
    expect(designed2.data.preflightPassed).toBe(false)

    // finalize 硬门禁：阻断定稿
    const finalize1 = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as {
      ok: boolean; data?: { ok: boolean; code?: string; passed?: boolean; issues?: Array<{ code: string }> }
    }
    expect(finalize1.data?.ok).toBe(false)
    expect(finalize1.data?.code).toBe("E_PREFLIGHT_FAILED")
    expect(finalize1.data?.passed).toBe(false)
    expect((finalize1.data?.issues ?? []).map(issue => issue.code).join()).toContain("unresolved-drill-reference")

    // design #3：dim 映射表名与 drill 对齐 → 内联预检通过
    const designed3 = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }, { code: "dim" }],
      tableMappings: [
        ...tableMappingsBase,
        { deliveryCode: "DLV_REGION", layer: "dim", table: "dim_olist_region", expression: "INSERT OVERWRITE TABLE dim_olist_region SELECT ..." },
      ],
    }, agent) as { ok: boolean; data: { ok: boolean; preflightPassed?: boolean } }
    expect(designed3.data.ok).toBe(true)
    expect(designed3.data.preflightPassed).toBe(true)

    const finalize2 = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as {
      ok: boolean; data?: { ok: boolean; passed?: boolean }
    }
    expect(finalize2.data?.ok).toBe(true)
    expect(finalize2.data?.passed).toBe(true)

    // 2.2 渲染物化表达式与上游来源表
    const text = fs.readFileSync(path.join(root, docPath), "utf8")
    const designPart = text.slice(text.indexOf("## 2. 数仓设计"))
    expect(designPart).toContain("物化表达式")
    expect(designPart).toContain("上游来源表")
    expect(designPart).toContain("SUM(ods_order_pay.pay_amt)")
    expect(designPart).toContain("ods.ods_order_pay")
  })

  it("改口径不升版被阻断；清洗实现变更时提示复核指标口径版本", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)

    // 口径改了但 caliberVersion 仍是 v1 → 阻断
    const noBump = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliber: "SUM(pay_amt) + SUM(freight_value)" } }],
    }, agent) as { data: { ok: boolean; issues?: Array<{ code: string }> } }
    expect(noBump.data.ok).toBe(false)
    expect((noBump.data.issues ?? []).map(issue => issue.code)).toContain("E_VERSION_NOT_BUMPED")

    // 升版后放行
    const bumped = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliber: "SUM(pay_amt) + SUM(freight_value)", caliberVersion: "v2" } }],
    }, agent) as { data: { ok: boolean } }
    expect(bumped.data.ok).toBe(true)

    // 指标声明依赖 c_dedupe：清洗实现变更后，指标不升版必须被硬门禁拦住
    const declared = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliberVersion: "v3", dependsOnCleaning: "c_dedupe" } }],
    }, agent) as { data: { ok: boolean } }
    expect(declared.data.ok).toBe(true)

    const blockedByDependency = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "cleaningRules",
      items: [{ ...cleaning, fields: { ...cleaning.fields, expression: "row_number()=1 and order_id is not null", cleaningVersion: "v2", predecessorCleaning: "v1" } }],
    }, agent) as { data: { ok: boolean; issues?: Array<{ code: string; message: string }> } }
    expect(blockedByDependency.data.ok).toBe(false)
    const dependencyIssue = (blockedByDependency.data.issues ?? []).find(issue => issue.code === "E_CALIBER_VERSION_NOT_BUMPED_FOR_CLEANING")
    expect(dependencyIssue?.message).toContain("c_dedupe")

    // 指标同步升版后放行，并提示受影响指标清单
    const bumpedIndicator = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [{ ...metric, fields: { ...metric.fields, caliberVersion: "v4", dependsOnCleaning: "c_dedupe" } }] },
        { collection: "cleaningRules", items: [{ ...cleaning, fields: { ...cleaning.fields, expression: "row_number()=1 and order_id is not null", cleaningVersion: "v2", predecessorCleaning: "v1" } }] },
      ],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(bumpedIndicator.data.ok).toBe(true)
    expect((bumpedIndicator.data.warnings ?? []).join()).toContain("需复核 caliberVersion")
  })

  it("upsert 失败响应携带「本次引入 / 存量遗留」分类与摘要", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [cleaning] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)

    // 改口径不升版：自己引入的问题，应进 introduced
    const blocked = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators",
      items: [{ ...metric, fields: { ...metric.fields, caliber: "SUM(pay_amt) * 2" } }],
    }, agent) as { data: { ok: boolean; introduced?: Array<{ code: string }>; preExisting?: Array<{ code: string }>; summary?: string } }
    expect(blocked.data.ok).toBe(false)
    expect((blocked.data.introduced ?? []).map(issue => issue.code)).toContain("E_VERSION_NOT_BUMPED")
    expect(blocked.data.preExisting).toEqual([])
    expect(blocked.data.summary).toBe("本次改动引入 1 条 / 存量遗留 0 条")
  })

  it("validate/finalize 与 design 响应都携带「新增 / 存量」split", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [{
        deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d",
        materializes: ["M_GMV"], expression: "INSERT ...", sources: ["ods.ods_order_pay"],
      }],
    }, agent) as { data: { ok: boolean; introduced?: unknown[]; preExisting?: unknown[]; summary?: string } }
    expect(designed.data.ok).toBe(true)
    expect(Array.isArray(designed.data.introduced)).toBe(true)
    expect(designed.data.summary).toMatch(/本次改动引入 \d+ 条 \/ 存量遗留 \d+ 条/)

    const first = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { issueSummary?: string; introduced?: unknown[]; preExisting?: unknown[] }
    }
    expect(first.data.issueSummary).toContain("首次校验")
    expect((first.data.introduced ?? []).length).toBeGreaterThan(0)
    expect(first.data.preExisting).toEqual([])

    const second = await host.call("docs_designDoc", { operation: "validate", docPath }, agent) as {
      data: { issueSummary?: string; introduced?: unknown[]; preExisting?: unknown[] }
    }
    expect(second.data.issueSummary).toContain("相对上次校验")
    expect(second.data.introduced).toEqual([])
    expect((second.data.preExisting ?? []).length).toBe((first.data.introduced ?? []).length)
  })

  it("design 轮整体替换时，被漏提的物理表给出删除审计告警", async () => {
    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "deliveryObjects", items: [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }] },
      ],
    }, agent)
    const first = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"], expression: "INSERT ... detail" },
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_order_extra", materializes: [], expression: "INSERT ... extra" },
      ],
    }, agent) as { data: { ok: boolean } }
    expect(first.data.ok).toBe(true)

    // 第二轮漏提 dwd_order_extra：整体替换语义下必须留下审计痕迹
    const second = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }],
      tableMappings: [
        { deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"], expression: "INSERT ... detail" },
      ],
    }, agent) as { data: { ok: boolean; warnings?: string[] } }
    expect(second.data.ok).toBe(true)
    expect((second.data.warnings ?? []).join()).toContain("dwd_order_extra")
    expect((second.data.warnings ?? []).join()).toContain("被移除")
  })

  it("旧 9 章文档在设计轮自动升级为单文档两部分，并搬运自由章节", async () => {
    const docPath = "docs/LEGACY9/LEGACY9_数仓设计.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const base = [
      "## 1. 文档信息", "", "业务域：LEGACY9",
      "## 2. 背景与目标", "", "把订单数据接入数仓。",
      "## 3. 数据现状与数据探索", "", "源表 olist_orders。",
      "## 4. 数据源与指标体系", "", "订单主题。",
      "## 5. 指标定义", "", "（由结构化设计文档模型投影）",
      "## 6. 数据清洗规则", "", "（由结构化设计文档模型投影）",
      "## 7. 数据质量规则", "", "（由结构化设计文档模型投影）",
      "## 8. 时效、口径与假设", "", "T+1。",
      "## 9. 验收与交付", "", "（由结构化需求模型投影）",
    ].join("\n\n")
    let model = emptyDesignDocModel()
    model.indicators = [{ ...metric }]
    model.deliveryObjects = [{ code: "DLV_ORDER", name: "订单明细交付", proposedId: "delivery:olist/DLV_ORDER", fields: { grain: "订单明细行", materializes: "M_GMV" } }]
    const legacyDoc = projectDesignDocModel(model, base)
    model = normalizeDesignDocModel(model, { documentHash: sha256Text(legacyDoc) })
    const finalDoc = projectDesignDocModel(model, legacyDoc)
    fs.writeFileSync(absolute, finalDoc, "utf8")
    writeDesignDocModel(root, docPath, model)

    const designed = await host.call("docs_designDoc", {
      operation: "design", docPath,
      layers: [{ code: "dwd" }, { code: "dim" }],
      tableMappings: [{ deliveryCode: "DLV_ORDER", layer: "dwd", table: "dwd_olist_order_detail_d", materializes: ["M_GMV"] }],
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
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).ok).toBe(true)
  })

  it("旧 deliveryObjects 物理字段读取时自动迁移到 design.tableMappings", async () => {
    const docPath = await scaffold()
    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "deliveryObjects", items: [{
        code: "DLV_LEGACY", name: "旧交付对象",
        fields: { grain: "订单", layer: "dwd", deliveredTable: "dwd.dwd_olist_order_old_d", engine: "hive", materializes: "M_A, M_B" },
      }] }],
    }, agent)
    if (!(upserted as { ok?: boolean }).ok) console.log('LEGACY_UPSERT_ERROR', JSON.stringify(upserted))
    expect(upserted).toMatchObject({ ok: true })
    const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.design?.tableMappings).toEqual([expect.objectContaining({
      code: "TM_01", deliveryCode: "DLV_LEGACY", layer: "dwd", table: "dwd_olist_order_old_d",
      engine: "hive", materializes: ["M_A", "M_B"],
    })])
    expect(verified.model?.design?.layers.map(layer => layer.code)).toContain("dwd")
    expect(verified.model?.deliveryObjects[0].fields.deliveredTable).toBeUndefined()
  })

  it("EntityCommit 映射生成类型化 proposedId，且不随机生成 code", () => {
    const mapped = mapEntitiesToDesignDocModel([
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

    const upserted = await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    expect(upserted).toMatchObject({ ok: true, data: { ok: true } })
    expect(loadVerifiedDesignDocModel({ workspace: root, docPath }).ok).toBe(true)
  })

  it("缺失、hash 过期、投影篡改和记录不完整均阻断", async () => {
    const missingPath = "docs/NONE/NONE_数仓设计.md"
    fs.mkdirSync(path.join(root, "docs/NONE"), { recursive: true })
    fs.writeFileSync(path.join(root, missingPath), "## 1. 文档信息\n", "utf8")
    const missing = loadVerifiedDesignDocModel({ workspace: root, docPath: missingPath })
    expect(missing.code).toBe("E_DESIGN_DOC_REQUIRED")

    const docPath = await scaffold()
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [{ collection: "indicators", items: [metric] }],
    }, agent)
    const modelPath = path.join(root, ".vds/design-docs/ORDER.json")
    const documentPath = path.join(root, docPath)
    const original = fs.readFileSync(documentPath, "utf8")

    fs.appendFileSync(documentPath, "\n外部修改\n")
    const stale = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(["E_DESIGN_DOC_STALE", "E_DESIGN_DOC_DOC_HASH"]).toContain(stale.code)
    const blockedUpsert = await host.call("docs_designDoc", {
      operation: "upsert", docPath, collection: "indicators", items: [metric],
    }, agent)
    expect(blockedUpsert).toMatchObject({ ok: true, data: { ok: false, code: stale.code } })
    expect(fs.readFileSync(documentPath, "utf8")).toContain("外部修改")
    fs.writeFileSync(documentPath, original, "utf8")

    const originalModelRaw = fs.readFileSync(modelPath, "utf8")
    const model = JSON.parse(originalModelRaw)
    model.indicators[0].fields.caliber = "COUNT(1)"
    fs.writeFileSync(modelPath, JSON.stringify(model), "utf8")
    const tampered = loadVerifiedDesignDocModel({ workspace: root, docPath })
    expect(tampered.ok).toBe(false)
    fs.writeFileSync(modelPath, originalModelRaw, "utf8")

    // 恢复合法模型后，缺少清洗/质检必要字段的记录预检仍不得通过。
    await host.call("docs_designDoc", {
      operation: "upsert", docPath,
      changes: [
        { collection: "indicators", items: [metric] },
        { collection: "cleaningRules", items: [{ code: "C_BAD", proposedId: "cleaning:olist/C_BAD", fields: { cleaningVersion: "v1" } }] },
      ],
    }, agent)
    const finalize = await host.call("docs_designDoc", { operation: "finalize", docPath }, agent) as { ok: boolean; data?: { passed: boolean; preflight: { ok: boolean; issues: unknown[] } } }
    expect(finalize.ok).toBe(true)
    expect(finalize.data?.passed).toBe(false)
    expect(finalize.data?.preflight.ok).toBe(false)
    expect(finalize.data?.preflight.issues.length).toBeGreaterThan(0)
  })
})
