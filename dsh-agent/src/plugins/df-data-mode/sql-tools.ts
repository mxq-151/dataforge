/**
 * 问数流程第 4 步（data_run_sql：校验门禁 + 执行）：
 * 调用 POST /semspec/sql/validate 做校验门禁，verdict 为 PASS / PASS_WITH_WARNINGS 才执行；
 * 未通过时返回 verdict / issues（含 suggestion/patch），不执行 SQL。
 *
 * 工作流约束：
 * - 必须先通过第 1 步 data_resolve_metrics 取得本轮 top_tables / top_table_artifact（必要时用 data_get_table_context
 *   按需补充表上下文）与发布版；
 * - 校验请求只提交 publishVersion、sql、dialect（来自会话数据源 engineType）、context、可选 expectations 与 options；
 *   指标/清洗规则/业务过程由服务端按 SQL 表达式自动推断与收集，不再传 metricAssetIds/cleaningAssetIds/processAssetId/targets；
 * - expectations.timeRange 传时间范围；expectations.parameters 传 SQL 运行期变量绑定值（键为变量名，值为标量或标量数组）；
 * - 校验通过后若返回 optimizedSql 且与提交校验的 SQL 不同：强制按优化后的 SQL 执行，返回 executedSql / optimizedSql /
 *   sqlOptimized，并要求后续（回答 SQL 段、再次执行）一律使用优化后的 SQL；
 * - 校验未通过时按 issues 与 suggestion/patch 修正 SQL 后重新调用 data_run_sql（门禁自动重校验，保留本轮表上下文快照）；
 *   若需更换资产/口径/表语义规约，回到第 1 步调整 keywords 重新检索后再重新生成 SQL；整个流程最多 3 轮；
 * - 返回体同时带 validationParams（提交的校验参数）与 validation（校验结果），供模型与界面展示。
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
import { asRecord, jsonLength, renderJson, SUMMARY_BUDGETS, type RenderPart } from "./summary"
import {
  advanceRoundAfterValidationFailure,
  MAX_WORKFLOW_ROUNDS,
  rememberExecutedQuery,
  rememberExecutionResult,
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
  const optimizedSql = optionalString(response.optimizedSql)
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
    ...(optimizedSql ? { optimizedSql } : {}),
    issues,
  }
}

function validationParamsOf(input: {
  publishVersion: number
  dialect?: string
  expectations?: SqlValidateRequestVO["expectations"]
}): Record<string, unknown> {
  return {
    publishVersion: input.publishVersion,
    ...(input.dialect ? { dialect: input.dialect } : {}),
    expectations: input.expectations ?? {},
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
      nextAction: `已完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验门禁，必须停止自动重试，把 issues、候选与口径歧义交还用户确认后再试。`,
    },
    error: {
      code: ErrCodes.E_REPAIR_LIMIT,
      message: `问数流程已用完 ${MAX_WORKFLOW_ROUNDS} 轮，请停止自动重试并交还用户确认`,
    },
  }
}

/**
 * 不可修复校验问题识别：发布版规则/元数据不一致（如规则要求过滤目标表不存在的裸列）
 * 或引用字段清单外字段，无法通过继续改写 SQL 解决；命中时不计入修复轮次，直接交还/换路。
 */
function unrepairableIssueReason(response?: SqlValidateResponseVO): string | undefined {
  const issues = response?.issues
  if (!Array.isArray(issues)) return undefined
  for (const raw of issues) {
    const issue = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
    const code = typeof issue.code === "string" ? issue.code : ""
    if (code === "SQL_UNKNOWN_OBJECT") {
      return "SQL 引用了表上下文中不存在的字段"
    }
    if (code === "CL_FILTER_MISSING") {
      const expected = issue.expected && typeof issue.expected === "object"
        ? issue.expected as Record<string, unknown>
        : undefined
      const field = typeof expected?.field === "string" ? expected.field.trim() : ""
      if (field && !field.includes(":") && !field.includes("/")) {
        return `清洗规则要求过滤未解析到发布版字段的列 ${field}`
      }
    }
  }
  return undefined
}

