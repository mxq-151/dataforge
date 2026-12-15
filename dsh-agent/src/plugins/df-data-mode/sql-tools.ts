import type { OntologyMetaVO, SqlOntologyIssueVO, SqlOntologyValidateVO } from "../../core/gateway/client"
import { defineTool, num, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok, staleNotice, summarizeIssues, withMeta } from "./presenters"
import { observeUserMessages, rememberDiscoveredVersion, requestedVersion, REPAIR_LIMIT } from "./state"
import { evaluateUnsupportedGate, semanticIntent, skippedWrite, unsupportedGateFailure, writeGuard } from "./sql-guard"
import { executionBindingFields, registerProbeForExecution, type ClosedLoopBinding } from "./closure"
import { dataToolContext } from "./tool-deps"

export function createSqlTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_validate_sql",
      description: "只校验不执行（问数必做，执行前不可跳过）：只读 SQL 返回全量 issues（规则码/级别/片段/建议/影响）与 publishVersion/stale；写语句不做本体校验（Ranger 鉴权），返回 guard.status=skipped。数据源取当前会话上下文，无需传 datasource。",
      parameters: objSchema(
        {
          sql: str,
          publishVersion: num,
          scene: { type: "string", enum: ["explore", "batch"] },
          purpose: { type: "string", enum: ["source-coverage-probe"], description: "仅在 UNSUPPORTED_METRIC 后核查数据覆盖时显式传入；不得用于目标指标计算或代理排名" },
        },
        ["sql"],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        observeUserMessages(exec.agent, state)
        const selection = requireSessionDatasource(exec.agent)
        const sql = String(args.sql ?? "")
        const pinned = requestedVersion(exec.agent, state, runtime)
        if (typeof pinned !== "number") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_SQL_INTENT_VERSION_REQUIRED: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版，不能跳过 analyze-intent")
        }

        const gate = await evaluateUnsupportedGate(
          gateway, state, sql, selection.name, pinned,
          typeof args.purpose === "string" ? args.purpose : undefined,
          exec.agent,
        )
        if (gate.action === "block" || gate.action === "review" || gate.action === "unavailable") {
          return unsupportedGateFailure(gate, pinned)
        }

        // 不再由本地关键字决定是否调用 validate；写场景也由后端返回 skippedWrite。
        const envelope = await gateway.client.validateSql({
          sql,
          datasource: selection.name,
          ...(typeof selection.id === "number" ? { datasourceId: selection.id } : {}),
          ...(pinned !== undefined ? { publishVersion: pinned } : {}),
          ...(args.scene === "explore" || args.scene === "batch" ? { scene: args.scene } : {}),
        })
        const meta = envelope.meta
        const data = envelope.data
        const version = rememberDiscoveredVersion(exec.agent, state, runtime, meta?.publishVersion ?? data?.publishVersion, pinned)
        const notice = staleNotice(meta, version)
        const write = skippedWrite(data) || gate.action === "write"
        if (gate.action === "write" && !skippedWrite(data)) {
          throw new ToolFailure(
            ErrCodes.E_SQL_GUARD_UNAVAILABLE,
            "E_SQL_GUARD_INCOMPLETE: 意图分析判定为写场景，但通用校验未返回 skippedWrite；不能把该结果当作已校验或已放行",
          )
        }
        return ok(
          withMeta(
            {
              ...(data ?? { ok: false, parseable: false, issues: [] }),
              datasource: selection.name,
              issues: summarizeIssues(data?.issues),
              ...(write
                ? {
                    guard: writeGuard(data),
                    notice: "写语句不做 SQL 本体校验（由 Ranger 在引擎侧鉴权），无需修复规则问题",
                  }
                : {}),
              semanticIntent: semanticIntent(gate.intent),
              ...(notice ? { versionNotice: notice, stale: true } : {}),
            },
            meta,
            version,
          ),
        )
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "data_run_sql",
      description: "执行 SQL：只读语句内置强制本体校验（先校验后执行，error 级 issue 不执行并回灌，连续 3 次被拒返回 E_REPAIR_LIMIT），结果里的 validation 字段记录本次校验；写语句不做本体校验，权限交由 Ranger。数据源与 engineType 取当前会话上下文。",
      parameters: objSchema(
        {
          sql: str,
          scene: { type: "string", enum: ["explore", "batch"] },
          publishVersion: num,
          purpose: { type: "string", enum: ["source-coverage-probe"], description: "仅用于无来源指标的数据覆盖核查；不能用于目标指标或代理排名" },
        },
        ["sql"],
      ),
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const sql = String(args.sql ?? "")
        if (!sql.trim()) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: sql 不能为空")
        }
        const selection = requireSessionDatasource(exec.agent)
        const pinned = requestedVersion(exec.agent, state, runtime)
        if (typeof pinned !== "number") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_SQL_INTENT_VERSION_REQUIRED: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版，不能跳过 analyze-intent")
        }
        const gate = await evaluateUnsupportedGate(
          gateway, state, sql, selection.name, pinned,
          typeof args.purpose === "string" ? args.purpose : undefined,
          exec.agent,
        )
        if (gate.action === "block" || gate.action === "review" || gate.action === "unavailable") {
          return unsupportedGateFailure(gate, pinned)
        }
        let version: number | null | undefined = pinned
        let issues: SqlOntologyIssueVO[] = []
        let notice: string | null = null
        let meta: OntologyMetaVO | undefined
        let write = false

        {
          const validation = await gateway.client.validateSql({
            sql,
            datasource: selection.name,
            ...(typeof selection.id === "number" ? { datasourceId: selection.id } : {}),
            ...(pinned !== undefined ? { publishVersion: pinned } : {}),
            ...(args.scene === "explore" || args.scene === "batch" ? { scene: args.scene } : {}),
          })
          meta = validation.meta
          const data = validation.data as SqlOntologyValidateVO | undefined
          if (!data) {
            throw new ToolFailure(ErrCodes.E_SQL_GUARD_UNAVAILABLE, "E_SQL_GUARD_UNAVAILABLE: 校验服务未返回结果，按未校验处理，拒绝自动执行")
          }
          version = rememberDiscoveredVersion(exec.agent, state, runtime, meta?.publishVersion ?? data.publishVersion, pinned)
          issues = summarizeIssues(data.issues)
          notice = staleNotice(meta, version)
          write = skippedWrite(data)
          if (gate.action === "write" && !write) {
            throw new ToolFailure(
              ErrCodes.E_SQL_GUARD_UNAVAILABLE,
              "E_SQL_GUARD_INCOMPLETE: 意图分析判定为写场景，但通用校验未返回 skippedWrite；拒绝自动执行",
            )
          }

          // 修复上限只针对已确认的只读校验失败；必须先取得后端 skippedWrite，
          // 不能在 validate 前用本地状态把写 SQL 一并拦住。
          if (!write && !data.ok && state.consecutiveRejections >= REPAIR_LIMIT) {
            return {
              ok: false,
              data: withMeta({
                issues: summarizeIssues(data.issues),
                repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
                semanticIntent: semanticIntent(gate.intent),
              }, meta, version),
              error: {
                code: ErrCodes.E_REPAIR_LIMIT,
                message: `已自动修复 ${REPAIR_LIMIT} 次仍未通过，请与用户确认口径/关系后再试`,
              },
            }
          }

          if (!write && !data.ok) {
            state.consecutiveRejections += 1
            const reachedLimit = state.consecutiveRejections >= REPAIR_LIMIT
            return {
              ok: false,
              data: withMeta(
                {
                  ok: false,
                  parseable: data.parseable,
                  datasource: selection.name,
                  issues,
                  publishVersion: version ?? null,
                  validation: { performed: true, ok: false, source: "data_run_sql", issueCount: issues.length },
                  statementCount: data.statements?.length ?? 0,
                  repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
                  semanticIntent: semanticIntent(gate.intent),
                  ...(reachedLimit
                    ? { repairExhausted: true, nextAction: "停止自动重试，把 issues 交还用户确认口径/关系" }
                    : { nextAction: "按 issues 修复后再次调用 data_run_sql" }),
                  ...(notice ? { versionNotice: notice, stale: true } : {}),
                },
                meta,
                version,
              ),
              error: {
                code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
                message: `SQL 未通过本体校验（第 ${state.consecutiveRejections}/${REPAIR_LIMIT} 次）：${issues[0]?.message ?? "存在 error 级规则问题"}`,
              },
            }
          }
        }

        let closedLoop: ClosedLoopBinding | undefined = gate.binding
        let probeId: string | undefined
        const probePurpose = typeof args.purpose === "string" && args.purpose === "source-coverage-probe"
          ? args.purpose : undefined
        if (probePurpose && !write) {
          const probe = await registerProbeForExecution({
            client: gateway.client,
            state,
            agent: exec.agent,
            datasource: selection.name,
            publishVersion: pinned,
            sql,
            purpose: probePurpose,
          })
          probeId = probe.probeId
          closedLoop = probe.binding
        }
        const execution = await gateway.client.executeSql({
          codeContent: sql,
          codeType: "sql",
          engineType: selection.engineType,
          datasources: [selection.name],
          remark: "data-agent",
          ...(closedLoop ? executionBindingFields(closedLoop, gate.intent) : {}),
          ...(probeId ? { probeId, ...(probePurpose ? { purpose: probePurpose } : {}) } : {}),
        })
        const executionData = execution.data ?? {}
        const blocked = executionData.errorCode === "E_SQL_ONTOLOGY_BLOCKED" || execution.code === 409
        if (blocked) {
          if (write) {
            // 写语句不应再由守卫拒绝；若后端仍返回 409，按执行失败交还用户，不计入修复次数。
            return {
              ok: false,
              data: withMeta(
                {
                  ok: false,
                  datasource: selection.name,
                  engineType: selection.engineType,
                  issues: summarizeIssues(executionData.issues),
                  guard: { status: "skipped", reason: "write" },
                  executionId: executionData.executionId,
                  statementCount: executionData.statementCount ?? 0,
                  semanticIntent: semanticIntent(gate.intent),
                  nextAction: "写语句由 Ranger 在引擎侧鉴权：请检查 Ranger 权限或数据源配置，不要通过修改 SQL 反复重试",
                },
                execution.meta ?? meta,
                version,
              ),
              error: {
                code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
                message: "写语句不再由 SQL 本体守卫拦截；本次执行被后端拒绝，请检查 Ranger 权限或联系管理员",
              },
            }
          }
          state.consecutiveRejections += 1
          return {
            ok: false,
            data: withMeta(
              {
                ok: false,
                datasource: selection.name,
                engineType: selection.engineType,
                issues: summarizeIssues(executionData.issues ?? issues),
                publishVersion: executionData.publishVersion ?? version ?? null,
                validation: { performed: true, ok: false, source: "data_run_sql", issueCount: summarizeIssues(executionData.issues ?? issues).length },
                executionId: executionData.executionId,
                statementCount: executionData.statementCount ?? 0,
                repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
                semanticIntent: semanticIntent(gate.intent),
              },
              execution.meta ?? meta,
              version,
            ),
            error: {
              code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
              message: execution.message ?? "执行被后端本体守卫拒绝（409 E_SQL_ONTOLOGY_BLOCKED）",
            },
          }
        }

        if (executionData.success === false || executionData.status === "FAILED") {
          // 规则已通过（或写场景未校验）、执行自身失败：不计入修复次数，交给模型按错误信息判断。
          return ok(
            withMeta(
              {
                ok: true,
                datasource: selection.name,
                engineType: selection.engineType,
                issues,
                ...(write
                  ? { guard: { status: "skipped", reason: "write" } }
                  : { validation: { performed: true, ok: true, source: "data_run_sql", issueCount: issues.length } }),
                execution: executionData,
                errorMessage: executionData.errorMessage ?? execution.message ?? "执行失败",
                semanticIntent: semanticIntent(gate.intent),
                ...(notice ? { versionNotice: notice, stale: true } : {}),
              },
              execution.meta ?? meta,
              version,
            ),
          )
        }

        state.consecutiveRejections = 0
        return ok(
          withMeta(
            {
              ok: true,
              datasource: selection.name,
              engineType: selection.engineType,
              issues,
              ...(write
                ? {
                    guard: { status: "skipped", reason: "write" },
                    guardNotice: "守卫未校验（写场景，交由 Ranger 鉴权）",
                  }
                : { validation: { performed: true, ok: true, source: "data_run_sql", issueCount: issues.length } }),
              publishVersion: version ?? null,
              execution: executionData,
              semanticIntent: semanticIntent(gate.intent),
              ...(notice ? { versionNotice: notice, stale: true } : {}),
            },
            execution.meta ?? meta,
            version,
          ),
        )
      },
    }),
  ]
}
