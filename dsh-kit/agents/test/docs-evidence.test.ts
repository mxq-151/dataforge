import { describe, expect, it, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  buildDesignEvidence,
  buildReviewEvidence,
  fileHash,
  verifyCapturedDocsOutcome,
  verifyDesignEvidence,
  verifyReviewEvidence,
} from "../docs-agent/lib/evidence"
import { writeModelForDocument } from "./support/requirement-model-fixture"

const DOC = [
  "## 1. 文档信息\nok",
  "## 2. 业务背景与目标\nok",
  "## 3. 数据现状与数据探索\nok",
  "## 4. 业务域与主题划分\nok",
  "## 5. 指标定义",
  "指标编码：M001",
  "指标名称：销售额",
  "业务含义：支付金额",
  "所属业务域：sales",
  "计算口径：SUM(amount)",
  "统计粒度：天",
  "时间维度：dt",
  "可下钻维度：区域",
  "过滤条件：status='paid'",
  "数据来源：orders",
  "单位：元",
  "精度：两位",
  "负责人：张三",
  "## 6. 数据清洗规则",
  "规则编码：C001",
  "阶段：ods",
  "动作：过滤",
  "目标：orders.id",
  "规则表达式：id IS NOT NULL",
  "异常处理：告警",
  "优先级：P0",
  "生效版本：v1",
  "## 7. 数据质检规则",
  "质检规则编码：Q001",
  "规则类型：非空",
  "目标：orders.id",
  "严重级别：error",
  "规则表达式：id IS NOT NULL",
  "处理方式：阻断",
  "负责人：李四",
  "## 8. 数据模型与数仓分层设计\nODS/DWD/DWS 来源 粒度 分区 调度 M001 C001 Q001",
  "## 9. 交付计划与验收标准\n验收",
].join("\n")

let workspace: string
let docPath: string
let modelPath: string
let docHash: string
let modelHash: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "docs-evidence-"))
  docPath = "docs/sales/sales_开发需求.md"
  modelPath = "docs/sales/sales_设计模型.json"
  fs.mkdirSync(path.dirname(path.join(workspace, docPath)), { recursive: true })
  writeModelForDocument(workspace, docPath, DOC)
  fs.writeFileSync(path.join(workspace, modelPath), JSON.stringify({ entities: [], relations: [] }, null, 2))
  docHash = fileHash(workspace, docPath)!
  modelHash = fileHash(workspace, modelPath)!
})

afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }))

function reviewFacts(overrides: Record<string, unknown> = {}) {
  return {
    validateOk: true,
    validatedDocHash: docHash,
    validateErrorCount: 0,
    inferenceOk: true,
    inferenceTool: "docs-ontology-infer",
    inferenceCount: 2,
    ...overrides,
  }
}

function reviewOutcome(overrides: Record<string, unknown> = {}) {
  return { passed: true, docHash, artifactPath: docPath, issues: [], ...overrides }
}

function designFacts(overrides: Record<string, unknown> = {}) {
  return {
    designCheckPassed: true,
    designCheckHash: modelHash,
    designModelPath: modelPath,
    designValidationId: "validation-1",
    modelSpecValidation: { available: true, passed: true, state: "ok", modelHash, validationId: "validation-1" },
    referencedAssetValidation: { available: true, passed: true, scope: "referenced-assets" },
    localValidation: { passed: true },
    ...overrides,
  }
}

function designOutcome(overrides: Record<string, unknown> = {}) {
  return { passed: true, docHash, designValidated: true, designModelHash: modelHash, ...overrides }
}

describe("review evidence", () => {
  it("只接受当前稿的 validate ok 与非空推理记录", () => {
    const built = buildReviewEvidence({ gate: "docs.req", outcome: reviewOutcome(), facts: reviewFacts() })
    expect(built.problems).toEqual([])
    expect(built.evidence?.validationHash).toBe(docHash)
    expect(verifyReviewEvidence({
      evidence: built.evidence!, gate: "docs.req", workspace, docPath, currentDocHash: docHash,
    })).toEqual([])

    for (const [patch, expected] of [
      [{ validateOk: false }, "docs-validate"],
      [{ validatedDocHash: "other" }, "mismatch"],
      [{ inferenceOk: false }, "infer"],
      [{ inferenceCount: 0 }, "no-inferences"],
    ] as const) {
      const invalid = buildReviewEvidence({ gate: "docs.req", outcome: reviewOutcome(), facts: reviewFacts(patch) })
      expect(invalid.evidence).toBeNull()
      expect(invalid.problems.join(" ")).toContain(expected)
    }
  })

  it("文档事后变化使证据失效", () => {
    const built = buildReviewEvidence({ gate: "docs.req", outcome: reviewOutcome(), facts: reviewFacts() })
    fs.appendFileSync(path.join(workspace, docPath), "\n补充说明")
    expect(verifyReviewEvidence({
      evidence: built.evidence!, gate: "docs.req", workspace, docPath, currentDocHash: docHash,
    }).join(" ")).toContain("stale")
  })
})

