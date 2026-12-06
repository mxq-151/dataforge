/**
 * 跨 session 恢复：硬过滤 → 打分 → Top3 指纹校验 → 重定基。
 * 所有安全过滤先于分数、阈值和截断。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
// path 仅用于工作区产物 hash 重算；恢复阶段策略由各 agent Guard 注入。
import type { RunIdentity } from "./lib/run-identity"
import {
  queryBriefs,
  type BriefArtifact,
  type BriefIssue,
  type SessionBrief,
} from "./lib/session-brief"
import { mergeBudgets, grantRecoveryRetry, type ReviewBudget } from "./lib/review-budget"

export interface RecallQuery {
  identity: RunIdentity
  input: Record<string, unknown>
  agentId: string
  compatibleAgentIds?: string[]
  tombstones?: Set<string>
  explicitSessionId?: string
  directory?: string | null
  timeWindowDays?: number
  now?: number
  /**
   * 已加载的 brief（DSH 权威源）。undefined=按 queryBriefs 查询；
   * null=权威源不可用，调用方必须区分“无候选”和“无法确认”。
   */
  briefs?: SessionBrief[] | null
}

export interface ResumeCandidate {
  sourceSessionId: string
  agentId: string
  score: number
  brief: SessionBrief
  explicit: boolean
}

export interface VerifiedBrief extends ResumeCandidate {
  validArtifacts: BriefArtifact[]
  stale: boolean
  staleReasons: string[]
  openIssues: BriefIssue[]
  mergedBudgets: Record<string, ReviewBudget>
}

export type RebaseResult =
  | { kind: "resume-stage"; agentId: string; stage: string; facts: Record<string, unknown>; reviewBudgets: Record<string, ReviewBudget>; evidenceRefs: string[]; brief: VerifiedBrief }
  | { kind: "answer-only"; brief: VerifiedBrief; artifacts: BriefArtifact[] }
  | { kind: "clarify"; question: string; candidates: ResumeCandidate[] }
  | { kind: "handoff"; targetAgentId: string; artifactRefs: string[]; brief: VerifiedBrief }
  | { kind: "new-task"; stage?: string; reason: string }

export interface ResumePolicy {
  autoInjectThreshold: number
  askThreshold: number
  maxCandidates: number
  maxReferences: number
  timeWindowDays: number
}

export const DEFAULT_RESUME_POLICY: ResumePolicy = {
  autoInjectThreshold: 60,
  askThreshold: 30,
  maxCandidates: 3,
  maxReferences: 2,
  timeWindowDays: 90,
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : []
}

export function explicitReference(input: Record<string, unknown>): { sessionId?: string; artifact?: string } {
  const sessionId = [input.sessionId, input.sourceSessionId, input.resumeSessionId].find((v) => typeof v === "string") as string | undefined
  const artifact = [input.docPath, input.documentPath, input.artifactPath, input.taskInstanceId, input.jobId, input.requirementId]
    .find((v) => typeof v === "string") as string | undefined
  return { sessionId, artifact }
}

function identityMatches(brief: SessionBrief, identity: RunIdentity): boolean {
  return (
    brief.identity.hostKey === identity.hostKey &&
    brief.identity.tenantId === identity.tenantId &&
    brief.identity.userKey === identity.userKey &&
    brief.identity.projectCode === identity.projectCode &&
    brief.identity.projectRoot === identity.projectRoot
  )
}

function isDeleted(brief: SessionBrief, tombstones?: Set<string>): boolean {
  return Boolean(tombstones?.has(brief.source.sessionId))
}

/** 应用层硬过滤；显式引用才允许跨目录和超时间窗。 */
export function hardFilter(briefs: SessionBrief[], query: RecallQuery): SessionBrief[] {
  const explicit = explicitReference(query.input)
  const explicitHit = Boolean(query.explicitSessionId || explicit.sessionId || explicit.artifact)
  const now = query.now ?? Date.now()
  const windowMs = (query.timeWindowDays ?? DEFAULT_RESUME_POLICY.timeWindowDays) * 86_400_000
  const allowedAgents = new Set(query.compatibleAgentIds ?? [query.agentId])
  return briefs.filter((brief) => {
    if (!identityMatches(brief, query.identity)) return false
    if (isDeleted(brief, query.tombstones)) return false
    if (!allowedAgents.has(brief.source.agentId)) return false
    const isExplicit =
      Boolean(query.explicitSessionId && brief.source.sessionId === query.explicitSessionId) ||
      Boolean(explicit.sessionId && brief.source.sessionId === explicit.sessionId) ||
      Boolean(explicit.artifact && JSON.stringify(brief.scope).includes(explicit.artifact)) ||
      brief.artifacts.some((artifact) => explicit.artifact && artifact.path.includes(explicit.artifact))
    if (!isExplicit) {
      const directory = query.directory === undefined ? query.identity.directory : query.directory
      if (directory !== null && brief.identity.directory !== directory) return false
      if (new Date(brief.source.updatedAt ?? brief.source.createdAt).getTime() < now - windowMs) return false
    }
    return true
  })
}

