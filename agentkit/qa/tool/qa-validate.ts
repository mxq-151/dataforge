/**
 * S6 校验（qa-validate）。
 *
 * 调后端 query/validate 做静态校验（不执行），并追加口径断言：
 * 聚合列必须对应指标 computation；表达式除法必须有 nullHandling。
 * 失败按后端 errors 原样回传，修复 ≤2 轮；超限仍失败则只给口径与错误，不执行。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { validateQuery } from "../../shared/lib/ontology"
import { QA_ERROR, VERSION_EXPIRED_MESSAGE, isVersionGone } from "../lib/errors"
import { patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"

const MAX_REPAIRS = 2

const def = tool({
  description:
    "S6 SQL 校验：调用 query/validate 做只读静态校验（不执行、不建连接），并做口径断言（聚合列对应 computation、除法需 nullHandling）。"
    + "返回 valid/readOnly/normalizedSql/errors/warnings/referencedTables。失败会把后端 errors 原样回传；修复最多 2 轮，"
    + "非 SELECT 返回 E_QA_SQL_NOT_READONLY，仍失败则不执行、只给口径与原因。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    sql: z.string().optional().describe("可选：覆盖 run 中 qa-sql 生成的 SQL"),
    maxRows: z.number().int().min(1).max(1000).optional().describe("校验附带的行数上限，默认取计划 limit"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)

      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-validate")
      if (!cost.ok) {
        return toolFail(QA_ERROR.BUDGET_EXCEEDED, "本次问数的工具调用预算已用尽，请汇总已完成结论或拆解问题。", {
          exceeded: cost.exceeded,
        })
      }

      const sql = args.sql ?? state.sql?.sql
      const plan = state.plan
      if (!sql) {
        return toolFail(QA_ERROR.INVALID_REQUEST, "run 内还没有 SQL，请先调用 qa-sql。", { expected: ["runId"] })
      }
      if (!plan) {
        return toolFail(QA_ERROR.INVALID_REQUEST, "run 内还没有查询计划，请先调用 qa-plan。", { expected: ["runId"] })
      }

      const attempt = (state.counters.validate ?? 0) + 1
      patchRun(root, args.runId, (current) => ({
        ...current,
        stage: "S6",
        counters: { ...current.counters, validate: attempt },
      }))

      const result = await validateQuery({
        publishVersion: state.publishVersion,
        datasourceId: plan.datasourceId,
        sql,
        dialect: state.sql?.dialect ?? plan.dialect ?? null,
        maxRows: args.maxRows ?? plan.limit,
      })
      if (result.status !== "ok") {
        if (isVersionGone(result.code)) {
          return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
        }
        return toolFail(QA_ERROR.SQL_INVALID, `SQL 校验接口失败：${result.message}`, {
          retryable: result.retryable,
          attempts: attempt,
        })
      }

      const data = result.data
      const warnings = [...(data.warnings ?? [])]
      const contract = state.metricAssetId ? state.metricContracts[state.metricAssetId] : undefined
      if (contract) {
        const kind = String(contract.computation?.kind ?? "")
        const formula = contract.computation?.formula ?? ""
        if ((kind === "expr" || kind === "derived") && formula.includes("/") && !contract.computation.nullHandling) {
          warnings.push("指标公式包含除法但 payload 未登记 nullHandling（除零语义），答案需声明该限制。")
        }
        if (kind === "agg" && !/\b(sum|count|avg|min|max)\s*\(/i.test(data.normalizedSql ?? sql)) {
          warnings.push("SQL 未体现指标登记的聚合计算，请核对口径是否一致。")
        }
      }
      if (data.referencedColumns?.length === 0 && plan.joins.length === 0) {
        warnings.push("校验未识别到引用列，请确认 SQL 与指标口径一致。")
      }

      const notReadOnly = data.readOnly === false || (data.errors ?? []).some((item) => item.code === "E_QUERY_NOT_READONLY")
      const validation = { ...data, warnings, attempts: attempt }
      patchRun(root, args.runId, (current) => ({
        ...current,
        stage: "S6",
        validation,
        warnings: [...new Set([...current.warnings, ...warnings])],
      }))

      let evidencePath: string | null = null
      try {
        evidencePath = recordEvidence(
          root,
          args.runId,
          `validation-${attempt}.json`,
          { at: new Date().toISOString(), ...validation },
          "qa-validate",
        )
      } catch (error) {
        warnings.push(`校验证据落盘失败：${error instanceof Error ? error.message : String(error)}`)
      }

      if (!data.valid) {
        const code = notReadOnly ? QA_ERROR.SQL_NOT_READONLY : QA_ERROR.SQL_INVALID
        const message = notReadOnly
          ? "SQL 未通过只读校验（只允许单条 SELECT / WITH ... SELECT），已拒绝执行。"
          : `SQL 静态校验失败（第 ${attempt} 轮）：${(data.errors ?? []).map((item) => `${item.code} ${item.message}`).join("；") || "未知原因"}`
        return toolFail(code, message, {
          errors: data.errors,
          warnings,
          normalizedSql: data.normalizedSql ?? null,
          referencedTables: data.referencedTables,
          referencedColumns: data.referencedColumns,
          attempts: attempt,
          repairLimitReached: attempt >= MAX_REPAIRS,
          evidencePath,
        })
      }

      return toolOk(
        {
          runId: args.runId,
          valid: true,
          readOnly: data.readOnly,
          normalizedSql: data.normalizedSql ?? sql,
          errors: [],
          warnings,
          referencedTables: data.referencedTables,
          referencedColumns: data.referencedColumns,
          attempts: attempt,
          evidencePath,
          next: "qa-run（只读执行；先确认 permitted）",
        },
        { maxBytes: 24 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-validate", def)
