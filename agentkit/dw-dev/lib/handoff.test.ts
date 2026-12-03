/** G0 handoff v3 校验与发布版解析（SQLite 产物版，含“缺版本必须报错、不得回落”）。 */
import fs from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { insertArtifact, upsertRun } from "../../shared/lib/runstore"
import { computeSpecHash, intakeHandoff, sha256File, type IntakeInput } from "./handoff"
import type { HandoffV3, RequirementSpec } from "./types"

const WORKSPACE_TMP = path.resolve(import.meta.dirname, "..", "..", "..", "agentkit", ".tmp")
const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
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

function makeRoot(): string {
  fs.mkdirSync(WORKSPACE_TMP, { recursive: true })
  const home = fs.mkdtempSync(path.join(WORKSPACE_TMP, "dw-handoff-"))
  homes.push(home)
  process.env.DATAFORGE_HOME = home
  const root = path.join(home, "workspace")
  fs.mkdirSync(root, { recursive: true })
  return root
}

function makeHandoff(root: string, overrides: Partial<HandoffV3> = {}): string {
  const runId = "req-run-1"
  upsertRun(root, { runId, kit: "req-doc", businessName: "销售域", modelVersion: null, status: "running" })
  const docPath = path.join(root, "requirement-docs", "销售域", "销售域_开发需求.md")
  fs.mkdirSync(path.dirname(docPath), { recursive: true })
  fs.writeFileSync(docPath, "# 需求\n")
  const specArtifact = insertArtifact(root, {
    runId,
    producer: "req-spec-write",
    kind: "spec",
    name: "requirement-spec.json",
    content: JSON.stringify(spec, null, 2),
  })
  const deliveryArtifact = insertArtifact(root, {
    runId,
    producer: "req-render",
    kind: "delivery-map",
    name: "delivery-map.json",
    content: "{}",
  })
  const handoff: HandoffV3 = {
    version: 3,
    kit: "req-doc",
    handoffId: "H-1",
    runId,
    requirement: {
      specId: spec.specId ?? "SPEC-H-1",
      specVersion: spec.specVersion ?? 1,
      specArtifactId: specArtifact?.id,
      specArtifactVersion: specArtifact?.version,
      specHash: computeSpecHash(spec),
      docPath,
      docHash: sha256File(docPath) ?? "",
      deliveryArtifactId: deliveryArtifact?.id,
      deliveryArtifactVersion: deliveryArtifact?.version,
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
  insertArtifact(root, {
    runId,
    producer: "req-finalize",
    kind: "handoff",
    name: "handoff.json",
    content: JSON.stringify(handoff, null, 2),
  })
  return root
}

function run(root: string, extra: Partial<IntakeInput> = {}) {
  return intakeHandoff({ root, reqRunId: "req-run-1", ...extra })
}

describe("handoff v3", () => {
  it("版本从 handoff 顶层读取", () => {
    const result = run(makeHandoff(makeRoot(), { publishVersion: 7 }))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.publishVersion).toBe(7)
      expect(result.publishVersionSource).toBe("handoff")
      expect(result.businessName).toBe("销售域")
    }
  })

  it("版本可从 req-doc run 状态解析", () => {
    const result = run(makeHandoff(makeRoot()), { resolveRunVersion: () => 9 })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.publishVersion).toBe(9)
      expect(result.publishVersionSource).toBe("req-run")
    }
  })

  it("handoff 与 run 都没有版本时明确报错，不回落当前版", () => {
    const result = run(makeHandoff(makeRoot()), { resolveRunVersion: () => null })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("E_HANDOFF_PUBLISH_VERSION_MISSING")
      expect(result.message).toContain("不会静默回落")
      expect(result.message).toContain("请提供版本")
    }
  })

  it("拒绝 v2", () => {
    const result = run(makeHandoff(makeRoot(), { version: 2 }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_HANDOFF_VERSION_UNSUPPORTED")
  })

  it("proposals[] 缺 C/Q/S 覆盖即阻断", () => {
    const result = run(makeHandoff(makeRoot(), { publishVersion: 3, proposals: [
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
    const root = makeRoot()
    makeHandoff(root, { publishVersion: 3, requirement: {
      specId: "SPEC-H-1",
      specVersion: 1,
      specHash: "sha256:stale",
      docPath: path.join(root, "requirement-docs", "销售域", "销售域_开发需求.md"),
      docHash: sha256File(path.join(root, "requirement-docs", "销售域", "销售域_开发需求.md")) ?? "",
      businessName: "销售域",
      domainCodes: ["sales"],
    } })
    const result = run(root)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_REQ_SPEC_DRIFT")
  })

  it("blocking OpenQuestion 阻断", () => {
    const result = run(makeHandoff(makeRoot(), { publishVersion: 3, coverage: { blockingOpenQuestions: 1 } }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_REQ_BLOCKING_QUESTION")
  })

  it("partial 未显式接受时阻断", () => {
    const result = run(makeHandoff(makeRoot(), { publishVersion: 3, readiness: { dwDev: "partial", blockers: [] } }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_HANDOFF_NOT_READY")
  })
})