describe("design evidence", () => {
  it("绑定落盘模型 hash、ModelSpec 与本地校验", () => {
    const built = buildDesignEvidence({ outcome: designOutcome(), facts: designFacts() })
    expect(built.problems).toEqual([])
    expect(built.evidence?.modelPath).toBe(modelPath)
    expect(verifyDesignEvidence({ evidence: built.evidence!, workspace, currentDocHash: docHash })).toEqual([])

    const unavailable = buildDesignEvidence({
      outcome: designOutcome(),
      facts: designFacts({ modelSpecValidation: { available: false, passed: false, state: "unavailable" } }),
    })
    expect(unavailable.evidence).toBeNull()
    expect(unavailable.problems).toContain("modelSpecValidation:not-passed")
  })

  it("模型事后变化或 finalize 提交另一 hash 均失败", () => {
    const built = buildDesignEvidence({ outcome: designOutcome(), facts: designFacts() })
    fs.writeFileSync(path.join(workspace, modelPath), JSON.stringify({ entities: [{}], relations: [] }))
    expect(verifyDesignEvidence({ evidence: built.evidence!, workspace, currentDocHash: docHash })).toContain("designModelHash:stale")

    const mismatch = buildDesignEvidence({ outcome: designOutcome({ designModelHash: "other" }), facts: designFacts() })
    expect(mismatch.problems).toContain("designModelHash:mismatch")
  })
})

describe("captured dispatch evidence", () => {
  it("正常与恢复共用的入口接受合法 reviewer/designer outcome", () => {
    const review = verifyCapturedDocsOutcome({
      target: "req-reviewer", outcome: reviewOutcome(), childFacts: reviewFacts(),
      workspace, parentFacts: { artifactPath: docPath },
    })
    expect(review.ok).toBe(true)
    expect(review.reviewEvidence?.docHash).toBe(docHash)

    const design = verifyCapturedDocsOutcome({
      target: "data-designer", outcome: designOutcome(), childFacts: designFacts(),
      workspace, parentFacts: { artifactPath: docPath },
    })
    expect(design.ok).toBe(true)
    expect(design.designEvidence?.modelHash).toBe(modelHash)
  })

  it("outcome 不得用同 hash 的另一路径替换父绑定文档", () => {
    const otherPath = "docs/sales/other_开发需求.md"
    writeModelForDocument(workspace, otherPath, DOC)
    const swapped = verifyCapturedDocsOutcome({
      target: "req-reviewer",
      outcome: reviewOutcome({ artifactPath: otherPath }),
      childFacts: reviewFacts(),
      workspace,
      parentFacts: { docPath, artifactPath: docPath },
    })
    expect(swapped.ok).toBe(false)
    expect(swapped.code).toBe("E_RESULT_ARTIFACT_PATH_MISMATCH")

    const dotPath = `./${docPath}`
    const normalized = verifyCapturedDocsOutcome({
      target: "req-reviewer",
      outcome: reviewOutcome({ artifactPath: dotPath }),
      childFacts: reviewFacts(),
      workspace,
      parentFacts: { docPath },
    })
    expect(normalized.ok).toBe(true)
  })

  it("未执行校验的伪造 passed 与旧文档 outcome 被拒绝", () => {
    const forged = verifyCapturedDocsOutcome({
      target: "req-reviewer", outcome: reviewOutcome(), childFacts: {},
      workspace, parentFacts: { artifactPath: docPath },
    })
    expect(forged.ok).toBe(false)
    expect(forged.code).toBe("E_REVIEW_EVIDENCE_INVALID")

    const stale = verifyCapturedDocsOutcome({
      target: "req-reviewer", outcome: reviewOutcome({ docHash: "old-hash" }), childFacts: reviewFacts(),
      workspace, parentFacts: { artifactPath: docPath },
    })
    expect(stale.ok).toBe(false)
    expect(stale.code).toBe("E_RESULT_ARTIFACT_STALE")
  })
})
