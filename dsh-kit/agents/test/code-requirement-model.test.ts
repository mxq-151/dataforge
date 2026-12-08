import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { loadDocTool } from "../code-agent/tools/load-doc"
import { planTool } from "../code-agent/tools/plan"
import { codeGuard } from "../code-agent/state"
import { mergeWhitelist } from "../code-agent/lib/whitelist"
import { parseModelLedger, readVerifiedDocLedger } from "../code-agent/lib/doc-ledger"
import { buildRequirementSlice } from "../code-agent/lib/requirement-slice"
import {
  REQUIREMENT_MODEL_SCHEMA_VERSION,
  createDocumentFromRequirementModel,
  type RequirementModel,
} from "../../../theia-ext/src/common/requirement-model"
import { normalizeRequirementModel, sha256Text, writeRequirementModel } from "../../shared/requirement-model/store"
import { writeTextFile } from "../../shared/lib/util"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "code-requirement-model-"))
  roots.push(root)
  return root
}

const docPath = "docs/sales/sales_开发需求.md"

function draft(): RequirementModel {
  return {
    schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
    documentHash: "0".repeat(64),
    indicators: [{ code: "M001", name: "销售额", fields: { caliber: "SUM(amount)", source: "orders" } }],
    cleaningRules: [{ code: "C001", name: "去重", fields: { action: "dedupe", targetTable: "dwd_orders" } }],
    qualityRules: [{ code: "Q001", name: "非空", fields: { type: "not_null", target: "dwd_orders.order_id" } }],
    acceptanceItems: [{ code: "A001", name: "验收", fields: { criteria: "核对总额" } }],
    deliveryObjects: [{ code: "D001", name: "SQL", fields: { path: "sqls/dwd/dwd_orders.sql" } }],
    openQuestions: [{ code: "Q01", question: "是否含税？", affects: ["M001"] }],
  }
}

function save(workspacePath: string, model = draft()): { document: string; hash: string; model: RequirementModel } {
  let document = createDocumentFromRequirementModel(model, "sales")
  // 为设计覆盖保留一个真实目标表；第 8 章不是五类模型的一部分。
  document = document.replace("## 8. 数据模型与数仓分层设计\n\n（待补充）", [
    "## 8. 数据模型与数仓分层设计",
    "| 设计编码 | 目标表 | 字段映射 |",
    "| --- | --- | --- |",
    "| D1 | dwd_orders | id -> order_id |",
  ].join("\n"))
  const hash = sha256Text(document)
  const normalized = normalizeRequirementModel(model, { documentHash: hash })
  writeTextFile(workspacePath, docPath, document)
  writeRequirementModel(workspacePath, docPath, normalized)
  return { document, hash, model: normalized }
}

function toolContext(root: string) {
  return { sessionId: `model-${Date.now()}`, runId: "r", agentId: "code-agent" as const, state: "intake", workspace: root, backend: undefined, input: {} }
}

describe("code-load-doc strict model gate", () => {
  it("缺失模型返回 REQUIRED，不返回成功台账", () => {
    const root = workspace()
    writeTextFile(root, docPath, "# 旧稿")
    const result = loadDocTool.execute({ docPath }, toolContext(root)) as string
    expect(result).toContain("E_REQUIREMENT_MODEL_REQUIRED")
    expect(result).not.toContain('"docHash"')
  })

  it("stale 与 invalid 均阻断，readVerifiedDocLedger 不构造空台账", () => {
    const root = workspace()
    save(root)
    fs.appendFileSync(path.join(root, docPath), "\n外部修改\n")
    const stale = readVerifiedDocLedger(root, docPath)
    expect(stale.ledger).toBeNull()
    expect(stale.code).toBe("E_REQUIREMENT_MODEL_STALE")

    const valid = save(root)
    const modelPath = path.join(root, "docs/sales/sales_需求模型.json")
    const raw = JSON.parse(fs.readFileSync(modelPath, "utf8")) as Record<string, unknown>
    fs.writeFileSync(modelPath, JSON.stringify({ ...raw, indicators: [{ code: "M001", fields: [] }] }))
    const invalid = loadDocTool.execute({ docPath }, toolContext(root)) as string
    expect(invalid).toContain("E_REQUIREMENT_MODEL_INVALID")
    expect(invalid).not.toContain('"ledger"')
    expect(valid.hash).toMatch(/^[a-f0-9]{64}$/)
  })

  it("绕过 load-doc 直达 plan/finalize 仍被模型门禁阻断", async () => {
    const root = workspace()
    const written = writeTextFile(root, docPath, "# 旧稿")
    const sessionId = `direct-${Date.now()}`
    mergeWhitelist(sessionId, ["dwd_orders"], true)
    const ctx = {
      ...toolContext(root), sessionId,
      guardFacts: { docPath, docHash: written.hash, processingMode: "spark-sql" },
      input: { expectedTables: ["dwd_orders"] },
    }
    const plan = await planTool.execute({
      tables: ["dwd_orders"], metrics: [], steps: ["实现"], files: ["sqls/dwd/dwd_orders.sql"],
    }, ctx)
    expect(String(plan)).toContain("E_REQUIREMENT_MODEL_REQUIRED")

    const problems = codeGuard.requireFacts?.finalize?.({
      docPath,
      docHash: written.hash,
      plan: { requirementCoverage: [] },
      zeroWorkRequired: true,
      reviewPlan: {
        requiredFiles: [], scopeHash: "scope", requiredChecks: [],
        noWorkBasis: "no-pending-requirements + current-valid-evidence",
      },
      reviewReceipts: [],
    }, { workspace: root, sessionId }) as string[]
    expect(problems.join("\n")).toContain("ledger-incomplete")
  })
})

