// @ts-nocheck
/** docs-dispatch：确定性校验、启动 DSH child、等待 finalize、幂等推进父状态。 */
import {
  loadStateRecord,
  allowedDispatchTargets,
} from "../../../shared/tools/state-guard"
import { loadSubagentHistory, recordSubagentRun } from "../../../shared/lib/subagent-context"
import {
  prepareDshDispatch,
  deriveDispatchId,
  hashDshInput,
  reviewGenerationOf,
  dispatchScopeHash,
  applyDshDispatchResult,
  withParentDispatchLock,
} from "../../../shared/dsh-dispatch"
import {
  saveDshBinding,
  updateDshDispatchAttempt,
  getDshDispatchAttempt,
  listDshDispatchAttempts,
  listDshRecoveryBlocks,
} from "../../../shared/lib/dsh-run-store"
import { postDshEvent } from "./bridge-client"
import { persistDshDocsBrief } from "../../../shared/dsh-recovery"
import { buildRunIdentity } from "../../../shared/lib/run-identity"
import { contextManagerFor, getDshAgentSpec } from "../../../shared/dsh-agent-spec"
import { readChildFinalize } from "./session-query"
import { parseWithZod } from "./schema"
import { supportsStructuredSubagentOutput } from "../../../shared/dsh-capabilities"
import { finalizeOutputSchemaOf, parseStructuredFinalize } from "./structured-result"
import { verifyCapturedDocsOutcome } from "./evidence"
import { sanitizeForLlm } from "../../../shared/lib/backend"
import { loadDocsStageContract } from "./contract-context"
import { ensurePinnedPublishVersion, loadBackendContext } from "./runtime-context"
import { BackendContext } from "../../../shared/lib/backend"
import { httpRequestScope } from "../../../shared/lib/http"
import { loadServerContract } from "../../../shared/lib/server-contract"

const inFlight = new Map()

