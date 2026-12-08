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

const chapters: Record<number, string> = {
  1: "文档信息",
  2: "背景",
  3: "现状",
  4: "业务域 sales",
  5: [
    "指标编码：M001", "指标名称：销售额", "业务含义：支付金额", "所属业务域：sales",
    "计算口径：SUM(amount)", "统计粒度：天", "时间维度：dt", "可下钻维度：区域",
    "过滤条件：status='paid'", "数据来源：orders", "单位：元", "精度：两位", "负责人：张三",
  ].join("\n"),
  6: [
    "规则编码：C001", "阶段：ods", "动作：过滤", "目标：orders.id",
    "规则表达式：id IS NOT NULL", "异常处理：告警", "优先级：P0", "生效版本：v1",
  ].join("\n"),
  7: [
    "质检规则编码：Q001", "规则类型：非空", "目标：orders.id", "严重级别：error",
    "规则表达式：id IS NOT NULL", "处理方式：阻断", "负责人：李四",
  ].join("\n"),
  8: "ODS/DWD/DWS 来源 粒度 分区 调度 M001 C001 Q001",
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
  fs.writeFileSync(path.join(workspace, docPath), document)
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
  return {
    artifactPath: docPath, docPath, docHash,
    lastReviewPassed: true, designReviewPassed: true,
    designValidated: true, designModelHash: modelHash,
    reviewEvidence: { req, design: designReview }, reqReviewEvidence: req,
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
      input: {
        artifactPath: docPath, docHash, designModelHash: modelHash,
        chapterCount: 9, metricCount: 1, cleaningRuleCount: 1, qaRuleCount: 1,
      },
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

    fs.writeFileSync(path.join(workspace, modelPath), "{}")
    const staleSubmit = verifySubmitArtifact({
      workspace, requestedPath: docPath, finalized: record.facts.finalizedArtifact as never,
    })
    expect(staleSubmit).toMatchObject({ ok: false, code: "E_SUBMIT_EVIDENCE_STALE" })
  })
})
