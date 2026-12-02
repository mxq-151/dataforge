/**
 * dw-dev 套件测试：契约覆盖/ruleId、四向校验、写回门禁与回滚。
 * 运行：npm run test:agentkit
 */
import { describe, expect, it } from "vitest"
import { alignSpec, type AlignContext } from "./align"
import { applyModel, computeContractHash, emptyContract, freezeContract, validateContract } from "./contract"
import { generateCode } from "./codegen"
import { generateDdl } from "./ddl"
import { runChecks } from "./check"
import { buildModel } from "./model"
import { buildWritebackPlan, classifyEntityType, executeWriteback, type WritebackClient } from "./writeback"
import { renderDesignDoc } from "./doc"
import { buildDwHandoff } from "./finalize"
import type { DwContract, HandoffProposal, RequirementSpec, WritebackUnit } from "./types"

const spec: RequirementSpec = {
  schemaVersion: "req-spec/1.0",
  specId: "SPEC-SALES-1",
  specVersion: 3,
  requirement: { businessName: "销售域", domainCodes: ["sales"] },
  binding: { contentHash: "sha256:content", schemaRelease: "schema-v7" },
  metrics: [
    {
      id: "M-1",
      name: "GMV",
      code: "gmv",
      assetId: "metric:dw/gmv",
      unit: "元",
      source: { table: "dw.orders", fields: ["pay_amount"], assetIds: ["table:dw/_unset/dw/orders/pay_amount"] },
      computation: { kind: "agg", fn: "sum", formula: "SUM(pay_amount)" },
      timeBinding: { grain: "day" },
    },
    {
      id: "M-2",
      name: "订单数",
      code: "order_cnt",
      assetId: "metric:dw/order_cnt",
      unit: "单",
      source: { table: "dw.orders", fields: ["order_id"] },
      computation: { formula: "COUNT(DISTINCT order_id)" },
      timeBinding: { grain: "day" },
    },
  ],
  cleaningRules: [
    {
      id: "C-1",
      name: "补齐支付金额",
      assetId: "cleaning:dw/orders/fillpay/v1",
      proposedId: "cleaning:dw/orders/fillpay/v1",
      target: { table: "dw.orders", fields: ["pay_amount"] },
      phase: "fill-missing-nonkey",
      action: "fill-missing",
      idempotency: "idempotent",
      materialization: "materialized",
      params: { method: "zero" },
      outputTable: "dwd_sales_orders",
    },
  ],
  qualityRules: [
    {
      id: "Q-1",
      ruleType: "NOT_NULL",
      assetId: "quality:dw/q1",
      proposedId: "quality:dw/q1",
      severity: "P0",
      targets: [{ kind: "field", assetId: "metric:dw/gmv" }],
    },
  ],
  freshness: [
    {
      id: "F-1",
      appliesTo: [{ kind: "table", assetId: "table:dw/_unset/dw/dws_sales_d" }],
      refresh: "daily",
      latency: { target: "T+1" },
      availabilityWindow: { timezone: "Asia/Shanghai" },
      dependsOnTasks: [],
    },
  ],
  delivery: [{ id: "D-1", name: "sales_daily", layerCode: "ads", metrics: ["M-1", "M-2"], assetId: "delivery:sales/daily" }],
  acceptance: [{ id: "A-1", name: "GMV 与财务对账" }],
  openQuestions: [{ id: "S-1", question: "退款是否冲减 GMV", blocking: false, proposedId: "question:dw/s1" }],
}

const context: AlignContext = {
  tables: [
    {
      assetId: "table:dw/_unset/dw/orders",
      db: "dw",
      name: "orders",
      fields: [
        { column: "dt", type: "STRING" },
        { column: "order_id", type: "STRING" },
        { column: "pay_amount", type: "DECIMAL(20,2)" },
      ],
    },
  ],
  metrics: [
    {
      assetId: "metric:dw/gmv",
      code: "gmv",
      unit: "元",
      sourceTables: ["dw.orders"],
      sourceFields: [{ table: "dw.orders", column: "pay_amount" }],
    },
    {
      assetId: "metric:dw/order_cnt",
      code: "order_cnt",
      unit: "单",
      sourceTables: ["dw.orders"],
      sourceFields: [{ table: "dw.orders", column: "order_id" }],
    },
  ],
  joins: [],
}

