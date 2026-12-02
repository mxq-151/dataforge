/** requirement-spec.json 的宽容读取：只取 dw-dev 需要的条目与身份，不改写 spec。 */
import type { RequirementSpec, SpecItem, SpecItemKind } from "./types"

const REF_RE = /^[MCQFDAS]-\d+$/

function refOf(raw: Record<string, unknown>): string | null {
  for (const key of ["id", "reqRef", "code"]) {
    const value = raw[key]
    if (typeof value === "string" && REF_RE.test(value.trim())) return value.trim()
  }
  return null
}

function pushItems(items: SpecItem[], kind: SpecItemKind, list: unknown): void {
  if (!Array.isArray(list)) return
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    const ref = refOf(record)
    if (ref) items.push({ ref, kind, raw: record })
  }
}

/** spec 中所有条目（保持 M/C/Q/F/D/A/S 的文档顺序）。 */
export function collectSpecItems(spec: RequirementSpec): SpecItem[] {
  const items: SpecItem[] = []
  pushItems(items, "metric", spec.metrics)
  pushItems(items, "cleaning", spec.cleaningRules)
  pushItems(items, "quality", spec.qualityRules)
  pushItems(items, "freshness", spec.freshness)
  pushItems(items, "dimension", spec.dimensions)
  pushItems(items, "delivery", spec.delivery)
  pushItems(items, "acceptance", spec.acceptance)
  pushItems(items, "question", spec.openQuestions)
  return items
}

/** spec 中需要 contract 绑定的条目（M/C/Q/F/D/A）；S 只在写回计划里处理。 */
export function requiredBindingItems(spec: RequirementSpec): SpecItem[] {
  return collectSpecItems(spec).filter((item) => item.kind !== "question" && item.kind !== "dimension")
}

/** 清洗 / 质检 / 待确认：必须在 handoff.proposals[] 中逐条覆盖。 */
export function proposalItems(spec: RequirementSpec): SpecItem[] {
  return collectSpecItems(spec).filter(
    (item) => item.kind === "cleaning" || item.kind === "quality" || item.kind === "question",
  )
}

export function specBusinessName(spec: RequirementSpec): string {
  const requirement = spec.requirement ?? {}
  const name = requirement.businessName ?? requirement.title
  return typeof name === "string" && name.trim() ? name.trim() : "未命名业务域"
}

export function specDomainCodes(spec: RequirementSpec): string[] {
  const codes = spec.requirement?.domainCodes
  return Array.isArray(codes) ? codes.filter((code): code is string => typeof code === "string" && Boolean(code.trim())) : []
}

export function specSchemaVersion(spec: RequirementSpec): string {
  return typeof spec.schemaVersion === "string" ? spec.schemaVersion : ""
}
