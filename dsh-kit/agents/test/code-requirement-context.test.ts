import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { codeContextManager } from "../code-agent/context"
import { buildRequirementSlice, type RequirementSlice } from "../code-agent/lib/requirement-slice"
import { parseModelLedger } from "../code-agent/lib/doc-ledger"
import { writeModelForDocument } from "./support/requirement-model-fixture"
import {
  REQUIREMENT_MODEL_SCHEMA_VERSION,
  projectRequirementModel,
  type RequirementModel,
} from "../../../theia-ext/src/common/requirement-model"

const document = [
  "## 1. 文档信息\n文档叙述",
  "## 5. 指标定义",
  "| 指标编码 | 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 统计粒度 | 时间维度 | 可下钻维度 | 过滤条件 | 数据来源 | 单位 | 精度 | 负责人 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| M_GMV | 销售额 | 支付金额 | sales | SUM(payment_value) | 天 | dt | 区域 | status='paid' | table:orders | 元 | 2位 | 张三 |",
  "| M_OTHER | 其他 | 其他 | sales | COUNT(1) | 天 | dt | 区域 | 1=1 | table:orders | 个 | 整数 | 张三 |",
  "## 6. 数据清洗规则",
  "| 规则编码 | 阶段 | 动作 | 目标 | 规则表达式 | 异常处理 | 优先级 | 生效版本 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  "| C_PAID | dwd | 过滤 | dwd_orders.status | status='paid' | 保留 | P0 | v1 |",
  "## 7. 数据质检规则",
  "| 规则编码 | 规则类型 | 目标 | 严重级别 | 规则表达式 | 处理方式 | 负责人 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  "| Q_NOT_NULL | 非空 | dwd_orders.order_id | error | order_id IS NOT NULL | 阻断 | 李四 |",
  "## 8. 数据模型与数仓分层设计",
  "| 目标表 | 分层 | 字段映射 | 粒度 | 分区 | 调度 | 指标落位 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  "| dwd_orders | DWD | orders.* → dwd_orders.* | order_id | dt | ods→dwd | M_GMV/C_PAID/Q_NOT_NULL |",
  "## 9. 交付计划与验收标准\n验收",
].join("\n")

const facts = {
  docPath: "docs/sales/sales_开发需求.md",
  docHash: "hash",
  plan: {
    tables: ["dwd_orders"],
    metrics: ["M_GMV"],
    requirementIds: ["M_GMV", "C_PAID", "Q_NOT_NULL", "design:dwd_orders"],
    files: ["sqls/dwd/dwd_orders.sql"],
  },
}

function model(): RequirementModel {
  return {
    schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
    documentHash: "hash",
    indicators: [{
      code: "M_GMV", name: "销售额", contentHash: "h-m", fields: {
        name: "销售额", meaning: "支付金额", domain: "sales", caliber: "SUM(payment_value)",
        grain: "天", time: "dt", drill: "区域", filter: "status='paid'", source: "table:orders",
        unit: "元", precision: "2位", owner: "张三",
      },
    }, {
      code: "M_OTHER", name: "其他", contentHash: "h-o",
      fields: { name: "其他", caliber: "COUNT(1)" },
    }],
    cleaningRules: [{
      code: "C_PAID", name: "支付订单过滤", contentHash: "h-c",
      fields: { phase: "dwd", action: "filter", target: "dwd_orders.status", expression: "status='paid'" },
    }],
    qualityRules: [{
      code: "Q_NOT_NULL", name: "订单非空", contentHash: "h-q",
      fields: { type: "not_null", target: "dwd_orders.order_id", expression: "order_id IS NOT NULL" },
    }],
    acceptanceItems: [{
      code: "AC_GMV", name: "销售额验收", contentHash: "h-a",
      fields: { criteria: "与财务日报一致", affects: "M_GMV" },
    }],
    deliveryObjects: [{
      code: "DO_SQL", name: "DWD SQL", contentHash: "h-d",
      fields: { path: "sqls/dwd/dwd_orders.sql", affects: "M_GMV,C_PAID,Q_NOT_NULL" },
    }],
    openQuestions: [{ code: "Q01", question: "汇率口径待确认", status: "open", affects: ["M_GMV"] }],
    extra: { assumptions: ["假设退款按支付日回溯"] },
  }
}

function sliceOf(inputModel = model(), doc = document): RequirementSlice {
  const ledger = parseModelLedger(inputModel, { docHash: "hash", document: doc, previousModel: inputModel })
  return buildRequirementSlice({ docHash: "hash", plan: facts.plan, facts, ledger, model: inputModel })
}

