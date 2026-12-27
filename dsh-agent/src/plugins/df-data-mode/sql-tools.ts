/**
 * 问数流程第 4 步（data_validate_sql）/ 第 5 步（data_run_sql）：
 * POST /semspec/sql/validate 校验 SQL，校验通过后才允许执行。
 *
 * 工作流约束：
 * - 必须先通过第 1 步 data_resolve_metrics 取得本轮 top_tables / top_table_artifact（必要时用 data_get_table_context
 *   按需补充表上下文）与发布版；
 * - 校验请求只提交 publishVersion、sql、dialect（来自会话数据源 engineType）、context、可选 expectations 与 options；
 *   指标/清洗规则/业务过程由服务端按 SQL 表达式自动推断与收集，不再传 metricAssetIds/cleaningAssetIds/processAssetId/targets；
 * - expectations.timeRange 传时间范围；expectations.parameters 传 SQL 运行期变量绑定值（键为变量名，值为标量或标量数组）；
 * - 校验未通过时先按 issues 与 suggestion/patch 修正 SQL 后重新校验（保留本轮表上下文快照）；
 *   若需更换资产/口径/表语义规约，回到第 1 步调整 keywords 重新检索后再重新生成 SQL；整个流程最多 3 轮；
 * - data_run_sql 只允许执行当前轮已通过校验的同一 SQL。
 */
import crypto from "node:crypto"
import type {
  SqlCheckContextVO,
  SqlValidateRequestVO,
  SqlValidateResponseVO,
  SqlValidateTimeRangeVO,
} from "../../core/gateway/client"
import { agentSessionId } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { defineTool, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok, presentValidationIssues } from "./presenters"
import { dataToolContext } from "./tool-deps"
import {
  advanceRoundAfterValidationFailure,
  MAX_WORKFLOW_ROUNDS,
  type DataRunState,
} from "./state"

