import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { docsGuard } from "../docs-agent/state"
import { validateFinalize } from "../docs-agent/lib/finalize"
import { loadStateRecord, replaceStageState, resetStateForTest } from "../../shared/tools/state-guard"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"
import { buildDesignEvidence, buildReviewEvidence, fileHash } from "../docs-agent/lib/evidence"
import { verifySubmitArtifact } from "../docs-agent/lib/submit-guard"
import { writeModelForDocument } from "./support/requirement-model-fixture"
import { readVerifiedDocLedger } from "../code-agent/lib/doc-ledger"
import { validateRequirementCoverage } from "../code-agent/lib/requirement-coverage"
import { mapRequirementModelRecords } from "../../../theia-ext/src/common/requirement-submission/requirement-model-records"


const chapters: Record<number, string> = {
  1: "文档信息",
  2: "背景",
  3: "现状",
  4: "业务域 sales",
  5: [
    "指标编码：M001", "指标名称：销售额", "业务含义：支付金额", "所属业务域：sales",
    "计算口径：SUM(amount)", "统计粒度：天", "时间维度：dt", "可下钻维度：区域",
    "过滤条件：status='paid'", "数据来源：orders", "单位：元", "精度：两位", "负责人：张三",
    "proposedId：metric:dw/M001", "状态：拟新增",
  ].join("\n"),
  6: [
    "规则编码：cln_orders_id_not_null", "阶段：ods", "动作：filter-rows", "来源表：orders",
    "目标表：orders", "目标字段：id", "目标层级：row", "规则表达式：id IS NOT NULL",
    "异常处理：告警", "优先级：P0", "生效版本：v1", "rulesetCode：RS_ORDERS",
    "cleaningVersion：v1", "参数：{\"predicate\":\"id IS NOT NULL\",\"keep\":\"reject\"}",
    "proposedId：cleaning:dw/cln_orders_id_not_null", "状态：拟新增",
  ].join("\n"),
  7: [
    "质检规则编码：q_orders_id_not_null", "规则类型：NOT_NULL", "目标：orders.id", "严重级别：error",
    "规则表达式：id IS NOT NULL", "处理方式：阻断", "触发方式：on-load", "负责人：李四",
    "proposedId：quality:dw/q_orders_id_not_null", "状态：拟新增",
  ].join("\n"),
  8: [
    "ODS/DWD/DWS 分层；来源、粒度、分区、调度如下。",
    "| 设计编码 | 目标表 | 分层 | 来源表 | 来源字段 | 目标字段 | 粒度 | 分区 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    "| D001 | orders | dwd | orders | amount | paid_amount | 订单 | dt |",
    "M001、cln_orders_id_not_null、q_orders_id_not_null 落位 orders。",
  ].join("\n"),
  9: "验收",
}
const titles = ["文档信息", "业务背景与目标", "数据现状与数据探索", "业务域与主题划分", "指标定义", "数据清洗规则", "数据质检规则", "数据模型与数仓分层设计", "交付计划与验收标准"]
const document = titles.map((title, index) => `## ${index + 1}. ${title}\n${chapters[index + 1]}`).join("\n")

let workspace: string
let session: string
let docPath: string
let modelPath: string
let docHash: string
let modelHash: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "docs-finalize-success-"))
  session = `finalize-success-${Date.now()}-${Math.random()}`
  docPath = "docs/sales/sales_开发需求.md"
  modelPath = "docs/sales/sales_设计模型.json"
  fs.mkdirSync(path.dirname(path.join(workspace, docPath)), { recursive: true })
  writeModelForDocument(workspace, docPath, document, {
    acceptanceItems: [{ code: "AC-001", name: "销售额核对", fields: { criteria: "与源表汇总一致" } }],
    deliveryObjects: [{ code: "DO-001", name: "订单 SQL", fields: { path: "sqls/dwd/orders.sql" } }],
  })
  fs.writeFileSync(path.join(workspace, modelPath), JSON.stringify({ entities: [], relations: [] }))
  docHash = fileHash(workspace, docPath)!
  modelHash = fileHash(workspace, modelPath)!
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    code: 200,
    message: "ok",
    data: { vocabulary: { vocabularies: {}, entityClasses: [], relations: [] } },
  }), { status: 200, headers: { "content-type": "application/json" } })))
})

