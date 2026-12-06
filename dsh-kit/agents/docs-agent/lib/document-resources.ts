/**
 * 文档已有资源索引：供增量更新时与检索结果去重。
 *
 * 只读当前文档，不写任何内容；文档不存在/不可读时返回空索引。
 */
import type { ToolContext } from "../../types"
import { readTextFile } from "../../../shared/lib/util"
import { assertDocumentPath } from "../tools/write"
import { sliceChapters } from "../tools/validate"

export interface DocumentResourceIndex {
  assetIds: Set<string>
  metricCodes: Set<string>
  tableNames: Set<string>
}

export function documentPathOf(ctx: ToolContext): string | undefined {
  const input = (ctx.input ?? {}) as Record<string, unknown>
  const candidate =
    (typeof ctx.guardFacts?.docPath === "string" ? ctx.guardFacts.docPath : undefined) ??
    (typeof input.artifactPath === "string" ? input.artifactPath : undefined) ??
    (typeof input.docPath === "string" ? input.docPath : undefined)
  if (!candidate) return undefined
  try {
    return assertDocumentPath(candidate)
  } catch {
    return undefined
  }
}

/** 读取文档里已出现的资源标识：assetId、第 5 章指标编码、源表名。 */
export function readDocumentResources(
  ctx: ToolContext,
  tableNames: string[],
  warnings: string[],
): DocumentResourceIndex {
  const empty: DocumentResourceIndex = { assetIds: new Set(), metricCodes: new Set(), tableNames: new Set() }
  const path = documentPathOf(ctx)
  if (!path) return empty
  try {
    const content = readTextFile(ctx.workspace, path)
    const assetIds = new Set(
      content.match(/\b(?:table|metric|bdomain|term|field|bentity|brelation):[A-Za-z0-9_./-]+/g) ?? [],
    )
    const chapter5 = sliceChapters(content).get(5) ?? ""
    const metricCodes = new Set(chapter5.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [])
    const names = new Set(tableNames.filter((name) => name.length >= 4 && content.includes(name)))
    return { assetIds, metricCodes, tableNames: names }
  } catch (error) {
    warnings.push(`文档已有资源读取失败：${error instanceof Error ? error.message : String(error)}`)
    return empty
  }
}
