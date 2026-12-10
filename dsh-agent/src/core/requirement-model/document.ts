/** 单文档骨架（分析需求 + 数仓设计两部分）；托管章节由模型投影器负责。 */
import type { RequirementModel } from "../../../../theia-ext/src/common/requirement-model"
import { createDocumentFromRequirementModel } from "../../../../theia-ext/src/common/requirement-model/projector"
import { requirementDocRelativePath as canonicalDocPath } from "../../../../theia-ext/src/common/requirement-model/path"

export function requirementDocRelativePath(domain: string): string {
  const safe = domain.trim().replace(/[\\/]/g, "_")
  if (!safe || safe === "." || safe === "..") throw new Error("E_ARGS: domain 非法")
  return canonicalDocPath(safe)
}

export function createRequirementDocument(model: RequirementModel, domain: string): { artifact: string; content: string } {
  return {
    artifact: requirementDocRelativePath(domain),
    content: createDocumentFromRequirementModel(model, domain),
  }
}
