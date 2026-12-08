/** 测试专用：把合法 Markdown 显式转换为模型并重新投影，模拟真实 rebuild。 */
import path from "node:path"
import fs from "node:fs"
import {
  projectRequirementModel,
  type RequirementModel,
  type RequirementModelItem,
  type RequirementOpenQuestion,
} from "../../../../theia-ext/src/common/requirement-model"
import { buildRequirementModelFromLegacyMarkdown } from "../../../../theia-ext/src/common/requirement-model/legacy-markdown-import"
import { itemContentHash, normalizeRequirementModel, sha256Text, writeRequirementModel } from "../../../shared/requirement-model/store"
import { parseModelLedger, type DocLedger } from "../../code-agent/lib/doc-ledger"
import { writeTextFile } from "../../../shared/lib/util"

export function modelFromMarkdown(document: string, options: {
  documentHash?: string
  openQuestions?: RequirementOpenQuestion[]
  acceptanceItems?: RequirementModelItem[]
  deliveryObjects?: RequirementModelItem[]
} = {}): RequirementModel {
  return {
    ...buildRequirementModelFromLegacyMarkdown(document, options.documentHash ?? sha256Text(document)),
    acceptanceItems: options.acceptanceItems ?? [],
    deliveryObjects: options.deliveryObjects ?? [],
    openQuestions: options.openQuestions ?? [],
  }
}

/**
 * 显式旧稿导入后的模型台账，仅供旧行为迁移/覆盖测试使用。
 * 生产读取必须走 readVerifiedDocLedger，不存在此 Markdown 回退。
 */
export function ledgerFromLegacyMarkdown(
  document: string,
  docHash = "legacy-doc-hash",
  options: {
    previousContent?: string | null
    previousDocHash?: string
    designModel?: unknown
    acceptanceItems?: RequirementModelItem[]
    deliveryObjects?: RequirementModelItem[]
  } = {},
): DocLedger {
  const model = modelWithHashes(modelFromMarkdown(document, {
    documentHash: docHash,
    acceptanceItems: options.acceptanceItems,
    deliveryObjects: options.deliveryObjects,
  }))
  const hasPrevious = typeof options.previousContent === "string" && options.previousContent.length > 0
  const previousDocument = hasPrevious ? options.previousContent as string : undefined
  const previousModel = previousDocument
    ? modelWithHashes(modelFromMarkdown(previousDocument, { documentHash: options.previousDocHash ?? "previous" }))
    : null
  return parseModelLedger(model, {
    docHash,
    document,
    previousModel,
    ...(previousDocument ? { previousDocument } : {}),
    ...(options.previousDocHash ? { previousDocHash: options.previousDocHash } : {}),
    ...(options.designModel !== undefined ? { designModel: options.designModel } : {}),
  })
}

export function writeModelForDocument(workspace: string, docPath: string, document: string, options: {
  openQuestions?: RequirementOpenQuestion[]
  acceptanceItems?: RequirementModelItem[]
  deliveryObjects?: RequirementModelItem[]
  previous?: RequirementModel | null
} = {}): {
  document: string
  model: RequirementModel
  docHash: string
} {
  const draft = modelFromMarkdown(document, options)
  const projected = projectRequirementModel(draft, document)
  const docHash = sha256Text(projected)
  const model = normalizeRequirementModel(draft, { documentHash: docHash, previous: options.previous })
  const finalDocument = projectRequirementModel(model, projected)
  const finalHash = sha256Text(finalDocument)
  if (finalHash !== docHash) throw new Error("测试模型规范化后投影 hash 不一致")
  writeTextFile(workspace, docPath, finalDocument)
  writeRequirementModel(workspace, docPath, model)
  return { document: finalDocument, model, docHash }
}

/** 为 shared/doc-history 已记录的 vN.md 快照补写同版本 vN.json。 */
export function attachModelToHistoryVersion(input: {
  workspace: string
  docPath: string
  version: number
  model: RequirementModel
}): void {
  const home = process.env.DATAFORGE_HOME?.trim()
  if (!home) throw new Error("DATAFORGE_HOME 未设置")
  const root = path.join(home, "doc-history")
  for (const host of fs.readdirSync(root, { withFileTypes: true })) {
    if (!host.isDirectory()) continue
    for (const key of fs.readdirSync(path.join(root, host.name), { withFileTypes: true })) {
      if (!key.isDirectory()) continue
      const dir = path.join(root, host.name, key.name)
      const metaPath = path.join(dir, "meta.json")
      if (!fs.existsSync(metaPath)) continue
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
        workspace?: string
        docPath?: string
        versions?: Array<{ version?: number; file?: string }>
      }
      if (path.resolve(meta.workspace ?? "") !== path.resolve(input.workspace)) continue
      if (meta.docPath !== input.docPath) continue
      const record = meta.versions?.find((item) => item.version === input.version)
      if (!record) continue
      const base = record.file?.replace(/\.md$/, "") ?? `v${input.version}`
      fs.writeFileSync(path.join(dir, `${base}.json`), `${JSON.stringify(input.model, null, 2)}\n`)
      return
    }
  }
  throw new Error(`未找到历史版本 v${input.version}: ${input.docPath}`)
}

export function modelWithHashes(model: RequirementModel): RequirementModel {
  const result = { ...model }
  for (const collection of ["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"] as const) {
    result[collection] = model[collection].map((item) => ({ ...item, contentHash: item.contentHash ?? itemContentHash(item) })) as never
  }
  return result
}