function overlapRatio(current: string[], candidate: string[]): number {
  if (current.length === 0) return 0
  const set = new Set(candidate)
  return current.filter((id) => set.has(id)).length / Math.max(1, current.length)
}

function intentContinuation(current?: string, previous?: string): boolean {
  const pairs = new Set(["create:revise", "revise:repair", "diagnose:review", "write:repair", "implement:review", "review:repair"])
  return Boolean(current && previous && pairs.has(`${previous}:${current}`))
}

export function scoreBrief(brief: SessionBrief, input: Record<string, unknown>, now = Date.now()): number {
  const explicit = explicitReference(input)
  let score = 0
  if (explicit.sessionId === brief.source.sessionId) score += 100
  if (explicit.artifact && JSON.stringify(brief.scope).includes(explicit.artifact)) score += 100
  const scope = asRecord(brief.scope)
  if (input.docPath && scope.docPath === input.docPath) score += 30
  const currentTables = strings(input.tableAssetIds)
  const candidateTables = strings(scope.tableAssetIds)
  score += overlapRatio(currentTables, candidateTables) * 20
  const currentRequirements = strings(input.requirementIds)
  const candidateRequirements = strings(scope.requirementIds)
  score += overlapRatio(currentRequirements, candidateRequirements) * 15
  if (input.domain && (scope.domain ?? brief.domain) === input.domain) score += 10
  if (input.taskType && (brief.taskType ?? scope.taskType) === input.taskType) score += 10
  if (input.engine && (brief.engine ?? scope.engine) === input.engine) score += 10
  if (intentContinuation(String(input.intent ?? ""), brief.intent)) score += 10
  if (["blocked", "failed"].includes(brief.runStatus) && brief.openIssues.some((issue) => issue.status === "open" || !issue.status)) score += 8
  const days = Math.max(0, (now - new Date(brief.source.updatedAt ?? brief.source.createdAt).getTime()) / 86_400_000)
  if (!(explicit.sessionId || explicit.artifact) || days <= 90) score += 10 * Math.exp(-days / 14)
  const objective = String(input.objective ?? input.instruction ?? input.text ?? "")
  if (/重新生成|重做|从头|regenerate/i.test(objective) && /修复|继续|repair|continue/i.test(brief.objective ?? "")) score -= 30
  return Math.round(score * 10) / 10
}

export function recallCandidates(query: RecallQuery): ResumeCandidate[] | null {
  const explicit = explicitReference(query.input)
  const loaded = query.briefs !== undefined
    ? query.briefs
    : queryBriefs({
        identity: query.identity,
        directory: explicit.sessionId || explicit.artifact ? null : query.directory ?? query.identity.directory,
        updatedAfter: explicit.sessionId || explicit.artifact ? null : new Date((query.now ?? Date.now()) - (query.timeWindowDays ?? 90) * 86_400_000).toISOString(),
        agentIds: query.compatibleAgentIds ?? [query.agentId],
        sessionId: query.explicitSessionId ?? explicit.sessionId,
      })
  if (loaded === null) return null
  const scopedSessionId = query.explicitSessionId ?? explicit.sessionId
  const briefs = scopedSessionId
    ? loaded.filter((brief) => brief.source.sessionId === scopedSessionId)
    : loaded
  const filtered = hardFilter(briefs, query)
  const now = query.now ?? Date.now()
  const seenHash = new Set<string>()
  return filtered
    .map((brief) => ({
      sourceSessionId: brief.source.sessionId,
      agentId: brief.source.agentId,
      brief,
      explicit: Boolean(explicit.sessionId || explicit.artifact || query.explicitSessionId),
      score: scoreBrief(brief, query.input, now),
    }))
    .sort((left, right) => right.score - left.score)
    .filter((candidate) => {
      const hash = candidate.brief.facts.docHash ?? candidate.brief.artifacts.find((a) => a.kind === "doc")?.hash
      if (!hash) return true
      if (seenHash.has(String(hash))) return false
      seenHash.add(String(hash))
      return true
    })
}

