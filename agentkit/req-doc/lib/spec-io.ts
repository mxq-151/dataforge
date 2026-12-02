/** requirement-spec.json 的读写与路径解析（工具层共用）。 */
import fs from "node:fs"
import path from "node:path"
import { readText, writeJsonAtomic } from "../../shared/lib/io"
import { domainSpecPath, safeDomainDirName, SPEC_FILE } from "./constants"
import type { ReqRunState } from "./run"
import type { ReqSpec } from "./spec"

/** run 的规格路径：已有 doc.dir 时与文档同目录，否则按业务名派生。 */
export function specPathOfRun(root: string, state: ReqRunState): string {
  const dirName = state.doc?.dir ?? safeDomainDirName(state.businessName)
  return domainSpecPath(root, dirName)
}

export function readSpecFile(filePath: string): ReqSpec | null {
  const text = readText(filePath)
  if (!text) return null
  try {
    return JSON.parse(text) as ReqSpec
  } catch {
    return null
  }
}

export function writeSpecFile(filePath: string, spec: ReqSpec): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  writeJsonAtomic(filePath, spec)
}

export { SPEC_FILE }