function error(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

/** 子 agent 的权威结论只从 DSH 会话日志读取，进程内不再缓存 finalize。 */
async function readCapturedResult(ctx, target, childSessionId) {
  const spec = getDshAgentSpec(target)
  if (!spec) return null
  let captured
  try {
    captured = await readChildFinalize(ctx, childSessionId, spec.finalizeTool)
  } catch (caught) {
    return {
      ok: false,
      code: "E_CHILD_FINALIZE_UNREADABLE",
      message: caught instanceof Error ? caught.message : String(caught),
    }
  }
  if (!captured) return null
  if (!captured.ok) {
    return { ok: false, code: captured.code, message: captured.message }
  }
  const tool = spec.tools.find(item => item.finalize)
  try {
    return { ok: true, result: tool ? parseWithZod(tool.inputSchema, captured.args) : captured.args }
  } catch (caught) {
    return {
      ok: false,
      code: "E_CHILD_FINALIZE_ARGS",
      message: caught instanceof Error ? caught.message : String(caught),
    }
  }
}

export function createDispatchService(ctx, options) {
  async function dispatch(args, exec, parentBinding) {
    const target = String(args.agentId ?? "")
    const parentSessionId = parentBinding.dataforgeSessionId
    const parentSpec = getDshAgentSpec(parentBinding.agentId)
    if (!parentSpec) return error("E_UNKNOWN_AGENT", `未知父 agent：${parentBinding.agentId}`)
    const current = loadStateRecord(parentSessionId, parentSpec.guard)
    const targets = allowedDispatchTargets(parentSpec.guard, current.state)
    if (!targets || !targets.includes(target)) {
      return error("E_DISPATCH_TARGET", `阶段 ${current.state} 只能派发：${(targets ?? []).join(", ")}`)
    }
    if (current.state === "done" || current.state === "blocked") {
      return error("E_STATE_TOOL", `当前阶段 ${current.state} 不能继续派发`)
    }
    const unresolved = listDshRecoveryBlocks(parentSessionId)
    if (unresolved.length > 0) {
      const authorized = options.allowRecoveryRetryFor?.(parentBinding, target) === true
      // 显式授权一次恢复核查后，清除本次阻塞；后续不同 target 的新派发仍按
      // guard 顺序串行推进，不能借授权绕过当前阶段白名单。
      if (!authorized) {
        return error(
          "E_RECOVERY_RECONCILE_REQUIRED",
          `存在崩溃后结果未知的派发（${unresolved.map(item => item.dispatchId).join(", ")}）。` +
            "请先核查工作区文档/DDL 与子 agent 记录；确认允许基于当前产物继续后，由用户显式授权恢复重试。",
          { recoveryBlocks: unresolved.map(item => ({ dispatchId: item.dispatchId, target: item.target, reason: item.reason })) },
        )
      }
    }
    const active = listDshDispatchAttempts(parentSessionId)
      .some((attempt) => ["prepared", "starting", "running", "result_captured"].includes(attempt.status))
    if (active) {
      const activeGate = target === "req-reviewer"
        ? "docs.req"
        : target === "design-reviewer"
          ? "docs.design"
          : undefined
      const sameId = deriveDispatchId({
        parentSessionId, parentState: current.state, target,
        reviewGeneration: reviewGenerationOf(current.facts, activeGate),
        scopeHash: dispatchScopeHash(current.facts),
        instruction: args.instruction, callId: String(exec.callId),
      })
      const existing = getDshDispatchAttempt(sameId)
      if (!existing) return error("E_DISPATCH_IN_PROGRESS", "同一父会话已有活动派发，禁止并发写同一文档")
    }
    const gate = target === "req-reviewer"
      ? "docs.req"
      : target === "design-reviewer"
        ? "docs.design"
        : undefined
    const generation = reviewGenerationOf(current.facts, gate)
    const prepared = prepareDshDispatch({
      parentSessionId,
      parentAgentId: parentBinding.agentId,
      parentState: current.state,
      target,
      instruction: args.instruction,
      reviewGeneration: generation,
      scopeHash: dispatchScopeHash(current.facts),
      callId: String(exec.callId),
    })
    if (!prepared.created) {
      if (prepared.replay === "applied") {
        return { ok: true, replayed: true, ...(prepared.attempt.result ?? {}), state: current.state }
      }
      if (prepared.replay === "running") {
        const existing = inFlight.get(prepared.attempt.dispatchId)
        if (existing) return existing
        return error("E_DISPATCH_IN_PROGRESS", `派发 ${prepared.attempt.dispatchId} 已在执行或等待恢复`)
      }
      // 同一 callId 的失败结果是本次工具调用的确定结果，可安全重放；
      // 新 callId 的重试会生成新 dispatchId，不会被这里吞掉。
      if (prepared.attempt.status === "failed" || prepared.attempt.status === "cancelled") {
        return {
          ok: false,
          code: prepared.attempt.error?.code ?? "E_DISPATCH_FAILED",
          message: prepared.attempt.error?.message ?? `派发状态 ${prepared.attempt.status}`,
          replayed: true,
        }
      }
      return error("E_DISPATCH_RETRY_REQUIRED", `相同派发已结束为 ${prepared.attempt.status}；请根据当前问题生成新的修复/审查指令`)
    }

    const { attempt } = prepared
    const promise = runNewAttempt(attempt, args, exec, parentBinding, current).finally(() => {
      inFlight.delete(attempt.dispatchId)
    })
    inFlight.set(attempt.dispatchId, promise)
    return promise
  }

  async function runNewAttempt(attempt, args, exec, parentBinding, current) {
    options.markActivity?.(parentBinding, { childStarted: true })
    const target = attempt.target
    const parentSessionId = attempt.parentSessionId
    const parentSpec = getDshAgentSpec(parentBinding.agentId)
    const manager = contextManagerFor(parentBinding.agentId)
    const spec = getDshAgentSpec(target)
    if (!spec || !parentSpec) {
      return error("E_DISPATCH_TARGET", `未知子 agent：${target}`)
    }
    // provider 支持 outputSchema 时，让 DSH 直接校验并返回 structured；
    // 否则保持会话日志回退，避免把结构化能力变成硬依赖。
    const outputSchema = supportsStructuredSubagentOutput(ctx)
      ? finalizeOutputSchemaOf(spec)
      : undefined
    const rootEnvelope = options.envelopeOf(parentBinding)
    const now = new Date().toISOString()
    const parentInput = options.runInputFor?.(parentBinding) ?? options.runInput
    const originalObjective = parentInput?.requestText ?? rootEnvelope.requestText
    const history = loadSubagentHistory(parentSessionId, parentBinding.agentId)
    const objectiveGeneration = current.facts.objectiveKey
      ? String(current.facts.objectiveKey)
      : hashDshInput(originalObjective ?? "")
    const dispatchGeneration = [
      parentBinding.turnId ?? "",
      objectiveGeneration,
      String(
        current.facts.planHash ??
        current.facts.reviewPlan?.planHash ??
        current.facts.plan?.scopeHash ??
        current.facts.reviewPlan?.plannedScopeHash ??
        current.facts.plan?.plannedScopeHash ??
        current.facts.docHash ??
        "",
      ),
    ].join(":")
    const priorTargetRuns = history.filter((record) => {
      if (record.agentId !== target) return false
      const recordGeneration = typeof record.output === "object" && record.output && !Array.isArray(record.output)
        ? (record.output as Record<string, unknown>).dispatchGeneration
        : undefined
      // 旧记录没有代际信息时按首次处理，避免新计划被误判为后续修复。
      return recordGeneration === dispatchGeneration
    }).length
    const childInput = manager.buildInput({
      parentInput,
      instruction: args.instruction,
      facts: current.facts,
      workspace: parentBinding.workspace,
      priorTargetRuns,
      objective: originalObjective,
    })
    const objective = originalObjective ?? args.instruction
    if (typeof objective === "string" && objective === childInput.instruction) delete childInput.objective
    const selected = manager.select({ target, instruction: args.instruction, history, facts: current.facts })
    const priorContext = selected.length > 0 ? manager.render(selected) : ""
    let stageContract
    if (parentBinding.agentId === "docs-agent") {
      try {
        const backendContext = await loadBackendContext(parentBinding, parentBinding.turnId)
        await httpRequestScope(
          {
            apiHost: backendContext.apiHost,
            authToken: backendContext.authToken,
            userKey: backendContext.identity?.userKey,
            hostKey: backendContext.identity?.hostKey ?? backendContext.apiHost,
            projectRoot: parentBinding.workspace,
          },
          async () => {
            const backend = new BackendContext({
              apiHost: backendContext.apiHost,
              authToken: backendContext.authToken,
              writeProcessEnv: false,
            })
            const pinned = await ensurePinnedPublishVersion(parentBinding, backend)
            if (typeof pinned !== "number" || pinned <= 0) {
              throw new Error("publish version unavailable")
            }
            stageContract = await loadDocsStageContract({
              cacheKey: `${parentSessionId}:${parentBinding.turnId}`,
              stage: target,
              // 发布版只作为内部缓存/请求参数，不进入 childPrompt。
              loadContract: () => loadServerContract(pinned),
            })
          },
        )
      } catch {
        stageContract = await loadDocsStageContract({
          cacheKey: `${parentSessionId}:${parentBinding.turnId}`,
          stage: target,
          loadContract: async () => {
            throw new Error("contract unavailable")
          },
        })
      }
    }
    const childPrompt = JSON.stringify(sanitizeForLlm({
      ...childInput,
      ...(stageContract
        ? {
            contractPrompt: stageContract.prompt,
            contractVocabulary: stageContract.vocabulary,
            contractValidation: stageContract.contractValidation,
            contractWarnings: stageContract.warnings,
          }
        : {}),
      parentAgentId: parentBinding.agentId,
      dispatchIntent: current.state.includes("review") ? "review" : "implement",
      ...(objective !== childInput.instruction ? { objective } : {}),
      artifactPath: current.facts.artifactPath ?? current.facts.docPath,
      docHash: current.facts.docHash,
      previousIssues: current.facts.lastReviewIssues ?? [],
      priorContext,
      dispatchGeneration,
    }))
    saveDshBinding({
      dataforgeSessionId: attempt.childSessionId,
      acpSessionId: parentBinding.acpSessionId,
      dshAgentSessionId: attempt.childSessionId,
      role: "child",
      agentId: target,
      workspace: parentBinding.workspace,
      parentDataforgeSessionId: parentSessionId,
      dispatchId: attempt.dispatchId,
      turnId: parentBinding.turnId,
      publishVersion: parentBinding.publishVersion,
      stepCount: 0,
      steerCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    await postDshEvent(rootEnvelope.bridgeUrl, {
      type: "subagent.started",
      dataforgeSessionId: parentSessionId,
      callId: String(exec.callId ?? attempt.dispatchId),
      agentId: target,
      dispatchId: attempt.dispatchId,
      childSessionId: attempt.childSessionId,
      parentSessionId,
      input: {
        agentId: target,
        description: typeof args.instruction === "string" ? String(sanitizeForLlm(args.instruction)) : "",
      },
    })

    const postSubagentFinished = async (type, output) => {
      await postDshEvent(rootEnvelope.bridgeUrl, {
        type,
        dataforgeSessionId: parentSessionId,
        callId: String(exec.callId ?? attempt.dispatchId),
        agentId: target,
        dispatchId: attempt.dispatchId,
        childSessionId: attempt.childSessionId,
        parentSessionId,
        output: typeof output === "string"
          ? String(sanitizeForLlm(output)).slice(0, 8000)
          : JSON.stringify(sanitizeForLlm(output ?? {})).slice(0, 8000),
      })
    }

    let activation
    try {
      activation = await ctx.subagents.startActivation({
        provider: "spawn",
        childId: attempt.childSessionId,
        label: target,
        prompt: [{ type: "text", text: childPrompt }],
        parent: exec.agent,
        signal: exec.signal,
        delivery: "caller",
        maxDepth: 1,
        ...(outputSchema ? { outputSchema } : {}),
      })
      const result = await activation.result
      // 首选 DSH 的 structured（已按 outputSchema 校验）；未提供时才读会话日志。
      const structured = parseStructuredFinalize(
        (result as { structured?: unknown }).structured,
        spec,
      )
      if (structured?.ok === false) {
        updateDshDispatchAttempt(attempt.dispatchId, {
          status: "failed", error: { code: structured.code, message: structured.message },
        })
        recordSubagentRun(parentSessionId, {
          parentAgentId: parentBinding.agentId,
          agentId: target,
          instruction: sanitizeForLlm(args.instruction),
          status: "failed",
          output: sanitizeForLlm({ code: structured.code, message: structured.message }),
        })
        await postSubagentFinished("subagent.failed", structured.message)
        return error(structured.code, structured.message)
      }
      const captured = structured ?? await readCapturedResult(ctx, target, attempt.childSessionId)
      if (captured?.ok === false) {
        updateDshDispatchAttempt(attempt.dispatchId, {
          status: "failed", error: { code: captured.code, message: captured.message },
        })
        recordSubagentRun(parentSessionId, {
          parentAgentId: parentBinding.agentId,
          agentId: target,
          instruction: sanitizeForLlm(args.instruction),
          status: "failed",
          output: sanitizeForLlm({ code: captured.code, message: captured.message }),
        })
        await postSubagentFinished("subagent.failed", captured.message)
        return error(captured.code, captured.message)
      }
      if (!captured) {
        const code = result.stopReason !== "completed"
          ? `E_CHILD_${String(result.stopReason ?? "UNKNOWN").toUpperCase().replaceAll("-", "_")}`
          : "E_CHILD_NO_FINALIZE"
        const message = result.stopReason !== "completed"
          ? result.diagnostic ?? `子 agent 结束原因：${result.stopReason}`
          : "子 agent 未通过 finalize 提交结构化结果"
        updateDshDispatchAttempt(attempt.dispatchId, { status: "failed", error: { code, message } })
        recordSubagentRun(parentSessionId, {
          parentAgentId: parentBinding.agentId,
          agentId: target,
          instruction: sanitizeForLlm(args.instruction),
          status: "failed",
          output: sanitizeForLlm({ code, message }),
        })
        await postSubagentFinished("subagent.failed", message)
        return error(code, message)
      }
      const outcome = captured.result
      const childFacts = loadStateRecord(attempt.childSessionId, spec.guard).facts
      const evidence = verifyCapturedDocsOutcome({
        target,
        outcome,
        childFacts,
        workspace: parentBinding.workspace,
        parentFacts: current.facts,
      })
      if (!evidence.ok) {
        updateDshDispatchAttempt(attempt.dispatchId, {
          status: "failed", error: { code: evidence.code, message: evidence.message },
        })
        await postSubagentFinished("subagent.failed", evidence.message)
        return error(evidence.code, evidence.message)
      }
      if (evidence.reviewEvidence) outcome.reviewEvidence = evidence.reviewEvidence
      if (evidence.reqReviewEvidence) outcome.reqReviewEvidence = evidence.reqReviewEvidence
      if (evidence.designEvidence) outcome.designEvidence = evidence.designEvidence

      return await withParentDispatchLock(parentSessionId, async () => {
        const applied = applyDshDispatchResult(
          parentSessionId, parentSpec.guard, attempt, outcome, parentBinding.workspace,
        )
        if (applied.kind === "state_conflict") {
          await postSubagentFinished(
            "subagent.failed",
            `父状态已从 ${applied.expectedState} 变为 ${applied.currentState}，未覆盖`,
          )
          return error("E_STATE_CHANGED", applied.kind, {
            currentState: applied.currentState,
            expectedState: applied.expectedState,
          })
        }
        recordSubagentRun(parentSessionId, {
          parentAgentId: parentBinding.agentId,
          agentId: target,
          dispatchGeneration,
          instruction: sanitizeForLlm(manager.distill({
            agentId: target, status: "completed", output: outcome, error: null,
          })?.instruction ?? args.instruction),
          status: "completed",
          output: sanitizeForLlm({
            ...(manager.distill({
              agentId: target, status: "completed", output: outcome, error: null,
            })?.output as Record<string, unknown> | undefined ?? outcome),
            dispatchGeneration,
          }),
        })
        await postDshEvent(rootEnvelope.bridgeUrl, {
          type: "subagent.completed",
          dataforgeSessionId: parentSessionId,
          callId: String(exec.callId ?? attempt.dispatchId),
          agentId: target,
          dispatchId: attempt.dispatchId,
          childSessionId: attempt.childSessionId,
          parentSessionId,
          status: "completed",
          state: applied.state,
          output: sanitizeForLlm(outcome),
        })
        // ResumeBrief 只服务 docs；code/task 只需 attempt 与父状态推进。
        if (parentBinding.agentId === "docs-agent") {
          try {
            const identity = buildRunIdentity({
              ...rootEnvelope.identity,
              userKey: rootEnvelope.identity.userKey ?? null,
              agentId: "docs-agent",
              sessionId: parentSessionId,
              runId: parentBinding.turnId,
            })
            persistDshDocsBrief({
              identity,
              objectiveKey: String(current.facts.objectiveKey ?? attempt.scopeHash),
              runId: parentBinding.turnId,
              requestText: rootEnvelope.requestText,
              runStatus: applied.state === "blocked" ? "blocked" : "running",
              saveBrief: input => options.saveBrief?.(parentSessionId, input),
            })
          } catch {
            // brief 失败不阻断已提交的业务状态。
          }
        }
        return { ok: true, ...outcome, parentState: applied.state, replayed: applied.kind === "already_applied" }
      })
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      if (exec.signal?.aborted) {
        updateDshDispatchAttempt(attempt.dispatchId, {
          status: "cancelled", error: { code: "E_CANCELLED", message },
        })
        await postSubagentFinished("subagent.cancelled", message)
        return error("E_CANCELLED", message)
      }
      updateDshDispatchAttempt(attempt.dispatchId, {
        status: "failed", error: { code: "E_DISPATCH_EXECUTION", message },
      })
      await postSubagentFinished("subagent.failed", message)
      return error("E_DISPATCH_EXECUTION", message)
    }
  }

  return { dispatch }
}
