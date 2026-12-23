/** 工作区内部路径安全：拒绝绝对路径、..、符号链接逃逸与非普通文件。 */
import fs from "node:fs"
import path from "node:path"
import { ToolFailure, ErrCodes } from "./errors"

/** 代码工件根目录（code 通道唯一可读写的落位；与 CODE_SYSTEM_PROMPT 落位纪律一致）。 */
export const CODE_ARTIFACT_DIRS = ["sql", "ddl", "spark-app", "flink-app"] as const

/** 代码通道工件判定：必须落在代码目录下且不是 markdown 文档。 */
export function isCodeArtifactPath(file: string): boolean {
  const normalized = String(file ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
  if (!normalized || /\.md$/i.test(normalized)) return false
  return CODE_ARTIFACT_DIRS.some((dir) => normalized.startsWith(`${dir}/`) && normalized.length > dir.length + 1)
}


export function assertSafeWorkspaceDirectory(root: string, relativePath: string): string {
  const absolute = resolveInsideWorkspace(root, relativePath)
  const realRoot = fs.realpathSync(root)
  const relParts = path.relative(path.resolve(root), absolute).split(path.sep).filter(Boolean)
  let cursor = realRoot
  for (const part of relParts) {
    cursor = path.join(cursor, part)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(cursor)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区内部目录包含符号链接或非目录组件：${relativePath}`)
    }
    const real = fs.realpathSync(cursor)
    const rel = path.relative(realRoot, real)
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区目录指向外部：${relativePath}`)
    }
  }
  return absolute
}

/** 内部普通文件：父目录必须安全，目标若已存在则不能是符号链接或非普通文件。 */
export function assertSafeWorkspaceFile(root: string, relativePath: string): string {
  const absolute = resolveInsideWorkspace(root, relativePath)
  const rel = path.relative(path.resolve(root), absolute)
  const parent = path.dirname(rel)
  if (parent && parent !== ".") assertSafeWorkspaceDirectory(root, parent)
  let stat: fs.Stats | undefined
  try { stat = fs.lstatSync(absolute) } catch { stat = undefined }
  if (stat?.isSymbolicLink() || (stat && !stat.isFile())) {
    throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区文件不允许符号链接或非普通文件：${relativePath}`)
  }
  return absolute
}

/** 安全递归列出工作区文件：任何符号链接、非普通文件或父目录逃逸都 fail closed。 */
export function listWorkspaceFiles(root: string, relativeDir: string): string[] {
  const directory = assertSafeWorkspaceDirectory(root, relativeDir)
  const realRoot = fs.realpathSync(root)
  const output: string[] = []
  const walk = (absoluteDir: string, relative: string): void => {
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const childRel = relative ? `${relative}/${entry.name}` : entry.name
      const childAbs = path.join(absoluteDir, entry.name)
      const stat = fs.lstatSync(childAbs)
      if (stat.isSymbolicLink()) {
        throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区扫描拒绝符号链接：${childRel}`)
      }
      if (stat.isDirectory()) {
        assertSafeWorkspaceDirectory(realRoot, childRel)
        walk(childAbs, childRel)
      } else if (stat.isFile()) {
        assertSafeWorkspaceFile(realRoot, childRel)
        output.push(childAbs)
      }
    }
  }
  walk(directory, relativeDir)
  return output
}

export function resolveInsideWorkspace(root: string, relativePath: string): string {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\0")) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_PATH_INVALID: 文件路径不能为空或包含 NUL")
  }
  const normalized = relativePath.replaceAll("\\", "/")
  if (path.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized) || normalized.split("/").includes("..")) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_PATH_TRAVERSAL: 只允许工作区内相对路径：${relativePath}`)
  }
  const absolute = path.resolve(root, normalized)
  const relative = path.relative(path.resolve(root), absolute)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_PATH_TRAVERSAL: 路径越过工作区：${relativePath}`)
  }
  const realRoot = fs.realpathSync(root)
  let cursor = absolute
  const missing: string[] = []
  while (true) {
    let stat: fs.Stats | undefined
    try { stat = fs.lstatSync(cursor) } catch { stat = undefined }
    // existsSync 会把悬空符号链接当成“不存在”；这里必须识别并拒绝。
    if (stat?.isSymbolicLink()) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 路径包含悬空或外部符号链接：${relativePath}`)
    }
    if (stat) break
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    missing.unshift(path.basename(cursor))
    cursor = parent
  }
  const realParent = fs.realpathSync(cursor)
  const realTarget = path.resolve(realParent, ...missing)
  const realRelative = path.relative(realRoot, realTarget)
  if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_PATH_ESCAPE: 符号链接目标越过工作区：${relativePath}`)
  }
  return absolute
}
