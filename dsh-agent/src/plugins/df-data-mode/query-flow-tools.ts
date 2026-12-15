/** 标准问数快速路径：一次 prepare + 一次 query_run，服务端事务编排目标/来源/计划与预检。 */
import crypto from "node:crypto"
import type { SqlObjectiveBindingVO, SqlObjectiveContextVO, SqlObjectiveRequestVO } from "../../core/gateway/client"
import { agentSessionId } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { defineTool, num, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok } from "./presenters"
import {
  observeUserMessages,
  REPAIR_LIMIT,
  rememberDiscoveredVersion,
  requestedVersion,
  type PreparedQueryState,
} from "./state"
import { dataToolContext } from "./tool-deps"

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex")
}

function compactIssue(issue: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(issue.code ? { code: issue.code } : {}),
    ...(issue.severity ? { severity: issue.severity } : {}),
    ...(issue.message ? { message: String(issue.message).slice(0, 240) } : {}),
    ...(issue.suggestion ? { suggestion: String(issue.suggestion).slice(0, 200) } : {}),
    ...(issue.statementIndex !== undefined ? { statementIndex: issue.statementIndex } : {}),
  }
}

function compactIssues(issues: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(issues)) return []
  return issues.filter(item => item && typeof item === "object")
    .slice(0, 5).map(item => compactIssue(item as Record<string, unknown>))
}

function requirePrepared(state: ReturnType<typeof dataToolContext>["state"], turnId: string,
                         publishVersion: number, datasource: string): PreparedQueryState {
  const prepared = state.prepared
  if (!prepared || prepared.turnId !== turnId || prepared.publishVersion !== publishVersion
      || prepared.datasource !== datasource) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      "E_PREPARED_QUERY_REQUIRED: 当前轮尚未准备查询；请先调用 data_prepare_query 完成目标/来源/计划准备")
  }
  return prepared
}

function buildContext(prepared: PreparedQueryState): SqlObjectiveContextVO {
  const objectives: SqlObjectiveRequestVO[] = prepared.targets.map(target => ({
    objectiveId: target.objectiveId,
    targetRaw: target.targetRaw,
    ...(target.conceptId ? { targetConceptId: target.conceptId } : {}),
    ...(target.metricId ? { targetAssetId: target.metricId } : {}),
    ...(target.metricName ? { targetNames: [target.metricName] } : {}),
    status: target.status as SqlObjectiveRequestVO["status"],
    sourceTurnId: prepared.turnId,
    userMessageEvidence: prepared.evidenceText,
    publishVersion: prepared.publishVersion,
  }))
  return { mode: "objectives", objectives }
}

function bindingFields(prepared: PreparedQueryState): Record<string, unknown> {
  if (prepared.targets.length === 1) {
    const target = prepared.targets[0]
    return {
      objectiveRevision: target.objectiveRevision,
      planId: target.planId,
      planVersion: target.planVersion,
      planHash: target.planHash,
    }
  }
  const objectiveBindings: SqlObjectiveBindingVO[] = prepared.targets.map(target => ({
    objectiveId: target.objectiveId,
    objectiveRevision: target.objectiveRevision,
    planId: target.planId,
    planVersion: target.planVersion,
    planHash: target.planHash,
    statementIndexes: [],
  }))
  return { objectiveBindings }
}

