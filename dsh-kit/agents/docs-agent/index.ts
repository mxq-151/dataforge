// @ts-nocheck
/**
 * DataForge docs coded-agent 的 DSH 插件入口。
 *
 * 只接管具有可信 task envelope 的 root 及其受控 child；其他 DSH 会话不注册
 * 业务工具，也不改变原有 QA/Ontology/通用聊天行为。
 */
import { registerDocsTools } from "../../shared/dsh-runtime/register-tools"
import { createDispatchService } from "../../shared/dsh-runtime/dispatch"
import { registerTurnControl, persistOutcome } from "../../shared/dsh-runtime/turn"
import { ensureRootContext, bindingForAgent, rootBindingFor, cachePublishVersion } from "../../shared/dsh-runtime/runtime-context"
import { readTaskEnvelope } from "../../shared/dsh-runtime/binding"
import { loadStateRecord } from "../../shared/tools/state-guard"
import { docsGuard } from "./state"
import { getDshAgentSpec } from "../../shared/dsh-agent-spec"
import { putRunOutcome } from "../../shared/dsh-runtime/bridge-client"
import { readChildFinalize, bindSessionQuery } from "../../shared/dsh-runtime/session-query"
import { createDshBriefStore } from "../../shared/dsh-runtime/brief-store"
import { parseWithZod } from "../../shared/dsh-runtime/schema"
import { validateFinalize } from "./lib/finalize"
import { loadVerifiedRequirementModel } from "../../shared/requirement-model/store"
import { fileHash, verifyCapturedDocsOutcome } from "./lib/evidence"
import { loadDocsStageContract } from "./lib/contract-context"
import { buildRunIdentity } from "../../shared/lib/run-identity"
import { loadBackendContext, ensurePinnedPublishVersion } from "../../shared/dsh-runtime/runtime-context"
import { BackendContext } from "../../shared/lib/backend"
import { httpRequestScope } from "../../shared/lib/http"
import { loadServerContract } from "../../shared/lib/server-contract"
import { beginDshDocsRun, persistDshDocsBrief } from "./lib/run-recovery"
import { reconcileDshDispatches, acknowledgeDshRecoveryTarget } from "../../shared/dsh-dispatch"
import {
  findActiveDshAttemptByTarget,
  saveDshBinding,
  getDshRunOutcome,
  updateDshRunLockActivity,
  listDshRecoveryBlocks,
} from "../../shared/lib/dsh-run-store"

export const name = "dataforge-docs"
export const inject = ["tools", "subagents", "systemPrompt", "sessionQuery"]

