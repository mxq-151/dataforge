/** 单文档骨架（分析需求 + 数仓设计两部分）；托管章节由模型投影器负责。 */
import type { DesignDocModel } from "../../../../theia-ext/src/common/design-doc-model"
import { createDocumentFromDesignDocModel } from "../../../../theia-ext/src/common/design-doc-model/projector"
import { designDocRelativePath as canonicalDocPath } from "../../../../theia-ext/src/common/design-doc-model/path"

export function designDocRelativePath(domain: string): string {
  const safe = domain.trim().replace(/[\\/]/g, "_")
  if (!safe || safe === "." || safe === "..") throw new Error("E_ARGS: domain 非法")
  return canonicalDocPath(safe)
}

export function createDesignDocument(model: DesignDocModel, domain: string): { artifact: string; content: string } {
  return {
    artifact: designDocRelativePath(domain),
    content: createDocumentFromDesignDocModel(model, domain),
  }
}