const proposals: HandoffProposal[] = [
  { reqRef: "C-1", kind: "cleaning", proposedId: "cleaning:dw/orders/fillpay/v1", status: "not-pushed" },
  { reqRef: "Q-1", kind: "quality", proposedId: "quality:dw/q1", status: "not-pushed" },
  { reqRef: "S-1", kind: "question", proposedId: "question:dw/s1", status: "not-pushed" },
]

function buildFixture(): { contract: DwContract; spec: RequirementSpec; context: AlignContext } {
  const skeleton = emptyContract({
    contractId: "DW-sales-1",
    source: {
      handoffId: "H-1",
      runId: "req-run-1",
      specId: spec.specId ?? "SPEC-SALES-1",
      specVersion: spec.specVersion ?? 1,
      specHash: "sha256:spec",
      docHash: "sha256:doc",
      contentHash: "sha256:content",
      schemaRelease: "schema-v7",
      publishVersionRef: "run",
    },
    scope: { businessName: "销售域", domainCodes: ["sales"], targetDatabase: "dw_sales", targetEngine: "spark" },
  })
  const alignment = alignSpec(spec, context, "sales")
  const withBindings: DwContract = {
    ...skeleton,
    sourceBindings: alignment.sourceBindings,
    metricBindings: alignment.metricBindings,
    cleaningBindings: alignment.cleaningBindings,
    qualityBindings: alignment.qualityBindings,
    freshnessBindings: alignment.freshnessBindings,
    deliveryObjects: alignment.deliveryObjects,
    joins: alignment.joins,
    gaps: alignment.gaps,
  }
  const model = buildModel(withBindings, context, { domain: "sales", targetDatabase: "dw_sales" })
  return { contract: freezeContract(applyModel(withBindings, model.model)), spec, context }
}

function artifacts(contract: DwContract) {
  const ddl = generateDdl(contract, { root: "/tmp/dw", dir: "/tmp/dw/ddl", dialect: "spark" })
  const code = generateCode(contract, { engine: "spark-sql", dir: "/tmp/dw/code" })
  return {
    ddlFiles: ddl.map((file) => ({ tableId: file.tableId, content: file.content })),
    codeFiles: code.map((file) => ({ taskId: file.taskId, content: file.content })),
  }
}

describe("dw-contract 覆盖与 ruleId", () => {
  it("完整绑定通过并冻结哈希稳定", () => {
    const { contract } = buildFixture()
    expect(contract.status).toBe("frozen")
    expect(contract.trace.contractHash).toBe(computeContractHash(contract))
    const result = validateContract(contract, spec)
    expect(result.issues.filter((issue) => issue.severity === "blocker")).toEqual([])
    expect(result.coverage.bound).toBe(result.coverage.reqItems)
    expect(result.coverage.reqItems).toBe(7)
  })

  it("C/Q 缺 ruleId 或 ruleId 与条目不一致阻断", () => {
    const { contract } = buildFixture()
    const broken: DwContract = {
      ...contract,
      cleaningBindings: contract.cleaningBindings.map((binding) => ({ ...binding, ruleId: "" })),
      qualityBindings: contract.qualityBindings.map((binding) => ({ ...binding, ruleId: "Q-9" })),
    }
    const codes = validateContract(broken, spec).issues.filter((issue) => issue.severity === "blocker").map((issue) => issue.code)
    expect(codes).toContain("E_RULEID_UNBOUND")
  })

  it("未覆盖的 spec 条目阻断（E_CONTRACT_COVERAGE_GAP）", () => {
    const { contract } = buildFixture()
    const broken: DwContract = { ...contract, deliveryObjects: [] }
    const codes = validateContract(broken, spec).issues.filter((issue) => issue.severity === "blocker").map((issue) => issue.code)
    expect(codes).toContain("E_CONTRACT_COVERAGE_GAP")
  })

  it("孤立 target table 阻断（E_CONTRACT_ORPHAN）", () => {
    const { contract } = buildFixture()
    const orphan = {
      ...contract.targetTables[1],
      tableId: "table:dw_sales/orphan",
      name: "dws_sales_orphan",
      reqRefs: ["M-1"],
    }
    const broken: DwContract = { ...contract, targetTables: [...contract.targetTables, orphan] }
    const codes = validateContract(broken, spec).issues.filter((issue) => issue.severity === "blocker").map((issue) => issue.code)
    expect(codes).toContain("E_CONTRACT_ORPHAN")
  })
})

