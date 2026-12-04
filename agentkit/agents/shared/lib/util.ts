/**
 * 运行时基础工具：路径安全、hash。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export function sha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex")
}

/** 解析工作区内的路径；包含 .. 或绝对路径越界时抛错。 */
export function resolveInside(workspace: string, target: string): string {
  const root = path.resolve(workspace)
  const resolved = path.resolve(root, target)
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`路径越出工作区：${target}`)
  }
  return resolved
}

export function readTextFile(workspace: string, target: string): string {
  return fs.readFileSync(resolveInside(workspace, target), "utf8")
}

export function writeTextFile(workspace: string, target: string, content: string): { path: string; hash: string; bytes: number } {
  const resolved = resolveInside(workspace, target)
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  const tmp = `${resolved}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, resolved)
  return {
    path: path.relative(path.resolve(workspace), resolved).split(path.sep).join("/"),
    hash: sha256(content),
    bytes: Buffer.byteLength(content),
  }
}

export function fileExists(workspace: string, target: string): boolean {
  try {
    return fs.statSync(resolveInside(workspace, target)).isFile()
  } catch {
    return false
  }
}

export function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}
