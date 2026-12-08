/**
 * 文档交付路径的唯一规范化与读取入口。
 * 只处理工作区内相对路径，不负责审查结论或状态推进。
 */
import fs from "node:fs"
import path from "node:path"

export function canonicalArtifactPath(value: unknown): string {
  const raw = String(value ?? "").trim().replace(/\\/g, "/")
  if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\0")) return ""
  const normalized = path.posix.normalize(raw).replace(/^\.\//, "")
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return ""
  return normalized
}

export function readArtifact(
  workspace: string,
  relativePath: unknown,
): { ok: true; path: string; content: string } | { ok: false; code: string; message: string } {
  const artifactPath = canonicalArtifactPath(relativePath)
  if (!artifactPath) {
    return { ok: false, code: "E_DOC_PATH", message: "文档路径必须是工作区内的相对路径" }
  }
  const root = path.resolve(workspace)
  const absolute = path.resolve(root, artifactPath)
  const relative = path.relative(root, absolute)
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return { ok: false, code: "E_DOC_PATH", message: "文档路径越出工作区" }
  }
  try {
    return { ok: true, path: artifactPath, content: fs.readFileSync(absolute, "utf8") }
  } catch {
    return { ok: false, code: "E_DOC_UNREADABLE", message: `无法读取文档：${artifactPath}` }
  }
}
