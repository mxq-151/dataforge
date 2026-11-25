import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { buildContract } from "./contract"
import { buildDdl, renderDdlFile } from "./ddl"
import { runGate, type GateArtifacts } from "./gate"
import { buildSpecs, renderDesignDoc, renderEtlFile } from "./spec"
import { cleanSalesDataset, salesDataset } from "./testdata"

const tempDirs: string[] = []

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-gate-"))
  tempDirs.push(dir)
  return dir
}

function artifactsFor(dataset = cleanSalesDataset()): { artifacts: GateArtifacts; contract: ReturnType<typeof buildContract> } {
  const dir = workspace()
  const contract = buildContract(dataset, dataset.domains[0], "销售")
  const build = buildDdl(contract)
  const specs = buildSpecs(contract)
  const contractPath = path.join(dir, "contracts", "销售", "contract.json")
  const etlPath = path.join(dir, "code", "销售", "etl.sql")
  const designDocPath = path.join(dir, "design-docs", "销售", "销售_数仓设计.md")
  const ddlPaths = build.tables.map((table, index) => path.join(dir, "ddl", "销售", `t${index}.sql`))
  writeJsonAtomic(contractPath, contract)
  build.tables.forEach((table, index) => writeTextAtomic(ddlPaths[index], renderDdlFile(table, contract)))
  writeTextAtomic(etlPath, renderEtlFile(contract, specs.specs))
  writeTextAtomic(designDocPath, renderDesignDoc(contract, { specs: specs.specs, ddl: build }))
  return { artifacts: { contractPath, ddlPaths, etlPath, designDocPath }, contract }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("dw-dev gate", () => {
  it("passes when artifacts, headers and design sections are all present", () => {
    const dataset = cleanSalesDataset()
    const { artifacts, contract } = artifactsFor(dataset)
    const result = runGate({ contract, dataset, artifacts })
    expect(result.blockers).toEqual([])
    expect(result.pass).toBe(true)
    expect(result.checks).toMatchObject({ contract: "pass", ddl: "pass", etl: "pass", design: "pass" })
  })

  it("blocks on a blocking open question from the ontology", () => {
    const dataset = salesDataset()
    const { artifacts, contract } = artifactsFor(dataset)
    const result = runGate({ contract, dataset, artifacts })
    expect(result.pass).toBe(false)
    expect(result.blockers.some((item) => item.startsWith("E_OPEN_QUESTION_BLOCKING"))).toBe(true)
  })

  it("blocks when the design doc is missing sections", () => {
    const dataset = cleanSalesDataset()
    const { artifacts, contract } = artifactsFor(dataset)
    writeTextAtomic(artifacts.designDocPath as string, "# 只剩标题\n\n## 1. 概览\n")
    const result = runGate({ contract, dataset, artifacts })
    expect(result.pass).toBe(false)
    expect(result.blockers.some((item) => item.startsWith("E_DESIGN_SECTION"))).toBe(true)
  })

  it("blocks on stale contracts and missing artifacts", () => {
    const dataset = cleanSalesDataset()
    const { artifacts, contract } = artifactsFor(dataset)
    const stale = { ...contract, snapshotId: "snap-old" }
    const result = runGate({ contract: stale, dataset, artifacts: { ...artifacts, etlPath: path.join(workspace(), "nope.sql") } })
    expect(result.blockers.some((item) => item.startsWith("E_CONTRACT_STALE"))).toBe(true)
    expect(result.blockers.some((item) => item.includes("ETL 草案不存在"))).toBe(true)
  })

  it("treats partial datasets as warnings and graph outages as non-blocking", () => {
    const base = cleanSalesDataset()
    const dataset = {
      ...base,
      gating: "partial" as const,
      status: "partial" as const,
      issues: [{ code: "E_UNVERIFIED_SCOPE", severity: "warning" as const, message: "1 个实体未验证" }],
    }
    const { artifacts, contract } = artifactsFor(base)
    const result = runGate({
      contract: { ...contract, datasetStatus: "partial", gating: "partial" },
      dataset,
      artifacts,
      graph: { status: "unavailable", message: "图查询超时" },
    })
    expect(result.pass).toBe(true)
    expect(result.warnings.some((item) => item.startsWith("E_DATASET_PARTIAL"))).toBe(true)
    expect(result.warnings.some((item) => item.startsWith("E_GRAPH_UNAVAILABLE"))).toBe(true)
  })
})
