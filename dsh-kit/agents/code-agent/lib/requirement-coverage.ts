/**
 * 需求覆盖扫描组合入口。映射校验、代码引用与类型分别位于 coverage/。
 */
import fs from "node:fs"
import path from "node:path"
import { isAllowedPlanPath } from "../../../shared/code-artifact/code-structure"
import { normalizeHash, type DocLedger } from "./doc-ledger"
import { validateRequirementCoverage } from "./coverage/mapping"
import { requirementAnchorPresent } from "./coverage/code-references"
import { ownerForRequirement, type CoverageIssue, type CoverageScanResult } from "./coverage/types"

export * from "./coverage/types"
export { normalizeRequirementCoverage, validateRequirementCoverage } from "./coverage/mapping"
export {
  escapeRegExp,
  executableCodeMask,
  requirementAnchorPresent,
} from "./coverage/code-references"

export function scanRequirementCoverage(input: {
  workspace: string
  ledger: DocLedger | null | undefined
  coverage: unknown
  plannedFiles: readonly string[]
  scopeHashes?: Record<string, string>
  verifiedHashes?: Record<string, string>
  /** 零工作：无新增/变更时仍需核验所有未变更项的既有实现。 */
  allowEmpty?: boolean
  requireAllRequirements?: boolean
}): CoverageScanResult {
  const requireAll = input.requireAllRequirements === true || input.allowEmpty === true
  const validation = validateRequirementCoverage({
    ledger: input.ledger,
    coverage: input.coverage,
    plannedFiles: input.plannedFiles,
    requireAllRequirements: requireAll,
  })
  const uncovered: CoverageIssue[] = [...validation.issues]
  const covered: string[] = []
  const checkedFileHashes: Record<string, string> = {}
  if (!input.ledger || input.ledger.complete === false) {
    return { ok: false, required: validation.required, covered, uncovered, checkedFileHashes }
  }

  const byId = new Map(input.ledger.requirements.map((item) => [item.id, item]))
  const mappingById = new Map(validation.mappings.map((item) => [item.requirementId, item]))
  const inferredFiles = input.plannedFiles.filter((file) => isAllowedPlanPath(file))
  const idsToCheck = [...new Set([
    ...validation.changedRequired,
    // 首次新增的清洗/质检允许在本轮计划文件中推断锚点；一旦显式映射，
    // 仍只扫描其声明文件，不能因兼容推断而忽略伪映射。
    ...validation.required.filter((id) => {
      const item = byId.get(id)
      return Boolean(item && (item.type === "cleaning" || item.type === "quality") &&
        item.changeStatus === "added" && mappingById.has(id))
    }),
    ...(requireAll ? [...mappingById.keys()] : []),
    // 只要模型显式声明了映射，无论 added/changed/unchanged 都必须重扫；
    // “unchanged”只免除新增映射要求，不免除对所声明实现的证据核验。
    ...mappingById.keys(),
  ])]

  for (const id of idsToCheck) {
    const item = byId.get(id)
    if (!item) continue
    const explicitMapping = mappingById.has(id)
    const mapping = mappingById.get(id) ?? { requirementId: id, plannedFiles: [] }
    // 兼容未提供显式映射的清洗/质检/设计项：只允许在本轮计划文件中寻找
    // 真实锚点，不能按文件名自动扩大范围，也不豁免 finalize 证据。
    const files = mapping.plannedFiles.length > 0 ? mapping.plannedFiles : inferredFiles
    const expectedFiles = files
    const baseIssue = {
      severity: "error" as const,
      requirementId: id,
      expectedFiles: [...expectedFiles],
      ownerStage: ownerForRequirement(item, files),
    }
    if (files.length === 0) {
      // 无文件的清洗/质检在计划阶段没有可扫描对象；若属必需项，由
      // E_REQUIREMENT_COVERAGE（emptyFiles/missing）阻断，不在这里重复。
      continue
    }
    let anchored = false
    for (const file of files) {
      const actualHash = input.scopeHashes?.[file]
      if (!actualHash || actualHash === "missing") {
        uncovered.push({
          ...baseIssue,
          code: "E_REQUIREMENT_FILE_STALE",
          message: `需求 ${id} 的映射文件不存在或不可读：${file}`,
          files: [file],
        })
        continue
      }
      const receiptHash = input.verifiedHashes?.[file]
      if (!receiptHash || normalizeHash(receiptHash) !== normalizeHash(actualHash)) {
        uncovered.push({
          ...baseIssue,
          code: "E_REQUIREMENT_RECEIPT_MISSING",
          message: `需求 ${id} 的映射文件 ${file} 缺少当前 scope/审查 generation 的有效 hash 回执`,
          files: [file],
        })
        continue
      }
      checkedFileHashes[file] = actualHash
      try {
        const content = fs.readFileSync(path.resolve(input.workspace, file), "utf8")
        if (requirementAnchorPresent(item, content, mapping.implementationSymbols)) anchored = true
      } catch {
        uncovered.push({
          ...baseIssue,
          code: "E_REQUIREMENT_FILE_STALE",
          message: `需求 ${id} 的映射文件无法读取：${file}`,
          files: [file],
        })
      }
    }
    if (!anchored) {
      uncovered.push({
        ...baseIssue,
        code: "E_REQUIREMENT_ANCHOR_MISSING",
        message: `需求 ${id} 的映射文件未找到真实实现锚点（稳定编码、implementationSymbols、目标表或字段映射）；不能仅凭文件名/检查通过判定完成`,
        files,
      })
    } else {
      covered.push(id)
    }
  }

  // 同一需求可能既有 stale 又有 anchor-missing；按 ID 保留所有可修复证据。
  const ok = uncovered.length === 0 && validation.ok
  return { ok, required: validation.required, covered, uncovered, checkedFileHashes }
}

export function coverageProblemStrings(result: CoverageScanResult): string[] {
  return result.uncovered.map((issue) => {
    const suffix = issue.requirementId ? `:${issue.requirementId}` : ""
    const details = issue.missing?.length ? `:${issue.missing.join(",")}` : ""
    return `${issue.code}${suffix}${details}`
  })
}