describe("production dependency boundary", () => {
  it("load-doc/plan/state/context/write 不引用旧正则或 docs 切章器", () => {
    const rootDir = path.resolve(__dirname, "../code-agent")
    for (const relative of ["tools/load-doc.ts", "tools/plan.ts", "tools/write.ts", "state.ts", "context.ts", "lib/requirement-slice.ts", "lib/requirement-metric-state.ts"]) {
      const source = fs.readFileSync(path.join(rootDir, relative), "utf8")
      expect(source, relative).not.toContain("lib/doc-metrics")
      expect(source, relative).not.toContain("docs-agent/tools/validate")
      expect(source, relative).not.toContain("extractDocMetric")
      expect(source, relative).not.toContain("parseRequirementDocument")
    }
  })
})

describe("model ledger and slice", () => {
  it("ID、contentHash、changeStatus 与五类字段来自模型；设计 ModelSpec 优先", () => {
    const root = workspace()
    const saved = save(root)
    const designModel = {
      specVersion: "model-spec/v1",
      entities: [{ entityCode: "order", name: "订单", tableName: "dwd_orders", attributes: [{ attributeCode: "order_id" }] }],
    }
    const result = readVerifiedDocLedger(root, docPath, saved.hash, { useHistory: false })
    expect(result.ledger).toBeTruthy()
    // 单独验证结构化设计，不依赖 docs facts 的传递路径。
    const ledger = parseModelLedger(saved.model, {
      docHash: saved.hash,
      document: saved.document,
      previousModel: null,
      designModel,
      designModelPath: "docs/sales/sales_设计模型.json",
    })
    const metric = ledger.requirements.find((item) => item.type === "metric" && item.id === "M001")!
    expect(metric.fields.caliber).toBe("SUM(amount)")
    expect(metric.contentHash).toBe(saved.model.indicators[0].contentHash)
    expect(metric.changeStatus).toBe("added")
    expect(ledger.requirements.find((item) => item.type === "acceptance")?.fields.criteria).toBe("核对总额")
    expect(ledger.requirements.find((item) => item.type === "delivery")?.fields.path).toBe("sqls/dwd/dwd_orders.sql")
    const design = ledger.requirements.find((item) => item.type === "design")!
    expect(design.table).toBe("dwd_orders")
    expect(design.fields.attributes).toBe("order_id")
    expect(design.sourceLocation.modelPath).toContain("设计模型")

    const slice = buildRequirementSlice({
      docHash: saved.hash,
      plan: { tables: ["dwd_orders"], requirementIds: ["M001", "C001", "Q001", "A001", "D001"] },
      facts: {},
      ledger,
      model: saved.model,
    })
    expect(slice.metrics[0].contentHash).toBe(saved.model.indicators[0].contentHash)
    expect(slice.acceptanceItems[0].code).toBe("A001")
    expect(slice.deliveryObjects[0].code).toBe("D001")
    expect(slice.openQuestions[0].code).toBe("Q01")
  })

  it("有旧模型按 code/contentHash 给出 added/changed/removed/unchanged；无旧模型全部 added", () => {
    const previous = draft()
    const current = draft()
    current.indicators = [
      { ...previous.indicators[0], contentHash: "same" },
      { code: "M002", fields: { caliber: "COUNT(1)" }, contentHash: "new" },
    ]
    current.cleaningRules = [{ ...previous.cleaningRules[0], contentHash: "changed-new" }]
    current.qualityRules = []
    const ledger = parseModelLedger(current, {
      docHash: "current",
      previousModel: {
        ...previous,
        indicators: [{ ...previous.indicators[0], contentHash: "same" }],
        cleaningRules: [{ ...previous.cleaningRules[0], contentHash: "changed-old" }],
        qualityRules: [{ ...previous.qualityRules[0], contentHash: "q-old" }],
      },
      previousDocument: undefined,
    })
    expect(ledger.requirements.find((item) => item.id === "M001")?.changeStatus).toBe("unchanged")
    expect(ledger.requirements.find((item) => item.id === "M002")?.changeStatus).toBe("added")
    expect(ledger.requirements.find((item) => item.id === "C001")?.changeStatus).toBe("changed")
    expect(ledger.removed.find((item) => item.id === "Q001")?.changeStatus).toBe("removed")

    const noHistory = parseModelLedger({
      ...current,
      indicators: current.indicators.map((item) => ({ ...item, changeStatus: "unchanged" })),
    }, { docHash: "now", previousModel: null })
    expect(noHistory.requirements.filter((item) => item.type === "metric").map((item) => item.changeStatus))
      .toEqual(["added", "added"])
  })
})
