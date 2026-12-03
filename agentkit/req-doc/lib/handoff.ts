/**
 * handoff.json v3：req-doc → dw-dev 的唯一交接入口。
 *
 * 设计口径（docs/req-doc-agent-design.md 3.10）：
 * - 携带 specId/specVersion/specHash、docPath/docHash、contentHash 与 runId；
 * - coverage 是各类条目计数与 validation 分布；readiness 只允许 ready/partial/blocked；
 * - proposals[] 覆盖全部 C-*、Q-*、S-*，状态机只前进：
 *   not-pushed → pushed → approval-pending → published。
 */
import type { ReqSpec, ValidationStatus } from "./spec"

export type ProposalKind = "cleaning" | "quality" | "question"
export type ProposalStatus = "not-pushed" | "pushed" | "approval-pending" | "published"

export type ProposalRecord = {
  reqRef: string
  kind: ProposalKind
  proposedId: string
  status: ProposalStatus
  approvalIds: number[]
  assetId: string | null
  assetVersion: number | null
  updatedAt: string
}

export type CoverageBlock = {
  metrics: number
  cleaningRules: number
  qualityRules: number
  freshness: number
  deliveryObjects: number
  acceptanceItems: number
  blockingOpenQuestions: number
  validation: Record<ValidationStatus, number>
}

export type ReadinessBlock = {
  dwDev: "ready" | "partial" | "blocked"
  blockers: string[]
  warnings: string[]
}

export type HandoffV3 = {
  version: 3
  kit: "req-doc"
  handoffId: string
  runId: string
  createdAt: string
  status: "final" | "superseded"
  forced: boolean
  residualIssues: string[]
  requirement: {
    specId: string
    specVersion: number
    /** spec 产物指针（SQLite artifacts.id / version）；不再有 specPath 文件。 */
    specArtifactId: number
    specArtifactVersion: number
    specHash: string
    docPath: string
    docHash: string
    /** 交付映射产物指针（SQLite artifacts.id / version）。 */
    deliveryArtifactId: number
    deliveryArtifactVersion: number
    businessName: string
    domainCodes: string[]
  }
  binding: {
    publishVersionRef: "run"
    contentHash: string
    schemaRelease: string
    assetCount: number
  }
  coverage: CoverageBlock
  proposals: ProposalRecord[]
  readiness: ReadinessBlock
}

const PROPOSAL_ORDER: ProposalStatus[] = ["not-pushed", "pushed", "approval-pending", "published"]

export function proposalRank(status: ProposalStatus): number {
  const index = PROPOSAL_ORDER.indexOf(status)
  return index < 0 ? 0 : index
}

/** 状态机只前进；被拒事件保持原状。 */
export function advanceProposal(status: ProposalStatus, event: ProposalStatus | "rejected"): ProposalStatus {
  if (event === "rejected") return status
  return proposalRank(event) > proposalRank(status) ? event : status
}

export function makeHandoffId(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `HO-${stamp}-${rand}`
}

function domainCodeOf(spec: ReqSpec): string {
  return spec.requirement.domainCodes[0] ?? "req"
}

function slug(value: string): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "item"
}

function fallbackProposedId(spec: ReqSpec, reqRef: string, kind: ProposalKind): string {
  const code = domainCodeOf(spec)
  return `${kind === "question" ? "question" : kind}:${slug(code)}/${reqRef.toLowerCase()}`
}

/**
 * 生成/合并 proposals[]：覆盖全部 C-*、Q-*、S-*，已有状态只前进不后退。
 * 已发布（existing）条目直接以 published + assetId 呈现，避免被下游误当待推送。
 */
export function buildProposals(
  spec: ReqSpec,
  previous: ProposalRecord[] = [],
  updatedAt = new Date().toISOString(),
): ProposalRecord[] {
  const prevByRef = new Map(previous.map((item) => [item.reqRef, item]))
  const records: ProposalRecord[] = []
  const pushRecord = (
    reqRef: string,
    kind: ProposalKind,
    proposedId: string,
    existing: { assetId: string | null; assetVersion: number | null },
  ) => {
    const prev = prevByRef.get(reqRef)
    let status: ProposalStatus = prev?.status ?? "not-pushed"
    if (existing.assetId) status = "published"
    records.push({
      reqRef,
      kind,
      proposedId,
      status,
      approvalIds: prev?.approvalIds ?? [],
      assetId: existing.assetId ?? prev?.assetId ?? null,
      assetVersion: existing.assetVersion ?? prev?.assetVersion ?? null,
      updatedAt: prev?.updatedAt ?? updatedAt,
    })
  }

  for (const item of spec.cleaningRules) {
    const proposedId = item.proposedId ?? fallbackProposedId(spec, item.id, "cleaning")
    pushRecord(item.id, "cleaning", proposedId, { assetId: item.assetId, assetVersion: null })
  }
  for (const item of spec.qualityRules) {
    const proposedId = item.proposedId ?? fallbackProposedId(spec, item.id, "quality")
    pushRecord(item.id, "quality", proposedId, { assetId: item.assetId, assetVersion: null })
  }
  for (const item of spec.openQuestions) {
    const proposedId = item.proposedId ?? fallbackProposedId(spec, item.id, "question")
    pushRecord(item.id, "question", proposedId, { assetId: null, assetVersion: null })
  }
  return records
}