describe("G1 源字段绑定", () => {
  it("源字段不存在 → E_SOURCE_FIELD_MISSING 阻断该指标", () => {
    const missing: AlignContext = {
      ...context,
      tables: context.tables?.map((table) => ({
        ...table,
        fields: (table.fields ?? []).filter((field) => field.column !== "pay_amount"),
      })),
    }
    const alignment = alignSpec(spec, missing, "sales")
    const codes = alignment.issues.filter((issue) => issue.severity === "blocker").map((issue) => issue.code)
    expect(codes).toContain("E_SOURCE_FIELD_MISSING")
    expect(alignment.metricBindings.find((binding) => binding.reqRef === "M-1")?.status).toBe("UNRESOLVED")
  })
})

describe("四向一致性", () => {
  it("DDL + 代码由契约生成后校验通过", () => {
    const { contract } = buildFixture()
    const result = runChecks({ contract, spec, proposals, ...artifacts(contract) })
    expect(result.blockers).toEqual([])
    expect(result.pass).toBe(true)
  })

  it("handoff.proposals[] 缺 C/Q/S 覆盖阻断", () => {
    const { contract } = buildFixture()
    const result = runChecks({
      contract,
      spec,
      proposals: proposals.filter((proposal) => proposal.reqRef !== "S-1"),
      ...artifacts(contract),
    })
    expect(result.pass).toBe(false)
    expect(result.blockers.map((issue) => issue.code)).toContain("E_HANDOFF_PROPOSALS_GAP")
  })

  it("DDL 多列/类型漂移阻断", () => {
    const { contract } = buildFixture()
    const { ddlFiles, codeFiles } = artifacts(contract)
    const drifted = ddlFiles.map((file, index) =>
      index === 0 ? { ...file, content: file.content.replace(/\n\)\n/, "\n, hack_col STRING\n)\n") } : file,
    )
    const result = runChecks({ contract, spec, ddlFiles: drifted, codeFiles })
    expect(result.pass).toBe(false)
    expect(result.blockers.map((issue) => issue.code)).toContain("E_DDL_DRIFT")
  })

  it("代码读取 contract 之外的表阻断", () => {
    const { contract } = buildFixture()
    const { ddlFiles, codeFiles } = artifacts(contract)
    const drifted = codeFiles.map((file, index) =>
      index === 0 ? { ...file, content: file.content.replace("FROM dw_sales.", "FROM dw_sales.hacked JOIN dw_sales.") } : file,
    )
    const result = runChecks({ contract, spec, ddlFiles, codeFiles: drifted })
    expect(result.pass).toBe(false)
    expect(result.blockers.map((issue) => issue.code)).toContain("E_CODE_EXTRA_REF")
  })

  it("代码公式漂移阻断", () => {
    const { contract } = buildFixture()
    const { ddlFiles, codeFiles } = artifacts(contract)
    const drifted = codeFiles.map((file) => ({
      ...file,
      content: file.content.replace("SUM(pay_amount)", "SUM(pay_amount * 2)"),
    }))
    const result = runChecks({ contract, spec, ddlFiles, codeFiles: drifted })
    expect(result.pass).toBe(false)
    expect(result.blockers.map((issue) => issue.code)).toContain("E_CODE_DRIFT")
  })
})

