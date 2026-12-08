// @ts-nocheck
/** 按 DSH agent session 缓存可信任务、后端上下文和 binding。 */
import { fetchRunContext } from "./bridge-client"
import { readTaskEnvelope } from "./binding"
import {
  getDshBinding,
  getDshRootBinding,
  saveDshBinding,
  updateDshBindingCounters,
} from "../../../shared/lib/dsh-run-store"
import {
  PUBLISH_VERSION_MISSING_MESSAGE,
  missingPublishVersionResult,
} from "../../../shared/lib/ontology"

const runContexts = new Map()
const rootPublish = new Map()
/** 仅新建 root binding 的进程允许做一次 current 初始化；恢复会话不得补解析。 */
const initialRoots = new Set()
const resolutionJobs = new Map()
const resolutionFailures = new Map()

/** DB 中 0 表示本次 run 已尝试解析但没有可用版本；undefined 表示尚未初始化。 */
export const RESOLVED_NO_PUBLISH_VERSION = 0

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
  // 新 turn 可在尚无钉定时初始化；同 turn 的进程恢复不得补解析 current。
  if (newTurn) initialRoots.add(agentSessionId)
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

function rootSessionIdOf(binding) {
  return binding.parentDataforgeSessionId ?? binding.dataforgeSessionId
}

/**
 * 返回本次 run 的发布版钉定。正数为固定版本；0 表示已解析但无版本；
 * undefined 表示旧任务/恢复任务从未完成初始化，禁止再调用 current 补钉。
 */
export async function ensurePinnedPublishVersion(binding, backend) {
  const rootSessionId = rootSessionIdOf(binding)
  const root = binding.role === "root" ? binding : getDshRootBinding(rootSessionId)
  const persisted = root?.publishVersion ?? binding.publishVersion
  if (typeof persisted === "number" && Number.isFinite(persisted)) {
    if (persisted > 0) {
      rootPublish.set(rootSessionId, persisted)
      backend.pinPublishVersion(persisted)
      binding.publishVersion = persisted
      if (root && root.dshAgentSessionId !== binding.dshAgentSessionId && root.publishVersion !== persisted) {
        updateDshBindingCounters(root.dshAgentSessionId, { publishVersion: persisted })
      }
      return persisted
    }
    binding.publishVersion = RESOLVED_NO_PUBLISH_VERSION
    return RESOLVED_NO_PUBLISH_VERSION
  }
  if (rootPublish.has(rootSessionId)) {
    const cached = rootPublish.get(rootSessionId)
    if (cached > 0) backend.pinPublishVersion(cached)
    binding.publishVersion = cached
    return cached
  }

  // 子 binding 自己没有值时也不能自行解析；必须由 root 的初始化流程负责。
  if (binding.role !== "root" || !initialRoots.has(binding.dshAgentSessionId)) {
    return undefined
  }
  if (resolutionJobs.has(rootSessionId)) return resolutionJobs.get(rootSessionId)

  const job = (async () => {
    if (!backend) return undefined
    const version = await backend.ensurePublishVersion()
    if (typeof version === "number" && Number.isFinite(version) && version > 0) {
      rootPublish.set(rootSessionId, version)
      updateDshBindingCounters(binding.dshAgentSessionId, { publishVersion: version })
      const current = getDshBinding(binding.dshAgentSessionId)
      if (current) binding.publishVersion = current.publishVersion
      if (root && root.dshAgentSessionId !== binding.dshAgentSessionId) {
        updateDshBindingCounters(root.dshAgentSessionId, { publishVersion: version })
      }
      resolutionFailures.delete(rootSessionId)
      return version
    }
    // API 不可用/current 请求失败不是“确认无发布版”：只在本进程记住失败原因，
    // 不写 0；后续工具仍可重试首次初始化。成功确认空版本时才持久化 0。
    const failure = backend.lastPublishResolutionFailure?.()
    if (failure) {
      resolutionFailures.set(rootSessionId, failure)
      return undefined
    }
    rootPublish.set(rootSessionId, RESOLVED_NO_PUBLISH_VERSION)
    updateDshBindingCounters(binding.dshAgentSessionId, { publishVersion: RESOLVED_NO_PUBLISH_VERSION })
    binding.publishVersion = RESOLVED_NO_PUBLISH_VERSION
    return RESOLVED_NO_PUBLISH_VERSION
  })().finally(() => resolutionJobs.delete(rootSessionId))
  resolutionJobs.set(rootSessionId, job)
  return job
}

/** 缺钉定/首次解析失败的统一返回；已确认无版本时保留“先发布本体”的语义。 */
export function publishPinError(binding, publishVersion) {
  if (publishVersion === RESOLVED_NO_PUBLISH_VERSION) {
    return missingPublishVersionResult()
  }
  const rootSessionId = rootSessionIdOf(binding)
  return resolutionFailures.get(rootSessionId) ?? {
    ...missingPublishVersionResult(),
    message: PUBLISH_VERSION_MISSING_MESSAGE,
  }
}

export function clearTurnContext(dataforgeSessionId, turnId) {
  runContexts.delete(contextCacheKey(dataforgeSessionId, turnId))
}

/** 测试专用：模拟进程缓存清空，不删除持久 binding。 */
export function clearPublishVersionCacheForTest() {
  rootPublish.clear()
  initialRoots.clear()
  resolutionJobs.clear()
  resolutionFailures.clear()
}

/** 测试辅助：标记一个新建 root 可执行首次 current 初始化。 */
export function markRootInitializedForTest(dshAgentSessionId) {
  initialRoots.add(dshAgentSessionId)
}
