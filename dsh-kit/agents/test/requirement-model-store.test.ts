import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  REQUIREMENT_MODEL_SCHEMA_VERSION,
  createDocumentFromRequirementModel,
  type RequirementModel,
} from "../../../theia-ext/src/common/requirement-model"
import {
  loadVerifiedRequirementModel,
  normalizeRequirementModel,
  sha256Text,
  writeRequirementModel,
} from "../../shared/requirement-model/store"
import { requirementModelTool } from "../docs-agent/tools/requirement-model"
import { writeTool } from "../docs-agent/tools/write"
import { writeTextFile } from "../../shared/lib/util"

let workspace: string
const docPath = "docs/sales/sales_开发需求.md"

function baseModel(): RequirementModel {
  return {
    schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
    documentHash: "a".repeat(64),
    indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: [], deliveryObjects: [],
    openQuestions: [],
  }
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "requirement-model-store-"))
})
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }))

describe("strict requirement model store", () => {
  it("缺失模型返回 REQUIREMENT_MODEL_REQUIRED，不从 Markdown 回退", () => {
    writeTextFile(workspace, docPath, "# 旧稿")
    const result = loadVerifiedRequirementModel({ workspace, docPath })
    expect(result).toMatchObject({ ok: false, code: "E_REQUIREMENT_MODEL_REQUIRED" })
    expect(result.issues[0].message).toContain("不会从 Markdown 隐式回退")
  })

  it("documentHash 不符与投影漂移均返回 STALE", () => {
    const model = baseModel()
    const document = createDocumentFromRequirementModel(model, "sales")
    const hash = sha256Text(document)
    const normalized = normalizeRequirementModel(model, { documentHash: hash })
    writeTextFile(workspace, docPath, document)
    writeRequirementModel(workspace, docPath, normalized)
    expect(loadVerifiedRequirementModel({ workspace, docPath }).ok).toBe(true)

    fs.appendFileSync(path.join(workspace, docPath), "\n外部修改\n")
    expect(loadVerifiedRequirementModel({ workspace, docPath })).toMatchObject({
      ok: false, code: "E_REQUIREMENT_MODEL_STALE",
    })

    writeTextFile(workspace, docPath, document)
    const modelPath = path.join(workspace, "docs/sales/sales_需求模型.json")
    const tampered = { ...normalized, indicators: [{ code: "M_X", fields: {} }] }
    fs.writeFileSync(modelPath, JSON.stringify(tampered))
    expect(loadVerifiedRequirementModel({ workspace, docPath })).toMatchObject({
      ok: false, code: "E_REQUIREMENT_MODEL_STALE",
    })
  })

  it("托管章节禁写；非托管章节写入后旧模型必须重新绑定", () => {
    const document = createDocumentFromRequirementModel(baseModel(), "sales")
    const normalized = normalizeRequirementModel(baseModel(), { documentHash: sha256Text(document) })
    writeTextFile(workspace, docPath, document)
    writeRequirementModel(workspace, docPath, normalized)
    const before = fs.readFileSync(path.join(workspace, docPath), "utf8")
    const ctx = { workspace, sessionId: "s", input: {}, guardFacts: {} } as never

    for (const section of [5, 6, 7]) {
      const rejected = JSON.parse(String(writeTool.execute(
        { path: docPath, section, content: "| 绕过模型 |" },
        ctx,
      ))) as { ok: boolean; code?: string }
      expect(rejected).toMatchObject({ ok: false, code: "E_REQUIREMENT_MODEL_MANAGED_CHAPTER" })
    }
    expect(fs.readFileSync(path.join(workspace, docPath), "utf8")).toBe(before)

    const rawUpdated = writeTool.execute(
      { path: docPath, section: 2, content: "## 2. 业务背景与目标\n补充背景" },
      ctx,
    )
    const updated = (typeof rawUpdated === "string" ? JSON.parse(rawUpdated) : rawUpdated) as {
      ok: boolean; requirementModelRebindRequired?: boolean
    }
    expect(updated).toMatchObject({ artifactPath: docPath, requirementModelRebindRequired: true })
    expect(JSON.parse(fs.readFileSync(path.join(workspace, "docs/sales/sales_需求模型.json"), "utf8")).documentHash)
      .toBe("0".repeat(64))
    expect(loadVerifiedRequirementModel({ workspace, docPath })).toMatchObject({
      ok: false, code: "E_REQUIREMENT_MODEL_STALE",
    })
  })

  it("不支持的 schemaVersion 返回 INVALID", () => {
    const document = createDocumentFromRequirementModel(baseModel(), "sales")
    writeTextFile(workspace, docPath, document)
    const model = { ...baseModel(), schemaVersion: "requirement-model/v99", documentHash: sha256Text(document) }
    fs.mkdirSync(path.dirname(path.join(workspace, "docs/sales/sales_需求模型.json")), { recursive: true })
    fs.writeFileSync(path.join(workspace, "docs/sales/sales_需求模型.json"), JSON.stringify(model))
    expect(loadVerifiedRequirementModel({ workspace, docPath })).toMatchObject({
      ok: false, code: "E_REQUIREMENT_MODEL_INVALID",
    })
  })
})

