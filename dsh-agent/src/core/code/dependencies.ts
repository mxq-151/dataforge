/**
 * 调度代码头 @依赖 推导：从设计表映射/血缘上游表，匹配工作区已有代码产物的 @entity，
 * 生成可被调度提交解析的任务引用：
 * - 会话上下文含 projectCode + deployEnv：完整任务名 {项目编码}_{中段}_{环境}_{类名|SQL文件名}；
 * - 仅有 projectCode（缺部署环境，真实会话默认）：环境无关引用 {项目编码}.{作业名}，
 *   调度提交时按所选部署环境解析为完整任务名（同目录按作业名兜底匹配），避免依赖恒为空；
 * - 缺 projectCode 无法确定所属项目：返回 unresolved，不编造任务名。
 * 找不到工作区上游产物的表同样返回 unresolved，由调用方写入 warnings。
 * 上游表已在设计 tableMappings 声明为可生成代码的目标表（非 ods 层）但产物尚未落盘时，
 * 按表映射与落位命名规则确定性推导任务引用，避免脚手架顺序导致 @依赖 恒为空。
 */
import fs from "node:fs"
import path from "node:path"
import { parseDesignDocModel, type DesignDocModel, type WarehouseDesignTableMapping } from "@dataforge/contracts"
import { listWorkspaceFiles } from "../../shared/workspace-paths"
import { isQualitySqlPath, layerPrefixOfTable, normalizeLayerCode } from "../../sdk/workspace"
import { jvmEntryClassName } from "./templates"

export interface DerivedDependencies {
  dependencies: string[]
  unresolved: string[]
  reason?: string
}

export interface DependencyMappingHint {
  layer?: string
  database?: string
  table: string
  engine?: string
}

