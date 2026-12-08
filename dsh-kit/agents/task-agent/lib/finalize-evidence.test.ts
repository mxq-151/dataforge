import { afterAll, beforeAll, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  auditEvidenceFromResult,
  reportEvidenceFromResult,
  validateTaskFinalize,
  type TaskAuditEvidence,
  type TaskReportEvidence,
} from "./finalize-evidence"
import { renderReport, type Finding, type Report } from "./schema"
import { runPath } from "./constants"

const runId = "20261207T120000-spark-abcd"
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "task-finalize-evidence-"))
const reportPath = `reports/${runId}.md`
const reportJsonPath = `reports/${runId}.json`
const auditPath = `.diag/runs/${runId}/audit.json`

const finding: Finding = {
  runId,
  engine: "spark",
  mode: "FAILED",
  phase: "run",
  verdict: {
    category: "UNRESOLVED",
    rootCause: null,
    confidence: 0,
    level: "L4",
  },
  evidence: [],
  rejected: [],
  gaps: [{ signal: "driver log", reason: "missing", requirements: [] }],
  unknowns: [],
  recommendations: [],
  createdAt: "2026-12-07T12:00:00.000Z",
}

const report: Report = {
  runId,
  title: "Spark 任务诊断报告（失败排查）",
  engine: "spark",
  mode: "FAILED",
  diagnosable: true,
  ceiling: "L1",
  ceilingReason: "test",
  evidenceTier: "job-executor",
  target: {
    engine: "spark",
    cluster: "default",
    deployMode: "unknown",
    ref: {},
  },
  verdict: { ...finding.verdict },
  phase: "run",
  evidence: [],
  attempted: [],
  gaps: [...finding.gaps],
  unknowns: [],
  nextSteps: [],
  scheduler: null,
  generatedAt: "2026-12-07T12:01:00.000Z",
}

function writeFixture(options: { auditPass?: boolean; reportMutation?: (value: Report) => void } = {}) {
  fs.mkdirSync(path.dirname(path.join(workspace, reportPath)), { recursive: true })
  const value = structuredClone(report)
  options.reportMutation?.(value)
  const markdown = renderReport(value)
  const json = JSON.stringify(value, null, 2)
  fs.writeFileSync(path.join(workspace, reportPath), markdown)
  fs.writeFileSync(path.join(workspace, reportJsonPath), json)
  fs.mkdirSync(runPath(workspace, runId), { recursive: true })
  const findingsBytes = Buffer.from(JSON.stringify(finding, null, 2))
  fs.writeFileSync(runPath(workspace, runId, "findings.json"), findingsBytes)
  const audit = {
    runId,
    checkedAt: "2026-12-07T12:02:00.000Z",
    pass: options.auditPass ?? true,
    verdict: {
      category: value.verdict.category,
      level: value.verdict.level,
      confidence: value.verdict.confidence,
    },
    issues: [],
  }
  const auditBytes = Buffer.from(JSON.stringify(audit, null, 2))
  fs.writeFileSync(path.join(workspace, auditPath), auditBytes)
  return {
    reportEvidence: reportEvidenceFromResult(
      { ok: true, runId, reportPath, reportJsonPath },
      "diagnosis",
      workspace,
    )!,
    auditEvidence: auditEvidenceFromResult(
      { ok: true, runId, pass: options.auditPass ?? true, auditPath },
      workspace,
    )!,
  }
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    kind: "diagnosis",
    summary: "done",
    runId,
    verdict: { ...report.verdict },
    reportPath,
    reportJsonPath,
    reportHash: fixture?.reportEvidence.reportHash,
    evidence: [],
    gaps: report.gaps,
    findings: [],
    nextSteps: [],
    ...overrides,
  }
}

let fixture: { reportEvidence: TaskReportEvidence; auditEvidence: TaskAuditEvidence }

beforeAll(() => {
  fixture = writeFixture()
})