describe("requirement slice", () => {
  it("只选择计划指标，但带齐相关规则、设计映射、验收交付和未决假设", () => {
    const slice = sliceOf()
    expect(slice.metrics.map((item) => item.code)).toEqual(["M_GMV"])
    expect(slice.metrics[0]).toMatchObject({ caliber: "SUM(payment_value)", filter: "status='paid'", source: "table:orders" })
    expect(slice.cleaningRules.map((item) => item.code)).toEqual(["C_PAID"])
    expect(slice.qualityRules.map((item) => item.code)).toEqual(["Q_NOT_NULL"])
    expect(slice.designMappings[0]).toMatchObject({ table: "dwd_orders" })
    expect(slice.acceptanceItems.map((item) => item.code)).toEqual(["AC_GMV"])
    expect(slice.deliveryObjects.map((item) => item.code)).toEqual(["DO_SQL"])
    expect(slice.openQuestions[0]).toMatchObject({ code: "Q01", affects: "M_GMV" })
    expect(slice.assumptions).toContain("假设退款按支付日回溯")
  })

  it("字段顺序与 Markdown 布局变化不改变模型派生 ID、完整字段和 hash", () => {
    const current = model()
    const reordered = {
      ...current,
      indicators: [current.indicators[1], {
        ...current.indicators[0],
        fields: Object.fromEntries(Object.entries(current.indicators[0].fields).reverse()),
      }],
    }
    const first = parseModelLedger(current, { docHash: "h", document, previousModel: current })
    const second = parseModelLedger(reordered, { docHash: "h2", document, previousModel: reordered })
    const signature = (ledger: typeof first) => ledger.requirements.map((item) => ({
      id: item.id, type: item.type, fields: item.fields, contentHash: item.contentHash,
    })).filter((item) => item.type === "metric" || item.type === "cleaning" || item.type === "quality")
    expect(signature(second).filter((item) => item.id !== "M_OTHER")).toEqual(signature(first).filter((item) => item.id !== "M_OTHER"))

    const base = projectRequirementModel(current, document)
    const layoutChanged = base.replace(/\| 指标编码 \|[^\n]*/, "| 指标名称 | 指标编码 | 计算口径 |")
      .replace(/\| M_GMV \| ([^|]+) \|/, "| $1 | M_GMV | SUM(payment_value) |")
    // 布局变化即使不被投影器接受，也不能参与台账：模型字段仍是唯一来源。
    const fromChangedLayout = parseModelLedger(current, { docHash: "h3", document: layoutChanged, previousModel: current })
    expect(fromChangedLayout.requirements.filter((item) => item.type === "metric").map((item) => item.fields.caliber))
      .toEqual(["SUM(payment_value)", "COUNT(1)"])
  })
})

describe("code subagent input", () => {
  it("首次完整、后续仅引用且保留原始 requestText", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-slice-"))
    const docPath = "docs/sales/sales_开发需求.md"
    writeModelForDocument(workspace, docPath, document, {
      openQuestions: model().openQuestions,
      acceptanceItems: model().acceptanceItems,
      deliveryObjects: model().deliveryObjects,
    })
    const parentInput = { requestText: "实现销售指标", domain: "sales" }
    const verifiedHash = createHash("sha256")
      .update(fs.readFileSync(path.join(workspace, docPath), "utf8")).digest("hex")
    const first = codeContextManager.buildInput({
      parentInput,
      instruction: "实现 SQL",
      facts: { ...facts, docHash: verifiedHash },
      workspace,
      priorTargetRuns: 0,
      objective: "实现销售指标",
    })
    expect(first.requestText).toBe("实现销售指标")
    expect(first.objective).toBe("实现销售指标")
    expect(first.instruction).toBe("实现 SQL")
    expect((first.metrics as unknown[]).length).toBe(1)
    expect(first.cleaningRules).toBeDefined()
    expect(first.designMappings).toBeDefined()
    expect(first.acceptanceItems).toBeDefined()

    const later = codeContextManager.buildInput({
      parentInput,
      instruction: "修复 issues",
      facts: { ...facts, docHash: verifiedHash },
      workspace,
      priorTargetRuns: 1,
      objective: "实现销售指标",
    })
    expect(later.metrics).toBeUndefined()
    expect(later.cleaningRules).toBeUndefined()
    expect(later.requirementRefs).toContain("M_GMV")
    expect(later.planRef).toBeDefined()
    expect(later.plan).toBeUndefined()
    fs.rmSync(workspace, { recursive: true, force: true })
  })
})