function failedValidationPayload(input: {
  errorCode?: string
  message?: string
  details?: unknown
  response?: SqlValidateResponseVO
  validationParams: Record<string, unknown>
  submittedSql: string
  round: number
  exhausted: boolean
  nextRound: number
  repairBlockedReason?: string
}): {
  ok: false
  data: Record<string, unknown>
  error: { code: string; message: string }
} {
  const { response, round, exhausted, nextRound, validationParams, submittedSql, repairBlockedReason } = input
  const repairBlocked = Boolean(repairBlockedReason)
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
      sql: submittedSql,
      validationParams,
      ...(response ? { validation: validationPayload(response) } : {}),
      ...(input.errorCode ? { backendCode: input.errorCode } : {}),
      ...(input.message ? { message: input.message } : {}),
      ...(input.details !== undefined ? { details: input.details } : {}),
      round,
      nextRound,
      maxRounds: MAX_WORKFLOW_ROUNDS,
      repair: { attempts: round, limit: MAX_WORKFLOW_ROUNDS },
      ...(repairBlocked ? { repairBlocked: true, repairBlockedReason } : {}),
      ...(exhausted
        ? {
            repairExhausted: true,
            nextAction: `已连续完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验门禁，必须停止自动重试，把 issues 与候选口径交还用户确认。`,
          }
        : repairBlocked
          ? {
              nextAction: `存在无法通过修正 SQL 解决的校验问题（${repairBlockedReason}）：禁止重复提交同一 SQL，本轮不计入修复轮次；请更换表/口径重新调用 data_resolve_metrics 生成 SQL，或停止自动重试并用业务语言向用户说明阻塞原因。`,
            }
          : {
              nextAction:
                "校验门禁未通过：先按 issues 与 suggestion/patch 修正 SQL 后重新调用 data_run_sql（门禁会自动重新校验；本轮表上下文快照仍有效）；若需更换资产、表语义规约或口径，请从第 1 步重新调用 data_resolve_metrics 并读取表上下文（必要时用 data_get_table_context 补充）后重新生成 SQL；属于必须由用户判断是否改口径的歧义，请展示选项并请用户决定。整个流程最多 3 轮。",
            }),
    },
    error: {
      code,
      message: repairBlocked
        ? `SQL 校验门禁未通过且存在不可修复问题：${repairBlockedReason}`
        : exhausted
          ? `已用完 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验门禁，请停止自动重试并交还用户`
          : `SQL 校验门禁未通过（第 ${round}/${MAX_WORKFLOW_ROUNDS} 轮）：${reasonText}`,
    },
  }
}

const EXPECTATIONS_SCHEMA = {
  type: "object",
  description: "可选：期望口径（timeRange 时间范围；parameters 运行期变量绑定值），会作为校验参数一并展示",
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
}

// ── 模型可见摘要（P1）：执行结果仅保留前 20 行 preview，完整 rows 旁路缓存供 data_get_detail 读取 ──

const EXECUTION_PREVIEW_ROWS = 20

function summarizeExecutionForModel(
  executionRaw: unknown,
  previewRows: number,
): { summary: Record<string, unknown> | null; rowsTruncated: boolean } {
  const execution = asRecord(executionRaw)
  if (!execution) return { summary: null, rowsTruncated: false }
  const rows = Array.isArray(execution.rows) ? execution.rows : undefined
  const columns = Array.isArray(execution.columns) ? execution.columns.map(column => String(column)) : undefined
  const shownRows = Math.max(0, previewRows)
  const summary: Record<string, unknown> = {}
  if (execution.executionId !== undefined) summary.executionId = execution.executionId
  if (execution.success !== undefined) summary.success = execution.success
  if (execution.status !== undefined) summary.status = execution.status
  if (columns !== undefined) summary.columns = columns
  if (rows !== undefined) {
    summary.rows = rows.slice(0, shownRows)
    summary.rowCount = rows.length
  }
  if (execution.affectedRows !== undefined) summary.affectedRows = execution.affectedRows
  if (execution.errorMessage !== undefined) summary.errorMessage = execution.errorMessage
  const rowsTruncated = Boolean(rows && rows.length > shownRows)
  if (rowsTruncated) summary.truncated = { rows: true, previewRows: shownRows }
  return { summary, rowsTruncated }
}

