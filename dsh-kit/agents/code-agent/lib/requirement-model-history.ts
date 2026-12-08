/**
 * 上一正式交付需求模型的只读历史适配。
 *
 * shared/doc-history 当前只持久化 vN.md，但 meta.json 已记录 workspace、
 * docPath、version 与 hash。这里通过这些可信元数据定位版本目录，再尝试
 * 读取同版本 vN.json；不复制 docKey/hostKey 算法，也不猜测路径。
 *
 * 任一缺失、解析失败或投影校验失败都返回 model=null。调用方必须采用
 * “当前项全部 added”的保守策略，绝不能把历史解析失败当成 unchanged。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { latestDistinctVersion } from "../../../shared/lib/doc-history"
import {
  requirementModelSchema,
  verifyRequirementModel,
  type RequirementModel,
} from "../../../../theia-ext/src/common/requirement-model"

interface HistoryMeta {
  docPath?: unknown
  workspace?: unknown
  versions?: Array<{
    version?: unknown
    hash?: unknown
    file?: unknown
    kind?: unknown
  }>
}

export interface PreviousDeliveredModel {
  model: RequirementModel | null
  previousDocHash?: string
  previousVersion?: number
  previousDocument?: string
  warning?: string
}

function historyRoot(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
}

function normalizeDocPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "")
}

/** 通过 meta.json 精确匹配版本，避免复制私有 docKey/hostKey 路径规则。 */
function findVersionDirectory(
  workspace: string,
  docPath: string,
  version: number,
  hash: string,
): string | null {
  const root = path.join(historyRoot(), "doc-history")
  let hosts: fs.Dirent[]
  try {
    hosts = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  const expectedWorkspace = path.resolve(workspace)
  const expectedDocPath = normalizeDocPath(docPath)
  for (const host of hosts) {
    if (!host.isDirectory()) continue
    const hostDir = path.join(root, host.name)
    let keys: fs.Dirent[]
    try {
      keys = fs.readdirSync(hostDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const key of keys) {
      if (!key.isDirectory()) continue
      const dir = path.join(hostDir, key.name)
      let meta: HistoryMeta
      try {
        meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as HistoryMeta
      } catch {
        continue
      }
      if (!meta || typeof meta !== "object" || !Array.isArray(meta.versions)) continue
      if (typeof meta.workspace !== "string" || path.resolve(meta.workspace) !== expectedWorkspace) continue
      if (typeof meta.docPath !== "string" || normalizeDocPath(meta.docPath) !== expectedDocPath) continue
      const matched = meta.versions.some((item) =>
        item && item.version === version &&
        typeof item.hash === "string" && item.hash.replace(/^sha256:/, "") === hash,
      )
      if (matched) return dir
    }
  }
  return null
}

export function loadPreviousDeliveredRequirementModel(input: {
  workspace: string
  docPath: string
  currentDocHash: string
}): PreviousDeliveredModel {
  let previous: ReturnType<typeof latestDistinctVersion> = null
  try {
    previous = latestDistinctVersion({
      workspace: input.workspace,
      docPath: input.docPath,
      hash: input.currentDocHash.replace(/^sha256:/, ""),
      baseline: "delivered",
    })
  } catch {
    return { model: null }
  }
  if (!previous) return { model: null }

  const base = {
    previousDocHash: previous.hash,
    previousVersion: previous.version,
    previousDocument: previous.content,
  }
  const dir = findVersionDirectory(input.workspace, input.docPath, previous.version, previous.hash)
  if (!dir) return { ...base, model: null }
  const modelPath = path.join(dir, `v${previous.version}.json`)
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(modelPath, "utf8")) as unknown
  } catch {
    return { ...base, model: null, warning: "上一正式交付版本没有可读的需求模型，本轮按首次实现处理" }
  }
  const parsed = requirementModelSchema.safeParse(raw)
  if (!parsed.success) {
    return { ...base, model: null, warning: "上一正式交付需求模型格式非法，本轮全部按 added 处理" }
  }
  const model = parsed.data as RequirementModel
  // 历史正文可能由旧版投影器生成：只要求模型结构/稳定 ID 合法且 documentHash
  // 绑定该交付版本，不用当前投影器改写历史后再要求逐字一致。
  const verification = verifyRequirementModel({
    model,
    actualDocumentHash: previous.hash,
  })
  if (!verification.ok) {
    return { ...base, model: null, warning: "上一正式交付需求模型校验失败，本轮不得按 unchanged 处理" }
  }
  return { ...base, model }
}
