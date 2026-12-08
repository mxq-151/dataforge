/**
 * 需求模型 Node 存储：规范化、内容 hash、原子写入、严格读取。
 * 浏览器只使用 requirement-model 公共纯函数；文件 IO 留在此处。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  REQUIREMENT_MODEL_SCHEMA_VERSION,
  requirementModelPathForDoc,
  requirementModelSchema,
  verifyRequirementModel,
  type RequirementModel,
  type RequirementModelIssue,
  type RequirementModelItem,
  type RequirementCollection,
} from "../../../theia-ext/src/common/requirement-model"

const COLLECTIONS: RequirementCollection[] = [
  "indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects",
]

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

export interface NormalizeModelOptions {
  documentHash: string
  previous?: RequirementModel | null
}

/** 保留稳定 ID，重算每条 contentHash；不根据行序生成身份。 */
export function normalizeRequirementModel(input: unknown, options: NormalizeModelOptions): RequirementModel {
  const raw = requirementModelSchema.parse(input) as RequirementModel
  const previousByCollection = new Map<RequirementCollection, Map<string, RequirementModelItem>>()
  for (const collection of COLLECTIONS) {
    previousByCollection.set(collection, new Map(
      (options.previous?.[collection] ?? []).map((item) => [item.code.toUpperCase(), item]),
    ))
  }
  const model = { ...raw, documentHash: options.documentHash.replace(/^sha256:/, "") } as RequirementModel
  for (const collection of COLLECTIONS) {
    const before = previousByCollection.get(collection)!
    model[collection] = raw[collection].map((item) => {
      const previous = before.get(item.code.toUpperCase())
      const contentHash = itemContentHash(item)
      const changeStatus = previous
        ? previous.contentHash === contentHash ? "unchanged" : "changed"
        : "added"
      return {
        ...item,
        ...(previous?.assetId && !item.assetId ? { assetId: previous.assetId } : {}),
        ...(previous?.proposedId && !item.proposedId ? { proposedId: previous.proposedId } : {}),
        ...(previous?.docRef && !item.docRef ? { docRef: previous.docRef } : {}),
        contentHash,
        changeStatus: item.changeStatus === "removed" ? "removed" : changeStatus,
      }
    }) as never
  }
  return model
}

function resolveWorkspace(workspace: string, relativePath: string): string {
  const root = path.resolve(workspace)
  const absolute = path.resolve(root, relativePath)
  const relative = path.relative(root, absolute)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`E_REQUIREMENT_MODEL_PATH: 路径越界 ${relativePath}`)
  }
  return absolute
}

export function modelPathForDocument(docPath: string): string {
  const info = requirementModelPathForDoc(docPath)
  if (!info) throw new Error(`E_REQUIREMENT_MODEL_PATH: 无法从文档路径推导模型路径 ${docPath}`)
  return info.modelPath
}

export function readRequirementModel(workspace: string, docPath: string): RequirementModel | null {
  const modelPath = modelPathForDocument(docPath)
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveWorkspace(workspace, modelPath), "utf8")) as unknown
    return requirementModelSchema.parse(parsed) as RequirementModel
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}

export interface LoadVerifiedModelResult {
  ok: boolean
  code?: string
  message?: string
  issues: RequirementModelIssue[]
  model?: RequirementModel
  modelPath: string
  document?: string
  documentHash?: string
}

/** 严格读取：缺失、版本/形状错误、hash 不符或投影漂移均失败，无 Markdown 回退。 */
export function loadVerifiedRequirementModel(input: {
  workspace: string
  docPath: string
  expectedDocHash?: string
  verifyProjection?: boolean
}): LoadVerifiedModelResult {
  const modelPath = modelPathForDocument(input.docPath)
  let document: string
  let documentHash: string
  try {
    document = fs.readFileSync(resolveWorkspace(input.workspace, input.docPath), "utf8")
    documentHash = sha256Text(document)
  } catch {
    return {
      ok: false,
      code: "E_DOC_UNREADABLE",
      message: `无法读取需求文档：${input.docPath}`,
      issues: [],
      modelPath,
    }
  }
  if (input.expectedDocHash && input.expectedDocHash.replace(/^sha256:/, "") !== documentHash) {
    return {
      ok: false,
      code: "E_DOC_HASH_MISMATCH",
      message: "当前 Markdown hash 与交接值不一致，禁止继续使用旧需求模型",
      issues: [],
      modelPath,
      documentHash,
    }
  }
  let model: RequirementModel | null
  try {
    model = readRequirementModel(input.workspace, input.docPath)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: "E_REQUIREMENT_MODEL_INVALID",
      message: `需求模型缺失或格式非法：${message}`,
      issues: [{ code: "E_REQUIREMENT_MODEL_SHAPE", message }],
      modelPath,
      document,
      documentHash,
    }
  }
  if (!model) {
    return {
      ok: false,
      code: "E_REQUIREMENT_MODEL_REQUIRED",
      message: "缺少结构化需求模型；旧 Markdown 不能直接定稿、编码或提交。请使用 docs-agent 的需求模型重建工具生成并绑定当前文档。",
      issues: [{
        code: "E_REQUIREMENT_MODEL_SHAPE",
        message: `期望模型文件 ${modelPath}；请通过结构化工具重建，不会从 Markdown 隐式回退。`,
      }],
      modelPath,
      document,
      documentHash,
    }
  }
  if (model.schemaVersion !== REQUIREMENT_MODEL_SCHEMA_VERSION) {
    return {
      ok: false,
      code: "E_REQUIREMENT_MODEL_INVALID",
      message: `不支持的需求模型版本：${String(model.schemaVersion)}`,
      issues: [{ code: "E_REQUIREMENT_MODEL_VERSION", message: "请使用当前版本重建模型" }],
      modelPath,
      document,
      documentHash,
    }
  }
  const verification = verifyRequirementModel({
    model,
    actualDocumentHash: documentHash,
    ...(input.verifyProjection === false ? {} : { document }),
  })
  if (!verification.ok) {
    const stale = verification.issues.some((item) =>
      item.code === "E_REQUIREMENT_MODEL_DOC_HASH" || item.code === "E_REQUIREMENT_MODEL_PROJECTION_MISMATCH",
    )
    return {
      ok: false,
      code: stale ? "E_REQUIREMENT_MODEL_STALE" : "E_REQUIREMENT_MODEL_INVALID",
      message: stale
        ? "需求模型与当前 Markdown 已失效绑定；请重新投影并执行审查，不能沿用旧 hash/回执。"
        : "需求模型校验失败，请修复后重试。",
      issues: verification.issues,
      model,
      modelPath,
      document,
      documentHash,
    }
  }
  return { ok: true, issues: [], model, modelPath, document, documentHash }
}

export function writeRequirementModel(workspace: string, docPath: string, model: RequirementModel): string {
  const modelPath = modelPathForDocument(docPath)
  const absolute = resolveWorkspace(workspace, modelPath)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  const tmp = `${absolute}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(model, null, 2)}\n`)
  fs.renameSync(tmp, absolute)
  return modelPath
}
