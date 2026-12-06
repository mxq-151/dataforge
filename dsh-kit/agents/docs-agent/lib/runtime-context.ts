// @ts-nocheck
/** 按 DSH agent session 缓存可信任务、后端上下文和 binding。 */
import { fetchRunContext } from "./bridge-client"
import { readTaskEnvelope } from "./binding"
import {
  getDshBinding,
  getDshRootBinding,
  saveDshBinding,
} from "../../../shared/lib/dsh-run-store"

const runContexts = new Map()
const rootPublish = new Map()

export function contextCacheKey(dataforgeSessionId, turnId) {
  return `${dataforgeSessionId}:${turnId}`
}

/**
 * 同步建立 root binding。
 *
 * 这里没有任何真正异步操作（读信封 / 读 binding / 写 binding 都是 sync）。
 * 之前声明成 async 会让 bindingOf 在首次 systemPrompt 组装时拿到 Promise，
 * `binding.agentId` 恒为 undefined → 角色提示词为空，首轮只生效通用 persona，
 * 表现为切换任务类型后回答仍然差不多。
 */
export function ensureRootContext(agentSessionId) {
  const envelope = readTaskEnvelope(agentSessionId)
  if (!envelope) throw new Error("E_TRUSTED_TASK_MISSING: docs 任务信封缺失或不合法")
  const existing = getDshBinding(agentSessionId)
  if (existing && existing.role === "root" && existing.dataforgeSessionId !== envelope.dataforgeSessionId) {
    throw new Error("E_SESSION_BINDING_MISMATCH: ACP 会话已绑定到其他 DataForge 会话")
  }
  const now = new Date().toISOString()
  const newTurn = !existing || existing.turnId !== envelope.turnId
  const binding = {
    dataforgeSessionId: envelope.dataforgeSessionId,
    acpSessionId: agentSessionId,
    dshAgentSessionId: agentSessionId,
    role: "root",
    agentId: envelope.agentId,
    workspace: envelope.workspace,
    turnId: envelope.turnId,
    ...(existing?.publishVersion !== undefined ? { publishVersion: existing.publishVersion } : {}),
    // step/steer 是 turn 预算；ACP resume 或新用户输入必须重新计数。
    stepCount: newTurn ? 0 : existing.stepCount,
    steerCount: newTurn ? 0 : existing.steerCount,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  saveDshBinding(binding)
  return binding
}

export function childBindingOf(agentSessionId) {
  return getDshBinding(agentSessionId)
}

export function bindingForAgent(agent) {
  const sessionId = String(agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? "")
  return getDshBinding(sessionId)
}

export async function loadBackendContext(binding, turnId) {
  const rootSessionId = binding.parentDataforgeSessionId ?? binding.dataforgeSessionId
  const key = contextCacheKey(rootSessionId, turnId)
  if (runContexts.has(key)) return runContexts.get(key)
  const root = getDshRootBinding(rootSessionId)
  const envelope = root ? readTaskEnvelope(root.dshAgentSessionId) : null
  if (!envelope?.bridgeUrl) throw new Error("E_CONTEXT_BRIDGE_UNAVAILABLE: 缺少 root bridgeUrl")
  const context = await fetchRunContext(envelope.bridgeUrl, rootSessionId, turnId)
  runContexts.set(key, context)
  return context
}

export function cachePublishVersion(dataforgeSessionId, version) {
  if (typeof version === "number" && Number.isFinite(version)) rootPublish.set(dataforgeSessionId, version)
}

export function cachedPublishVersion(dataforgeSessionId) {
  return rootPublish.get(dataforgeSessionId)
}

export function rootBindingFor(dataforgeSessionId) {
  return getDshRootBinding(dataforgeSessionId)
}

export function clearTurnContext(dataforgeSessionId, turnId) {
  runContexts.delete(contextCacheKey(dataforgeSessionId, turnId))
}
