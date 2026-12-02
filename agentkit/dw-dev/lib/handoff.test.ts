/** G0 handoff v3 校验与发布版解析（含“缺版本必须报错、不得回落”）。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { computeSpecHash, intakeHandoff, sha256File, type IntakeInput } from "./handoff"
import type { HandoffV3, RequirementSpec } from "./types"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const spec: RequirementSpec = {
  schemaVersion: "req-spec/1.0",
  specId: "SPEC-H-1",
  specVersion: 1,
  requirement: { businessName: "销售域", domainCodes: ["sales"] },
  binding: { contentHash: "sha256:content" },
  metrics: [
    {
      id: "M-1",
      name: "GMV",
      code: "gmv",
      assetId: "metric:dw/gmv",
      source: { table: "dw.orders", fields: ["pay_amount"] },
      computation: { formula: "SUM(pay_amount)" },
    },
  ],
  cleaningRules: [{ id: "C-1", proposedId: "cleaning:dw/c1", target: { table: "dw.orders", fields: ["pay_amount"] }, action: "fill-missing", phase: "fill-missing-nonkey" }],
  qualityRules: [{ id: "Q-1", proposedId: "quality:dw/q1", ruleType: "NOT_NULL", severity: "P1", targets: [{ assetId: "metric:dw/gmv" }] }],
  freshness: [],
  delivery: [],
  acceptance: [],
  openQuestions: [{ id: "S-1", question: "退款是否冲减 GMV", proposedId: "question:dw/s1" }],
}

function makeHandoff(overrides: Partial<HandoffV3> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-handoff-"))
  dirs.push(dir)
  const specPath = path.join(dir, "requirement-spec.json")
  const docPath = path.join(dir, "需求文档.md")
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2))
  fs.writeFileSync(docPath, "# 需求\n")
  const handoff: HandoffV3 = {
    version: 3,
    kit: "req-doc",
    handoffId: "H-1",
    runId: "req-run-1",
    requirement: {
      specId: spec.specId ?? "SPEC-H-1",
      specVersion: spec.specVersion ?? 1,
      specPath,
      specHash: computeSpecHash(spec),
      docPath,
      docHash: sha256File(docPath) ?? "",
      businessName: "销售域",
      domainCodes: ["sales"],
    },
    binding: { publishVersionRef: "run", contentHash: "sha256:content" },
    coverage: { blockingOpenQuestions: 0 },
    proposals: [
      { reqRef: "C-1", kind: "cleaning", proposedId: "cleaning:dw/c1", status: "not-pushed" },
      { reqRef: "Q-1", kind: "quality", proposedId: "quality:dw/q1", status: "not-pushed" },
      { reqRef: "S-1", kind: "question", proposedId: "question:dw/s1", status: "not-pushed" },
    ],
    readiness: { dwDev: "ready", blockers: [] },
    ...overrides,
  }
  const file = path.join(dir, "handoff.json")
  fs.writeFileSync(file, JSON.stringify(handoff, null, 2))
  return file
}

function run(handoffPath: string, extra: Partial<IntakeInput> = {}) {
  return intakeHandoff({ handoffPath, ...extra })
}

describe("handoff v3", () => {
  it("版本从 handoff 顶层读取", () => {
    const result = run(makeHandoff({ publishVersion: 7 }))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.publishVersion).toBe(7)
      expect(result.publishVersionSource).toBe("handoff")
      expect(result.businessName).toBe("销售域")
    }
  })

  it("版本可从 req-doc run 状态解析", () => {
    const result = run(makeHandoff(), { resolveRunVersion: () => 9 })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.publishVersion).toBe(9)
      expect(result.publishVersionSource).toBe("req-run")
    }
  })

  it("handoff 与 run 都没有版本时明确报错，不回落当前版", () => {
    const result = run(makeHandoff(), { resolveRunVersion: () => null })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("E_HANDOFF_PUBLISH_VERSION_MISSING")
      expect(result.message).toContain("不会静默回落")
      expect(result.message).toContain("请提供版本")
    }
  })

  it("拒绝 v2", () => {
    const result = run(makeHandoff({ version: 2 }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_HANDOFF_VERSION_UNSUPPORTED")
  })

  it("proposals[] 缺 C/Q/S 覆盖即阻断", () => {
    const result = run(makeHandoff({ publishVersion: 3, proposals: [
      { reqRef: "C-1", kind: "cleaning", proposedId: "cleaning:dw/c1", status: "not-pushed" },
      { reqRef: "Q-1", kind: "quality", proposedId: "quality:dw/q1", status: "not-pushed" },
    ] }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("E_HANDOFF_PROPOSALS_GAP")
      expect(result.message).toContain("S-1")
    }
  })

  it("specHash 漂移阻断", () => {
    const handoffPath = makeHandoff({ publishVersion: 3 })
    const specPath = (JSON.parse(fs.readFileSync(handoffPath, "utf8")) as HandoffV3).requirement.specPath
    const changed = { ...spec, requirement: { ...spec.requirement, businessName: "被改动" } }
    fs.writeFileSync(specPath, JSON.stringify(changed, null, 2))
    const result = run(handoffPath)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_REQ_SPEC_DRIFT")
  })

  it("blocking OpenQuestion 阻断", () => {
    const result = run(makeHandoff({ publishVersion: 3, coverage: { blockingOpenQuestions: 1 } }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_REQ_BLOCKING_QUESTION")
  })

  it("partial 未显式接受时阻断", () => {
    const result = run(makeHandoff({ publishVersion: 3, readiness: { dwDev: "partial", blockers: [] } }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_HANDOFF_NOT_READY")
  })
})