describe("docs-requirement-model upsert", () => {
  it("按 stable code 写入五类条目并生成可验证文档", async () => {
    const empty = createDocumentFromRequirementModel(baseModel(), "sales")
      .replace("## 8. 数据模型与数仓分层设计\n\n（待补充）", "## 8. 数据模型与数仓分层设计\n\nODS/DWD/DWS 来源 粒度 分区 调度")
    writeTextFile(workspace, docPath, empty)
    const initial = normalizeRequirementModel(baseModel(), { documentHash: sha256Text(empty) })
    writeRequirementModel(workspace, docPath, initial)
    const ctx = { workspace, sessionId: "s", input: {} } as never

    const saved = await requirementModelTool.execute({
      operation: "upsert", docPath,
      changes: [
        {
          collection: "indicators",
          items: [{
            code: "M001", proposedId: "metric:dw/M001",
            fields: {
              name: "销售额", meaning: "支付金额", domain: "sales", caliber: "SUM(amount)",
              grain: "天", time: "dt", drill: "区域", filter: "status='paid'", source: "orders",
              unit: "元", precision: "两位", owner: "张三", status: "拟新增",
            },
          }],
        },
        {
          collection: "cleaningRules",
          items: [{
            code: "cln_orders_id_not_null", proposedId: "cleaning:dw/cln_orders_id_not_null",
            fields: {
              phase: "ods", action: "filter-rows", sourceTable: "orders", targetTable: "orders",
              targetFields: "id", targetLevel: "row", expression: "id IS NOT NULL", exception: "告警",
              priority: "P0", version: "v1", rulesetCode: "RS_ORDERS", cleaningVersion: "v1",
              params: JSON.stringify({ predicate: "id IS NOT NULL", keep: "reject" }), status: "拟新增",
            },
          }],
        },
        {
          collection: "qualityRules",
          items: [{
            code: "q_orders_id_not_null", proposedId: "quality:dw/q_orders_id_not_null",
            fields: {
              type: "NOT_NULL", target: "orders.id", severity: "error", expression: "id IS NOT NULL",
              handling: "阻断", trigger: "on-load", owner: "李四", status: "拟新增",
            },
          }],
        },
      ],
    }, ctx) as Record<string, unknown>
    expect(saved.ok, JSON.stringify(saved.issues)).toBe(true)

    const verified = loadVerifiedRequirementModel({ workspace, docPath })
    expect(verified.ok).toBe(true)
    expect(verified.model?.indicators).toHaveLength(1)
    expect(verified.model?.cleaningRules).toHaveLength(1)
    expect(verified.model?.qualityRules).toHaveLength(1)
  })
})