export function computeCoverage(spec: ReqSpec): CoverageBlock {
  const validation: Record<ValidationStatus, number> = { pass: 0, warn: 0, block: 0, unverified: 0 }
  const collect = (items: Array<{ validation?: { status: ValidationStatus } }>) => {
    for (const item of items) {
      if (item.validation) validation[item.validation.status] += 1
    }
  }
  collect(spec.metrics)
  collect(spec.cleaningRules)
  collect(spec.qualityRules)
  collect(spec.freshness)
  collect(spec.delivery)
  collect(spec.acceptance)
  return {
    metrics: spec.metrics.length,
    cleaningRules: spec.cleaningRules.length,
    qualityRules: spec.qualityRules.length,
    freshness: spec.freshness.length,
    deliveryObjects: spec.delivery.length,
    acceptanceItems: spec.acceptance.length,
    blockingOpenQuestions: spec.openQuestions.filter((item) => item.blocking && (item.status ?? "open") === "open").length,
    validation,
  }
}

export type ReadinessOptions = {
  extraWarnings?: string[]
  forced?: boolean
}

/**
 * 门禁：
 * - blocker（validation.status=block 或阻断问题未关闭）→ blocked；
 * - 无 blocker 但有 warn/unverified → partial；
 * - 否则 ready。force 不豁免 blocking OpenQuestion。
 */
export function computeReadiness(spec: ReqSpec, options: ReadinessOptions = {}): ReadinessBlock {
  const blockers: string[] = []
  const warnings: string[] = []
  const sections = [
    ["metrics", spec.metrics],
    ["cleaningRules", spec.cleaningRules],
    ["qualityRules", spec.qualityRules],
    ["freshness", spec.freshness],
    ["delivery", spec.delivery],
    ["acceptance", spec.acceptance],
  ] as const
  for (const [section, items] of sections) {
    for (const item of items) {
      const validation = (item as { validation?: { status: ValidationStatus; notes?: string[] } }).validation
      if (!validation) continue
      if (validation.status === "block") {
        if (options.forced) warnings.push(`${item.id}（${section}）校验 block，已强制定稿`)
        else blockers.push(item.id)
      }
      if (validation.status === "warn" || validation.status === "unverified") {
        warnings.push(`${item.id}（${section}）校验状态 ${validation.status}`)
      }
    }
  }
  for (const question of spec.openQuestions) {
    if (question.blocking && (question.status ?? "open") === "open") blockers.push(question.id)
  }
  warnings.push(...(options.extraWarnings ?? []))
  const uniqueBlockers = [...new Set(blockers)]
  const uniqueWarnings = [...new Set(warnings)]
  let dwDev: ReadinessBlock["dwDev"] = "ready"
  if (uniqueBlockers.length > 0) dwDev = "blocked"
  else if (uniqueWarnings.length > 0) dwDev = "partial"
  return { dwDev, blockers: uniqueBlockers, warnings: uniqueWarnings }
}

export type BuildHandoffInput = {
  spec: ReqSpec
  runId: string
  specArtifactId: number
  specArtifactVersion: number
  specHash: string
  docPath: string
  docHash: string
  deliveryArtifactId: number
  deliveryArtifactVersion: number
  forced?: boolean
  residualIssues?: string[]
  previousProposals?: ProposalRecord[]
  extraWarnings?: string[]
  createdAt?: string
}

export function buildHandoffV3(input: BuildHandoffInput): HandoffV3 {
  const createdAt = input.createdAt ?? new Date().toISOString()
  const coverage = computeCoverage(input.spec)
  const readiness = computeReadiness(input.spec, { extraWarnings: input.extraWarnings })
  return {
    version: 3,
    kit: "req-doc",
    handoffId: makeHandoffId(new Date(createdAt)),
    runId: input.runId,
    createdAt,
    status: "final",
    forced: input.forced === true,
    residualIssues: input.residualIssues ?? [],
    requirement: {
      specId: input.spec.specId,
      specVersion: input.spec.specVersion,
      specArtifactId: input.specArtifactId,
      specArtifactVersion: input.specArtifactVersion,
      specHash: input.specHash,
      docPath: input.docPath,
      docHash: input.docHash,
      deliveryArtifactId: input.deliveryArtifactId,
      deliveryArtifactVersion: input.deliveryArtifactVersion,
      businessName: input.spec.requirement.businessName,
      domainCodes: input.spec.requirement.domainCodes,
    },
    binding: {
      publishVersionRef: "run",
      contentHash: input.spec.binding.contentHash,
      schemaRelease: input.spec.binding.schemaRelease,
      assetCount: input.spec.binding.assetCount,
    },
    coverage,
    proposals: buildProposals(input.spec, input.previousProposals ?? [], createdAt),
    readiness,
  }
}
