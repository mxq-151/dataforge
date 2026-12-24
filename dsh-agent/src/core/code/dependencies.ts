/**
 * 调度代码头 @依赖 推导：从设计表映射/血缘上游表，匹配工作区已有代码产物的 @entity，
 * 按调度任务命名口径拼完整任务名（{项目编码}_{中段}_{环境}_{类名|SQL文件名}）。
 * 无法确定的依赖不编造，返回 unresolved 由调用方写入 warnings。
 */
import fs from "node:fs"
import path from "node:path"
import { listWorkspaceFiles } from "../../shared/workspace-paths"

export interface DerivedDependencies {
  dependencies: string[]
  unresolved: string[]
  reason?: string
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

function taskNameFor(input: {
  root: string
  absolute: string
  projectCode: string
  deployEnv: string
}): string | undefined {
  const relative = path.relative(input.root, input.absolute).replaceAll(path.sep, "/")
  const segments = relative.split("/").filter(Boolean)
  const fileName = segments[segments.length - 1] ?? ""
  const leaf = sanitizeSegment(fileName.replace(/\.[^.]+$/, ""))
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

/** 推导 @依赖：上游表在当前工作区有产物且会话上下文齐全时返回完整任务名引用。 */
export function deriveDependencies(input: {
  workspaceRoot: string
  upstreamTables: string[]
  /** 当前目标表：过滤自依赖。 */
  targetTable?: string
  projectCode?: string
  deployEnv?: string
}): DerivedDependencies {
  const targetBare = bareTableOf(input.targetTable ?? "")
  const upstreamRaw = [...new Set(input.upstreamTables.map((item) => String(item ?? "").trim()).filter(Boolean))]
    .filter((item) => !targetBare || bareTableOf(item) !== targetBare)
  if (upstreamRaw.length === 0) return { dependencies: [], unresolved: [] }
  const wanted = new Set(upstreamRaw.map(bareTableOf).filter(Boolean))
  const projectCode = input.projectCode?.trim()
  const deployEnv = input.deployEnv?.trim()
  if (!projectCode || !deployEnv) {
    const missing = [
      ...(!projectCode ? ["projectCode（项目编码）"] : []),
      ...(!deployEnv ? ["deployEnv（部署环境）"] : []),
    ]
    return {
      dependencies: [],
      unresolved: upstreamRaw,
      reason: `缺少会话上下文：${missing.join("、")}，无法拼完整调度任务名`,
    }
  }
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
        const taskName = taskNameFor({ root: input.workspaceRoot, absolute, projectCode, deployEnv })
        if (!taskName) continue
        resolvedAnchors.add(anchor)
        const ref = `${projectCode}.${taskName}`
        if (!dependencies.includes(ref)) dependencies.push(ref)
      }
    }
  }
  const unresolved = upstreamRaw.filter((item) => !resolvedAnchors.has(bareTableOf(item)))
  return { dependencies, unresolved }
}
