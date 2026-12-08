import type { LedgerRequirement } from "../doc-ledger"

export interface RequirementCoverage {
  requirementId: string
  plannedFiles: string[]
  implementationSymbols?: string[]
}

export type CoverageIssueCode =
  | "E_LEDGER_INCOMPLETE"
  | "E_REQUIREMENT_COVERAGE"
  | "E_REQUIREMENT_ANCHOR_MISSING"
  | "E_REQUIREMENT_FILE_STALE"
  | "E_REQUIREMENT_RECEIPT_MISSING"

export interface CoverageIssue {
  code: CoverageIssueCode
  severity: "error"
  message: string
  requirementId?: string
  missing?: string[]
  unknown?: string[]
  duplicate?: string[]
  invalidFiles?: string[]
  emptyFiles?: string[]
  files?: string[]
  expectedFiles?: string[]
  ownerStage: "coding" | "app-design" | "intake"
}

export interface CoverageValidation {
  ok: boolean
  required: string[]
  changedRequired: string[]
  provided: string[]
  mappings: RequirementCoverage[]
  missing: string[]
  unknown: string[]
  duplicate: string[]
  invalidFiles: string[]
  emptyFiles: string[]
  invalidSymbols: string[]
  invalidMappings: string[]
  issues: CoverageIssue[]
}

export interface CoverageScanResult {
  ok: boolean
  required: string[]
  covered: string[]
  uncovered: CoverageIssue[]
  checkedFileHashes: Record<string, string>
}

export function ownerForRequirement(
  item: LedgerRequirement | undefined,
  files: string[] = [],
): "coding" | "app-design" {
  if (files.some(file => /^(?:python|spark-app|flink-app|plans)\//.test(file))) return "app-design"
  if (item?.type === "design" && files.length === 0) return "app-design"
  return "coding"
}
