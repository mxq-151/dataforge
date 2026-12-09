/** DataForge 现有 1～9 章需求文档骨架；模型投影器负责第 1/5/6/7/9 章。 */
import { DOC_CHAPTERS } from "../../../../theia-ext/src/common/requirement-document/outline"
import type { RequirementModel } from "../../../../theia-ext/src/common/requirement-model"
import { createDocumentFromRequirementModel } from "../../../../theia-ext/src/common/requirement-model/projector"

export function requirementDocRelativePath(domain: string): string {
  const safe = domain.trim().replace(/[\\/]/g, "_")
  if (!safe || safe === "." || safe === "..") throw new Error("E_ARGS: domain 非法")
  return `requirement-docs/${safe}/${safe}_开发需求.md`
}

export function createRequirementDocument(model: RequirementModel, domain: string): { artifact: string; content: string } {
  const base = DOC_CHAPTERS.map(chapter => {
    if (chapter.no === 1) return `## 1. 文档信息\n\n业务域：${domain}`
    const guidance = chapter.no === 2
      ? "请描述业务背景、目标和范围边界。"
      : chapter.no === 3
        ? "请列出已确认的数据源、表和字段。"
        : chapter.no === 4
          ? "请描述指标体系与业务约束。"
          : chapter.no === 8
            ? "请说明口径假设、时效、精度和待确认事项。"
            : "（由结构化需求模型投影）"
    return `## ${chapter.no}. ${chapter.title}\n\n${guidance}`
  }).join("\n\n")
  return {
    artifact: requirementDocRelativePath(domain),
    content: createDocumentFromRequirementModel(model, domain),
  }
}
