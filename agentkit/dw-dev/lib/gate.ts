/**
 * G3 门禁：产物存在性、代码头、设计文档章节、契约与数据集一致性、阻断问题。
 *
 * 判定只使用磁盘上的实际产物与契约，不信任工具调用的入参；`pass=true` 才会被
 * dw-check 写成 `stages.G3.status=passed`，进而冻结 contracts/。
 */
import fs from "node:fs"
import type { OntologyDataset } from "../../shared/lib/dataset"
import type { DeliveryContract } from "./contract"
import { headerMissing } from "./ddl"

export type GateArtifacts = {
  contractPath?: string
  ddlPaths?: string[]
  etlPath?: string
  designDocPath?: string
}

export type GraphCheck =
  | { status: "ok"; violations: string[] }
  | { status: "unavailable"; message: string }

export type GateInput = {
  contract: DeliveryContract
  dataset: OntologyDataset
  artifacts: GateArtifacts
  graph?: GraphCheck
}

export type GateResult = {
  pass: boolean
  blockers: string[]
  warnings: string[]
  checks: Record<string, "pass" | "fail" | "warn">
}

const DESIGN_SECTIONS = 6

function checkDataset(dataset: OntologyDataset, blockers: string[], warnings: string[]): void {
  if (!dataset.usable || dataset.integrity !== "ok") {
    blockers.push(`E_DATASET_UNUSABLE: 发布版 v${dataset.publishVersion} 完整性断言未通过`)
  }
  if (dataset.status === "unknown") {
    blockers.push(`E_DATASET_UNGATED: 数据集状态 unknown（manifest 缺失或门禁阻断），不能冻结契约`)
  } else if (dataset.status === "partial") {
    warnings.push(`E_DATASET_PARTIAL: 数据集为 partial，产物需标注未验证范围：${
      dataset.manifest?.unverifiedScope.join("、") || "见 manifest"
    }`)
  }
  for (const issue of dataset.issues) {
    if (issue.severity === "warning") warnings.push(`${issue.code}: ${issue.message}`)
  }
}

function checkContract(contract: DeliveryContract, dataset: OntologyDataset, blockers: string[], warnings: string[]): void {
  if (contract.publishVersion !== dataset.publishVersion) {
    blockers.push(`E_CONTRACT_STALE: 契约发布版 v${contract.publishVersion} 与当前数据集 v${dataset.publishVersion} 不一致`)
  }
  if (contract.contentHash !== dataset.contentHash) {
    blockers.push(`E_CONTRACT_STALE: 契约 contentHash ${contract.contentHash} 与数据集 ${dataset.contentHash} 不一致`)
  }
  for (const gap of contract.gaps) {
    if (gap.blocking) blockers.push(`${gap.code}: ${gap.question}`)
    else warnings.push(`${gap.code}: ${gap.question}`)
  }
  for (const question of contract.questions) {
    if (question.blocking) {
      blockers.push(`E_OPEN_QUESTION_BLOCKING: ${question.code ?? "Q"} ${question.question}`)
    }
  }
}

function readIfExists(file: string | undefined): string | null {
  if (!file) return null
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function checkArtifacts(
  input: GateInput,
  blockers: string[],
  warnings: string[],
  checks: GateResult["checks"],
): void {
  const { artifacts } = input
  const contractText = readIfExists(artifacts.contractPath)
  if (!contractText) {
    blockers.push(`E_ARTIFACT_MISSING: 契约文件不存在：${artifacts.contractPath ?? "(未生成)"}`)
    checks.contract = "fail"
  } else {
    checks.contract = "pass"
  }

  const ddlPaths = artifacts.ddlPaths ?? []
  if (ddlPaths.length === 0) {
    blockers.push("E_ARTIFACT_MISSING: 没有 DDL 产物")
    checks.ddl = "fail"
  } else {
    let ok = true
    for (const file of ddlPaths) {
      const text = readIfExists(file)
      if (!text) {
        blockers.push(`E_ARTIFACT_MISSING: DDL 不存在：${file}`)
        ok = false
        continue
      }
      const missing = headerMissing(text)
      if (missing.length > 0) {
        blockers.push(`E_DDL_HEADER: ${file} 缺少代码头 ${missing.join("、")}`)
        ok = false
      }
      if (!/CREATE\s+TABLE/i.test(text)) {
        blockers.push(`E_DDL_PARSE: ${file} 没有 CREATE TABLE`)
        ok = false
      }
    }
    checks.ddl = ok ? "pass" : "fail"
  }

  const etlText = readIfExists(artifacts.etlPath)
  if (!etlText) {
    blockers.push(`E_ARTIFACT_MISSING: ETL 草案不存在：${artifacts.etlPath ?? "(未生成)"}`)
    checks.etl = "fail"
  } else {
    const missing = headerMissing(etlText)
    if (missing.length > 0) {
      blockers.push(`E_ETL_HEADER: ${artifacts.etlPath} 缺少代码头 ${missing.join("、")}`)
      checks.etl = "fail"
    } else {
      checks.etl = "pass"
    }
  }

  const designText = readIfExists(artifacts.designDocPath)
  if (!designText) {
    blockers.push(`E_ARTIFACT_MISSING: 设计文档不存在：${artifacts.designDocPath ?? "(未生成)"}`)
    checks.design = "fail"
  } else {
    const missingSections: number[] = []
    for (let index = 1; index <= DESIGN_SECTIONS; index += 1) {
      if (!new RegExp(`^##\\s+${index}\\.`, "m").test(designText)) missingSections.push(index)
    }
    if (missingSections.length > 0) {
      blockers.push(`E_DESIGN_SECTION: 设计文档缺少章节 ${missingSections.join("、")}`)
      checks.design = "fail"
    } else {
      checks.design = "pass"
    }
  }

  if (input.graph) {
    if (input.graph.status === "unavailable") {
      warnings.push(`E_GRAPH_UNAVAILABLE: 图校验不可用：${input.graph.message}`)
      checks.graph = "warn"
    } else if (input.graph.violations.length > 0) {
      for (const violation of input.graph.violations) warnings.push(`E_GRAPH_VIOLATION: ${violation}`)
      checks.graph = "warn"
    } else {
      checks.graph = "pass"
    }
  }
}

export function runGate(input: GateInput): GateResult {
  const blockers: string[] = []
  const warnings: string[] = []
  const checks: GateResult["checks"] = {}
  checkDataset(input.dataset, blockers, warnings)
  checkContract(input.contract, input.dataset, blockers, warnings)
  checkArtifacts(input, blockers, warnings, checks)
  return {
    pass: blockers.length === 0,
    blockers: [...new Set(blockers)],
    warnings: [...new Set(warnings)],
    checks,
  }
}
