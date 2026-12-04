/**
 * S5 SQL 生成（qa-sql）。
 *
 * 只按 qa-plan 的 QueryPlan 拼模板：表名/列名来自 columnRefs，用户字面值全部
 * 参数化（?），并强制 LIMIT。方言不支持时明确失败，不降级为字符串拼接。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { QA_ERROR } from "../lib/errors"
import { patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"
import { buildSql } from "../lib/sql"
import type { QaQueryPlan } from "../lib/types"

const def = tool({
  description:
    "S5 SQL 生成：按 QueryPlan 用模板生成参数化只读 SQL（SELECT ... FROM ... JOIN ... WHERE ... GROUP BY ... ORDER BY ... LIMIT ?），"
    + "所有表/列来自计划的 columnRefs，用户值全部走参数绑定。方言不支持或字段映射缺失会返回 E_QA_SQL_INVALID，不拼接字符串降级。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    dialect: z.string().optional().describe("可选：覆盖计划里的方言（如 mysql/postgres/hive）"),
    plan: z.any().optional().describe("可选：显式 QueryPlan（正常从 run 状态读取）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)

      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-sql")
      if (!cost.ok) {
        return toolFail(QA_ERROR.BUDGET_EXCEEDED, "本次问数的工具调用预算已用尽，请汇总已完成结论或拆解问题。", {
          exceeded: cost.exceeded,
        })
      }

      const plan = (args.plan as QaQueryPlan | undefined) ?? state.plan
      if (!plan) {
        return toolFail(QA_ERROR.INVALID_REQUEST, "run 内还没有查询计划，请先调用 qa-plan。", {
          expected: ["runId"],
        })
      }

      const built = buildSql(plan, args.dialect ?? plan.dialect ?? null)
      if (!built.ok) return toolFail(built.code, built.message)

      const sql = { sql: built.sql, params: built.params, dialect: built.dialect, plan }
      patchRun(root, args.runId, (current) => ({
        ...current,
        stage: "S5",
        sql,
        validation: null,
        result: null,
      }))

      const evidencePaths: string[] = []
      try {
        evidencePaths.push(
          recordEvidence(
            root,
            args.runId,
            "sql.json",
            { at: new Date().toISOString(), ...sql },
            "qa-sql",
          ),
        )
        evidencePaths.push(recordEvidence(root, args.runId, "query.sql", built.sql, "qa-sql"))
      } catch (error) {
        // 证据落盘失败不阻断生成结果，但要提示。
        return toolOk(
          {
            runId: args.runId,
            ...sql,
            evidencePaths,
            warning: `SQL 证据落盘失败：${error instanceof Error ? error.message : String(error)}`,
            next: "qa-validate（静态校验通过后再执行）",
          },
          { maxBytes: 32 * 1024 },
        )
      }

      return toolOk(
        {
          runId: args.runId,
          ...sql,
          parameterized: true,
          evidencePaths,
          next: "qa-validate（query/validate 静态校验，通过后才允许 qa-run）",
          note: "SQL 仅供展示时内联参数；执行必须保留参数绑定。",
        },
        { maxBytes: 32 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-sql", def)
