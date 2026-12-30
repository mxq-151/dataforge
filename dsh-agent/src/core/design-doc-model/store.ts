/** 设计文档模型按需解析：Markdown 是唯一持久事实源，模型仅在内存中存在。 */
import fs from "node:fs"
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocModelSchema,
  designDocPathInfo,
  parseDesignDocModel,
  type DesignDocModel,
  type DesignDocIssue,
  type DesignDocCollection,
  type ParsedDesignDoc,
} from "@dataforge/contracts"
import { resolveInsideWorkspace } from "../../shared/workspace-paths"
import { migrateLegacyDeliveryToDesign, normalizeModelItemInput } from "./mapping"
import type { VdsStore } from "../vds/store"

const COLLECTIONS: DesignDocCollection[] = ["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"]

export class DesignDocModelError extends Error {
  readonly code: string
  readonly issues: DesignDocIssue[]
  constructor(code: string, message: string, issues: DesignDocIssue[] = []) {
    super(message)
    this.code = code
    this.issues = issues
  }
}

export function normalizeDesignDocModel(input: unknown): DesignDocModel {
  const raw = designDocModelSchema.parse(input) as DesignDocModel
  const model = { ...raw } as DesignDocModel
  for (const collection of COLLECTIONS) {
    model[collection] = raw[collection].map(rawItem => normalizeModelItemInput(rawItem)) as never
  }
  return migrateLegacyDeliveryToDesign(model)
}

/** 读取设计文档 Markdown 并解析为内存模型（不存在 JSON 中间层）。 */
export function readDesignDocDocument(workspace: string, docPath: string): { document: string; parsed: ParsedDesignDoc } {
  if (!designDocPathInfo(docPath)) {
    throw new DesignDocModelError("E_DESIGN_DOC_PATH", `无法识别设计文档路径：${docPath}`)
  }
  let document: string
  try {
    document = fs.readFileSync(resolveInsideWorkspace(workspace, docPath), "utf8")
  } catch {
    throw new DesignDocModelError("E_DOC_UNREADABLE", `无法读取设计文档：${docPath}`)
  }
  return { document, parsed: parseDesignDocModel(document) }
}

/**
 * 从 VDS 版本快照读取上一个可解析的设计文档模型（供静默变更告警 / code delta 使用）。
 * 从最新快照往旧找：跳过与当前文本完全相同的快照，取第一个 merged-v2 且无 error 级 parse issue 的模型。
 */
export function loadPreviousDesignDocModel(vds: VdsStore, docPath: string, currentDocument: string): DesignDocModel | null {
  let versions
  try {
    versions = vds.index.listVersions(docPath)
  } catch {
    return null
  }
  const ordered = [...versions].sort((left, right) => right.version - left.version)
  for (const version of ordered) {
    let text: string
    try {
      text = vds.versionText(docPath, version.version)
    } catch {
      continue
    }
    if (text === currentDocument) continue
    let parsed: ParsedDesignDoc
    try {
      parsed = parseDesignDocModel(text)
    } catch {
      continue
    }
    if (parsed.layout !== "merged-v2") continue
    if (parsed.issues.some(issue => issue.severity === "error")) continue
    return parsed.model
  }
  return null
}

/**
 * 设计文档变更基线模型（供 code delta 使用）：
 * 优先取首次写入时记录的修改前快照（同一轮多次写盘共享同一基线，code 侧消费后推进）；
 * 未记录基线（历史工作区/直接手改）时回退到版本链上一个可解析快照。
 */
export function loadDesignDeltaBaselineModel(vds: VdsStore, docPath: string, currentDocument: string): DesignDocModel | null {
  const baselineVersion = vds.designDocBaselineVersion(docPath)
  if (baselineVersion !== undefined) {
    try {
      const text = vds.versionText(docPath, baselineVersion)
      const parsed = parseDesignDocModel(text)
      if (parsed.layout === "merged-v2" && !parsed.issues.some(issue => issue.severity === "error")) {
        return parsed.model
      }
    } catch {
      // 基线快照不可用时回退版本链。
    }
  }
  return loadPreviousDesignDocModel(vds, docPath, currentDocument)
}

export function emptyDesignDocModel(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: [], deliveryObjects: [], openQuestions: [],
  }
}