const VALIDATE_DIALECT_ALIASES: Record<string, string> = {
  hive: "hive",
  "hive-sql": "hive",
  kyuubi: "hive",
  spark: "spark",
  "spark-sql": "spark",
  "spark-hive": "spark",
  flink: "flink",
  doris: "doris",
  mysql: "mysql",
  postgresql: "postgresql",
  postgres: "postgresql",
  pg: "postgresql",
  oracle: "oracle",
  ora: "oracle",
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex")
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** 会话数据源 engineType → /sql/validate 的 dialect；不在后端支持列表时不传，由后端按 context.datasource 解析。 */
function resolveValidateDialect(engineType: string): string | undefined {
  const normalized = engineType.trim().toLowerCase().replace(/_/g, "-")
  return VALIDATE_DIALECT_ALIASES[normalized]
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

function normalizeParameters(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: expectations.parameters 必须是对象")
  }
  const out: Record<string, unknown> = {}
  for (const [rawName, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim()
    if (!name) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: expectations.parameters 的键不能为空")
    }
    const scalar = rawValue === null || ["string", "number", "boolean"].includes(typeof rawValue)
    const scalarList = Array.isArray(rawValue) && rawValue.every(item =>
      item === null || ["string", "number", "boolean"].includes(typeof item))
    if (!scalar && !scalarList) {
      throw new ToolFailure(
        ErrCodes.E_ARGS,
        `E_ARGS: expectations.parameters.${name} 仅支持标量或标量数组`,
      )
    }
    out[name] = rawValue
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeExpectations(value: unknown): SqlValidateRequestVO["expectations"] | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: expectations 必须是对象")
  }
  const raw = value as Record<string, unknown>
  const timeRange = normalizeTimeRange(raw.timeRange)
  const parameters = normalizeParameters(raw.parameters)
  if (!timeRange && !parameters) return undefined
  return {
    ...(timeRange ? { timeRange } : {}),
    ...(parameters ? { parameters } : {}),
  }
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
              "校验未通过：先按 issues 与 suggestion/patch 修正 SQL 后重新调用 data_validate_sql（本轮表上下文快照仍有效）；若需更换资产、表语义规约或口径，请从第 1 步重新调用 data_resolve_metrics 并读取表上下文（必要时用 data_get_table_context 补充）后重新生成 SQL 校验；属于必须由用户判断是否改口径的歧义，请展示选项并请用户决定。整个流程最多 3 轮。",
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
        "第 4 步（SQL 校验）：调用 /semspec/sql/validate 校验基于已返回表上下文生成的只读 SQL；校验通过（PASS/PASS_WITH_WARNINGS）后才可调用 data_run_sql 执行。",
        "必须先调用 data_resolve_metrics（第 1 步）获取本轮 top_tables / top_table_artifact（必要时用 data_get_table_context 按需补充表上下文）与 publishVersion；SQL 只能使用已返回的表上下文（TableArtifact：fields / constraints / metrics / etl_sql / quality_sql）与 candidate_resources 返回过的表、字段、指标、清洗规则与约束。",
        "查询 SQL 优化要求：必须带分区字段过滤（constraints.partition_field）；只查必要列、禁止 SELECT *；过滤条件尽早下推（先过滤后聚合/关联）；避免重复扫描同一大表与无关联条件的笛卡尔积；能用 metrics[].preferred_plan / metrics[].materialized_tables 的高层物化表时优先使用；CTE 尽量扁平，尽量不要多层嵌套 CTE，CTE 输出列必须显式别名。",
        "校验不再手动指定指标/清洗规则/业务过程等资产 ID：服务端按 SQL 表达式自动推断命中的标准指标（命中时自动关联该指标契约的清洗规则与业务过程校验）；未命中标准指标时自动按自定义查询收集适用的清洗规则与字段约束校验。",
        "可选 expectations：timeRange（时间范围，可传 time 槽位对应范围）；parameters（SQL 使用运行期变量时按键名绑定值，值为标量或标量数组）。",
        "SQL 建议使用具体字面量；若使用运行期变量（如 ${start_time}），变量只能出现在值位并通过 expectations.parameters 绑定同名值，位于表名/列名/片段等位置或未绑定时可能返回 CLARIFY/UNVERIFIABLE。",
        "返回 verdict 与 issues（含 suggestion/patch）：PASS 或 PASS_WITH_WARNINGS 才可继续执行；REVISE/CLARIFY/UNVERIFIABLE 或受控错误表示不通过，先按 issues 与 suggestion/patch 修正 SQL 后重新调用 data_validate_sql（本轮表上下文快照仍有效）；若需更换资产/表语义规约/口径则回到第 1 步调整 keywords 重新检索（必要时用 data_get_table_context 补充表上下文），或请用户判断是否改口径；整个流程最多 3 轮；达到上限返回 E_REPAIR_LIMIT。命中 StorageBinding 时还会返回 storage_binding / storage_bindings（bindingId/source/physicalTable/physicalField/formula/evidenceRefs）。",
      ].join("\n"),
      parameters: objSchema(
        {
          sql: str,
          expectations: {
            type: "object",
            description: "可选：期望口径（timeRange 时间范围；parameters 运行期变量绑定值）",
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
              parameters: {
                type: "object",
                description: "可选：SQL 运行期变量绑定值，键为变量名（如 start_time），值为标量或标量数组",
                additionalProperties: true,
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
            "E_RESOLVE_REQUIRED: 当前轮尚未调用 data_resolve_metrics 获取表语义规约与发布版；请先执行第 1 步",
          )
        }
        const expectations = normalizeExpectations(args.expectations)
        const publishVersion = resolution.publishVersion
        const dialect = resolveValidateDialect(selection.engineType)
        const request: SqlValidateRequestVO = {
          publishVersion,
          sql,
          ...(dialect ? { dialect } : {}),
          context: buildAgentContext(exec.agent, selection.name),
          ...(expectations ? { expectations } : {}),
          options: { strict: true, returnPatches: true },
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
        const blocked = executionData.errorCode === "E_SQL_SEMSPEC_BLOCKED" || execution.code === 409
        if (blocked) {
          const issues = presentValidationIssues(executionData.issues)
          return {
            ok: false,
            data: {
              ok: false,
              stage: "execute",
              code: ErrCodes.E_SQL_SEMSPEC_BLOCKED,
              datasource: selection.name,
              engineType: selection.engineType,
              publishVersion: validation.publishVersion,
              issues,
              ...(executionData.executionId ? { executionId: executionData.executionId } : {}),
              message: execution.message ?? "执行被后端拒绝",
            },
            error: {
              code: ErrCodes.E_SQL_SEMSPEC_BLOCKED,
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
