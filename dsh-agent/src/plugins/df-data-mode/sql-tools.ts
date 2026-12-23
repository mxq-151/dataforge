/**
 * 问数流程第 4 步（data_validate_sql）/ 第 5 步（data_run_sql）：
 * POST /ontology/v2/sql/validate 校验 SQL，校验通过后才允许执行。
 *
 * 工作流约束：
 * - 必须先通过第 1 步 data_resolve_metrics 取得本轮候选指标/清洗规则/决策结论与发布版，第 3 步 data_table_context 读取完整表本体；
 * - metric 模式 iff 传 metricAssetIds；否则为 adhoc 模式（cleaningAssetIds 可选，可为空；无适用规则时省略）；
 * - 校验只接受本轮解析/表本体/决策建议返回过的 asset_id，metric 模式与 adhoc 模式互斥（不可同时传两类 id）；
 * - 校验未通过时先按 issues 与 suggestion/patch 修正 SQL 后重新校验（保留本轮候选与表本体快照）；
 *   若需更换资产/口径/表本体，回到第 1~3 步重新检索并读取表本体后再重新生成 SQL；整个流程最多 3 轮；
 * - data_run_sql 只允许执行当前轮已通过校验的同一 SQL。
 */
import crypto from "node:crypto"
import type {
  SqlCheckContextVO,
  SqlValidateRequestVO,
  SqlValidateResponseVO,
  SqlValidateTargetVO,
  SqlValidateTimeRangeVO,
} from "../../core/gateway/client"
import { agentSessionId } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { arrayOf, defineTool, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok, presentValidationIssues } from "./presenters"
import { dataToolContext } from "./tool-deps"
import {
  advanceRoundAfterValidationFailure,
  MAX_WORKFLOW_ROUNDS,
  type DataRunState,
} from "./state"

const MAX_METRIC_IDS = 20
const MAX_CLEANING_IDS = 500

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex")
}

