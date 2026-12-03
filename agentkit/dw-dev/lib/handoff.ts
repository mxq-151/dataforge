/**
 * G0：handoff v3 校验与版本解析。
 *
 * 版本契约尚未定稿（req-doc 设计稿只写 publishVersionRef=run）。本实现显式接受三种来源：
 * 1. handoff.publishVersion（顶层数字，临时通道）；
 * 2. handoff.binding.publishVersion；
 * 3. publishVersionRef=run 时，从 req-doc run 状态读取固定版本。
 * 三者都没有 → E_HANDOFF_PUBLISH_VERSION_MISSING，绝不回落到当前成功发布版。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import {
  findLatestArtifact,
  getArtifactById,
  getLatestArtifact,
  readArtifactContent,
  type ArtifactRow,
} from "../../shared/lib/runstore"
import { canonicalJson } from "./contract"
import { DW_ERROR, PUBLISH_VERSION_MISSING_MESSAGE, blocker, type DwIssue } from "./errors"
import { proposalItems, specBusinessName, specDomainCodes, specSchemaVersion } from "./spec"
import type { HandoffV3, RequirementSpec } from "./types"

export type VersionResolver = (runId: string) => number | null

export type HandoffLoadResult =
  | { ok: true; handoff: HandoffV3; issues: DwIssue[] }
  | { ok: false; code: string; message: string }

export function sha256Text(text: string): string {
  return `sha256:${crypto.createHash("sha256").update(text, "utf8").digest("hex")}`
}

export function sha256File(file: string): string | null {
  try {
    return `sha256:${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`
  } catch {
    return null
  }
}

/** specHash = sha256(canonicalJson(spec 去掉 trace.specHash 与顶层 specHash))。 */
export function computeSpecHash(spec: RequirementSpec): string {
  const clone = JSON.parse(JSON.stringify(spec)) as RequirementSpec
  delete clone.specHash
  if (clone.trace && typeof clone.trace === "object") delete clone.trace.specHash
  return sha256Text(canonicalJson(clone))
}

function normalizeHash(value: string): string {
  const text = String(value ?? "").trim()
  return text.startsWith("sha256:") ? text.toLowerCase() : `sha256:${text.toLowerCase()}`
}

/** dw 工具按 req-doc run 读 spec（SQLite 产物；旧 run 仍带 specPath 时回退文件）。 */
export function loadRunSpec(
  root: string,
  sourceRunId: string,
  artifactId?: number,
  legacySpecPath?: string,
): RequirementSpec | null {
  const artifact =
    (artifactId ? getArtifactById(root, artifactId) : null)
    ?? getLatestArtifact(root, sourceRunId, "spec", "requirement-spec.json")
  const raw = artifact ? readArtifactContent(root, artifact) : null
  if (raw) {
    try {
      return JSON.parse(raw) as RequirementSpec
    } catch {
      return null
    }
  }
  if (!artifact && legacySpecPath) return readJsonFile<RequirementSpec>(legacySpecPath)
  return null
}

/** 解析 handoff 对象（v3 / kit=req-doc）。 */
export function parseHandoff(parsed: unknown): HandoffLoadResult {
  const handoff = parsed as HandoffV3
  if (!handoff || typeof handoff !== "object" || handoff.version !== 3) {
    return {
      ok: false,
      code: DW_ERROR.HANDOFF_VERSION_UNSUPPORTED,
      message: `只接受 req-doc handoff v3；收到 version=${String((handoff as { version?: unknown })?.version ?? "缺失")}`,
    }
  }
  if (handoff.kit !== "req-doc") {
    return { ok: false, code: DW_ERROR.HANDOFF_VERSION_UNSUPPORTED, message: `handoff.kit 必须为 req-doc，收到 ${handoff.kit}` }
  }
  return { ok: true, handoff, issues: [] }
}

/** 解析 handoff 产物：handoffArtifactId 精确取，reqRunId 取该 run 最新版，缺省取全项目最新 req-doc handoff。 */
export function resolveHandoffArtifact(
  root: string,
  input: { reqRunId?: string; handoffArtifactId?: number },
): ArtifactRow | null {
  if (input.handoffArtifactId) return getArtifactById(root, input.handoffArtifactId)
  if (input.reqRunId) return getLatestArtifact(root, input.reqRunId, "handoff", "handoff.json")
  return findLatestArtifact(root, "handoff", "handoff.json", "req-doc")
}

/** 从 handoff 自身解析发布版；只有显式数字才算“可用版本”。 */
export function publishVersionFromHandoff(handoff: HandoffV3): number | null {
  const candidates: unknown[] = [handoff.publishVersion, handoff.binding?.publishVersion]
  const ref = handoff.binding?.publishVersionRef
  if (typeof ref === "number") candidates.push(ref)
  if (typeof ref === "string" && /^\d+$/.test(ref.trim())) candidates.push(Number(ref))
  for (const value of candidates) {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  }
  return null
}