function compactValidationForSummary(value: unknown, trimAuxiliary: boolean): unknown {
  const record = asRecord(value)
  if (!record) return value
  const out: Record<string, unknown> = {}
  if (!trimAuxiliary) {
    for (const [key, item] of Object.entries(record)) out[key] = item
  } else {
    const keepKeys = [
      "verdict",
      "publishVersion",
      "analysisId",
      "sqlHash",
      "validationMode",
      "metricCompliant",
      "summary",
      "issues",
      "optimizedSql",
      "storage_binding",
      "storage_bindings",
    ]
    for (const key of keepKeys) {
      if (record[key] !== undefined) out[key] = record[key]
    }
  }
  if (out.passed === undefined) out.passed = true
  return out
}

function buildRunSqlSummary(data: Record<string, unknown>, previewRows: number, trimValidation: boolean): Record<string, unknown> {
  const executedSql = typeof data.executedSql === "string" ? data.executedSql : ""
  const submittedSql = typeof data.submittedSql === "string" ? data.submittedSql : undefined
  const optimizedSql = typeof data.optimizedSql === "string" && data.optimizedSql ? data.optimizedSql : undefined
  const execution = summarizeExecutionForModel(data.execution, previewRows)
  const dataOut: Record<string, unknown> = {
    ok: true,
    stage: typeof data.stage === "string" ? data.stage : "execute",
    passed: true,
    ...(data.datasource !== undefined ? { datasource: data.datasource } : {}),
    ...(data.engineType !== undefined ? { engineType: data.engineType } : {}),
    ...(data.publishVersion !== undefined ? { publishVersion: data.publishVersion } : {}),
    ...(submittedSql !== undefined && submittedSql !== executedSql ? { submittedSql } : {}),
    ...(executedSql ? { executedSql } : {}),
    ...(data.sqlOptimized !== undefined ? { sqlOptimized: data.sqlOptimized } : {}),
    ...(optimizedSql ? { optimizedSql } : {}),
    ...(data.validationParams !== undefined ? { validationParams: data.validationParams } : {}),
    ...(data.validation !== undefined ? { validation: compactValidationForSummary(data.validation, trimValidation) } : {}),
    ...(execution.summary ? { execution: execution.summary } : {}),
    ...(data.errorMessage !== undefined ? { errorMessage: data.errorMessage } : {}),
    ...(data.nextAction !== undefined ? { nextAction: data.nextAction } : {}),
  }
  return { ok: true, data: dataOut }
}

function renderRunSqlSummary(_args: unknown, value: unknown): RenderPart[] {
  const envelope = asRecord(value)
  if (!envelope || envelope.ok !== true) return renderJson(value)
  const data = asRecord(envelope.data)
  if (!data) return renderJson(value)
  const budget = SUMMARY_BUDGETS.runSql
  let summary = buildRunSqlSummary(data, EXECUTION_PREVIEW_ROWS, false)
  if (jsonLength(summary) <= budget) return renderJson(summary)
  for (const preview of [10, 5, 2, 0]) {
    summary = buildRunSqlSummary(data, preview, false)
    if (jsonLength(summary) <= budget) return renderJson(summary)
  }
  summary = buildRunSqlSummary(data, 0, true)
  return renderJson(summary)
}