afterAll(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe("validateTaskFinalize", () => {
  it("chat 保留 triage 旁路，不需要报告或 audit", () => {
    expect(validateTaskFinalize({ kind: "chat", summary: "你好" }, {}, { workspace })).toEqual([])
    expect(validateTaskFinalize({ kind: "chat", summary: "你好" }, { mode: "FAILED" }, { workspace }))
      .toContain("chat:only-triage")
  })

  it("合法 diagnosis：保存回执、当前 hash、audit pass 与 verdict 一致时通过", () => {
    expect(validateTaskFinalize(input(), fixture, { workspace })).toEqual([])
  })

  it("缺 runId/report/hash/audit 均拒绝", () => {
    expect(validateTaskFinalize(input({ runId: undefined }), fixture, { workspace })).toContain("runId:invalid")
    expect(validateTaskFinalize(input({ reportPath: undefined }), fixture, { workspace })).toContain("reportPath:finalize-mismatch")
    expect(validateTaskFinalize(input({ reportJsonPath: undefined }), fixture, { workspace })).toContain("reportJsonPath:missing")
    expect(validateTaskFinalize(input({ reportHash: "sha256:bad" }), fixture, { workspace })).toContain("reportHash:finalize-mismatch")
    expect(validateTaskFinalize(input({ reportHash: undefined }), fixture, { workspace })).toContain("reportHash:missing")
    expect(validateTaskFinalize(input(), {
      ...fixture,
      reportEvidence: { ...fixture.reportEvidence, reportHash: "" },
    }, { workspace })).toContain("reportHash:missing")
    expect(validateTaskFinalize(input(), { reportEvidence: fixture.reportEvidence }, { workspace })).toContain("auditEvidence:missing")
    expect(validateTaskFinalize(input(), {}, { workspace })).toContain("reportEvidence:missing")
  })

  it("报告在保存后被修改、hash 陈旧时拒绝", () => {
    const file = path.join(workspace, reportPath)
    const original = fs.readFileSync(file)
    fs.appendFileSync(file, "\nmodified after save\n")
    const problems = validateTaskFinalize(input(), fixture, { workspace })
    expect(problems).toContain("report:changed-since-save")
    fs.writeFileSync(file, original)
    expect(validateTaskFinalize(input(), fixture, { workspace })).toEqual([])
  })

  it("audit fail、audit 后 findings 修改均拒绝", () => {
    const failed = writeFixture({ auditPass: false })
    expect(failed.auditEvidence).toBeUndefined()
    const problems = validateTaskFinalize(input(), {
      reportEvidence: failed.reportEvidence,
      auditEvidence: { ...fixture.auditEvidence, pass: true },
    }, { workspace })
    expect(problems).toContain("audit:failed")

    const findingsFile = runPath(workspace, runId, "findings.json")
    const original = fs.readFileSync(findingsFile)
    const changed = { ...finding, unknowns: ["changed after audit"] }
    fs.writeFileSync(findingsFile, JSON.stringify(changed, null, 2))
    expect(validateTaskFinalize(input(), fixture, { workspace })).toContain("findings:changed-since-audit")
    fs.writeFileSync(findingsFile, original)
  })

  it("finalize verdict 与报告 JSON 不一致时拒绝", () => {
    const wrong = { ...report.verdict, rootCause: "model invented root cause" }
    const problems = validateTaskFinalize(input({ verdict: wrong }), fixture, { workspace })
    expect(problems).toContain("verdict:rootCause-mismatch")
  })

  it("unsupported 只能使用确定性 unsupported 报告，不能借道 diagnosis", () => {
    const unsupportedReport: Report = {
      ...report,
      title: "hudi 任务诊断报告（该类型不可诊断）",
      engine: "hudi",
      diagnosable: false,
      ceilingReason: "unsupported",
      evidenceTier: "none",
    }
    const unsupportedRun = "20261207T120000-hudi-abcd"
    const unsupportedPath = `reports/${unsupportedRun}.md`
    const unsupportedJson = `reports/${unsupportedRun}.json`
    const unsupportedJsonReport = { ...unsupportedReport, runId: unsupportedRun }
    fs.writeFileSync(path.join(workspace, unsupportedPath), renderReport(unsupportedJsonReport))
    fs.writeFileSync(path.join(workspace, unsupportedJson), JSON.stringify(unsupportedJsonReport))
    const evidence = reportEvidenceFromResult(
      { ok: true, runId: unsupportedRun, reportPath: unsupportedPath, reportJsonPath: unsupportedJson },
      "unsupported",
      workspace,
    )!
    expect(validateTaskFinalize({
      ...input({
        kind: "unsupported",
        runId: unsupportedRun,
        verdict: unsupportedJsonReport.verdict,
        reportPath: unsupportedPath,
        reportJsonPath: unsupportedJson,
        reportHash: evidence.reportHash,
        gaps: unsupportedJsonReport.gaps,
      }),
    }, { reportEvidence: evidence }, { workspace })).toEqual([])
    expect(validateTaskFinalize(input(), { reportEvidence: evidence, auditEvidence: fixture.auditEvidence }, { workspace }))
      .toContain("reportType:diagnosis-required")
  })

  it("报告路径越界或 finalize 临时指定其他 auditPath 均拒绝", () => {
    expect(validateTaskFinalize(input({ reportPath: "../outside.md" }), fixture, { workspace }))
      .toContain("reportPath:finalize-mismatch")
    expect(validateTaskFinalize(input({ auditPath: ".diag/runs/other/audit.json" }), fixture, { workspace }))
      .toContain("auditPath:finalize-mismatch")
    expect(validateTaskFinalize(input(), {
      ...fixture,
      reportEvidence: { ...fixture.reportEvidence, reportPath: "../outside.md" },
    }, { workspace })).toContain("reportPath:outside-workspace")
  })
})
