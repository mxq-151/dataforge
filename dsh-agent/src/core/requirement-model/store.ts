/** 需求模型 Node 存储：复用 Theia 公共 schema/path/verify/projector，不保留第二份规则。 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  REQUIREMENT_MODEL_SCHEMA_VERSION,
  requirementModelSchema,
  verifyRequirementModel,
  verifyRequirementProjection,
  type RequirementModel,
  type RequirementModelIssue,
  type RequirementModelItem,
  type RequirementCollection,
} from "../../../../theia-ext/src/common/requirement-model"
import {
  legacyRequirementModelRelativePath,
  requirementModelPathForDoc,
} from "../../../../theia-ext/src/common/requirement-model/path"
import { resolveInsideWorkspace } from "../../sdk/session-context"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import { migrateLegacyDeliveryToDesign, normalizeModelItemInput } from "./mapping"

const COLLECTIONS: RequirementCollection[] = ["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"]

export class RequirementModelError extends Error {
  readonly code: string
  readonly issues: RequirementModelIssue[]
  constructor(code: string, message: string, issues: RequirementModelIssue[] = []) {
    super(message)
    this.code = code
    this.issues = issues
  }
}

export function sha256Text(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex")
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export function itemContentHash(item: RequirementModelItem): string {
  return sha256Text(stable({
    code: item.code,
    name: item.name,
    assetId: item.assetId,
    proposedId: item.proposedId,
    docRef: item.docRef,
    fields: item.fields,
    extra: item.extra,
  }))
}

export function normalizeRequirementModel(input: unknown, options: { documentHash: string; previous?: RequirementModel | null }): RequirementModel {
  const raw = requirementModelSchema.parse(input) as RequirementModel
  const previous = options.previous
  const model = { ...raw, documentHash: options.documentHash.replace(/^sha256:/, "") } as RequirementModel
  for (const collection of COLLECTIONS) {
    const before = new Map((previous?.[collection] ?? []).map(item => [item.code.toUpperCase(), item]))
    model[collection] = raw[collection].map(rawItem => {
      const item = normalizeModelItemInput(rawItem)
      const old = before.get(item.code.toUpperCase())
      const contentHash = itemContentHash(item)
      return {
        ...item,
        ...(old?.assetId && !item.assetId ? { assetId: old.assetId } : {}),
        ...(old?.proposedId && !item.proposedId ? { proposedId: old.proposedId } : {}),
        ...(old?.docRef && !item.docRef ? { docRef: old.docRef } : {}),
        contentHash,
        changeStatus: item.changeStatus === "removed" ? "removed" : old ? old.contentHash === contentHash ? "unchanged" : "changed" : "added",
      } as never
    }) as never
  }
  return migrateLegacyDeliveryToDesign(model)
}

export function modelPathForDocument(docPath: string): string {
  const info = requirementModelPathForDoc(docPath)
  if (!info) throw new RequirementModelError("E_REQUIREMENT_MODEL_PATH", `无法从需求文档路径推导模型路径：${docPath}`)
  return info.modelPath
}

function legacyModelPathsForDocument(docPath: string): string[] {
  const info = requirementModelPathForDoc(docPath)
  if (!info) return []
  return [
    legacyRequirementModelRelativePath(info.domain),
    `requirement-docs/${info.domain}/${info.domain}_需求模型.json`,
  ]
}

export function readRequirementModel(workspace: string, docPath: string): RequirementModel | null {
  const modelPath = modelPathForDocument(docPath)
  try {
    let text: string | undefined
    for (const candidate of [modelPath, ...legacyModelPathsForDocument(docPath)]) {
      try {
        text = fs.readFileSync(resolveInsideWorkspace(workspace, candidate), "utf8")
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
      }
    }
    if (text === undefined) return null
    const parsed = requirementModelSchema.parse(JSON.parse(text)) as RequirementModel
    for (const collection of COLLECTIONS) {
      parsed[collection] = parsed[collection].map(item => normalizeModelItemInput(item)) as never
    }
    return migrateLegacyDeliveryToDesign(parsed)
  } catch (error) {
    if (error instanceof RequirementModelError) throw error
    throw new RequirementModelError("E_REQUIREMENT_MODEL_INVALID", `需求模型格式非法：${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface VerifiedModel {
  ok: boolean
  code?: string
  message?: string
  issues: RequirementModelIssue[]
  model?: RequirementModel
  modelPath: string
  document: string
  documentHash: string
}

export function loadVerifiedRequirementModel(input: { workspace: string; docPath: string; expectedDocHash?: string; verifyProjection?: boolean }): VerifiedModel {
  const modelPath = modelPathForDocument(input.docPath)
  let document: string
  try {
    document = fs.readFileSync(resolveInsideWorkspace(input.workspace, input.docPath), "utf8")
  } catch {
    return { ok: false, code: "E_DOC_UNREADABLE", message: `无法读取需求文档：${input.docPath}`, issues: [], modelPath, document: "", documentHash: "" }
  }
  const documentHash = sha256Text(document)
  if (input.expectedDocHash?.replace(/^sha256:/, "") !== documentHash && input.expectedDocHash) {
    return { ok: false, code: "E_DOC_HASH_MISMATCH", message: "当前 Markdown hash 与交接值不一致", issues: [], modelPath, document, documentHash }
  }
  let model: RequirementModel | null
  try {
    model = readRequirementModel(input.workspace, input.docPath)
  } catch (error) {
    return {
      ok: false, code: "E_REQUIREMENT_MODEL_INVALID",
      message: error instanceof Error ? error.message : String(error),
      issues: error instanceof RequirementModelError ? error.issues : [], modelPath, document, documentHash,
    }
  }
  if (!model) {
    return {
      ok: false, code: "E_REQUIREMENT_MODEL_REQUIRED",
      message: `缺少结构化需求模型 ${modelPath}；请通过 docs_requirementModel upsert 生成，不会从 Markdown 隐式回退。`,
      issues: [{ code: "E_REQUIREMENT_MODEL_SHAPE", message: `期望模型文件 ${modelPath}` }],
      modelPath, document, documentHash,
    }
  }
  if (model.schemaVersion !== REQUIREMENT_MODEL_SCHEMA_VERSION) {
    return { ok: false, code: "E_REQUIREMENT_MODEL_INVALID", message: `不支持的需求模型版本：${model.schemaVersion}`, issues: [], modelPath, document, documentHash, model }
  }
  const verification = verifyRequirementModel({
    model,
    actualDocumentHash: documentHash,
    ...(input.verifyProjection === false ? {} : { document }),
  })
  if (!verification.ok) {
    const stale = verification.issues.some(issue => issue.code === "E_REQUIREMENT_MODEL_DOC_HASH" || issue.code === "E_REQUIREMENT_MODEL_PROJECTION_MISMATCH")
    return {
      ok: false,
      code: stale ? "E_REQUIREMENT_MODEL_STALE" : "E_REQUIREMENT_MODEL_INVALID",
      message: stale ? "需求模型与当前 Markdown 的 hash/投影不一致，请重新投影并审查" : "需求模型校验失败",
      issues: verification.issues, model, modelPath, document, documentHash,
    }
  }
  return { ok: true, issues: [], model, modelPath, document, documentHash }
}

/**
 * Agent 通过受管 VDS 工具修改非托管章节后，让模型基线跟随当前全文。
 *
 * 这不是对外部 hash 漂移的放行：只由 vds_* 写入口调用，并且要求模型可解析、
 * 写入前全文 hash 正是模型审查基线、托管章节投影仍逐字一致。返回是否完成同步。
 */