describe("设计文档与 handoff v1", () => {
  it("9 章齐全且含契约哈希", () => {
    const { contract } = buildFixture()
    const doc = renderDesignDoc(contract, spec, { tests: ["dw/sales/tests/x.test.sql"] })
    for (let index = 1; index <= 9; index += 1) {
      expect(doc).toContain(`## ${index}.`)
    }
    expect(doc).toContain(contract.trace.contractHash ?? "")
    expect(doc).toContain("回滚")
  })

  it("handoff v1 含覆盖度与写回状态", () => {
    const { contract } = buildFixture()
    const handoff = buildDwHandoff({
      contract,
      spec,
      run: {
        version: 1,
        kit: "dw-dev",
        runId: "dw-run-1",
        createdAt: "now",
        updatedAt: "now",
        stage: "G7",
        status: "completed",
        handoffId: "H-1",
        sourceRunId: "req-run-1",
        requirement: {
          specId: "SPEC-SALES-1",
          specVersion: 3,
          specPath: "/tmp/spec.json",
          specHash: "sha256:spec",
          docPath: "/tmp/doc.md",
          docHash: "sha256:doc",
          businessName: "销售域",
          domainCodes: ["sales"],
        },
        publishVersion: 7,
        artifactRoot: "/tmp/dw/sales",
        stages: {},
        warnings: [],
        blockers: [],
        contractPath: "/tmp/dw/sales/dw-contract.json",
      },
      deliverables: { designDoc: "/tmp/doc.md", ddl: ["/tmp/a.sql"], code: ["/tmp/a.sql"], tests: [] },
      writeback: { mode: "mixed", manifestPath: "/tmp/m.json", receiptPath: "/tmp/r.json", pendingApproval: 2 },
    })
    expect(handoff.version).toBe(1)
    expect(handoff.kit).toBe("dw-dev")
    expect((handoff.coverage as { reqItems: number }).reqItems).toBe(7)
    expect((handoff.writeback as { pendingApproval: number }).pendingApproval).toBe(2)
    expect(String(JSON.stringify(handoff))).not.toContain("publishVersion\":7")
  })
})