export function sha256File(file: string): string | null {
  try {
    return `sha256:${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`
  } catch {
    return null
  }
}

function workspacePath(projectRoot: string, artifactPath: string): string {
  const normalized = artifactPath.replace(/\\/g, "/").replace(/^\.\//, "")
  return path.resolve(projectRoot, normalized)
}

/** 只校验本地可重算产物；模型/任务等服务端指纹保持未核验并给出 stale warning。 */
export function verifyCandidate(candidate: ResumeCandidate, identity: RunIdentity, allBudgets?: SessionBrief[]): VerifiedBrief {
  const staleReasons: string[] = []
  const validArtifacts: BriefArtifact[] = []
  for (const artifact of candidate.brief.artifacts) {
    if (!artifact.path || !artifact.hash) {
      validArtifacts.push(artifact)
      continue
    }
    const currentHash = sha256File(workspacePath(identity.projectRoot, artifact.path))
    const valid = currentHash !== null && normalizeHash(currentHash) === normalizeHash(artifact.hash)
    if (!valid) staleReasons.push(`${artifact.kind}:${artifact.path} 已变化或不可读`)
    validArtifacts.push({ ...artifact, valid })
  }
  const docPath = asRecord(candidate.brief.scope).docPath as string | undefined
  if (docPath) {
    const currentHash = sha256File(workspacePath(identity.projectRoot, docPath))
    const expected = candidate.brief.facts.docHash ?? candidate.brief.artifacts.find((a) => a.kind === "doc")?.hash
    if (currentHash && expected && normalizeHash(currentHash) !== normalizeHash(String(expected))) {
      staleReasons.push("文档 hash 与 brief 不一致，旧审查结论作废")
    }
  }
  if (candidate.brief.facts.modelRevisionUnverified === true) {
    staleReasons.push("模型修订未在线核验")
  }
  const groups = [candidate.brief.reviewBudgets, ...(allBudgets ?? []).map((item) => item.reviewBudgets)]
  return {
    ...candidate,
    validArtifacts,
    stale: staleReasons.length > 0 || candidate.brief.stale,
    staleReasons: [...new Set([...candidate.brief.staleReasons, ...staleReasons])],
    openIssues: candidate.brief.openIssues.filter((issue) => issue.status !== "resolved" && issue.status !== "stale"),
    mergedBudgets: mergeBudgets(groups),
  }
}

function normalizeHash(hash: string): string {
  return hash.startsWith("sha256:") ? hash : `sha256:${hash}`
}

function knownStage(_agentId: string, stage: string, knownStages: Set<string>): boolean {
  return knownStages.has(stage) && stage !== "done" && stage !== "blocked"
}

/** issue 未带 ownerStage 时，按 gate 映射到该 agent 的已知修复阶段，禁止凭空写 "review"。 */
function repairStageForGate(gate: string, knownStages: Set<string>): string | null {
  const candidates =
    gate === "docs.req"
      ? ["writing"]
      : gate === "docs.design"
        ? ["designing"]
        : gate === "code.aggregate"
          ? ["review"]
          : gate === "onto.check"
            ? ["entities.plan"]
            : []
  return candidates.find((stage) => knownStages.has(stage)) ?? null
}

/** blocked 且预算耗尽：未显式授权时 clarify；授权后只追加一次 recoveryRetry。 */
function unblockBudget(
  budgets: Record<string, ReviewBudget>,
  gate: string,
  explicitRetry: boolean | undefined,
): Record<string, ReviewBudget> | null {
  const budget = budgets[gate]
  if (!budget || budget.limit + budget.recoveryRetryUsed - budget.repairsStarted > 0) return budgets
  if (!explicitRetry) return null
  return { ...budgets, [gate]: grantRecoveryRetry(budget) }
}

export type RecoveryStageResolver = (
  facts: Record<string, unknown>,
  knownStages: Set<string>,
  context: { workspace?: string; sessionId?: string },
) => string | null

/**
 * 九步重定基。knownStages 必须来自当前 agent 的 GuardConfig。
 * 不允许 `else brief.phase` 兜底，也不允许恢复 done/blocked/子 agent 阶段。
 */
export function rebaseBrief(input: {
  verified: VerifiedBrief
  identity: RunIdentity
  currentAgentId: string
  knownStages: Set<string>
  initialStage: string
  intent?: string
  explicitRegenerate?: boolean
  objectiveConflict?: boolean
  budgetUnknown?: boolean
  explicitRecoveryRetry?: boolean
  recoveryStage?: RecoveryStageResolver
  workspace?: string
}): RebaseResult {
  const { verified } = input
  const brief = verified.brief
  const artifacts = verified.validArtifacts.filter((a) => a.valid !== false)
  if (["explain", "answer", "validate_only"].includes(input.intent ?? "")) {
    return { kind: "answer-only", brief: verified, artifacts }
  }
  if (brief.source.agentId !== input.currentAgentId) {
    return {
      kind: "new-task",
      stage: input.initialStage,
      reason: "跨 agent 接续不继承阶段/审查次数，仅导入产物与需求引用",
    }
  }
  if (input.explicitRegenerate || input.objectiveConflict) {
    return { kind: "new-task", stage: input.initialStage, reason: "用户要求重做或目标冲突" }
  }
  if (verified.stale) {
    const stage = input.recoveryStage?.(
      { ...brief.facts, scope: brief.scope, docPath: brief.facts.docPath ?? asRecord(brief.scope).docPath },
      input.knownStages,
      { workspace: input.workspace, sessionId: brief.source.sessionId },
    ) ?? null
    if (!stage || !knownStage(input.currentAgentId, stage, input.knownStages)) {
      return { kind: "clarify", question: "产物已变化且无法确定恢复起点，要修复当前文档、重新生成，还是只查看现状？", candidates: [] }
    }
    // blocked 且预算耗尽时，不能因 stale/新 session 自动再给一轮。
    const blocked = brief.runStatus === "blocked" || brief.phase === "blocked"
    let budgets = verified.mergedBudgets
    if (blocked || verified.openIssues.length > 0) {
      const gate = verified.openIssues[0]?.gate ?? Object.keys(budgets)[0] ?? "default"
      if (blocked) {
        const released = unblockBudget(budgets, gate, input.explicitRecoveryRetry)
        if (!released) {
          return {
            kind: "clarify",
            question: budgets[gate]
              ? "上次修复预算已用尽。要明确授权再修复一次、修改交付范围，还是结束该任务？"
              : "无法确认上次审查预算，不能自动恢复修复。请明确授权再审查/修复一次，或先查看现状。",
            candidates: [],
          }
        }
        budgets = released
      }
    }
    return {
      kind: "resume-stage",
      agentId: input.currentAgentId,
      stage,
      facts: { ...brief.facts, stale: true, staleReasons: verified.staleReasons, recoveredFromSession: brief.source.sessionId },
      reviewBudgets: budgets,
      evidenceRefs: artifacts.map((a) => `${a.kind}:${a.path}#${a.hash}`),
      brief: verified,
    }
  }
  if (brief.runStatus === "blocked" || brief.phase === "blocked") {
    const issue = verified.openIssues[0]
    const gate = issue?.gate ?? Object.keys(verified.mergedBudgets)[0] ?? "default"
    const released = unblockBudget(verified.mergedBudgets, gate, input.explicitRecoveryRetry)
    if (!released) {
      return {
        kind: "clarify",
        question: verified.mergedBudgets[gate]
          ? "上次任务已阻断且没有剩余修复额度。要授权一次恢复修复、调整范围，还是结束？"
          : "无法确认上次审查预算，不能自动恢复修复。请明确授权一次恢复重试，或先查看现状。",
        candidates: [],
      }
    }
    const owner =
      (issue?.ownerStage && knownStage(input.currentAgentId, issue.ownerStage, input.knownStages) ? issue.ownerStage : null) ??
      repairStageForGate(gate, input.knownStages)
    if (!owner) {
      return { kind: "clarify", question: "无法确定上次阻断的修复起点。要从最初阶段重新检查，还是先查看未解决问题？", candidates: [] }
    }
    return {
      kind: "resume-stage",
      agentId: input.currentAgentId,
      stage: owner,
      facts: { ...brief.facts, recoveredFromSession: brief.source.sessionId },
      reviewBudgets: released,
      evidenceRefs: artifacts.map((a) => a.path),
      brief: verified,
    }
  }
  if (verified.openIssues.length > 0) {
    const issue = verified.openIssues[0]
    const gate = issue?.gate ?? Object.keys(verified.mergedBudgets)[0] ?? "default"
    const owner =
      (issue?.ownerStage && knownStage(input.currentAgentId, issue.ownerStage, input.knownStages) ? issue.ownerStage : null) ??
      repairStageForGate(gate, input.knownStages)
    if (owner) {
      return {
        kind: "resume-stage",
        agentId: input.currentAgentId,
        stage: owner,
        facts: { ...brief.facts, recoveredFromSession: brief.source.sessionId },
        reviewBudgets: verified.mergedBudgets,
        evidenceRefs: artifacts.map((a) => a.path),
        brief: verified,
      }
    }
    return { kind: "clarify", question: "存在未解决问题，但无法确定安全的修复起点。要查看问题明细还是重新开始？", candidates: [] }
  }
  if (brief.phase === "done" || brief.runStatus === "completed") {
    return { kind: "answer-only", brief: verified, artifacts }
  }
  if (["running", "failed", "stopped"].includes(brief.runStatus)) {
    if (knownStage(input.currentAgentId, brief.phase, input.knownStages)) {
      return {
        kind: "resume-stage",
        agentId: input.currentAgentId,
        stage: brief.phase,
        facts: { ...brief.facts, recoveredFromSession: brief.source.sessionId },
        reviewBudgets: verified.mergedBudgets,
        evidenceRefs: artifacts.map((a) => a.path),
        brief: verified,
      }
    }
  }
  return { kind: "new-task", stage: input.initialStage, reason: "无法从 brief 确定安全恢复阶段" }
}

export function renderResumeBrief(verified: VerifiedBrief): string {
  const brief = verified.brief
  const lines = [
    "## 恢复的上次进度（自动选择）",
    `来源：会话 ${brief.source.sessionId}，agent=${brief.source.agentId}，阶段=${brief.phase}，时间=${brief.source.updatedAt ?? brief.source.createdAt}`,
    `目标：${brief.objective ?? "（未记录）"}`,
  ]
  if (verified.staleReasons.length > 0) lines.push(`失效警告：${verified.staleReasons.join("；")}`)
  if (verified.validArtifacts.length > 0) {
    lines.push("", "有效产物：")
    for (const artifact of verified.validArtifacts.slice(0, 20)) {
      lines.push(`- ${artifact.path}（hash=${artifact.hash}，${artifact.valid === false ? "已失效" : "有效"}）`)
    }
  }
  if (verified.openIssues.length > 0) {
    lines.push("", "未解决问题：")
    for (const issue of verified.openIssues.slice(0, 12)) {
      lines.push(`- [${issue.code}]${issue.chapter ? ` 第 ${issue.chapter} 章` : ""} ${issue.message}`)
    }
  }
  if (brief.decisions.length > 0) lines.push("", "已确认决策：", ...brief.decisions.slice(0, 8).map((item) => `- ${item}`))
  if (brief.rejected.length > 0) {
    lines.push("", "已否决方案：")
    for (const item of brief.rejected.slice(0, 6)) {
      lines.push(`- ${typeof item === "string" ? item : `${item.option}（原因：${item.reason ?? "不适用"}）`}`)
    }
  }
  if (brief.nextActions.length > 0) lines.push("", "下一步建议：", ...brief.nextActions.slice(0, 6).map((item, index) => `${index + 1}. ${item}`))
  lines.push("", "注意：标为 stale 的产物必须先重新校验；不得直接引用旧审查结论。")
  return lines.join("\n")
}

export function renderCandidateQuestion(candidates: ResumeCandidate[]): string {
  return [
    "找到多个可能相关的上次任务，请回复编号选择要继续的会话，或回复“新任务”：",
    ...candidates.slice(0, 3).map((candidate, index) =>
      `${index + 1}. [${candidate.agentId}] ${candidate.brief.objective ?? candidate.brief.scope.docPath ?? candidate.sourceSessionId}（${candidate.brief.runStatus}/${candidate.brief.phase}，分数 ${candidate.score}）`,
    ),
  ].join("\n")
}