export function rebaseAgentRequirementModel(input: {
  workspace: string
  docPath: string
  /** 本次受管 Agent 写入前的全文；必须与模型审查基线完全一致。 */
  reviewedDocumentHash: string
}): boolean {
  const { workspace, docPath, reviewedDocumentHash } = input
  let model: RequirementModel | null
  try {
    model = readRequirementModel(workspace, docPath)
    if (!model || model.schemaVersion !== REQUIREMENT_MODEL_SCHEMA_VERSION) return false
  } catch {
    return false
  }

  try {
    const modelHash = normalizeStoredHash(model.documentHash)
    if (modelHash !== normalizeStoredHash(reviewedDocumentHash)) return false

    const document = fs.readFileSync(resolveInsideWorkspace(workspace, docPath), "utf8")
    if (verifyRequirementProjection(model, document).length > 0) return false

    const documentHash = sha256Text(document)
    if (modelHash === documentHash) return true
    const rebased = normalizeRequirementModel(model, { documentHash, previous: model })
    writeRequirementModel(workspace, docPath, rebased)
    return true
  } catch {
    // 同步只是避免 Agent 写作被旧 hash 锁死；失败时保留旧基线，由严格校验报错。
    return false
  }
}

function normalizeStoredHash(value: string | undefined): string {
  return String(value ?? "").replace(/^sha256:/, "").toLowerCase()
}

export function writeRequirementModel(workspace: string, docPath: string, model: RequirementModel): string {
  const modelPath = modelPathForDocument(docPath)
  const absolute = resolveInsideWorkspace(workspace, modelPath)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  atomicWriteFileSync(absolute, `${JSON.stringify(model, null, 2)}\n`, 0o600)
  return modelPath
}

export function emptyRequirementModel(): RequirementModel {
  return {
    schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
    documentHash: "0".repeat(64),
    indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: [], deliveryObjects: [], openQuestions: [],
  }
}