export function apply(ctx) {
  const query = bindSessionQuery(ctx)
  if (!query) {
    ctx.logger?.warn?.("[dataforge-docs] sessionQuery 不可用：child finalize 将无法从会话日志恢复")
  }
  const briefStore = createDshBriefStore(ctx)
  const envelopes = new Map()

  function envelopeOf(binding) {
    const rootId = binding.role === "root" ? binding.dshAgentSessionId : rootBindingFor(binding.parentDataforgeSessionId)?.dshAgentSessionId
    if (!rootId) throw new Error("E_ROOT_BINDING_MISSING")
    if (!envelopes.has(rootId)) {
      const envelope = readTaskEnvelope(rootId)
      if (!envelope) throw new Error("E_TRUSTED_TASK_MISSING")
      envelopes.set(rootId, envelope)
    }
    return envelopes.get(rootId)
  }

  function bindingOf(agent) {
    const existing = bindingForAgent(agent)
    if (existing) return existing
    const sessionId = String(agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? "")
    const parentId = String(agent?.session?.header?.parentSession ?? "")
    if (parentId) {
      const parent = bindingForAgent({ session: { id: parentId } })
      // 若 DSH 未沿用预留 childId，则由当前唯一 active attempt 确定角色。
      if (parent) {
        const candidates = ["req-writer", "req-reviewer", "data-designer", "design-reviewer", "sql-developer", "job-developer"]
          .map(target => findActiveDshAttemptByTarget(parent.dataforgeSessionId, target))
          .filter(Boolean)
        const active = candidates.length === 1 ? candidates[0] : null
        if (active) {
          const now = new Date().toISOString()
          const binding = {
            dataforgeSessionId: active.childSessionId,
            acpSessionId: parent.acpSessionId,
            dshAgentSessionId: sessionId,
            role: "child",
            agentId: active.target,
            workspace: parent.workspace,
            parentDataforgeSessionId: parent.dataforgeSessionId,
            dispatchId: active.dispatchId,
            turnId: parent.turnId,
            publishVersion: parent.publishVersion,
            stepCount: 0,
            steerCount: 0,
            createdAt: now,
            updatedAt: now,
          }
          saveDshBinding(binding)
          return binding
        }
      }
    }
    const envelope = readTaskEnvelope(sessionId)
    if (!envelope) return null
    // agent/created 与首个 pre-step 都可能调用；ensureRootContext 幂等写入。
    const binding = ensureRootContext(sessionId)
    return binding
  }

  async function initializeRootTurn(binding) {
    if (binding.role !== "root") return null
    const spec = getDshAgentSpec(binding.agentId)
    if (!spec) return null
    const isDocs = binding.agentId === "docs-agent"
    const isCode = binding.agentId === "code-agent"
    // docs 需要 brief/恢复预算；code 只需要在进程重启后对账崩溃派发，
    // 避免 active attempt 让后续 code-dispatch 永久卡在 E_RECOVERY_RECONCILE_REQUIRED。
    if (!isDocs && !isCode) return null
    const envelope = envelopeOf(binding)
    const sessionId = binding.dataforgeSessionId
    if (initializedTurns.has(`${sessionId}:${binding.turnId}`)) return null
    initializedTurns.add(`${sessionId}:${binding.turnId}`)

    // 只在本 turn 第一次进入时对账：能从 child 会话读到 finalize 就补 apply，
    // 读不到则标记中断，不自动重放写 Agent。
    const report = await reconcileDshDispatches(sessionId, spec.guard, binding.workspace, {
      readCaptured: attempt => readCapturedFinalize(attempt),
      childGuardForTarget: target => getDshAgentSpec(target)?.guard,
      verifyOutcome: verifyCapturedDocsOutcome,
    })
    if (report.applied.length > 0 || report.interrupted.length > 0 || report.conflicts.length > 0) {
      await postRecoveryEvent(binding, "recovery.reconciled", report)
    }
    if (!isDocs) return null

    // DSH plugin record 是召回权威源；不可用或为空时回退 procs.db。
    const preloadedBriefs = await briefStore.load(envelope.identity).catch(() => null)
    const result = beginDshDocsRun({
      dataforgeSessionId: sessionId,
      workspace: binding.workspace,
      runInput: envelope.runInput,
      requestText: envelope.requestText,
      identity: envelope.identity,
      noResume: envelope.noResume,
      tombstones: Array.isArray(envelope.runInput?.tombstonedSessionIds)
        ? envelope.runInput.tombstonedSessionIds.map(String)
        : undefined,
      recoveryRetry: envelope.runInput?.recoveryRetry === true || envelope.runInput?.explicitRecoveryRetry === true,
      briefs: preloadedBriefs,
    })
    if (result.objectiveKey) binding.objectiveKey = result.objectiveKey
    recoveryIdentities.set(sessionId, { identity: result.identity, objectiveKey: result.objectiveKey })
    if (result.action.kind !== "ready") {
      const outcome = recoveryActionOutcome(result.action)
      await persistOutcome(binding, outcome, envelope.bridgeUrl)
      await postRecoveryEvent(binding, "recovery.action", { kind: result.action.kind })
    } else if (result.action.recoveryText) {
      recoveryNotes.set(sessionId, result.action.recoveryText)
      await postRecoveryEvent(binding, "recovery.selected", {
        sessionId: result.action.recoveredFromSession,
        state: result.action.state,
      })
    }
    return result.action
  }

  async function readCapturedFinalize(attempt) {
    const spec = getDshAgentSpec(attempt.target)
    if (!spec) return null
    const captured = await readChildFinalize(ctx, attempt.childSessionId, spec.finalizeTool)
    if (!captured?.ok) return null
    const tool = spec.tools.find(item => item.finalize)
    try {
      return tool ? parseWithZod(tool.inputSchema, captured.args) : captured.args
    } catch {
      return null
    }
  }

  async function postRecoveryEvent(binding, type, data) {
    try {
      const envelope = envelopeOf(binding)
      const { postDshEvent } = await import("../../shared/dsh-runtime/bridge-client")
      await postDshEvent(envelope.bridgeUrl, {
        type,
        dataforgeSessionId: binding.dataforgeSessionId,
        ...data,
      })
    } catch {
      // 恢复事件是可观测性增强，不改变状态机结果。
    }
  }

  function recoveryActionOutcome(action) {
    if (action.kind === "needs_input") {
      return { status: "needs_input", state: "intake", question: action.question }
    }
    if (action.kind === "answered") {
      return { status: "answered", state: "done", output: action.answer }
    }
    if (action.kind === "blocked") {
      return {
        status: "blocked", state: "blocked", errorCode: action.code,
        message: action.message, unresolvedIssues: action.unresolvedIssues,
      }
    }
    return { status: "completed", state: action.state }
  }

  const initializedTurns = new Set()
  const recoveryNotes = new Map()
  const recoveryIdentities = new Map()

  function saveBrief(binding, runStatus) {
    if (binding.role !== "root") return
    const recovered = recoveryIdentities.get(binding.dataforgeSessionId)
    if (!recovered) return
    const envelope = envelopeOf(binding)
    persistDshDocsBrief({
      identity: recovered.identity,
      objectiveKey: recovered.objectiveKey,
      runId: binding.turnId,
      turnId: binding.turnId,
      requestText: envelope.requestText,
      runStatus,
      trigger: "dsh-turn",
      saveBrief: input => briefStore.save(binding.dataforgeSessionId, input),
    })
  }

  async function finishTerminal(binding, state, output) {
    const envelope = envelopeOf(binding)
    const guard = getDshAgentSpec(binding.agentId)?.guard ?? docsGuard
    if (state === "done") {
      const facts = loadStateRecord(binding.dataforgeSessionId, guard).facts
      await persistOutcome(binding, {
        status: "completed",
        state,
        output: output ?? facts.finalOutput ?? { artifactPath: facts.artifactPath, docHash: facts.docHash },
      }, envelope.bridgeUrl)
      saveBrief(binding, "completed")
    } else {
      const facts = loadStateRecord(binding.dataforgeSessionId, guard).facts
      await persistOutcome(binding, {
        status: "blocked",
        state,
        message: String(facts.blockedReason ?? "审查未通过，流程已阻断"),
        unresolvedIssues: facts.lastReviewIssues ?? [],
      }, envelope.bridgeUrl)
      saveBrief(binding, "blocked")
    }
  }

  async function finishBlocked(binding, errorCode, message) {
    const envelope = envelopeOf(binding)
    const guard = getDshAgentSpec(binding.agentId)?.guard ?? docsGuard
    const { state, facts } = loadStateRecord(binding.dataforgeSessionId, guard)
    const failure = facts.lastToolFailure && typeof facts.lastToolFailure === "object"
      ? facts.lastToolFailure as { tool?: unknown; code?: unknown; message?: unknown }
      : null
    const detail = failure?.message ? String(failure.message) : ""
    const tool = failure?.tool ? String(failure.tool) : ""
    const code = failure?.code ? String(failure.code) : ""
    // 保留空转错误码用于统计，同时把最后一次真实工具失败带到 UI，
    // 否则接口 404/鉴权失败与模型不推进只能看到同一句“未推进”。
    const actionable = detail && !message.includes(detail)
      ? `${message}；最近一次工具 ${tool || "(unknown)"} 失败${code ? `（${code}）` : ""}：${detail}`
      : message
    await persistOutcome(binding, {
      status: "blocked",
      state,
      errorCode,
      message: actionable,
      ...(failure ? { lastToolFailure: failure } : {}),
    }, envelope.bridgeUrl)
    saveBrief(binding, "failed")
  }

  const dispatchService = createDispatchService(ctx, {
    envelopeOf,
    get runInput() {
      return undefined
    },
    runInputFor(binding) {
      try {
        return envelopeOf(binding).runInput
      } catch {
        return undefined
      }
    },
    allowRecoveryRetryFor(binding, target) {
      const input = envelopeOf(binding).runInput
      const allowed = input?.recoveryRetry === true || input?.explicitRecoveryRetry === true
      if (allowed) {
        // 一次显式恢复授权清除全部未知 attempt 的阻断；历史记录和审计仍保留。
        for (const block of listDshRecoveryBlocks(binding.dataforgeSessionId)) {
          acknowledgeDshRecoveryTarget(binding.dataforgeSessionId, block.target)
        }
      }
      return allowed
    },
    saveBrief(dataforgeSessionId, input) {
      return briefStore.save(dataforgeSessionId, input)
    },
    markActivity(binding, patch) {
      const root = rootBindingFor(binding.parentDataforgeSessionId ?? binding.dataforgeSessionId)
      const envelope = root ? readTaskEnvelope(root.dshAgentSessionId) : null
      updateDshRunLockActivity(
        binding.parentDataforgeSessionId ?? binding.dataforgeSessionId,
        binding.turnId,
        envelope?.lockOwnerId ?? "dsh-plugin",
        patch,
      )
    },
  })

  ctx.systemPrompt.section({
    name: "dataforge:docs-role",
    order: 2850,
    text: assembly => {
      const agent = assembly?.agent
      const sessionId = String(agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? "")
      const binding = bindingForAgent(agent) ?? (readTaskEnvelope(sessionId) ? bindingOf(agent) : null)
      if (!binding) return ""
      return getDshAgentSpec(binding.agentId)?.prompt ?? ""
    },
  })

  registerDocsTools(ctx, {
    dispatch: dispatchService.dispatch,
    business: {
      rootFinalize: validateFinalize,
      async childFinalize({ binding, args, workspace }) {
        if (binding.agentId !== "req-writer" || typeof args.artifactPath !== "string") return { ok: true }
        const verified = loadVerifiedRequirementModel({
          workspace,
          docPath: args.artifactPath,
          expectedDocHash: typeof args.docHash === "string" ? args.docHash : undefined,
        })
        if (!verified.ok) {
          return { ok: false, code: verified.code, message: verified.message, issues: verified.issues }
        }
        return {
          ok: true,
          output: {
            requirementModelPath: verified.modelPath,
            requirementModelHash: fileHash(workspace, verified.modelPath),
          },
        }
      },
      verifyDispatchOutcome: verifyCapturedDocsOutcome,
      async docsStageContract({ parentBinding, parentSessionId, stage }) {
        const cacheKey = `${parentSessionId}:${parentBinding.turnId}`
        try {
          const backendContext = await loadBackendContext(parentBinding, parentBinding.turnId)
          return await httpRequestScope({
            apiHost: backendContext.apiHost,
            authToken: backendContext.authToken,
            userKey: backendContext.identity?.userKey,
            hostKey: backendContext.identity?.hostKey ?? backendContext.apiHost,
            projectRoot: parentBinding.workspace,
          }, async () => {
            const backend = new BackendContext({
              apiHost: backendContext.apiHost,
              authToken: backendContext.authToken,
              writeProcessEnv: false,
            })
            const pinned = await ensurePinnedPublishVersion(parentBinding, backend)
            if (typeof pinned !== "number" || pinned <= 0) throw new Error("publish version unavailable")
            return loadDocsStageContract({
              cacheKey, stage,
              loadContract: () => loadServerContract(pinned),
            })
          })
        } catch {
          return loadDocsStageContract({
            cacheKey, stage,
            loadContract: async () => { throw new Error("contract unavailable") },
          })
        }
      },
      async persistBrief({ rootEnvelope, parentBinding, parentSessionId, current, attempt, applied }) {
        const identity = buildRunIdentity({
          ...rootEnvelope.identity,
          userKey: rootEnvelope.identity.userKey ?? null,
          agentId: "docs-agent",
          sessionId: parentSessionId,
          runId: parentBinding.turnId,
        })
        await persistDshDocsBrief({
          identity,
          objectiveKey: String(current.facts.objectiveKey ?? attempt.scopeHash),
          runId: parentBinding.turnId,
          requestText: rootEnvelope.requestText,
          runStatus: applied.state === "blocked" ? "blocked" : "running",
          saveBrief: input => briefStore.save(parentSessionId, input),
        })
      },
    },
    envelopeOf,
    runInputFor: binding => {
      try {
        return envelopeOf(binding).runInput
      } catch {
        return undefined
      }
    },
    async onRootFinalized(binding, output) {
      const envelope = envelopeOf(binding)
      if (typeof output?.publishVersion === "number") {
        cachePublishVersion(binding.dataforgeSessionId, output.publishVersion)
      }
      let authoritativeOutput = output
      if (binding.agentId === "onto-agent") {
        // finalize 的工具消息可能经过 DSH 输出预算裁剪；完整模型只以 onto
        // 会话态为权威源，终态回执直接读取，前端不得保存截断模型。
        const { loadOntoSession } = await import("../onto-agent/lib/model-store")
        const state = loadOntoSession(binding.dataforgeSessionId)
        authoritativeOutput = {
          ...(output && typeof output === "object" ? output : {}),
          ok: true,
          model: state.model,
          counts: {
            domains: state.model.domains.length,
            entities: state.model.entities.length,
            attributes: state.model.entities.reduce((sum, entity) => sum + entity.attributes.length, 0),
            relations: state.model.relations.length,
            terms: state.model.terms.length,
            openQuestions: state.model.openQuestions.length,
          },
          modelHash: state.modelHash,
          truncated: false,
        }
      }
      await finishTerminal(binding, "done", authoritativeOutput)
    },
  })

  registerTurnControl(ctx, {
    bindingOf,
    initializeRootTurn,
    recoveryNoteFor: binding => binding.role === "root" ? recoveryNotes.get(binding.dataforgeSessionId) : "",
    finishTerminal,
    finishBlocked,
    runInputFor: binding => {
      try {
        return envelopeOf(binding).runInput
      } catch {
        return undefined
      }
    },
    hasTerminalOutcome: binding => Boolean(getDshRunOutcome(binding.dataforgeSessionId, binding.turnId)),
  })

  // 仅在受管 root/child 上启用非业务工具拒绝；其他会话完全不干预。
  ctx.on("tools/pre-execute", async (exec, next) => {
    const binding = bindingForAgent(exec.agent)
    if (!binding) return next()
    const spec = getDshAgentSpec(binding.agentId)
    if (!spec || !spec.tools.some(tool => tool.name === exec.name)) {
      return { kind: "deny", reason: `DATAFORGE-TOOL-FENCE: ${exec.name} 不在 ${binding.agentId} 白名单中` }
    }
    return next()
  }, { prepend: true })

  // 启动时明确能力缺口，避免插件看似加载但无法派发。
  if (ctx.subagents?.getProvider?.("spawn") === undefined) {
    ctx.logger?.warn?.("[dataforge-docs] spawn provider 尚未注册；dispatch 将在 provider 出现后可用")
  }
}