/** 归一为裸表名：去库前缀、路径、IRI、`（layer）` 后缀，转小写。 */
export function bareTableOf(raw: string): string {
  let text = String(raw ?? "").trim().replace(/^[`"']+|[`"']+$/g, "")
  text = text.replace(/\s*[（(][^()（）]*[)）]\s*$/g, "").trim()
  if (/^table:/i.test(text)) {
    const segments = text.slice(6).replaceAll("\\", "/").split("/").filter(Boolean)
    text = segments[2] ?? segments[segments.length - 1] ?? text
  }
  if (text.includes("/")) text = text.split("/").filter(Boolean).pop() ?? text
  if (text.includes(".")) text = text.slice(text.lastIndexOf(".") + 1)
  return text.toLowerCase()
}

function sanitizeSegment(value: string): string {
  const cleaned = String(value ?? "")
    .trim()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 200)
  return cleaned
}

function leafOf(absolute: string): string {
  const fileName = path.basename(absolute)
  return sanitizeSegment(fileName.replace(/\.[^.]+$/, ""))
}

function taskNameFor(input: {
  root: string
  absolute: string
  projectCode: string
  deployEnv: string
}): string | undefined {
  const relative = path.relative(input.root, input.absolute).replaceAll(path.sep, "/")
  const segments = relative.split("/").filter(Boolean)
  const leaf = leafOf(input.absolute)
  if (!leaf) return undefined
  const projectCode = sanitizeSegment(input.projectCode)
  const deployEnv = sanitizeSegment(input.deployEnv)
  if (!projectCode || !deployEnv) return undefined
  if (segments[0] === "sql" || segments[0] === "sqls") {
    const dirs = segments.slice(1, -1)
    const scope = sanitizeSegment(dirs.join("_"))
    return [projectCode, scope, deployEnv, leaf].filter(Boolean).join("_")
  }
  if (segments[0] === "spark-app" || segments[0] === "flink-app") {
    let content = ""
    try {
      content = fs.readFileSync(input.absolute, "utf8")
    } catch {
      return undefined
    }
    const pkg = /^\s*package\s+([A-Za-z_][\w.]*)/m.exec(content)?.[1] ?? ""
    if (!pkg) return undefined
    const scope = sanitizeSegment(pkg.replace(/^com\.dataforge\./i, "").replace(/\./g, "_"))
    return [projectCode, scope, deployEnv, leaf].filter(Boolean).join("_")
  }
  return undefined
}

function domainOfTable(bare: string): string {
  const parts = bare.split("_").filter(Boolean)
  return parts.length >= 2 ? parts[1]! : ""
}

/** 工作区代码风格：同引擎已有 SQL 产物按 SQL 命名；否则存在 JVM 源码按类名命名；默认 SQL。 */
function workspaceCodeStyle(workspaceRoot: string, engine: string): "sql" | "jvm" {
  if (engine) {
    try {
      if (fs.existsSync(path.join(workspaceRoot, "sql", engine))) {
        const files = listWorkspaceFiles(workspaceRoot, `sql/${engine}`)
        if (files.some((file) => /\.sql$/i.test(file))) return "sql"
      }
    } catch {
      // 扫描失败按后续探测
    }
  }
  for (const dir of ["spark-app", "flink-app"]) {
    try {
      if (!fs.existsSync(path.join(workspaceRoot, dir))) continue
      if (listWorkspaceFiles(workspaceRoot, dir).some((file) => /\.(?:java|scala)$/i.test(file))) return "jvm"
    } catch {
      // 忽略不可扫描目录
    }
  }
  return "sql"
}

/** 上游表在设计 tableMappings 声明为可生成代码的目标表（非 ods 层）时，按命名规则合成任务引用。 */
function synthesizedRef(input: {
  workspaceRoot: string
  projectCode: string
  deployEnv?: string
  mapping: DependencyMappingHint
  engineHint?: string
}): string | undefined {
  const bare = bareTableOf(input.mapping.table)
  const layer = normalizeLayerCode(input.mapping.layer) ?? layerPrefixOfTable(bare)
  if (!bare || !layer || layer === "ods") return undefined
  const engine = String(input.mapping.engine ?? input.engineHint ?? "").trim().toLowerCase()
  if (!engine) return undefined
  const style = workspaceCodeStyle(input.workspaceRoot, engine)
  const leaf = style === "jvm" ? jvmEntryClassName(bare) : sanitizeSegment(bare)
  if (!leaf) return undefined
  if (!input.deployEnv) return `${input.projectCode}.${leaf}`
  const database = String(input.mapping.database ?? "").trim().toLowerCase()
  if (!database) return undefined
  const scope = style === "jvm"
    ? sanitizeSegment(`${layer}_${domainOfTable(bare)}_job`)
    : sanitizeSegment(`${engine}_${database}`)
  const taskName = [input.projectCode, scope, input.deployEnv, leaf].filter(Boolean).join("_")
  return `${input.projectCode}.${taskName}`
}

/** 推导 @依赖：上游表在当前工作区有产物时返回可被调度解析的任务引用。 */
export function deriveDependencies(input: {
  workspaceRoot: string
  upstreamTables: string[]
  /** 当前目标表：过滤自依赖。 */
  targetTable?: string
  projectCode?: string
  deployEnv?: string
  /** 设计 tableMappings：上游产物尚未落盘时按映射合成任务引用。 */
  mappings?: DependencyMappingHint[]
  /** 当前文件引擎：上游映射缺 engine 时兜底。 */
  engineHint?: string
}): DerivedDependencies {
  const targetBare = bareTableOf(input.targetTable ?? "")
  const upstreamRaw = [...new Set(input.upstreamTables.map((item) => String(item ?? "").trim()).filter(Boolean))]
    .filter((item) => !targetBare || bareTableOf(item) !== targetBare)
  if (upstreamRaw.length === 0) return { dependencies: [], unresolved: [] }
  const wanted = new Set(upstreamRaw.map(bareTableOf).filter(Boolean))
  const projectCode = input.projectCode?.trim()
  const deployEnv = input.deployEnv?.trim()
  if (!projectCode) {
    return {
      dependencies: [],
      unresolved: upstreamRaw,
      reason: "缺少会话上下文：projectCode（项目编码），无法确定调度任务所属项目",
    }
  }
  const mappingsByBare = new Map<string, DependencyMappingHint>()
  for (const mapping of input.mappings ?? []) {
    const bare = bareTableOf(mapping.table)
    if (bare && !mappingsByBare.has(bare)) mappingsByBare.set(bare, mapping)
  }
  const seenAnchors = new Set<string>()
  const resolvedAnchors = new Set<string>()
  const dependencies: string[] = []
  const scanDirs = ["sql", "sqls", "spark-app", "flink-app"]
  for (const dir of scanDirs) {
    if (!fs.existsSync(path.join(input.workspaceRoot, dir))) continue
    let files: string[] = []
    try {
      files = listWorkspaceFiles(input.workspaceRoot, dir)
    } catch {
      continue
    }
    for (const absolute of files) {
      if (!/\.(?:sql|java|scala)$/i.test(absolute)) continue
      let content = ""
      try {
        content = fs.readFileSync(absolute, "utf8")
      } catch {
        continue
      }
      const anchors = [...content.matchAll(/^\s*(?:--|\/\/|#)\s*@entity\s*:\s*(.+)$/gm)]
        .map((match) => bareTableOf(match[1] ?? ""))
        .filter(Boolean)
      for (const anchor of anchors) {
        if (!wanted.has(anchor)) continue
        seenAnchors.add(anchor)
        let ref: string | undefined
        if (deployEnv) {
          const taskName = taskNameFor({ root: input.workspaceRoot, absolute, projectCode, deployEnv })
          if (taskName) ref = `${projectCode}.${taskName}`
        } else {
          // 缺部署环境上下文：输出环境无关引用（调度提交时按所选环境解析为完整任务名）
          const leaf = leafOf(absolute)
          if (leaf) ref = `${projectCode}.${leaf}`
        }
        if (!ref) continue
        resolvedAnchors.add(anchor)
        if (!dependencies.includes(ref)) dependencies.push(ref)
      }
    }
  }
  // 上游产物尚未落盘（如新项目按层/乱序脚手架）：按设计 tableMappings 确定性合成任务引用。
  for (const item of upstreamRaw) {
    const bare = bareTableOf(item)
    if (!bare || seenAnchors.has(bare) || resolvedAnchors.has(bare)) continue
    const mapping = mappingsByBare.get(bare)
    if (!mapping) continue
    const ref = synthesizedRef({
      workspaceRoot: input.workspaceRoot,
      projectCode,
      ...(deployEnv ? { deployEnv } : {}),
      mapping,
      ...(input.engineHint ? { engineHint: input.engineHint } : {}),
    })
    if (!ref) continue
    resolvedAnchors.add(bare)
    if (!dependencies.includes(ref)) dependencies.push(ref)
  }
  const unresolved = upstreamRaw.filter((item) => !resolvedAnchors.has(bareTableOf(item)))
  return { dependencies, unresolved }
}

const designModelCache = new Map<string, { stamp: string; models: DesignDocModel[] }>()

/** 读取工作区 docs/**\/*_数仓设计.md 的已解析模型（按 mtime/size 缓存）。 */
export function discoverWorkspaceDesignModels(workspaceRoot: string): DesignDocModel[] {
  let files: string[] = []
  try {
    if (!fs.existsSync(path.join(workspaceRoot, "docs"))) return []
    files = listWorkspaceFiles(workspaceRoot, "docs")
      .filter((file) => /_数仓设计\.md$/i.test(file))
      .sort()
  } catch {
    return []
  }
  if (files.length === 0) return []
  const stamp = files.map((file) => {
    try {
      const stat = fs.statSync(file)
      return `${file}:${stat.mtimeMs}:${stat.size}`
    } catch {
      return file
    }
  }).join("|")
  const cached = designModelCache.get(workspaceRoot)
  if (cached && cached.stamp === stamp) return cached.models
  const models: DesignDocModel[] = []
  for (const file of files) {
    try {
      const parsed = parseDesignDocModel(fs.readFileSync(file, "utf8"))
      if (parsed.layout !== "merged-v2") continue
      if (parsed.issues.some((issue) => issue.severity === "error")) continue
      models.push(parsed.model)
    } catch {
      // 不可解析文档不参与推导
    }
  }
  designModelCache.set(workspaceRoot, { stamp, models })
  return models
}

function findDesignMapping(
  models: DesignDocModel[],
  targetBare: string,
): { mapping?: WarehouseDesignTableMapping; model?: DesignDocModel } {
  for (const model of models) {
    for (const mapping of model.design?.tableMappings ?? []) {
      if (bareTableOf(mapping.table) === targetBare) return { mapping, model }
    }
  }
  return {}
}

function targetTableOfFile(content: string, isQuality: boolean): string | undefined {
  if (isQuality) {
    const quality = /^\s*(?:--|\/\/|#)\s*@quality\s*:\s*(.+)$/m.exec(content)?.[1] ?? ""
    const target = /(?:^|\s)target\s*=\s*([^\s]+)/.exec(quality)?.[1]
    if (target) return bareTableOf(target)
  }
  const entity = /^\s*(?:--|\/\/|#)\s*@entity\s*:\s*(.+)$/m.exec(content)?.[1]
  return entity ? bareTableOf(entity) : undefined
}

export interface FileDependenciesResult extends DerivedDependencies {
  targetTable?: string
  isQuality: boolean
}

/** 从代码文件内容（@entity / @quality target）与设计文档模型推导该文件的 @依赖。 */
export function deriveDependenciesForFile(input: {
  workspaceRoot: string
  file: string
  content: string
  projectCode?: string
  deployEnv?: string
  designModels?: DesignDocModel[]
}): FileDependenciesResult {
  const normalizedFile = input.file.replaceAll("\\", "/")
  const isQuality = isQualitySqlPath(normalizedFile) || /^\s*(?:--|\/\/|#)\s*@quality\s*:/m.test(input.content)
  const targetTable = targetTableOfFile(input.content, isQuality)
  if (!targetTable) return { dependencies: [], unresolved: [], isQuality }
  const models = input.designModels ?? discoverWorkspaceDesignModels(input.workspaceRoot)
  const { mapping } = findDesignMapping(models, targetTable)
  const upstreamTables = isQuality
    ? [targetTable]
    : (mapping?.sources ?? []).map((source) => String(source ?? "").trim()).filter(Boolean)
  if (upstreamTables.length === 0) return { dependencies: [], unresolved: [], targetTable, isQuality }
  const mappings: DependencyMappingHint[] = []
  for (const model of models) {
    for (const item of model.design?.tableMappings ?? []) {
      mappings.push({
        ...(item.layer ? { layer: item.layer } : {}),
        ...(item.database ? { database: item.database } : {}),
        table: item.table,
        ...(item.engine ? { engine: item.engine } : {}),
      })
    }
  }
  const engineHint = /^sql\/([^/]+)\//i.exec(normalizedFile)?.[1]
  const derived = deriveDependencies({
    workspaceRoot: input.workspaceRoot,
    upstreamTables,
    ...(isQuality ? {} : { targetTable }),
    ...(input.projectCode ? { projectCode: input.projectCode } : {}),
    ...(input.deployEnv ? { deployEnv: input.deployEnv } : {}),
    mappings,
    ...(engineHint ? { engineHint } : {}),
  })
  return { ...derived, targetTable, isQuality }
}