function stringList(value: unknown, field: string, maxItems: number): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是字符串数组`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是字符串数组`)
    }
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  if (out.length > maxItems) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 最多 ${maxItems} 项`)
  }
  return out
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function normalizeTargets(value: unknown): SqlValidateTargetVO[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: targets 必须是数组")
  }
  const out: SqlValidateTargetVO[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: targets 每项必须是对象")
    }
    const raw = item as Record<string, unknown>
    const metricId = optionalString(raw.metricId)
    if (!metricId) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: targets[].metricId 必填")
    }
    const statementIndex = Number(raw.statementIndex)
    out.push({
      metricId,
      ...(optionalString(raw.processId) ? { processId: optionalString(raw.processId) } : {}),
      ...(Number.isFinite(statementIndex) && statementIndex >= 0
        ? { statementIndex: Math.trunc(statementIndex) }
        : {}),
      ...(optionalString(raw.outputAlias) ? { outputAlias: optionalString(raw.outputAlias) } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function normalizeTimeRange(value: unknown): SqlValidateTimeRangeVO | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: expectations.timeRange 必须是对象")
  }
  const raw = value as Record<string, unknown>
  const boundary = optionalString(raw.boundary)
  if (boundary && boundary !== "start_inclusive_end_exclusive" && boundary !== "start_inclusive_end_inclusive") {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_ARGS: expectations.timeRange.boundary 仅支持 start_inclusive_end_exclusive / start_inclusive_end_inclusive",
    )
  }
  const range: SqlValidateTimeRangeVO = {
    ...(optionalString(raw.from) ? { from: optionalString(raw.from) } : {}),
    ...(optionalString(raw.to) ? { to: optionalString(raw.to) } : {}),
    ...(boundary ? { boundary } : {}),
    ...(optionalString(raw.timezone) ? { timezone: optionalString(raw.timezone) } : {}),
  }
  return Object.keys(range).length > 0 ? range : undefined
}

function normalizeExpectations(value: unknown): SqlValidateRequestVO["expectations"] | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: expectations 必须是对象")
  }
  const raw = value as Record<string, unknown>
  const timeRange = normalizeTimeRange(raw.timeRange)
  return timeRange ? { timeRange } : undefined
}

function buildAgentContext(agent: Parameters<typeof sessionContextForAgent>[0], datasource: string): SqlCheckContextVO {
  const sessionContext = sessionContextForAgent(agent)
  const sessionId = sessionContext?.dataforgeSessionId ?? `agent:${agentSessionId(agent) ?? "local"}`
  return { sessionId, datasource }
}

function summarizeChecks(checks: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(checks)) return undefined
  return checks
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map(item => ({
      ...(typeof item.dimension === "string" ? { dimension: item.dimension } : {}),
      ...(typeof item.status === "string" ? { status: item.status } : {}),
      ...(typeof item.summary === "string" ? { summary: String(item.summary).slice(0, 300) } : {}),
      ...(item.targetRef && typeof item.targetRef === "object" ? { targetRef: item.targetRef } : {}),
      ...(Array.isArray(item.evidenceRefs) ? { evidenceRefs: item.evidenceRefs.slice(0, 20) } : {}),
    }))
}

function validationPayload(response: SqlValidateResponseVO): Record<string, unknown> {
  const issues = presentValidationIssues(response.issues)
  return {
    verdict: response.verdict,
    publishVersion: response.publishVersion,
    ...(response.analysisId ? { analysisId: response.analysisId } : {}),
    ...(response.sqlHash ? { sqlHash: response.sqlHash } : {}),
    ...(response.validationMode ? { validationMode: response.validationMode } : {}),
    ...(response.metricCompliant !== undefined ? { metricCompliant: response.metricCompliant } : {}),
    ...(Array.isArray(response.validationScope) ? { validationScope: response.validationScope } : {}),
    ...(response.summary ? { summary: response.summary } : {}),
    ...(Array.isArray(response.targets) ? { targets: response.targets } : {}),
    ...(response.resolvedContracts ? { resolvedContracts: response.resolvedContracts } : {}),
    ...(response.inferred && Object.keys(response.inferred).length > 0 ? { inferred: response.inferred } : {}),
    ...(summarizeChecks(response.checks) ? { checks: summarizeChecks(response.checks) } : {}),
    ...(response.storage_binding ? { storage_binding: response.storage_binding } : {}),
    ...(Array.isArray(response.storage_bindings) && response.storage_bindings.length > 0
      ? { storage_bindings: response.storage_bindings }
      : {}),
    issues,
  }
}

function validationLimitPayload(state: DataRunState, stage: string): {
  ok: false
  data: Record<string, unknown>
  error: { code: string; message: string }
} {
  return {
    ok: false,
    data: {
      ok: false,
      stage,
      code: ErrCodes.E_REPAIR_LIMIT,
      round: state.round,
      maxRounds: MAX_WORKFLOW_ROUNDS,
      repairExhausted: true,
      nextAction: `已完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验，必须停止自动重试，把 issues、候选与口径歧义交还用户确认后再试。`,
    },
    error: {
      code: ErrCodes.E_REPAIR_LIMIT,
      message: `问数流程已用完 ${MAX_WORKFLOW_ROUNDS} 轮，请停止自动重试并交还用户确认`,
    },
  }
}

function failedValidationPayload(input: {
  errorCode?: string
  message?: string
  details?: unknown
  response?: SqlValidateResponseVO
  round: number
  exhausted: boolean
  nextRound: number
}): {
  ok: false
  data: Record<string, unknown>
  error: { code: string; message: string }
} {
  const { response, round, exhausted, nextRound } = input
  const code = exhausted ? ErrCodes.E_REPAIR_LIMIT : ErrCodes.E_SQL_VALIDATION_FAILED
  const reasonText = response
    ? `verdict=${response.verdict}`
    : `${input.errorCode ?? "VALIDATION_ERROR"}${input.message ? `: ${input.message}` : ""}`
  return {
    ok: false,
    data: {
      ok: false,
      stage: "validate",
      passed: false,
      code,
      ...(response ? validationPayload(response) : {}),
      ...(input.errorCode ? { backendCode: input.errorCode } : {}),
      ...(input.message ? { message: input.message } : {}),
      ...(input.details !== undefined ? { details: input.details } : {}),
      round,
      nextRound,
      maxRounds: MAX_WORKFLOW_ROUNDS,
      repair: { attempts: round, limit: MAX_WORKFLOW_ROUNDS },
      ...(exhausted
        ? {
            repairExhausted: true,
            nextAction: `已连续完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验，必须停止自动重试，把 issues 与候选口径交还用户确认。`,
          }
        : {
            nextAction:
              "校验未通过：先按 issues 与 suggestion/patch 修正 SQL 后重新调用 data_validate_sql（本轮候选资产与表本体仍有效）；若需更换资产、表本体或口径，请从第 1~3 步重新调用 data_resolve_metrics 并读取表本体后重新生成 SQL 校验；属于必须由用户判断是否改口径的歧义，请展示选项并请用户决定。整个流程最多 3 轮。",
          }),
    },
    error: {
      code,
      message: exhausted
        ? `已用完 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验，请停止自动重试并交还用户`
        : `SQL 校验未通过（第 ${round}/${MAX_WORKFLOW_ROUNDS} 轮）：${reasonText}`,
    },
  }
}

export function createSqlTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_validate_sql",
      description: [
        "第 4 步（SQL 校验）：调用 /ontology/v2/sql/validate 校验基于完整表本体生成的只读 SQL；校验通过（PASS/PASS_WITH_WARNINGS）后才可调用 data_run_sql 执行。",
        "必须先调用 data_resolve_metrics（第 1 步）获取本轮候选、decision 与 publishVersion，并调用 data_table_context（第 3 步）读取完整表本体；只能传入本轮候选/表本体/决策建议返回过的 asset_id：",
        "- 指标口径查询（metric 模式，仅在 decision.mode=metric 或明确选定标准指标时）：传 metricAssetIds（本轮 candidate_metrics 或 decision.suggested_metric_asset_ids 中的 asset_id，可多个；优先 decision.metric_asset_id），不要传 cleaningAssetIds；服务端会自动关联该指标契约的清洗规则。",
        "- 自定义指标查询（adhoc 模式，decision.mode=adhoc）：不传 metricAssetIds；传本轮 applicable 的 cleaningAssetIds（candidate_cleanings、data_table_context.cleaning_rules 中与查询表/字段相关的规则、decision.suggested_rule_asset_ids 中的 asset_id）；没有适用规则时省略 cleaningAssetIds，仍以 options.mode=adhoc 走表级校验。",
        "- metricAssetIds 与 cleaningAssetIds 互斥，不可同时传入。",
        "可选 processAssetId/targets（仅 metric 模式）/expectations（时间范围等，可传 time 槽位对应范围）；校验固定使用 strict=true。",
        "返回 verdict 与 issues（含 suggestion/patch）：PASS 或 PASS_WITH_WARNINGS 才可继续执行；REVISE/CLARIFY/UNVERIFIABLE 或受控错误表示不通过，先按 issues 与 suggestion/patch 修正 SQL 后重新调用 data_validate_sql（本轮候选与表本体仍有效）；若需更换资产/表本体/口径则回到第 1~3 步重新检索并读取表本体，或请用户判断是否改口径；整个流程最多 3 轮；达到上限返回 E_REPAIR_LIMIT。命中 StorageBinding 时还会返回 storage_binding / storage_bindings（bindingId/source/physicalTable/physicalField/formula/evidenceRefs）。",
      ].join("\n"),
      parameters: objSchema(
        {
          sql: str,
          metricAssetIds: {
            ...arrayOf(str),
            description: "metric 模式：本轮 candidate_metrics / decision.suggested_metric_asset_ids 选中的 asset_id；与 cleaningAssetIds 互斥",
          },
          cleaningAssetIds: {
            ...arrayOf(str),
            description: "adhoc 模式：本轮 applicable 的清洗规则 asset_id（candidate_cleanings / table_context.cleaning_rules / decision.suggested_rule_asset_ids）；可为空（省略）；与 metricAssetIds 互斥",
          },
          processAssetId: { type: "string", description: "可选：显式指定业务过程 asset_id（多过程候选或定向校验时）" },
          targets: {
            ...arrayOf({
              type: "object",
              properties: {
                metricId: { type: "string" },
                processId: { type: "string" },
                statementIndex: { type: "number", minimum: 0 },
                outputAlias: { type: "string" },
              },
              required: ["metricId"],
            }),
            description: "可选：仅 metric 模式；显式绑定语句/输出列到指标，输出多列时建议指定 outputAlias",
          },
          expectations: {
            type: "object",
            description: "可选：期望口径（当前支持 timeRange）",
            properties: {
              timeRange: {
                type: "object",
                properties: {
                  from: { type: "string", description: "ISO 日期/时间，含起点" },
                  to: { type: "string", description: "ISO 日期/时间，默认不含终点" },
                  boundary: {
                    type: "string",
                    enum: ["start_inclusive_end_exclusive", "start_inclusive_end_inclusive"],
                  },
                  timezone: { type: "string", description: "IANA 时区" },
                },
              },
            },
          },
        },
        ["sql"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const sql = typeof args.sql === "string" ? args.sql.trim() : ""
        if (!sql) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: sql 不能为空")
        }
        if (state.exhausted) {
          return validationLimitPayload(state, "validate")
        }
        const resolution = state.resolution
        if (!resolution) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_RESOLVE_REQUIRED: 当前轮尚未调用 data_resolve_metrics 获取候选指标/清洗规则；请先执行第 1 步",
          )
        }
        const metricAssetIds = stringList(args.metricAssetIds, "metricAssetIds", MAX_METRIC_IDS)
        const cleaningAssetIds = stringList(args.cleaningAssetIds, "cleaningAssetIds", MAX_CLEANING_IDS)
        if (metricAssetIds.length > 0 && cleaningAssetIds.length > 0) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_ARGS: metricAssetIds 与 cleaningAssetIds 互斥；metric 模式不可传 cleaningAssetIds，adhoc 模式不可传 metricAssetIds",
          )
        }
        // metric 模式 iff 传了 metricAssetIds；否则为 adhoc 模式（cleaningAssetIds 可选，可为空）。
        const mode = metricAssetIds.length > 0 ? "metric" : "adhoc"
        const allowedMetrics = new Set([
          ...resolution.candidateMetrics.map(candidate => candidate.asset_id),
          ...(resolution.decision?.suggested_metric_asset_ids ?? []),
        ])
        const tableContextCleanings = (state.tableContext?.tables ?? [])
          .flatMap(table => Array.isArray(table.cleaning_rules) ? table.cleaning_rules : [])
          .map(rule => rule?.asset_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
        const allowedCleanings = new Set([
          ...resolution.candidateCleanings.map(candidate => candidate.asset_id),
          ...tableContextCleanings,
          ...(resolution.decision?.suggested_rule_asset_ids ?? []),
        ])
        for (const id of metricAssetIds) {
          if (!allowedMetrics.has(id)) {
            throw new ToolFailure(
              ErrCodes.E_ARGS,
              `E_ASSET_NOT_FROM_RESOLVE: metricAssetIds 中的 ${id} 不在本轮 data_resolve_metrics 返回的 candidate_metrics 或 decision.suggested_metric_asset_ids 中；请重新解析或选择返回的候选 asset_id`,
            )
          }
        }
        for (const id of cleaningAssetIds) {
          if (!allowedCleanings.has(id)) {
            throw new ToolFailure(
              ErrCodes.E_ARGS,
              `E_ASSET_NOT_FROM_RESOLVE: cleaningAssetIds 中的 ${id} 不在本轮 candidate_cleanings、data_table_context.cleaning_rules 或 decision.suggested_rule_asset_ids 中；请重新解析或使用本轮返回的规则 asset_id`,
            )
          }
        }
        const processAssetId = optionalString(args.processAssetId)
        const targets = normalizeTargets(args.targets)
        if (targets && mode === "adhoc") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: adhoc 模式不允许传 targets，请省略 targets")
        }
        const expectations = normalizeExpectations(args.expectations)
        const publishVersion = resolution.publishVersion
        const request: SqlValidateRequestVO = {
          publishVersion,
          ...(metricAssetIds.length > 0 ? { metricAssetIds } : {}),
          ...(cleaningAssetIds.length > 0 ? { cleaningAssetIds } : {}),
          ...(processAssetId ? { processAssetId } : {}),
          sql,
          ...(targets ? { targets } : {}),
          context: buildAgentContext(exec.agent, selection.name),
          ...(expectations ? { expectations } : {}),
          options: { mode, strict: true, returnPatches: true },
        }

        let response: SqlValidateResponseVO
        try {
          response = await gateway.client.validateSql(request)
        } catch (error) {
          const failure = error as ToolFailure
          const details = failure?.details as
            | { httpStatus?: number; code?: string; raw?: unknown; backendDetails?: unknown }
            | undefined
          if (details?.code) {
            const currentRound = state.round
            const advanced = advanceRoundAfterValidationFailure(state)
            const backendRaw = details.raw && typeof details.raw === "object"
              ? details.raw as Record<string, unknown>
              : undefined
            return failedValidationPayload({
              errorCode: details.code,
              message: failure.message,
              details: details.backendDetails ?? backendRaw?.details,
              round: currentRound,
              exhausted: advanced.exhausted,
              nextRound: advanced.nextRound,
            })
          }
          throw error
        }
        if (!response || typeof response.verdict !== "string") {
          throw new ToolFailure(ErrCodes.E_SQL_GUARD_UNAVAILABLE, "E_SQL_GUARD_UNAVAILABLE: /sql/validate 未返回有效 verdict，拒绝继续执行")
        }
        const passed = response.verdict === "PASS" || response.verdict === "PASS_WITH_WARNINGS"
        const responseVersion = typeof response.publishVersion === "number" ? response.publishVersion : publishVersion
        if (passed) {
          const sqlHash = sha256(sql)
          state.validation = {
            sql,
            sqlHash,
            publishVersion: responseVersion,
            passed: true,
            response,
          }
          return ok({
            ok: true,
            stage: "validate",
            passed: true,
            code: "SQL_VALIDATED",
            ...validationPayload(response),
            round: state.round,
            maxRounds: MAX_WORKFLOW_ROUNDS,
            nextAction:
              response.verdict === "PASS_WITH_WARNINGS"
                ? "校验通过（含非阻断 warning）：可调用 data_run_sql(sql) 执行当前 SQL；回答中需说明 warning。"
                : "校验通过：可调用 data_run_sql(sql) 执行当前 SQL。",
          })
        }
        const currentRound = state.round
        const advanced = advanceRoundAfterValidationFailure(state)
        return failedValidationPayload({
          response,
          round: currentRound,
          exhausted: advanced.exhausted,
          nextRound: advanced.nextRound,
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "data_run_sql",
      description: [
        "第 5 步（执行 SQL）：仅允许执行当前轮 data_validate_sql 已校验通过（PASS/PASS_WITH_WARNINGS）的同一 SQL；SQL 变化必须先重新校验。",
        "只读 SQL；数据源取会话上下文，执行引擎由后端按数据源解析。执行结果返回 columns/rows/executionId/status 等，模型只能依据真实结果作答。",
      ].join("\n"),
      parameters: objSchema({ sql: str }, ["sql"]),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { state, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const sql = typeof args.sql === "string" ? args.sql.trim() : ""
        if (!sql) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: sql 不能为空")
        }
        if (state.exhausted) {
          return validationLimitPayload(state, "execute")
        }
        const validation = state.validation
        if (!validation || !validation.passed || validation.sql !== sql || validation.sqlHash !== sha256(sql)) {
          throw new ToolFailure(
            ErrCodes.E_SQL_VALIDATION_REQUIRED,
            "E_SQL_VALIDATION_REQUIRED: 执行前必须对当前 SQL 调用 data_validate_sql 并通过校验（PASS/PASS_WITH_WARNINGS）；SQL 修改后必须重新校验",
          )
        }
        const execution = await gateway.client.executeAgentSql({
          sql,
          datasource: selection.name,
        })
        const executionData = execution.data ?? {}
        const blocked = executionData.errorCode === "E_SQL_ONTOLOGY_BLOCKED" || execution.code === 409
        if (blocked) {
          const issues = presentValidationIssues(executionData.issues)
          return {
            ok: false,
            data: {
              ok: false,
              stage: "execute",
              code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
              datasource: selection.name,
              engineType: selection.engineType,
              publishVersion: validation.publishVersion,
              issues,
              ...(executionData.executionId ? { executionId: executionData.executionId } : {}),
              message: execution.message ?? "执行被后端拒绝",
            },
            error: {
              code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
              message: execution.message ?? "执行被后端拒绝（409）",
            },
          }
        }
        const success = executionData.success !== false && executionData.status !== "FAILED"
        return ok({
          ok: true,
          stage: "execute",
          datasource: selection.name,
          engineType: selection.engineType,
          publishVersion: validation.publishVersion,
          validation: {
            performed: true,
            ok: true,
            verdict: validation.response.verdict,
            ...(validation.response.analysisId ? { analysisId: validation.response.analysisId } : {}),
            source: "data_validate_sql",
            issueCount: Array.isArray(validation.response.issues) ? validation.response.issues.length : 0,
          },
          execution: executionData,
          ...(success
            ? {}
            : {
                errorMessage: executionData.errorMessage ?? execution.message ?? "执行失败",
              }),
        })
      },
    }),
  ]
}
