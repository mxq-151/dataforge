/** 设计文档模型 Node 存储：复用 Theia 公共 schema/path/verify/projector，不保留第二份规则。 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocModelSchema,
  verifyDesignDocModel,
  verifyDesignDocProjection,
  type DesignDocModel,
  type DesignDocIssue,
  type DesignDocItem,
  type DesignDocCollection,
} from "../../../../theia-ext/src/common/design-doc-model"
import { designDocModelPathForDoc } from "../../../../theia-ext/src/common/design-doc-model/path"
import { resolveInsideWorkspace } from "../../sdk/session-context"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import { migrateLegacyDeliveryToDesign, normalizeModelItemInput } from "./mapping"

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

export function itemContentHash(item: DesignDocItem): string {
  return sha256Text(stable({
    code: item.code,
    name: item.name,
    assetId: item.assetId,
    proposedId: item.proposedId,
    docRef: item.docRef,
    fields: item.fields,
    // 后端校验回执是技术元数据，不是业务内容；刷新回执不应把条目标记为 changed，
    // 也不应触发口径/清洗版本递增。其余 extra 仍参与内容指纹。
    extra: item.extra?.sqlRuleValidation
      ? Object.fromEntries(Object.entries(item.extra).filter(([key]) => key !== "sqlRuleValidation"))
      : item.extra,
  }))
}

export function normalizeDesignDocModel(input: unknown, options: { documentHash: string; previous?: DesignDocModel | null }): DesignDocModel {
  const raw = designDocModelSchema.parse(input) as DesignDocModel
  const previous = options.previous
  const model = { ...raw, documentHash: options.documentHash.replace(/^sha256:/, "") } as DesignDocModel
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
  const info = designDocModelPathForDoc(docPath)
  if (!info) throw new DesignDocModelError("E_DESIGN_DOC_PATH", `无法从设计文档路径推导模型路径：${docPath}`)
  return info.modelPath
}

export function readDesignDocModel(workspace: string, docPath: string): DesignDocModel | null {
  const modelPath = modelPathForDocument(docPath)
  try {
    let text: string
    try {
      text = fs.readFileSync(resolveInsideWorkspace(workspace, modelPath), "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
      throw error
    }
    const parsed = designDocModelSchema.parse(JSON.parse(text)) as DesignDocModel
    for (const collection of COLLECTIONS) {
      parsed[collection] = parsed[collection].map(item => normalizeModelItemInput(item)) as never
    }
    return migrateLegacyDeliveryToDesign(parsed)
  } catch (error) {
    if (error instanceof DesignDocModelError) throw error
    throw new DesignDocModelError("E_DESIGN_DOC_INVALID", `设计文档模型格式非法：${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface VerifiedModel {
  ok: boolean
  code?: string
  message?: string
  issues: DesignDocIssue[]
  model?: DesignDocModel
  modelPath: string
  document: string
  documentHash: string
}

export function loadVerifiedDesignDocModel(input: { workspace: string; docPath: string; expectedDocHash?: string; verifyProjection?: boolean }): VerifiedModel {
  const modelPath = modelPathForDocument(input.docPath)
  let document: string
  try {
    document = fs.readFileSync(resolveInsideWorkspace(input.workspace, input.docPath), "utf8")
  } catch {
    return { ok: false, code: "E_DOC_UNREADABLE", message: `无法读取设计文档：${input.docPath}`, issues: [], modelPath, document: "", documentHash: "" }
  }
  const documentHash = sha256Text(document)
  if (input.expectedDocHash?.replace(/^sha256:/, "") !== documentHash && input.expectedDocHash) {
    return { ok: false, code: "E_DOC_HASH_MISMATCH", message: "当前 Markdown hash 与交接值不一致", issues: [], modelPath, document, documentHash }
  }
  let model: DesignDocModel | null
  try {
    model = readDesignDocModel(input.workspace, input.docPath)
  } catch (error) {
    return {
      ok: false, code: "E_DESIGN_DOC_INVALID",
      message: error instanceof Error ? error.message : String(error),
      issues: error instanceof DesignDocModelError ? error.issues : [], modelPath, document, documentHash,
    }
  }
  if (!model) {
    return {
      ok: false, code: "E_DESIGN_DOC_REQUIRED",
      message: `缺少结构化设计文档模型 ${modelPath}；请通过 docs_designDoc upsert 生成，不会从 Markdown 隐式回退。`,
      issues: [{ code: "E_DESIGN_DOC_SHAPE", message: `期望模型文件 ${modelPath}` }],
      modelPath, document, documentHash,
    }
  }
  if (model.schemaVersion !== DESIGN_DOC_SCHEMA_VERSION) {
    return { ok: false, code: "E_DESIGN_DOC_INVALID", message: `不支持的设计文档模型版本：${model.schemaVersion}`, issues: [], modelPath, document, documentHash, model }
  }
  const verification = verifyDesignDocModel({
    model,
    actualDocumentHash: documentHash,
    ...(input.verifyProjection === false ? {} : { document }),
  })
  if (!verification.ok) {
    const stale = verification.issues.some(issue => issue.code === "E_DESIGN_DOC_DOC_HASH" || issue.code === "E_DESIGN_DOC_PROJECTION_MISMATCH")
    return {
      ok: false,
      code: stale ? "E_DESIGN_DOC_STALE" : "E_DESIGN_DOC_INVALID",
      message: stale ? "设计文档模型与当前 Markdown 的 hash/投影不一致，请重新投影并审查" : "设计文档模型校验失败",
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
export function rebaseAgentDesignDocModel(input: {
  workspace: string
  docPath: string
  /** 本次受管 Agent 写入前的全文；必须与模型审查基线完全一致。 */
  reviewedDocumentHash: string
}): boolean {
  const { workspace, docPath, reviewedDocumentHash } = input
  let model: DesignDocModel | null
  try {
    model = readDesignDocModel(workspace, docPath)
    if (!model || model.schemaVersion !== DESIGN_DOC_SCHEMA_VERSION) return false
  } catch {
    return false
  }

  try {
    const modelHash = normalizeStoredHash(model.documentHash)
    if (modelHash !== normalizeStoredHash(reviewedDocumentHash)) return false

    const document = fs.readFileSync(resolveInsideWorkspace(workspace, docPath), "utf8")
    if (verifyDesignDocProjection(model, document).length > 0) return false

    const documentHash = sha256Text(document)
    if (modelHash === documentHash) return true
    const rebased = normalizeDesignDocModel(model, { documentHash, previous: model })
    writeDesignDocModel(workspace, docPath, rebased)
    return true
  } catch {
    // 同步只是避免 Agent 写作被旧 hash 锁死；失败时保留旧基线，由严格校验报错。
    return false
  }
}