export type ResolveVersionResult =
  | { ok: true; publishVersion: number; source: "handoff" | "req-run" }
  | { ok: false; code: string; message: string }

export function resolvePublishVersion(
  handoff: HandoffV3,
  resolveRunVersion?: VersionResolver,
): ResolveVersionResult {
  const direct = publishVersionFromHandoff(handoff)
  if (direct !== null) return { ok: true, publishVersion: direct, source: "handoff" }
  const resolved = resolveRunVersion?.(handoff.runId)
  if (typeof resolved === "number" && Number.isInteger(resolved) && resolved > 0) {
    return { ok: true, publishVersion: resolved, source: "req-run" }
  }
  return { ok: false, code: DW_ERROR.HANDOFF_PUBLISH_VERSION_MISSING, message: PUBLISH_VERSION_MISSING_MESSAGE }
}

export type IntakeInput = {
  root: string
  reqRunId?: string
  handoffArtifactId?: number
  expectedSpecHash?: string
  allowPartial?: boolean
  resolveRunVersion?: VersionResolver
}

export type IntakeResult =
  | {
      ok: true
      handoff: HandoffV3
      spec: RequirementSpec
      publishVersion: number
      publishVersionSource: "handoff" | "req-run"
      businessName: string
      domainCodes: string[]
      issues: DwIssue[]
    }
  | { ok: false; code: string; message: string; issues?: DwIssue[] }

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T
  } catch {
    return null
  }
}

/**
 * G0 门禁：存在性、v3、哈希、schema、就绪、proposals 覆盖、版本可用。
 * 任一失败返回明确错误码，不创建 run。
 */
