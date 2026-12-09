/** 定稿前需求记录预检；直接使用现有 mapper/normalizer，不放宽后端词表规则。 */
import { mapRequirementModelRecords } from "../../../../theia-ext/src/common/requirement-submission/requirement-model-records"
import type { RequirementModel } from "../../../../theia-ext/src/common/requirement-model"

export interface RequirementPreflight {
  ok: boolean
  issues: Array<{ code: string; itemType?: string; itemRef?: string; message: string }>
  candidates?: ReturnType<typeof mapRequirementModelRecords>
}

export function preflightRequirementModel(model: RequirementModel): RequirementPreflight {
  const candidates = mapRequirementModelRecords(model)
  const issues = candidates.issues.map(issue => ({
    code: String(issue.code),
    ...(issue.itemType ? { itemType: String(issue.itemType) } : {}),
    ...(issue.itemRef ? { itemRef: String(issue.itemRef) } : {}),
    message: issue.message,
  }))
  return { ok: issues.length === 0, issues, candidates }
}
