import { describe, expect, it } from "vitest"
import { renderSpecDoc, renderSpecHeader } from "./spec-render"
import { lintSpecDoc } from "./spec-doc-lint"
import { emptySpec, type ReqSpec } from "./spec"
import { DOC_OUTLINE } from "./constants"

function specFixture(): ReqSpec {
  const spec = emptySpec({
    specId: "REQ-sales-20261202-a1b2",
    requirement: {
      title: "销售渠道经营分析需求",
      businessName: "销售",
      domainCodes: ["sales"],
      userRequirement: "按渠道分析成交总额",
      requestedBy: "user",
      createdAt: "2026-12-02T10:00:00+08:00",
    },
    binding: {
      publishVersionRef: "run",
      contentHash: "sha256:abc",
      schemaRelease: "v1.22",
      assetCount: 9,
      retrieval: { status: "HIT", terms: ["销售"], counts: { table: 2, metric: 1 }, relaxed: false },
    },
  })
  spec.metrics.push({
    id: "M-1",
    assetId: "metric:dw/gmv",
    status: "existing",
    indicatorKind: "atomic",
    code: "GMV",
    name: "成交总额",
    caliber: "支付成功订单金额之和",
    computation: { kind: "agg", fn: "sum", formula: null, operands: null, nullHandling: "exclude" },
    source: { table: "orders", fields: ["amount"], assetIds: [] },
    timeBinding: { eventTimeField: "dt", grain: "day", timezone: "Asia/Shanghai", window: null, partitionField: "dt" },
    dimensions: [],
    unit: "元",
    additivity: "additive",
    direction: "higher_better",
    refresh: "daily",
    provenance: { source: "ontology", basis: ["metric:dw/gmv"], confidence: "high" },
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.cleaningRules.push({
    id: "C-1",
    assetId: null,
    proposedId: "cleaning:dw/orders/CLN_001/v1",
    status: "proposed",
    ruleCode: "CLN_001",
    phase: "fill-missing-nonkey",
    action: "fill-missing",
    target: { table: "orders", fields: ["amount"], assetIds: [] },
    scope: "field",
    params: { value: 0 },
    idempotency: "idempotent",
    materialization: "logical",
    provenance: { source: "user", basis: ["用户要求"], confidence: "high" },
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.qualityRules.push({
    id: "Q-1",
    assetId: null,
    proposedId: "quality:dw/GMV_CHECK",
    status: "proposed",
    ruleType: "RANGE",
    targets: [{ kind: "Metric", ref: "M-1" }],
    severity: "P0",
    expression: "gmv >= 0",
    threshold: null,
    remediation: "告警",
    trigger: "periodic",
    provenance: { source: "user", basis: ["用户要求"], confidence: "high" },
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.freshness.push({
    id: "F-1",
    appliesTo: [{ kind: "Metric", ref: "M-1" }],
    refresh: "daily",
    latency: { target: "T+1", deadlineLocalTime: "08:00", maxDelayMinutes: 480 },
    partitionField: "dt",
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.delivery.push({
    id: "D-1",
    assetId: null,
    proposedId: "delivery:dw/sales",
    status: "proposed",
    name: "销售看板",
    layerCode: "ads",
    deliveredTables: ["dw.orders"],
    metrics: ["M-1"],
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.acceptance.push({
    id: "A-1",
    criterion: "GMV 与源表日汇总一致",
    target: "误差 < 0.1%",
    priority: "P0",
    verification: "对账",
    owner: "销售数据组",
    metrics: ["M-1"],
    delivery: ["D-1"],
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.openQuestions.push({
    id: "S-1",
    question: "渠道维度是否需要拆分线上线下？",
    category: "scope",
    blocking: false,
    affects: ["M-1"],
    status: "open",
    source: "user",
  })
  return spec
}

describe("spec 渲染 9 章", () => {
  it("固定 9 章标题、锚点 ID 与文档头（不出现发布版号）", () => {
    const spec = specFixture()
    const doc = renderSpecDoc(spec, { specHash: "sha256:spec", generatedAt: "2026-12-02T10:10:00+08:00" })
    for (const [index, title] of [
      "需求背景",
      "可分析场景",
      "数据指标",
      "数据范围与加工逻辑",
      "数据时效要求",
      "数据输出方式",
      "质量检查要求",
      "优先级与验收标准",
      "待确认问题",
    ].entries()) {
      expect(doc).toContain(`## ${index + 1}. ${title}`)
    }
    expect(doc).toContain("specId=`REQ-sales-20261202-a1b2`")
    expect(doc).toContain("specHash=`sha256:spec`")
    expect(doc).toContain("contentHash `sha256:abc`")
    expect(doc).not.toContain("publishVersion")
    for (const id of ["M-1", "C-1", "Q-1", "F-1", "D-1", "A-1", "S-1"]) expect(doc).toContain(id)
    // 4.3.0：固定编号小节必须全部出现（写手不得增删改）
    for (const sections of Object.values(DOC_OUTLINE)) {
      for (const section of sections) expect(doc).toContain(`### ${section.id} ${section.title}`)
    }
  })

  it("renderSpecHeader 只输出标题与规格指纹块（repair 后 scope=header 最小同步）", () => {
    const spec = specFixture()
    const header = renderSpecHeader(spec, { specHash: "sha256:new", generatedAt: "2026-12-02T10:20:00+08:00" }).join("\n")
    expect(header).toContain("specVersion=1")
    expect(header).toContain("sha256:new")
    expect(header).toContain("specId=`REQ-sales-20261202-a1b2`")
    // 正文起点「## 1.」之后的内容必须由原文档保留，header 不得包含任何章节
    expect(header).not.toContain("## 1.")
    expect(header).not.toContain("## 9.")
  })

  it("文档头 specVersion/specHash 落后于 spec → E_SPEC_HASH_DRIFT（round2 漏同步形态）", () => {
    const spec = specFixture()
    spec.trace.specHash = "sha256:spec"
    const doc = renderSpecDoc(spec, { specHash: "sha256:spec" })
    expect(lintSpecDoc(doc, spec)).toEqual([])

    const staleVersion = doc.replace("specVersion=1", "specVersion=8")
    expect(lintSpecDoc(staleVersion, spec).some((item) => item.code === "E_SPEC_HASH_DRIFT")).toBe(true)

    const staleHash = doc.replace("specHash=`sha256:spec`", "specHash=`sha256:old`")
    const drift = lintSpecDoc(staleHash, spec).find((item) => item.code === "E_SPEC_HASH_DRIFT")!
    expect(drift.message).toContain("scope: \"header\"")
  })

  it("spec 与渲染文档零漂移", () => {
    const spec = specFixture()
    const doc = renderSpecDoc(spec, { specHash: "sha256:spec" })
    expect(lintSpecDoc(doc, spec)).toEqual([])
  })

  it("表格关键单元格被改动 → E_SPEC_CELL_DRIFT；删行 → E_SPEC_ROW_MISSING", () => {
    const spec = specFixture()
    const doc = renderSpecDoc(spec, { specHash: "sha256:spec" })
    const drifted = doc.replace("| M-1 | 成交总额 |", "| M-1 | 成交额 |")
    expect(lintSpecDoc(drifted, spec).some((item) => item.code === "E_SPEC_CELL_DRIFT")).toBe(true)

    const removed = doc
      .split("\n")
      .filter((line) => !line.startsWith("| M-1 |"))
      .join("\n")
    expect(lintSpecDoc(removed, spec).some((item) => item.code === "E_SPEC_ROW_MISSING")).toBe(true)
  })

  it("章节汇总句计数不一致 → E_SPEC_COUNT_MISMATCH", () => {
    const spec = specFixture()
    const doc = renderSpecDoc(spec, { specHash: "sha256:spec" }).replace("本章共 1 个指标", "本章共 3 个指标")
    expect(lintSpecDoc(doc, spec).some((item) => item.code === "E_SPEC_COUNT_MISMATCH")).toBe(true)
  })
})