export function createSqlTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_run_sql",
      description: [
        "第 4 步（执行 SQL，内置校验门禁）：调用 /semspec/sql/validate 做校验门禁，verdict 为 PASS 或 PASS_WITH_WARNINGS 才执行；未通过时不执行并返回 verdict 与 issues（含 suggestion/patch）。",
        "必须先调用 data_resolve_metrics（第 1 步）获取本轮 top_tables / top_table_artifact（必要时用 data_get_table_context 按需补充表上下文）与 publishVersion；SQL 只能使用已返回的表上下文（TableArtifact：fields / constraints / metrics / etl_sql / quality_sql）与 candidate_resources 返回过的表、字段、指标、清洗规则与约束。写 SQL 前先阅读表上下文的 constraints.query_requirements / data_profile（分区过滤模板、时间覆盖范围等），优先落实其中的分区过滤模板，不要另写探查 SQL。",
        "查询 SQL 优化要求：必须带分区字段过滤（constraints.partition_field）；只查必要列、禁止 SELECT *；过滤条件尽早下推（先过滤后聚合/关联）；避免重复扫描同一大表与无关联条件的笛卡尔积；能用 metrics[].preferred_plan / metrics[].materialized_tables 的高层物化表时优先使用；CTE 尽量扁平，尽量不要多层嵌套 CTE，CTE 输出列必须显式别名。",
        "校验不再手动指定指标/清洗规则/业务过程等资产 ID：服务端按 SQL 表达式自动推断命中的标准指标（命中时自动关联该指标契约的清洗规则与业务过程校验）；未命中标准指标时自动按自定义查询收集适用的清洗规则与字段约束校验。",
        "可选 expectations：timeRange（时间范围，可传 time 槽位对应范围）；parameters（SQL 使用运行期变量时按键名绑定值，值为标量或标量数组）。工具会把实际提交的校验参数（validationParams）与校验结果（validation）一并返回并展示。",
        "SQL 建议使用具体字面量；若使用运行期变量（如 ${start_time}），变量只能出现在值位并通过 expectations.parameters 绑定同名值，位于表名/列名/片段等位置或未绑定时可能返回 CLARIFY/UNVERIFIABLE。",
        "优化后 SQL 强制使用：校验通过且返回 optimizedSql 并与提交的 SQL 不同时，工具按优化后的 SQL 执行，返回 executedSql / optimizedSql / sqlOptimized=true；后续必须强制使用优化后的 SQL（回答的 SQL 段、再次执行均以优化后的 SQL 为准），不得再使用提交校验的原始 SQL。",
        "校验未通过（REVISE/CLARIFY/UNVERIFIABLE 或受控错误）：按 issues 与 suggestion/patch 修正 SQL 后重新调用 data_run_sql（门禁自动重校验）；CL_FILTER_MISSING 的 expected.field 若已是目标表列名（规则源列名经血缘映射）直接对该列补谓词，不要用别名伪装；若问题带指标契约外的行级过滤（非可下钻维度）且校验报字段不在白名单/归因歧义，改用自定义条件聚合（如 COUNT(CASE WHEN ... THEN 1 END)）按 adhoc 口径校验，不要反复提交同一指标表达式；若需更换资产/表语义规约/口径则回到第 1 步调整 keywords 重新检索，或请用户判断是否改口径；整个流程最多 3 轮；达到上限返回 E_REPAIR_LIMIT。命中 StorageBinding 时 validation 中会返回 storage_binding / storage_bindings（bindingId/source/physicalTable/physicalField/formula/evidenceRefs）。",
      ].join("\n"),
      parameters: objSchema(
        {
          sql: str,
          expectations: EXPECTATIONS_SCHEMA,
        },
        ["sql"],
      ),
      render: renderRunSqlSummary,
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const sql = typeof args.sql === "string" ? args.sql.trim() : ""
        if (!sql) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: sql 不能为空")
        }
        const expectations = normalizeExpectations(args.expectations)
        if (state.exhausted) {
          return validationLimitPayload(state, "execute")
        }
        const resolution = state.resolution
        if (!resolution) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_RESOLVE_REQUIRED: 当前轮尚未调用 data_resolve_metrics 获取表语义规约与发布版；请先执行第 1 步",
          )
        }
        const publishVersion = resolution.publishVersion
        const dialect = resolveValidateDialect(selection.engineType)
        const validationParams = validationParamsOf({ publishVersion, dialect, expectations })
        const request: SqlValidateRequestVO = {
          publishVersion,
          sql,
          ...(dialect ? { dialect } : {}),
          context: buildAgentContext(exec.agent, selection.name),
          ...(expectations ? { expectations } : {}),
          options: { strict: true, returnPatches: true, askData: true },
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
              validationParams,
              submittedSql: sql,
              round: currentRound,
              exhausted: advanced.exhausted,
              nextRound: advanced.nextRound,
            })
          }
          throw error
        }
        if (!response || typeof response.verdict !== "string") {
          throw new ToolFailure(ErrCodes.E_SQL_GUARD_UNAVAILABLE, "E_SQL_GUARD_UNAVAILABLE: /sql/validate 未返回有效 verdict，拒绝执行")
        }
        const passed = response.verdict === "PASS" || response.verdict === "PASS_WITH_WARNINGS"
        const responseVersion = typeof response.publishVersion === "number" ? response.publishVersion : publishVersion
        if (!passed) {
          const currentRound = state.round
          const blockedReason = unrepairableIssueReason(response)
          const advanced = blockedReason
            ? { exhausted: false, nextRound: state.round }
            : advanceRoundAfterValidationFailure(state)
          return failedValidationPayload({
            response,
            validationParams,
            submittedSql: sql,
            round: currentRound,
            exhausted: advanced.exhausted,
            nextRound: advanced.nextRound,
            ...(blockedReason ? { repairBlockedReason: blockedReason } : {}),
          })
        }

        // 优化后 SQL 强制使用：校验通过且后端返回 optimizedSql 并与提交 SQL 不同时，按优化后的 SQL 执行。
        const optimizedSqlRaw = optionalString(response.optimizedSql)
        const optimizedSql = optimizedSqlRaw && optimizedSqlRaw !== sql ? optimizedSqlRaw : undefined
        const executedSql = optimizedSql ?? sql
        state.validation = {
          sql: executedSql,
          submittedSql: sql,
          sqlHash: sha256(executedSql),
          publishVersion: responseVersion,
          passed: true,
          response,
        }
        const validation = validationPayload(response)

        const execution = await gateway.client.executeAgentSql({
          sql: executedSql,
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
              publishVersion: responseVersion,
              submittedSql: sql,
              executedSql,
              sqlOptimized: Boolean(optimizedSql),
              ...(optimizedSql ? { optimizedSql } : {}),
              validationParams,
              validation,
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
        const executionId = typeof executionData.executionId === "string" && executionData.executionId
          ? executionData.executionId
          : undefined
        if (success) {
          rememberExecutedQuery(exec.agent, {
            executedSql,
            submittedSql: sql,
            ...(executionId ? { executionId } : {}),
            ...(Array.isArray(executionData.columns)
              ? { columns: executionData.columns.map(column => String(column)) }
              : {}),
            datasource: selection.name,
          })
        }
        // 旁路缓存完整执行结果（模型摘要仅保留 preview；完整 rows 供 data_get_detail 按需分页读取）。
        if (executionId) {
          const columns = Array.isArray(executionData.columns)
            ? executionData.columns.map(column => String(column))
            : []
          const rows = Array.isArray(executionData.rows)
            ? executionData.rows.map(row => Array.isArray(row) ? [...row] : [row])
            : []
          if (Array.isArray(executionData.rows) || columns.length > 0) {
            rememberExecutionResult(state, {
              executionId,
              columns,
              rows,
              sql: executedSql,
              submittedSql: sql,
              datasource: selection.name,
              ...(typeof executionData.status === "string" ? { status: executionData.status } : {}),
              success,
              ...(executionData.errorMessage !== undefined ? { errorMessage: executionData.errorMessage } : {}),
            })
          }
        }
        return ok({
          ok: true,
          stage: "execute",
          datasource: selection.name,
          engineType: selection.engineType,
          publishVersion: responseVersion,
          submittedSql: sql,
          executedSql,
          sqlOptimized: Boolean(optimizedSql),
          ...(optimizedSql ? { optimizedSql } : {}),
          validationParams,
          validation,
          execution: executionData,
          ...(success
            ? {}
            : {
                errorMessage: executionData.errorMessage ?? execution.message ?? "执行失败",
              }),
          nextAction: optimizedSql
            ? "校验门禁通过且返回了优化后的 SQL（与提交的 SQL 不同）：本次已按优化后的 SQL 执行；后续必须强制使用优化后的 SQL（回答的 SQL 段、再次执行或继续修改都以 executedSql / optimizedSql 为准），不得再使用提交校验的原始 SQL。"
            : response.verdict === "PASS_WITH_WARNINGS"
              ? "校验门禁通过（含非阻断 warning）并已执行；回答中需说明 warning。"
              : "校验门禁通过并已执行。",
        })
      },
    }),
  ]
}
