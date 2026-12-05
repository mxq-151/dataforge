/**
 * L0 运行身份：恢复候选的安全边界。
 *
 * 不允许用空用户/空租户绕过过滤；无法确定 userKey/projectRoot 时只允许
 * 同 session 的 Resume 或显式路径 Reference，不允许跨 session 自动检索。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export interface RunIdentity {
  hostKey: string
  tenantId: string
  userKey: string | null
  projectCode: string
  projectRoot: string
  directory: string
  agentId: string
  sessionId: string
  parentRunId: string | null
  runId: string
}

export type IdentityInput = Partial<Omit<RunIdentity, "projectRoot" | "runId">> & {
  projectRoot?: string
  workspace?: string
  runId?: string
}

export function newRunId(): string {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function normalizeProjectRoot(input?: string): string {
  const raw = input?.trim()
  if (!raw) return ""
  try {
    return fs.realpathSync.native(raw)
  } catch {
    return path.resolve(raw)
  }
}

export function stableProjectCode(projectRoot: string, explicit?: string): string {
  if (explicit?.trim()) return explicit.trim()
  if (!projectRoot) return "unknown-project"
  const base = path.basename(projectRoot).replace(/[^A-Za-z0-9_.-]/g, "-") || "project"
  return base
}

/** host 稳定标识：显式值 > DATAFORGE_HOST_KEY > 规范化 API host > local。 */
export function resolveHostKey(explicit?: string): string {
  const value =
    explicit?.trim() ||
    process.env.DATAFORGE_HOST_KEY?.trim() ||
    process.env.DATAFORGE_API_HOST?.trim() ||
    "local"
  return value.replace(/^https?:\/\//, "").replace(/\/+$/, "")
}

/** 生成 run 身份；userKey 未知时保持 null，由恢复策略关闭跨 session 查询。 */
export function buildRunIdentity(input: IdentityInput): RunIdentity {
  const projectRoot = normalizeProjectRoot(input.projectRoot ?? input.workspace)
  // directory 同样规范化：macOS 临时目录等场景存在 /var → /private/var 符号链接，
  // 不归一化会让同一项目的历史 brief 在硬过滤阶段被误排除。
  const directory = normalizeProjectRoot(input.directory?.trim() || projectRoot || process.cwd())
  return {
    hostKey: resolveHostKey(input.hostKey),
    tenantId: input.tenantId?.trim() || process.env.DATAFORGE_TENANT_ID?.trim() || "tenant-local",
    userKey: input.userKey?.trim() || process.env.DATAFORGE_USER_KEY?.trim() || null,
    projectCode: stableProjectCode(projectRoot, input.projectCode),
    projectRoot,
    directory,
    agentId: input.agentId ?? "unknown-agent",
    sessionId: input.sessionId ?? "unknown-session",
    parentRunId: input.parentRunId ?? null,
    runId: input.runId ?? newRunId(),
  }
}

export function identityScope(identity: RunIdentity): {
  hostKey: string
  tenantId: string
  userKey: string
  projectCode: string
  projectRoot: string
} | null {
  if (!identity.userKey || !identity.projectRoot) return null
  return {
    hostKey: identity.hostKey,
    tenantId: identity.tenantId,
    userKey: identity.userKey,
    projectCode: identity.projectCode,
    projectRoot: identity.projectRoot,
  }
}

export function objectiveKeyOf(input: {
  identity: Pick<RunIdentity, "hostKey" | "tenantId" | "userKey" | "projectCode" | "projectRoot">
  agentId: string
  requirementIds?: string[]
  docPath?: string
  taskRef?: string
}): string {
  const stableScope = [
    input.agentId,
    input.docPath ?? "",
    input.taskRef ?? "",
    ...(input.requirementIds ?? []).map((id) => id.toUpperCase()).sort(),
  ].join("|")
  return `obj_${crypto.createHash("sha256").update(stableScope).digest("hex").slice(0, 24)}`
}

export function budgetCycleKeyOf(input: {
  objectiveKey: string
  gate: string
  requirementIds?: string[]
  docPath?: string
}): string {
  const scope = [...(input.requirementIds ?? []).map((id) => id.toUpperCase()).sort(), input.docPath ?? ""].join("|")
  return `cycle_${crypto
    .createHash("sha256")
    .update(`${input.objectiveKey}|${input.gate}|${scope}`)
    .digest("hex")
    .slice(0, 20)}`
}