describe("写回门禁", () => {
  it("分类：Metric 永远 deny，任务/血缘 machine-commit", () => {
    expect(classifyEntityType("Metric")).toBe("deny")
    expect(classifyEntityType("BusinessEntity")).toBe("deny")
    expect(classifyEntityType("DataTask")).toBe("machine-commit")
    expect(classifyEntityType("LineageEdge")).toBe("machine-commit")
    expect(classifyEntityType("SourceEntity")).toBe("draft")
  })

  it("contract.writebackPlan 中的 Metric 单元被排除（E_WRITEBACK_DENIED）", () => {
    const { contract } = buildFixture()
    const poisoned: DwContract = {
      ...contract,
      writebackPlan: [{ assetId: "metric:dw/gmv", entityType: "Metric", payload: { name: "gmv" } }],
    }
    const plan = buildWritebackPlan({ contract: poisoned, spec, proposals, options: { mode: "mixed" } })
    expect(plan.manifest.units.some((unit) => unit.entityType === "Metric")).toBe(false)
    expect(plan.manifest.excluded.some((item) => item.code === "E_WRITEBACK_DENIED")).toBe(true)
  })

  it("重复写回同内容 → skip（幂等）", () => {
    const { contract } = buildFixture()
    const first = buildWritebackPlan({ contract, spec, proposals, options: { mode: "mixed" } })
    const publishedAssets = Object.fromEntries(
      first.manifest.units.map((unit) => [unit.assetId, { contentHash: unit.contentHash }]),
    )
    const second = buildWritebackPlan({ contract, spec, proposals, options: { mode: "mixed", publishedAssets } })
    expect(second.blockers).toEqual([])
    expect(second.manifest.units.every((unit) => unit.action === "skip")).toBe(true)
  })

  it("proposals 缺 C/Q 覆盖即阻断（E_HANDOFF_PROPOSALS_GAP）", () => {
    const { contract } = buildFixture()
    const { manifest, blockers } = buildWritebackPlan({
      contract,
      spec,
      proposals: proposals.filter((proposal) => proposal.reqRef !== "C-1"),
      options: { mode: "mixed" },
    })
    expect(blockers.map((issue) => issue.code)).toContain("E_HANDOFF_PROPOSALS_GAP")
    expect(manifest.precheck.schema).toBe("pass")
  })

  it("C/Q 写回单元带 ruleId；published proposal 只读绑定", () => {
    const { contract } = buildFixture()
    const plan = buildWritebackPlan({
      contract,
      spec,
      proposals: proposals.map((proposal) => (proposal.reqRef === "Q-1" ? { ...proposal, status: "published", assetId: "quality:dw/q1" } : proposal)),
      options: { mode: "mixed" },
    })
    const qualityUnit = plan.manifest.units.find((unit) => unit.entityType === "QualityRule")
    expect(qualityUnit).toBeUndefined()
    expect(plan.manifest.excluded.some((item) => item.ruleId === "Q-1" && item.code === "E_WRITEBACK_BIND_ONLY")).toBe(true)
    const cleaningUnits = plan.manifest.units.filter((unit) => unit.entityType === "CleaningVersion" || unit.entityType === "CleaningRule")
    expect(cleaningUnits.every((unit) => unit.ruleId === "C-1")).toBe(true)
    expect(plan.blockers).toEqual([])
  })

  it("已发布语义资产内容不同 → 冲突阻断，不覆盖", () => {
    const { contract } = buildFixture()
    const plan = buildWritebackPlan({
      contract,
      spec,
      proposals,
      options: { mode: "mixed", publishedAssets: { "table:dw_sales/dws_sales_d": { contentHash: "sha256:old" } } },
    })
    expect(plan.blockers.map((issue) => issue.code)).toContain("E_WRITEBACK_CONFLICT")
    expect(plan.manifest.precheck.conflict).toBe("fail")
  })

  it("执行时 confirm=false 不写；失败回滚本批 draft", async () => {
    const { contract } = buildFixture()
    const plan = buildWritebackPlan({ contract, spec, proposals, options: { mode: "mixed" } })
    const calls: string[] = []
    let created = 0
    const client: WritebackClient = {
      async createDraft(unit: WritebackUnit) {
        created += 1
        if (created === 2) throw new Error("boom")
        calls.push(`draft:${unit.assetId}`)
        return { assetVersion: 1, contentHash: unit.contentHash }
      },
      async updateDraft(unit: WritebackUnit) {
        calls.push(`update:${unit.assetId}`)
        return { assetVersion: 2, contentHash: unit.contentHash }
      },
      async commitMachine(unit: WritebackUnit) {
        calls.push(`commit:${unit.assetId}`)
        return { assetVersion: 1, contentHash: unit.contentHash }
      },
      async discardDraft(assetId: string) {
        calls.push(`discard:${assetId}`)
      },
    }
    const refused = await executeWriteback({ manifest: plan.manifest, contract, client, confirm: false })
    expect(refused.ok).toBe(false)
    expect(calls).toEqual([])

    const failed = await executeWriteback({ manifest: plan.manifest, contract, client, confirm: true })
    expect(failed.ok).toBe(false)
    expect(failed.code).toBe("E_WRITEBACK_PARTIAL")
    expect(failed.receipt.rollback.discardDrafts.length).toBe(1)
    expect(calls.some((call) => call.startsWith("discard:"))).toBe(true)
  })

  it("成功执行只 draft/commit，无 approve/publish 入口", async () => {
    const { contract } = buildFixture()
    const plan = buildWritebackPlan({ contract, spec, proposals, options: { mode: "mixed" } })
    const calls: string[] = []
    const client: WritebackClient = {
      async createDraft(unit: WritebackUnit) {
        calls.push(`draft:${unit.entityType}`)
        return { assetVersion: 1, contentHash: unit.contentHash }
      },
      async updateDraft(unit: WritebackUnit) {
        calls.push(`update:${unit.entityType}`)
        return { assetVersion: 1, contentHash: unit.contentHash }
      },
      async commitMachine(unit: WritebackUnit) {
        calls.push(`commit:${unit.entityType}`)
        return { assetVersion: 1, contentHash: unit.contentHash }
      },
      async discardDraft(assetId: string) {
        calls.push(`discard:${assetId}`)
      },
    }
    const result = await executeWriteback({ manifest: plan.manifest, contract, client, confirm: true })
    expect(result.ok).toBe(true)
    expect(calls.filter((call) => /approve|publish/i.test(call))).toEqual([])
    expect(result.receipt.summary.drafted).toBeGreaterThan(0)
    expect(result.receipt.summary.committed).toBeGreaterThan(0)
  })
})