export function createQueryFlowTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_prepare_query",
      description: [
        "标准问数第 1 步（常规路径首选）：一次完成查询会话、目标登记、Metric/Concept 解析、来源推荐、最小语义计划创建与确认，返回紧凑 query brief。",
        "targets 每个元素一个目标：字符串（目标原文）或对象 { targetRaw, targetAssetId? }；targetAssetId=metric:xxx 用于按候选精确重试。多个目标一次传入数组，不得把多个指标拼成字符串。",
        "返回 status=ready 后直接生成 SQL 并调用 data_query_run；status=unsupported/partial 时按 targets[].candidates 处理：候选与目标语义一致则用其 metricId 作为 targetAssetId 重新 data_prepare_query（一次即可），无一致候选才向用户澄清或说明缺失来源。",
        "brief 已包含全部所需信息（指标口径/来源/字段清单），没有其他检索/推理/校验工具可调用。",
      ].join("\n"),
      parameters: objSchema(
        {
          question: { type: "string", description: "用户问题原文（必须是当前用户消息的精确子串或全文）" },
          targets: {
            type: "array",
            items: {
              anyOf: [
                { type: "string", description: "目标原文（单一指标名/口径别名）" },
                {
                  type: "object",
                  properties: {
                    targetRaw: { type: "string", description: "目标原文" },
                    targetAssetId: { type: "string", description: "已发布 Metric assetId（metric:xxx），来自 prepare 返回的 candidates；精确绑定用" },
                    targetConceptId: { type: "string", description: "已发布 Concept assetId（concept:xxx）" },
                  },
                  required: ["targetRaw"],
                },
              ],
            },
            description: "目标数组，每个元素一个目标；至少 1 个",
          },
          purpose: { type: "string", enum: ["source-coverage-probe"], description: "仅覆盖探查时可选" },
        },
        ["targets"],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        observeUserMessages(exec.agent, state)
        const selection = requireSessionDatasource(exec.agent)
        const pinned = requestedVersion(exec.agent, state, runtime)
        if (typeof pinned !== "number") {
          throw new ToolFailure(ErrCodes.E_ARGS,
            "E_SQL_INTENT_VERSION_REQUIRED: 会话未绑定本体发布版；请确认数据源选择或由会话上下文提供 publishVersion 后重试")
        }
        const rawTargets = Array.isArray(args.targets) ? args.targets : []
        // 每个目标：字符串（目标原文）或 { targetRaw, targetAssetId?, targetConceptId? }（候选精确重试）。
        const targets = rawTargets
          .map(item => {
            if (typeof item === "string") return item.trim() ? { targetRaw: item.trim() } : null
            if (item && typeof item === "object") {
              const raw = String((item as Record<string, unknown>).targetRaw ?? "").trim()
              if (!raw) return null
              const assetId = String((item as Record<string, unknown>).targetAssetId ?? "").trim()
              const conceptId = String((item as Record<string, unknown>).targetConceptId ?? "").trim()
              return {
                targetRaw: raw,
                ...(assetId ? { targetAssetId: assetId } : {}),
                ...(conceptId ? { targetConceptId: conceptId } : {}),
              }
            }
            return null
          })
          .filter((item): item is { targetRaw: string; targetAssetId?: string; targetConceptId?: string } => item !== null)
        if (targets.length === 0) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: targets 至少包含一个目标原文")
        }
        const question = typeof args.question === "string" && args.question.trim()
          ? args.question.trim()
          : state.currentUserMessage?.text?.trim()
        if (!question) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: question 不能为空；需要用户当前轮原话作为证据")
        }
        const context = sessionContextForAgent(exec.agent)
        const sessionId = context?.dataforgeSessionId ?? `agent:${agentSessionId(exec.agent) ?? "local"}`
        const response = await gateway.client.prepareQuery({
          sessionId,
          turnId: state.turnId,
          evidenceText: question,
          publishVersion: pinned,
          datasource: selection.name,
          targets,
          ...(typeof args.purpose === "string" ? { purpose: args.purpose } : {}),
        })
        if (!response?.sessionContextId || !Array.isArray(response.targets)) {
          throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR,
            "E_PREPARE_INVALID: 服务端 prepare 未返回完整会话与目标简介")
        }
        state.prepared = {
          turnId: state.turnId,
          publishVersion: pinned,
          datasource: selection.name,
          sessionContextId: response.sessionContextId,
          status: response.status,
          evidenceText: question,
          targets: response.targets.map(target => ({
            objectiveId: target.objectiveId,
            objectiveRevision: target.objectiveRevision,
            targetRaw: target.targetRaw,
            status: target.status,
            ...(target.metricId ? { metricId: target.metricId } : {}),
            ...(target.conceptId ? { conceptId: target.conceptId } : {}),
            ...(target.metricName ? { metricName: target.metricName } : {}),
            ...(target.fromFields ? { fromFields: target.fromFields } : {}),
            planId: target.planId,
            planVersion: target.planVersion,
            planHash: target.planHash,
            planStatus: target.planStatus,
            decision: target.decision,
            ...(target.warnings ? { warnings: target.warnings } : {}),
          })),
        }
        rememberDiscoveredVersion(exec.agent, state, runtime, response.publishVersion, pinned)
        const unsupported = response.targets.filter(target => target.status === "unsupported")
        const candidateTargets = response.targets.filter(target =>
          Array.isArray(target.candidates) && target.candidates.length > 0)
        const candidateHint = candidateTargets.length
          ? "未命中目标附有候选指标（targets[].candidates）。先核对候选与用户口径是否语义一致：一致 → 用 targets:[{targetRaw:'目标原文', targetAssetId:'候选 metricId'}] 重新 data_prepare_query（一次即可）；不一致 → 向用户澄清或说明缺失来源，不要生成目标数值。"
          : ""
        const instruction = [
          response.status === "unsupported"
            ? "目标未命中已发布 Metric/Concept，必须明确说明缺失来源，不得生成目标数值、排名或代理指标；确需状态覆盖核查时用 data_query_run 且 purpose=source-coverage-probe。"
            : response.status === "clarify"
              ? "存在多候选口径，请按返回候选向用户澄清后再执行。"
              : "已准备完成；请直接生成 SQL 并调用 data_query_run(queryHandle=sessionContextId, sql)。",
          ...(candidateHint ? [candidateHint] : []),
        ].join("")
        return ok({
          ok: true,
          queryHandle: response.sessionContextId,
          sessionContextId: response.sessionContextId,
          status: response.status,
          publishVersion: response.publishVersion,
          datasource: response.datasource,
          targets: response.targets,
          sources: response.sources,
          tables: response.tables ?? [],
          warnings: response.warnings ?? [],
          ...(unsupported.length ? { unsupportedTargets: unsupported.map(t => t.targetRaw) } : {}),
          ...(candidateTargets.length ? { candidateTargets: candidateTargets.map(t => t.targetRaw) } : {}),
          instruction,
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "data_query_run",
      description: [
        "标准问数第 2 步：基于 data_prepare_query 返回的 queryHandle 执行只读 SQL；服务端一次完成 analyze-intent 预检 + 目标/计划绑定复核 + 执行校验 + 执行，只返回紧凑结果。",
        "失败时只返回精简 issues（code/severity/message/suggestion），按 issues 直接修复 SQL 后重试；预检/执行连续 3 次未通过返回 E_REPAIR_LIMIT，必须停止重试并把问题交还用户确认。",
        "purpose=source-coverage-probe 时自动登记 probeId 并绑定同一会话/目标/计划，仅允许覆盖性只读核查。",
      ].join("\n"),
      parameters: objSchema(
        {
          queryHandle: { type: "string", description: "data_prepare_query 返回的 queryHandle/sessionContextId" },
          sql: str,
          purpose: { type: "string", enum: ["source-coverage-probe"], description: "仅无来源目标的覆盖探查" },
          maxRows: { type: "integer", minimum: 1, maximum: 200, description: "预览返回的最大行数，默认 50" },
        },
        ["queryHandle", "sql"],
      ),
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        observeUserMessages(exec.agent, state)
        const selection = requireSessionDatasource(exec.agent)
        const sql = String(args.sql ?? "")
        if (!sql.trim()) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: sql 不能为空")
        const pinned = requestedVersion(exec.agent, state, runtime)
        if (typeof pinned !== "number") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_SQL_INTENT_VERSION_REQUIRED: 尚未确定本体发布版")
        }
        const prepared = requirePrepared(state, state.turnId, pinned, selection.name)
        if (typeof args.queryHandle === "string" && args.queryHandle.trim()
            && args.queryHandle.trim() !== prepared.sessionContextId) {
          throw new ToolFailure(ErrCodes.E_ARGS,
            "E_ARGS: queryHandle 与当前轮 data_prepare_query 返回的会话不一致；请使用当前 queryHandle")
        }
        // 连续失败熔断：本工具只执行只读 SQL，连续 REPAIR_LIMIT 次未通过预检/执行
        // 说明口径/关系存在 agent 无法自行修复的问题，直接拦截避免死循环重试。
        if ((state.consecutiveRejections ?? 0) >= REPAIR_LIMIT) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "intent",
              code: ErrCodes.E_REPAIR_LIMIT,
              repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
              repairExhausted: true,
              nextAction: "停止自动重试：连续 3 次未通过预检/执行，请把 issues 交还用户确认口径/关系",
            },
            error: {
              code: ErrCodes.E_REPAIR_LIMIT,
              message: `已自动修复 ${REPAIR_LIMIT} 次仍未通过，请与用户确认口径/关系后再试`,
            },
          }
        }
        const purpose = args.purpose === "source-coverage-probe" ? "source-coverage-probe" : undefined
        const sqlHash = sha256(sql)
        const attemptId = `${state.turnId}-a-${sqlHash.slice(0, 16)}`
        const intent = await gateway.client.analyzeSqlIntent({
          sql,
          datasource: selection.name,
          publishVersion: pinned,
          turnId: state.turnId,
          purpose,
          objectiveContext: buildContext(prepared),
          sessionContextId: prepared.sessionContextId,
          attemptId,
          ...bindingFields(prepared),
        })
        const analysisId = (intent.closure as { analysisId?: string } | null | undefined)?.analysisId
          ?? intent.analysisId
        const decision = intent.decision
        const write = decision === "block" && intent.reason === "not_readonly"
        if (decision === "review" || decision === "parse_error") {
          const reason = intent.reason ?? "review"
          if (!write) state.consecutiveRejections = (state.consecutiveRejections ?? 0) + 1
          const reachedLimit = state.consecutiveRejections >= REPAIR_LIMIT
          return {
            ok: false,
            data: {
              ok: false,
              stage: "intent",
              code: "SQL_INTENT_REVIEW_REQUIRED",
              decision,
              reason,
              errors: (intent.errors ?? []).slice(0, 5).map(item => String(item).slice(0, 240)),
              ...(intent.objectiveId ? { objectiveId: intent.objectiveId } : {}),
              ...(analysisId ? { analysisId } : {}),
              repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
              ...(reachedLimit
                ? { repairExhausted: true, nextAction: "停止自动重试，把 issues 交还用户确认口径/关系" }
                : {}),
              ...(reason === "objective_unchecked" ? {
                needsClarification: true,
                nextAction: "已登记目标的来源核查未完成；按 prepare brief 核实来源或向用户确认口径，不要反复绕过。",
              } : {}),
            },
            error: { code: "SQL_INTENT_REVIEW_REQUIRED", message: `SQL 预检需审查（第 ${state.consecutiveRejections}/${REPAIR_LIMIT} 次）: ${reason}` },
          }
        }
        if (decision === "block" && !write) {
          state.consecutiveRejections = (state.consecutiveRejections ?? 0) + 1
          const reachedLimit = state.consecutiveRejections >= REPAIR_LIMIT
          return {
            ok: false,
            data: {
              ok: false,
              stage: "intent",
              code: "SQL_INTENT_BLOCKED",
              decision,
              reason: intent.reason,
              errors: (intent.errors ?? []).slice(0, 5).map(item => String(item).slice(0, 240)),
              ...(intent.objectiveId ? { objectiveId: intent.objectiveId } : {}),
              ...(analysisId ? { analysisId } : {}),
              repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
              ...(reachedLimit
                ? { repairExhausted: true, nextAction: "停止自动重试，把阻断原因交还用户确认口径" }
                : {}),
            },
            error: { code: "SQL_INTENT_BLOCKED", message: `SQL 被目标口径规则阻断（第 ${state.consecutiveRejections}/${REPAIR_LIMIT} 次）: ${intent.reason}` },
          }
        }
        let probeId: string | undefined
        if (purpose && !write) {
          const primary = prepared.targets[0]
          if (prepared.targets.length !== 1 || !primary) {
            throw new ToolFailure(ErrCodes.E_ARGS,
              "E_PROBE_OBJECTIVE_REQUIRED: source-coverage-probe 仅支持单目标已准备查询")
          }
          const probe = await gateway.client.registerCoverageProbe(prepared.sessionContextId, {
            objectiveId: primary.objectiveId,
            objectiveRevision: primary.objectiveRevision,
            planId: primary.planId,
            planVersion: primary.planVersion,
            planHash: primary.planHash,
            purpose,
            sql,
          })
          if (!probe?.probeId) {
            throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, "E_PROBE_REGISTER_FAILED: 服务端未返回 probeId")
          }
          probeId = probe.probeId
        }
        let execution
        try {
          execution = await gateway.client.executeSql({
            codeContent: sql,
            codeType: "sql",
            engineType: selection.engineType,
            datasources: [selection.name],
            remark: "data-agent",
            sessionContextId: prepared.sessionContextId,
            turnId: state.turnId,
            publishVersion: pinned,
            attemptId,
            sqlHash,
            ...(write ? {} : bindingFields(prepared)),
            ...(probeId ? { probeId, purpose: purpose! } : {}),
          })
        } catch (error) {
          const failure = error as ToolFailure
          const raw = (failure.details as { raw?: Record<string, unknown> } | undefined)?.raw
          const data = (raw?.data as Record<string, unknown> | undefined) ?? {}
          const issues = compactIssues(data.issues)
          state.consecutiveRejections = (state.consecutiveRejections ?? 0) + 1
          const reachedLimit = state.consecutiveRejections >= REPAIR_LIMIT
          return {
            ok: false,
            data: {
              ok: false,
              stage: "execute",
              code: "SQL_EXECUTION_REJECTED",
              errors: (failure.message ?? "执行被拒绝").slice(0, 240),
              issues,
              ...(data.executionId ? { executionId: data.executionId } : {}),
              repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
              ...(reachedLimit
                ? { repairExhausted: true, nextAction: "停止自动重试，把 issues 交还用户确认口径/关系" }
                : {}),
            },
            error: { code: "SQL_EXECUTION_REJECTED", message: `执行被后端拒绝（第 ${state.consecutiveRejections}/${REPAIR_LIMIT} 次），请按 issues 修复后重试` },
          }
        }
        const result = (execution.data ?? {}) as Record<string, unknown>
        const success = result.success === true && result.status !== "FAILED"
        const rawRows = Array.isArray(result.rows) ? result.rows as unknown[][] : []
        const maxRows = Math.max(1, Math.min(200, Number(args.maxRows ?? 50) || 50))
        const truncated = rawRows.length > maxRows
        const rows = truncated ? rawRows.slice(0, maxRows) : rawRows
        const issues = compactIssues(result.issues)
        if (success) state.consecutiveRejections = 0
        const payload = {
          ok: true,
          stage: "execution",
          datasource: selection.name,
          engineType: selection.engineType,
          publishVersion: pinned,
          queryHandle: prepared.sessionContextId,
          decision,
          reason: intent.reason,
          result: {
            success,
            ...(result.executionId ? { executionId: result.executionId } : {}),
            ...(result.status ? { status: result.status } : {}),
            columns: Array.isArray(result.columns) ? result.columns : [],
            rowCount: rawRows.length,
            rows,
            truncated,
            ...(result.errorMessage ? { errorMessage: String(result.errorMessage).slice(0, 240) } : {}),
            ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
          },
          ...(issues.length ? { issues } : {}),
          ...(probeId ? { probeId } : {}),
        }
        return ok(payload)
      },
    }),
  ]
}