function normalizeStoredHash(value: string | undefined): string {
  return String(value ?? "").replace(/^sha256:/, "").toLowerCase()
}

export function writeDesignDocModel(workspace: string, docPath: string, model: DesignDocModel): string {
  const modelPath = modelPathForDocument(docPath)
  const absolute = resolveInsideWorkspace(workspace, modelPath)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  atomicWriteFileSync(absolute, `${JSON.stringify(model, null, 2)}\n`, 0o600)
  return modelPath
}

/** 校验基线（上次 validate/finalize 的问题签名快照）路径：与模型同目录。 */
export function issueBaselinePathForDocument(docPath: string): string {
  return modelPathForDocument(docPath).replace(/\.json$/, ".issues.json");
}

/** 读上次校验的问题签名；无快照返回 null。 */
export function readIssueBaseline(workspace: string, docPath: string): string[] | null {
  try {
    const text = fs.readFileSync(resolveInsideWorkspace(workspace, issueBaselinePathForDocument(docPath)), "utf8");
    const parsed = JSON.parse(text) as { signatures?: unknown };
    return Array.isArray(parsed.signatures) ? parsed.signatures.map(String) : null;
  } catch {
    return null;
  }
}

/** 记录本次校验的问题签名，供下次区分「新增」与「存量」。 */
export function writeIssueBaseline(workspace: string, docPath: string, signatures: string[]): void {
  const absolute = resolveInsideWorkspace(workspace, issueBaselinePathForDocument(docPath));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  atomicWriteFileSync(absolute, `${JSON.stringify({ signatures, recordedAt: new Date().toISOString() }, null, 2)}\n`, 0o600);
}

export function emptyDesignDocModel(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: "0".repeat(64),
    indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: [], deliveryObjects: [], openQuestions: [],
  }
}