afterEach(() => {
  resetStateForTest(session, docsGuard)
  fs.rmSync(workspace, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

function finalizeInput(overrides: Record<string, unknown> = {}) {
  return {
    artifactPath: docPath, docHash, designModelHash: modelHash,
    chapterCount: 9, metricCount: 1, cleaningRuleCount: 1, qaRuleCount: 1,
    metrics: [{ code: "M001", unit: "元" }],
    cleaningRules: [{ code: "cln_orders_id_not_null", action: "filter-rows", targetLevel: "row" }],
    qaRules: [{ code: "q_orders_id_not_null", type: "NOT_NULL" }],
    ...overrides,
  }
}

function facts() {
  const req = buildReviewEvidence({
    gate: "docs.req",
    outcome: { passed: true, docHash, issues: [] },
    facts: { validateOk: true, validatedDocHash: docHash, validateErrorCount: 0, inferenceOk: true, inferenceCount: 1 },
  }).evidence!
  const designReview = buildReviewEvidence({
    gate: "docs.design",
    outcome: { passed: true, docHash, issues: [] },
    facts: { validateOk: true, validatedDocHash: docHash, validateErrorCount: 0, inferenceOk: true, inferenceCount: 1 },
  }).evidence!
  const design = buildDesignEvidence({
    outcome: { docHash, designValidated: true, designModelHash: modelHash },
    facts: {
      designCheckPassed: true, designCheckHash: modelHash, designModelPath: modelPath,
      designValidationId: "v1", modelSpecValidation: { available: true, passed: true, modelHash, validationId: "v1" },
      localValidation: { passed: true }, referencedAssetValidation: { available: true, passed: true },
    },
  }).evidence!
  const requirementModelHash = fileHash(workspace, "docs/sales/sales_需求模型.json")!
  return {
    artifactPath: docPath, docPath, docHash,
    lastReviewPassed: true, designReviewPassed: true,
    designValidated: true, designModelHash: modelHash,
    reviewEvidence: {
      req: { ...req, requirementModelHash },
      design: { ...designReview, requirementModelHash },
    },
    reqReviewEvidence: { ...req, requirementModelHash },
    designEvidence: design,
  }
}

describe("validateFinalize success", () => {
  it("重算计数、生成 validated 并保存 finalizedArtifact", async () => {
    replaceStageState(session, docsGuard, "finalize", facts())
    const result = await validateFinalize({
      spec: getDshAgentSpec("docs-agent")!,
      sessionId: session,
      workspace,
      input: {
        artifactPath: docPath, docHash, designModelHash: modelHash,
        chapterCount: 99, metricCount: 99, cleaningRuleCount: 99, qaRuleCount: 99,
      },
      publishVersion: 1,
    }) as { ok: boolean; code?: string }
    expect(result).toMatchObject({ ok: false, code: "E_DOC_COUNT_MISMATCH" })

    replaceStageState(session, docsGuard, "finalize", facts())
    const success = await validateFinalize({
      spec: getDshAgentSpec("docs-agent")!,
      sessionId: session,
      workspace,
      input: finalizeInput(),
      publishVersion: 1,
    }) as { ok: boolean; output?: Record<string, unknown> }
    expect(success.ok).toBe(true)
    expect(success.output).toMatchObject({
      validated: true, chapterCount: 9, metricCount: 1, cleaningRuleCount: 1, qaRuleCount: 1,
    })
    const record = loadStateRecord(session, docsGuard)
    expect(record.state).toBe("done")
    expect(record.facts.finalizedArtifact).toMatchObject({ artifactPath: docPath, docHash })
    const submit = verifySubmitArtifact({
      workspace, requestedPath: docPath, finalized: record.facts.finalizedArtifact as never,
    })
    expect(submit.ok).toBe(true)

    const otherPath = "docs/sales/other_开发需求.md"
    const wrongPath = await validateFinalize({
      spec: getDshAgentSpec("docs-agent")!, sessionId: session, workspace,
      input: { artifactPath: otherPath, docHash, designModelHash: modelHash }, publishVersion: 1,
    }) as { ok: boolean; code?: string }
    expect(wrongPath).toMatchObject({ ok: false, code: "E_FINALIZE_PATH_MISMATCH" })

    const verifiedLedger = readVerifiedDocLedger(workspace, docPath, docHash, { useHistory: false })
    expect(verifiedLedger.code).toBeUndefined()
    expect(verifiedLedger.ledger?.complete).toBe(true)
    expect(verifiedLedger.ledger?.requirements.map(item => item.id)).toEqual(expect.arrayContaining([
      "M001", "cln_orders_id_not_null", "q_orders_id_not_null", "design:orders", "AC-001", "DO-001",
    ]))
    const plannedFile = "sqls/dwd/orders.sql"
    const coverage = validateRequirementCoverage({
      ledger: verifiedLedger.ledger,
      plannedFiles: [plannedFile],
      requireAllRequirements: true,
      coverage: (verifiedLedger.ledger?.requirements ?? [])
        .filter(item => item.type !== "acceptance" && item.type !== "delivery")
        .map(item => ({ requirementId: item.id, plannedFiles: [plannedFile] })),
    })
    expect(coverage.ok, coverage.issues.map(issue => issue.message).join("；")).toBe(true)
    const mapped = mapRequirementModelRecords(verifiedLedger.model!)
    expect(mapped.issues).toEqual([])
    expect(mapped.indicators).toHaveLength(1)
    expect(mapped.cleaningRules).toHaveLength(1)
    expect(mapped.qualityRules).toHaveLength(1)
    expect(mapped.acceptanceItems[0]?.code).toBe("AC-001")
    expect(mapped.deliveryObjects[0]?.code).toBe("DO-001")

    fs.writeFileSync(path.join(workspace, modelPath), "{}")
    const staleSubmit = verifySubmitArtifact({
      workspace, requestedPath: docPath, finalized: record.facts.finalizedArtifact as never,
    })
    expect(staleSubmit).toMatchObject({ ok: false, code: "E_SUBMIT_EVIDENCE_STALE" })

    fs.appendFileSync(path.join(workspace, docPath), "\n外部篡改\n")
    expect(readVerifiedDocLedger(workspace, docPath).code).toBe("E_REQUIREMENT_MODEL_STALE")
  })

  it("模型缺失或 stale 时 finalize/submit 明确阻断，且不写 done", async () => {
    const requirementPath = path.join(workspace, "docs/sales/sales_需求模型.json")
    const validModel = fs.readFileSync(requirementPath, "utf8")
    const finalized = () => {
      const current = facts()
      return {
        artifactPath: docPath,
        docHash,
        finalizedAt: new Date().toISOString(),
        reviewEvidence: current.reviewEvidence,
        designEvidence: current.designEvidence,
      }
    }

    fs.rmSync(requirementPath)
    replaceStageState(session, docsGuard, "finalize", facts())
    const missing = await validateFinalize({
      spec: getDshAgentSpec("docs-agent")!, sessionId: session, workspace,
      input: finalizeInput(), publishVersion: 1,
    }) as { ok: boolean; code?: string }
    expect(missing).toMatchObject({ ok: false, code: "E_REQUIREMENT_MODEL_REQUIRED" })
    expect(loadStateRecord(session, docsGuard).state).toBe("finalize")
    expect(verifySubmitArtifact({ workspace, requestedPath: docPath, finalized: finalized() }))
      .toMatchObject({ ok: false, code: "E_REQUIREMENT_MODEL_REQUIRED" })

    fs.writeFileSync(requirementPath, JSON.stringify({ ...JSON.parse(validModel), documentHash: "0".repeat(64) }))
    const stale = await validateFinalize({
      spec: getDshAgentSpec("docs-agent")!, sessionId: session, workspace,
      input: finalizeInput(), publishVersion: 1,
    }) as { ok: boolean; code?: string }
    expect(stale).toMatchObject({ ok: false, code: "E_REQUIREMENT_MODEL_STALE" })
    expect(loadStateRecord(session, docsGuard).state).toBe("finalize")
    expect(verifySubmitArtifact({ workspace, requestedPath: docPath, finalized: finalized() }))
      .toMatchObject({ ok: false, code: "E_REQUIREMENT_MODEL_STALE" })
  })

  it("空/部分摘要不能通过；枚举按文档全集校验", async () => {
    for (const input of [
      finalizeInput({ metrics: undefined }),
      finalizeInput({ metrics: [] }),
      finalizeInput({ qaRules: [] }),
    ]) {
      replaceStageState(session, docsGuard, "finalize", facts())
      const result = await validateFinalize({
        spec: getDshAgentSpec("docs-agent")!, sessionId: session, workspace,
        input, publishVersion: 1,
      }) as { ok: boolean; code?: string }
      expect(result.ok).toBe(false)
      expect(result.code).toBe("E_REQUIREMENT_SUMMARY_INCOMPLETE")
    }

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      code: 200,
      data: {
        vocabulary: {
          vocabularies: {
            metricUnits: ["元"],
            refreshFrequencies: ["daily"],
            timeGrains: ["day"],
            cleaningPhases: ["ods"],
            cleaningActions: ["filter-rows"],
            cleaningTargetLevels: ["row"],
            qualityRuleTypes: ["NOT_NULL"],
          },
          entityClasses: [], relations: [],
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } })))
    // 契约缓存按 host/user/project/version；使用不同版本避免复用 beforeEach 的空契约。
    replaceStageState(session, docsGuard, "finalize", facts())
    const invalid = await validateFinalize({
      spec: getDshAgentSpec("docs-agent")!, sessionId: session, workspace,
      input: finalizeInput({ metrics: [{ code: "M001", unit: "吨" }] }), publishVersion: 991,
    }) as { ok: boolean; code?: string }
    expect(invalid).toMatchObject({ ok: false, code: "E_OUTPUT_CONTRACT" })
  })

  it("契约不可用时明确 vocabulary=unavailable，而不是 passed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down") }))
    replaceStageState(session, docsGuard, "finalize", facts())
    const result = await validateFinalize({
      spec: getDshAgentSpec("docs-agent")!, sessionId: session, workspace,
      input: finalizeInput(), publishVersion: 992,
    }) as { ok: boolean; output?: Record<string, unknown> }
    expect(result.ok).toBe(true)
    expect(result.output?.validationStatus).toMatchObject({
      mechanical: "passed", recordMapping: "passed", vocabulary: "unavailable",
    })
  })
})
