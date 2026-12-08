import { isAllowedPlanPath } from "../../../../shared/code-artifact/code-structure"
import type { DocLedger } from "../doc-ledger"
import type {
  CoverageIssue,
  CoverageValidation,
  RequirementCoverage,
} from "./types"

export function normalizeCoverageFile(file: string): string {
  return String(file ?? "").replace(/\\/g, "/").replace(/^\.\//, "")
}

function normalizeMapping(raw: unknown): RequirementCoverage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const requirementId = typeof value.requirementId === "string" ? value.requirementId.trim() : ""
  const plannedFiles = Array.isArray(value.plannedFiles)
    ? value.plannedFiles.filter((item): item is string => typeof item === "string").map(normalizeCoverageFile)
    : []
  const implementationSymbols = Array.isArray(value.implementationSymbols)
    ? value.implementationSymbols.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : undefined
  if (!requirementId) return null
  return {
    requirementId,
    plannedFiles: [...new Set(plannedFiles)],
    ...(implementationSymbols && implementationSymbols.length > 0
      ? { implementationSymbols: [...new Set(implementationSymbols.map(item => item.trim()))] }
      : {}),
  }
}

export function normalizeRequirementCoverage(raw: unknown): RequirementCoverage[] {
  if (!Array.isArray(raw)) return []
  return raw.map(normalizeMapping).filter((item): item is RequirementCoverage => item !== null)
}

/** code-plan 纯校验：必需项、未知/重复 ID、空文件和计划范围。 */
export function validateRequirementCoverage(input: {
  ledger: DocLedger | null | undefined
  coverage: unknown
  plannedFiles: readonly string[]
  requireAllRequirements?: boolean
}): CoverageValidation {
  const mappings = normalizeRequirementCoverage(input.coverage)
  const planned = new Set(input.plannedFiles.map(normalizeCoverageFile))
  const issues: CoverageIssue[] = []
  const missing: string[] = []
  const unknown: string[] = []
  const duplicate: string[] = []
  const invalidFiles: string[] = []
  const emptyFiles: string[] = []
  const invalidSymbols: string[] = []
  const invalidMappings: string[] = []

  if (!input.ledger || input.ledger.complete === false) {
    issues.push({
      code: "E_LEDGER_INCOMPLETE",
      severity: "error",
      message: "第 5～8 章台账缺失、为空或解析不完整，不能据此判定零工作；请先修复需求文档并重新读取",
      missing: input.ledger?.missingChapters?.map(chapter => `chapter-${chapter}`),
      ownerStage: "intake",
    })
  }

  const byId = new Map((input.ledger?.requirements ?? []).map(item => [item.id, item]))
  const removedIds = new Set((input.ledger?.removed ?? []).map(item => item.id))
  const seen = new Set<string>()
  const rawMappings = Array.isArray(input.coverage) ? input.coverage : []
  if (rawMappings.length > 0 && mappings.length !== rawMappings.length) invalidMappings.push("malformed")
  for (const mapping of mappings) {
    if (seen.has(mapping.requirementId)) duplicate.push(mapping.requirementId)
    seen.add(mapping.requirementId)
    if (!byId.has(mapping.requirementId) || byId.get(mapping.requirementId)?.removed) unknown.push(mapping.requirementId)
    if (removedIds.has(mapping.requirementId)) unknown.push(mapping.requirementId)
    if (mapping.plannedFiles.length === 0) emptyFiles.push(mapping.requirementId)
    for (const symbol of mapping.implementationSymbols ?? []) {
      if (symbol.length > 160 || /[\n\r\0]/.test(symbol)) invalidSymbols.push(`${mapping.requirementId}:${symbol}`)
    }
    for (const file of mapping.plannedFiles) {
      const allowedExisting = input.requireAllRequirements === true
      if (!file || !isAllowedPlanPath(file) || (!allowedExisting && !planned.has(file))) {
        invalidFiles.push(`${mapping.requirementId}:${file}`)
      }
    }
  }

  const requiredItems = (input.ledger?.complete === true
    ? input.ledger.requirements.filter(item =>
        item.type !== "delivery" && item.type !== "acceptance" && item.changeStatus !== "removed" &&
        (input.requireAllRequirements === true || item.changeStatus === "added" || item.changeStatus === "changed"),
      )
    : [])
  const required = requiredItems.map(item => item.id)
  const changedRequired = [...required]
  for (const id of changedRequired) if (!seen.has(id)) missing.push(id)

  const unique = (values: string[]): string[] => [...new Set(values)]
  const result: CoverageValidation = {
    ok: false,
    required,
    changedRequired,
    provided: mappings.map(item => item.requirementId),
    mappings,
    missing: unique(missing),
    unknown: unique(unknown),
    duplicate: unique(duplicate),
    invalidFiles: unique(invalidFiles),
    emptyFiles: unique(emptyFiles),
    invalidSymbols: unique(invalidSymbols),
    invalidMappings: unique(invalidMappings),
    issues,
  }

  if (result.missing.length > 0) {
    issues.push({
      code: "E_REQUIREMENT_COVERAGE", severity: "error",
      message: `以下必需需求缺少 requirementCoverage 映射：${result.missing.join("、")}`,
      missing: result.missing, ownerStage: "coding",
    })
  }
  if (result.unknown.length > 0) {
    issues.push({
      code: "E_REQUIREMENT_COVERAGE", severity: "error",
      message: `requirementCoverage 引用了台账中不存在或已删除的需求 ID：${result.unknown.join("、")}`,
      unknown: result.unknown, ownerStage: "intake",
    })
  }
  if (result.duplicate.length > 0) {
    issues.push({
      code: "E_REQUIREMENT_COVERAGE", severity: "error",
      message: `requirementCoverage 存在重复需求 ID：${result.duplicate.join("、")}`,
      duplicate: result.duplicate, ownerStage: "coding",
    })
  }
  if (result.emptyFiles.length > 0) {
    issues.push({
      code: "E_REQUIREMENT_COVERAGE", severity: "error",
      message: `以下需求的 plannedFiles 不能为空：${result.emptyFiles.join("、")}`,
      emptyFiles: result.emptyFiles, ownerStage: "coding",
    })
  }
  if (result.invalidFiles.length > 0) {
    issues.push({
      code: "E_REQUIREMENT_COVERAGE", severity: "error",
      message: `覆盖映射包含非法、越界或不在本轮 files 中的文件：${result.invalidFiles.join("、")}`,
      invalidFiles: result.invalidFiles, ownerStage: "coding",
    })
  }
  if (result.invalidSymbols.length > 0 || result.invalidMappings.length > 0) {
    issues.push({
      code: "E_REQUIREMENT_COVERAGE", severity: "error",
      message: `覆盖映射包含畸形项或非法实现符号：${[...result.invalidMappings, ...result.invalidSymbols].join("、")}`,
      ownerStage: "coding",
    })
  }
  result.ok = issues.length === 0
  return result
}
