/**
 * requirement-spec 的读写（SQLite 单写）。
 *
 * 2026-12-03 起去掉 requirement-spec.json 文件快照：spec 只作为 runstore 的
 * `artifacts(kind=spec, name=requirement-spec.json)` 版本链存在，所有工具通过
 * runId 读最新版，不再依赖文件路径。
 */
import { getLatestArtifact, insertArtifact, readArtifactContent } from "../../shared/lib/runstore"
import { SPEC_FILE } from "./constants"
import type { ReqSpec } from "./spec"

export type SpecArtifactRef = {
  artifactId: number
  version: number
  name: string
  bytes: number
}

export type SpecArtifactRead = {
  spec: ReqSpec
  artifactId: number
  version: number
}

/** 读 run 的最新 spec；不存在或损坏返回 null。 */
export function readSpecArtifact(root: string, runId: string): SpecArtifactRead | null {
  const artifact = getLatestArtifact(root, runId, "spec", SPEC_FILE)
  if (!artifact) return null
  const text = readArtifactContent(root, artifact)
  if (!text) return null
  try {
    return { spec: JSON.parse(text) as ReqSpec, artifactId: artifact.id, version: artifact.version }
  } catch {
    return null
  }
}

export function readSpec(root: string, runId: string): ReqSpec | null {
  return readSpecArtifact(root, runId)?.spec ?? null
}

/** 追加一版 spec（版本号由 runstore 自增），返回产物引用。 */
export function writeSpecArtifact(
  root: string,
  runId: string,
  spec: ReqSpec,
  producer = "req-spec-write",
): SpecArtifactRef | null {
  const record = insertArtifact(root, {
    runId,
    producer,
    kind: "spec",
    name: SPEC_FILE,
    content: JSON.stringify(spec, null, 2),
  })
  if (!record) return null
  return { artifactId: record.id, version: record.version, name: SPEC_FILE, bytes: record.bytes }
}

export { SPEC_FILE }