export function intakeHandoff(input: IntakeInput): IntakeResult {
  const handoffArtifact = resolveHandoffArtifact(input.root, input)
  if (!handoffArtifact) {
    return {
      ok: false,
      code: DW_ERROR.HANDOFF_NOT_FOUND,
      message: input.reqRunId
        ? `req-doc run ${input.reqRunId} 没有 handoff 产物（kind=handoff）；请先 req-finalize`
        : "项目内没有 req-doc handoff 产物（kind=handoff）；请先完成 req-doc finalize",
    }
  }
  const raw = readArtifactContent(input.root, handoffArtifact)
  if (!raw) {
    return { ok: false, code: DW_ERROR.HANDOFF_NOT_FOUND, message: `handoff 产物 ${handoffArtifact.id} 内容不可读` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      ok: false,
      code: DW_ERROR.HANDOFF_VERSION_UNSUPPORTED,
      message: `handoff 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const loaded = parseHandoff(parsed)
  if (!loaded.ok) return loaded
  const { handoff } = loaded
  const issues: DwIssue[] = []

  const requirement = handoff.requirement
  if (!requirement?.docPath) {
    return { ok: false, code: DW_ERROR.HANDOFF_SPEC_MISSING, message: "handoff.requirement 缺 docPath" }
  }
  if (!fs.existsSync(requirement.docPath)) {
    return { ok: false, code: DW_ERROR.HANDOFF_SPEC_MISSING, message: `需求文档不存在：${requirement.docPath}` }
  }

  // spec 从 req-doc 的 SQLite 产物读取：优先 handoff 里的 artifactId，其次该 run 最新版；
  // 旧 handoff 只带 specPath 时回退读文件（兼容历史 run）。
  let spec: RequirementSpec | null = null
  const specArtifact =
    (requirement.specArtifactId ? getArtifactById(input.root, requirement.specArtifactId) : null)
    ?? getLatestArtifact(input.root, handoff.runId, "spec", "requirement-spec.json")
  const specRaw = specArtifact ? readArtifactContent(input.root, specArtifact) : null
  if (specRaw) {
    try {
      spec = JSON.parse(specRaw) as RequirementSpec
    } catch {
      spec = null
    }
  }
  if (!spec && requirement.specPath) {
    spec = readJsonFile<RequirementSpec>(requirement.specPath)
  }
  if (!spec) {
    return {
      ok: false,
      code: DW_ERROR.HANDOFF_SPEC_MISSING,
      message: specArtifact
        ? `spec 产物 ${specArtifact.id} 不是合法 JSON`
        : "req-doc run 没有 spec 产物（kind=spec）；请重跑 req-doc",
    }
  }
  const schemaVersion = specSchemaVersion(spec)
  if (!/^req-spec\/1\./.test(schemaVersion)) {
    return {
      ok: false,
      code: DW_ERROR.REQ_SCHEMA_UNSUPPORTED,
      message: `不支持的 spec.schemaVersion=${schemaVersion || "(缺失)"}；需要 req-spec/1.x`,
    }
  }

  if (input.expectedSpecHash && normalizeHash(input.expectedSpecHash) !== normalizeHash(requirement.specHash)) {
    return { ok: false, code: DW_ERROR.REQ_SPEC_DRIFT, message: "expectedSpecHash 与 handoff.specHash 不一致（CAS 失败）" }
  }
  const actualSpecHash = computeSpecHash(spec)
  if (normalizeHash(actualSpecHash) !== normalizeHash(requirement.specHash)) {
    return {
      ok: false,
      code: DW_ERROR.REQ_SPEC_DRIFT,
      message: `specHash 不一致：handoff=${requirement.specHash} 实际=${actualSpecHash}；请重跑 req-doc finalize`,
      issues: [blocker(DW_ERROR.REQ_SPEC_DRIFT, "specHash 漂移", requirement.specId)],
    }
  }
  const actualDocHash = sha256File(requirement.docPath)
  if (!actualDocHash || normalizeHash(actualDocHash) !== normalizeHash(requirement.docHash)) {
    return {
      ok: false,
      code: DW_ERROR.REQ_SPEC_DRIFT,
      message: `docHash 不一致：handoff=${requirement.docHash} 实际=${actualDocHash ?? "读取失败"}；请重跑 req-doc finalize`,
    }
  }
  if (handoff.binding?.contentHash && spec.binding?.contentHash) {
    if (normalizeHash(String(handoff.binding.contentHash)) !== normalizeHash(String(spec.binding.contentHash))) {
      return { ok: false, code: DW_ERROR.REQ_SPEC_DRIFT, message: "handoff.binding.contentHash 与 spec.binding.contentHash 不一致" }
    }
  }

  const blocking = Number(handoff.coverage?.blockingOpenQuestions ?? 0)
  if (blocking > 0) {
    return {
      ok: false,
      code: DW_ERROR.REQ_BLOCKING_QUESTION,
      message: `存在 ${blocking} 个 blocking OpenQuestion，不得开始数仓设计`,
      issues: [blocker(DW_ERROR.REQ_BLOCKING_QUESTION, `blockingOpenQuestions=${blocking}`)],
    }
  }
  const readiness = handoff.readiness ?? {}
  const blockers = Array.isArray(readiness.blockers) ? readiness.blockers.filter(Boolean) : []
  if (blockers.length > 0 || readiness.dwDev === "blocked") {
    return {
      ok: false,
      code: DW_ERROR.REQ_BLOCKING_QUESTION,
      message: `readiness 为 blocked：${blockers.join("、") || "blockers 非空"}`,
      issues: blockers.map((item) => blocker(DW_ERROR.REQ_BLOCKING_QUESTION, String(item))),
    }
  }
  if (readiness.dwDev !== "ready") {
    if (readiness.dwDev === "partial" && input.allowPartial) {
      issues.push({
        code: "E_READINESS_PARTIAL",
        message: "handoff 为 partial，已按用户显式 allowPartial 继续；unverified 必须进入设计文档第 9 章",
        severity: "warning",
      })
    } else if (readiness.dwDev === "partial") {
      return {
        ok: false,
        code: DW_ERROR.HANDOFF_NOT_READY,
        message: "handoff readiness.dwDev=partial；仅在用户显式 allowPartial 时才能继续",
      }
    } else {
      return {
        ok: false,
        code: DW_ERROR.HANDOFF_NOT_READY,
        message: `handoff readiness.dwDev=${String(readiness.dwDev ?? "缺失")}，不得开始设计`,
      }
    }
  }

  // proposals[] 必须覆盖全部 C/Q/S，且 proposedId 与 spec 一致
  const proposals = Array.isArray(handoff.proposals) ? handoff.proposals : []
  const proposalByRef = new Map(proposals.map((proposal) => [proposal.reqRef, proposal]))
  const missing: string[] = []
  for (const item of proposalItems(spec)) {
    const proposal = proposalByRef.get(item.ref)
    if (!proposal) {
      missing.push(item.ref)
      continue
    }
    const expected = item.raw.proposedId ?? item.raw.assetId
    if (typeof expected === "string" && expected && proposal.proposedId && proposal.proposedId !== expected) {
      issues.push(
        blocker(DW_ERROR.HANDOFF_PROPOSALS_GAP, `proposals[${item.ref}].proposedId 与 spec 不一致：${proposal.proposedId} ≠ ${expected}`, item.ref),
      )
    }
  }
  if (missing.length) {
    return {
      ok: false,
      code: DW_ERROR.HANDOFF_PROPOSALS_GAP,
      message: `handoff.proposals[] 未覆盖：${missing.join("、")}；请 req-doc 重新 finalize`,
      issues: missing.map((ref) => blocker(DW_ERROR.HANDOFF_PROPOSALS_GAP, `proposals 缺少 ${ref}`, ref)),
    }
  }

  const version = resolvePublishVersion(handoff, input.resolveRunVersion)
  if (!version.ok) return { ok: false, code: version.code, message: version.message }

  return {
    ok: true,
    handoff,
    spec,
    publishVersion: version.publishVersion,
    publishVersionSource: version.source,
    businessName: requirement.businessName || specBusinessName(spec),
    domainCodes: requirement.domainCodes?.length ? requirement.domainCodes : specDomainCodes(spec),
    issues,
  }
}
