/**
 * dw-dev 3.0.0 的固定路径、版本与命名常量。
 *
 * 产物目录（相对工作区）：`dw/{domain}/`；证据与 run 状态落机器级 procs
 * `~/.dataforge/<host>/procs/<project>/runs/<runId>/dw-dev/`，与 req-doc 同布局，
 * 便于 guard 的 G3 冻结判定直接读取 `dw-dev/state.json`。
 */
import path from "node:path"
import { kitRoot, procsRoot, runRoot } from "../../shared/lib/procs"

export const KIT_VERSION = "3.0.0"
export const CONTRACT_SCHEMA_VERSION = "dw-contract/1.0"
export const WRITEBACK_MANIFEST_SCHEMA = "dw-writeback-manifest/1.0"
export const WRITEBACK_RECEIPT_SCHEMA = "dw-writeback-receipt/1.0"
export const DW_HANDOFF_VERSION = 1

export const DW_STATE_DIR = ".dwagent"
export const DW_ARTIFACT_DIR = "dw"

export const LAYERS = ["ods", "dwd", "dws", "ads", "dim", "dqc"] as const
export type Layer = (typeof LAYERS)[number]

export const ALLOWED_WRITEBACK_TYPES = [
  "SourceEntity",
  "SourceField",
  "DataTask",
  "LineageEdge",
  "DeliveryObject",
  "QualityRule",
  "CleaningVersion",
  "CleaningRule",
  "OpenQuestion",
] as const
export type WritebackEntityType = (typeof ALLOWED_WRITEBACK_TYPES)[number]

/** 确定性派生资产：允许 machine-commit；其余语义资产只能 draft。 */
export const MACHINE_COMMIT_TYPES = new Set(["DataTask", "LineageEdge"])

/** 明确禁止写回的实体类型（命中即排除并记 E_WRITEBACK_DENIED）。 */
export const FORBIDDEN_WRITEBACK_TYPES = new Set([
  "Metric",
  "BusinessEntity",
  "BusinessRelation",
  "BusinessDomain",
  "BusinessTerm",
  "Requirement",
  "AcceptanceItem",
])

export function safeDirName(value: string): string {
  const cleaned = String(value ?? "")
    .trim()
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
  return cleaned || "dw"
}

export function artifactRoot(root: string, domain: string): string {
  return path.join(root, DW_ARTIFACT_DIR, safeDirName(domain))
}

export function contractPath(root: string, domain: string): string {
  return path.join(artifactRoot(root, domain), "dw-contract.json")
}

export function ddlDir(root: string, domain: string): string {
  return path.join(artifactRoot(root, domain), "ddl")
}

export function codeDir(root: string, domain: string): string {
  return path.join(artifactRoot(root, domain), "code")
}

export function testsDir(root: string, domain: string): string {
  return path.join(artifactRoot(root, domain), "tests")
}

export function designDocPath(root: string, domain: string): string {
  return path.join(artifactRoot(root, domain), `${safeDirName(domain)}_数仓设计.md`)
}

export function writebackDir(root: string, domain: string): string {
  return path.join(artifactRoot(root, domain), "writeback")
}

export function dwEvidenceDir(root: string, runId: string): string {
  return path.join(kitRoot(root, runId, "dw-dev"), "evidence")
}

export function dwRunFile(root: string, runId: string): string {
  return path.join(runRoot(root, runId), "run.json")
}

export function dwStateFile(root: string): string {
  return path.join(procsRoot(root), "dw-dev", "state.json")
}

/** 下游 handoff v1：req-doc / dw-dev 共用 procs 根，按 kit 分目录。 */
export function dwHandoffPath(root: string): string {
  return path.join(procsRoot(root), "dw-dev", "handoff.json")
}
