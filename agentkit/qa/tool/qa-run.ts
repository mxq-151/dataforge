/**
 * S7 执行（qa-run）。
 *
 * 先按 query/targets 确认 permitted，再调 query/run（只读）。执行预算 1 次 + 重试 ≤1：
 * - 超时：时间窗减半后重试 1 次；
 * - 空结果：时间窗放宽一倍后诊断 1 次；
 * 仍失败/仍空则如实返回。敏感列被掩码时成功返回并声明；整列无权限时给原因，不绕过。
 *
 * 注：后端 N4 契约没有 params 字段，执行前按已校验参数安全内联（转义单引号）；
 * 参数化 SQL 仍完整落证据，答案展示同样内联。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { queryTargets, runQuery, type QueryResultVO } from "../../shared/lib/ontology"
import { QA_ERROR, VERSION_EXPIRED_MESSAGE, isVersionGone } from "../lib/errors"
import { patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"
import { buildSql, inlineParams, shiftTimeRange } from "../lib/sql"
import type { QaQueryPlan } from "../lib/types"

const SENSITIVE_HINT = /(sensitive|敏感|mask|掩码|脱敏)/i

type RunFailure = { ok: false; code: string; message: string; retryable: boolean; timeout: boolean }

const def = tool({
  description:
    "S7 执行：先确认 query/targets 的 permitted，再调 query/run 只读执行。超时会自动把时间窗减半重试 1 次，空结果会放宽一倍诊断 1 次；"
    + "仍失败/仍空如实返回。敏感列由后端掩码（masked=true 并在答案声明），整列无权限返回 E_QA_SENSITIVE_COLUMN/E_QA_PERMISSION_DENIED，不绕过。"
    + "返回 queryId、columns、rows（样本）、rowCount、truncated、elapsedMs 与 warnings。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    sql: z.string().optional().describe("可选：覆盖 run 中已生成的 SQL（仍需先过 qa-validate）"),
    maxRows: z.number().int().min(1).max(1000).optional().describe("行数上限，默认取计划 limit（≤1000）"),
    timeoutMs: z.number().int().min(1000).max(30000).optional().describe("执行超时，默认 30000ms"),
    autoRetry: z.boolean().optional().describe("超时/空结果是否自动重试 1 次，默认 true"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)

      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-run")
      if (!cost.ok) {
        return toolFail(QA_ERROR.BUDGET_EXCEEDED, "本次问数的工具调用预算已用尽，请汇总已完成结论或拆解问题。", {
          exceeded: cost.exceeded,
        })
      }

      const plan = state.plan
      const sqlState = state.sql
      const sqlText = args.sql ?? sqlState?.sql
      if (!plan || !sqlText) {
        return toolFail(QA_ERROR.INVALID_REQUEST, "缺少可执行计划或 SQL：请先完成 qa-plan → qa-sql → qa-validate。", {
          expected: ["runId"],
        })
      }
      const dialect = sqlState?.dialect ?? plan.dialect ?? "mysql"
      const maxRows = Math.min(1000, Math.max(1, args.maxRows ?? plan.limit))
      const timeoutMs = args.timeoutMs ?? 30_000
      const autoRetry = args.autoRetry !== false

      // 权限：只查计划实际触达的表。
      const targetsResult = await queryTargets({ publishVersion: state.publishVersion })
      if (targetsResult.status !== "ok") {
        if (isVersionGone(targetsResult.code)) return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
        return toolFail(QA_ERROR.UPSTREAM, `读取 query/targets 失败：${targetsResult.message}`, {
          retryable: targetsResult.retryable,
        })
      }
      const tableMap = new Map<string, { permitted: boolean; denyReason?: string | null; sensitivityLevel?: string | null }>()
      for (const target of targetsResult.data.targets ?? []) {
        for (const table of target.tables ?? []) {
          tableMap.set(table.physicalId.trim().toLowerCase(), {
            permitted: table.permitted === true,
            denyReason: table.denyReason ?? null,
            sensitivityLevel: table.sensitivityLevel ?? null,
          })
        }
      }
      const touchedTables = [...new Set([plan.factTable, ...plan.joins.map((join) => join.toTable)])]
      for (const table of touchedTables) {
        const entry = tableMap.get(table.trim().toLowerCase())
        if (entry && !entry.permitted) {
          const reason = `${entry.denyReason ?? ""} ${entry.sensitivityLevel ?? ""}`.trim()
          const code = SENSITIVE_HINT.test(reason) ? QA_ERROR.SENSITIVE_COLUMN : QA_ERROR.PERMISSION_DENIED
          return toolFail(code, `无权查询 ${table}${reason ? `：${reason}` : "（表级权限或敏感级限制）"}，已拒绝执行，不绕过权限。`, {
            table,
            denyReason: entry.denyReason ?? null,
            sensitivityLevel: entry.sensitivityLevel ?? null,
          })
        }
        if (!entry) {
          return toolFail(QA_ERROR.PERMISSION_DENIED, `${table} 不在当前用户可查询目标中，已拒绝执行。`, { table })
        }
      }

      const warnings: string[] = []
      let executions = 0
      let retried = false
      let retriedPlan: QaQueryPlan | null = null
      let retriedSql: { sql: string; params: Array<string | number | boolean> } | null = null

      const attempt = async (
        text: string,
        params: Array<string | number | boolean>,
      ): Promise<{ ok: true; data: QueryResultVO } | RunFailure> => {
        const spend = spendRunBudget(root, args.runId, { executions: 1 }, `execute:${executions + 1}`)
        if (!spend.ok) {
          return {
            ok: false,
            code: QA_ERROR.BUDGET_EXCEEDED,
            message: "SQL 执行预算已用尽（1 次执行 + 1 次重试），不再重试。",
            retryable: false,
            timeout: false,
          }
        }
        executions += 1
        const queryId = `${args.runId}-q${executions}`
        const result = await runQuery({
          publishVersion: state.publishVersion,
          datasourceId: plan.datasourceId,
          sql: inlineParams(text, params),
          maxRows,
          timeoutMs,
          queryId,
        })
        if (result.status === "ok") return { ok: true, data: result.data }
        if (isVersionGone(result.code)) {
          return { ok: false, code: QA_ERROR.VERSION_EXPIRED, message: VERSION_EXPIRED_MESSAGE, retryable: false, timeout: false }
        }
        const message = result.message ?? ""
        const timeout = result.code === "E_QUERY_TIMEOUT" || /timeout|超时/i.test(message)
        if (result.code === "E_QUERY_PERMISSION_DENIED") {
          const code = SENSITIVE_HINT.test(message) ? QA_ERROR.SENSITIVE_COLUMN : QA_ERROR.PERMISSION_DENIED
          return { ok: false, code, message, retryable: false, timeout: false }
        }
        if (result.code === "E_QUERY_DATASOURCE_NOT_FOUND" || result.code === "E_QUERY_DATASOURCE_UNAVAILABLE") {
          return { ok: false, code: QA_ERROR.UPSTREAM, message, retryable: true, timeout: false }
        }
        return {
          ok: false,
          code: timeout ? QA_ERROR.TIMEOUT : QA_ERROR.UPSTREAM,
          message,
          retryable: result.retryable,
          timeout,
        }
      }

      let first = await attempt(sqlText, sqlState?.params ?? [])
      if (!first.ok && first.code === QA_ERROR.VERSION_EXPIRED) {
        return toolFail(QA_ERROR.VERSION_EXPIRED, first.message)
      }
      if (!first.ok && first.timeout && autoRetry && executions < 2) {
        const shrunk = shiftTimeRange(plan, "halve")
        const built = shrunk ? buildSql(shrunk, dialect) : null
        if (built?.ok) {
          warnings.push("首次执行超时，已把时间窗减半后重试 1 次。")
          retried = true
          retriedPlan = shrunk
          retriedSql = { sql: built.sql, params: built.params }
          first = await attempt(built.sql, built.params)
        }
      }
      if (!first.ok) {
        return toolFail(first.code, first.message, { retryable: first.retryable, executions, retried })
      }

      // 空结果：放宽时间窗诊断 1 次（不改变指标口径）。
      if (first.data.rowCount === 0 && autoRetry && executions < 2 && plan.timeRange) {
        const widened = shiftTimeRange(plan, "double")
        const built = widened ? buildSql(widened, dialect) : null
        if (built?.ok) {
          warnings.push("首次查询结果为空，已放宽时间窗诊断 1 次。")
          const second = await attempt(built.sql, built.params)
          retried = true
          if (second.ok) {
            first = second
            retriedPlan = widened
            retriedSql = { sql: built.sql, params: built.params }
          } else {
            warnings.push(`诊断重跑失败：${second.message}`)
          }
        }
      }

      const data = first.data
      if (data.rowCount === 0) warnings.push("E_QA_EMPTY_RESULT：查询结果为空，已尝试放宽时间窗；请检查分区/时间范围。")
      const masked = (data.columns ?? []).filter((column) => column.masked).map((column) => column.name)
      if (masked.length > 0) warnings.push(`敏感列已由后端掩码：${masked.join("、")}（答案需声明）。`)
      warnings.push(...(data.warnings ?? []))

      const sampleRows = (data.rows ?? []).slice(0, Math.min(maxRows, 50))
      const evidenceRows = (data.rows ?? []).slice(0, Math.min(maxRows, 200))
      const finalPlan = retriedPlan ?? plan
      const finalSql = retriedSql ?? { sql: sqlText, params: sqlState?.params ?? [] }
      const queryId = data.queryId

      patchRun(root, args.runId, (current) => ({
        ...current,
        stage: "S7",
        plan: finalPlan,
        sql: retriedSql
          ? { sql: retriedSql.sql, params: retriedSql.params, dialect, plan: finalPlan }
          : current.sql,
        queryId,
        counters: { ...current.counters, execute: executions },
        result: {
          queryId,
          datasourceId: data.datasourceId,
          columns: data.columns,
          rows: evidenceRows,
          rowCount: data.rowCount,
          truncated: data.truncated,
          elapsedMs: data.elapsedMs,
          executedAt: data.executedAt,
          warnings,
          retried,
        },
      }))

      let evidencePath: string | null = null
      try {
        evidencePath = recordEvidence(
          root,
          args.runId,
          "result-sample.json",
          {
            at: new Date().toISOString(),
            queryId,
            publishVersion: state.publishVersion,
            datasourceId: data.datasourceId,
            sql: finalSql.sql,
            params: finalSql.params,
            columns: data.columns,
            rowCount: data.rowCount,
            truncated: data.truncated,
            elapsedMs: data.elapsedMs,
            executedAt: data.executedAt ?? null,
            warnings,
            rows: evidenceRows,
          },
          "qa-run",
        )
      } catch (error) {
        warnings.push(`结果证据落盘失败：${error instanceof Error ? error.message : String(error)}`)
      }

      return toolOk(
        {
          runId: args.runId,
          queryId,
          columns: data.columns,
          rows: sampleRows,
          rowCount: data.rowCount,
          truncated: data.truncated,
          elapsedMs: data.elapsedMs,
          datasourceId: data.datasourceId,
          publishVersion: state.publishVersion,
          executions,
          retried,
          warnings,
          evidencePath,
          next: "qa-answer（结果校验 + 六段答案 + 证据回显）",
          note: data.truncated ? "结果达到行数上限，答案「数据范围」段必须标注截断。" : undefined,
        },
        { maxBytes: 64 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-run", def)
