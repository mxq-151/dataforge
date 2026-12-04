/**
 * S8/S9 结果校验、解释与交付（qa-answer）。
 *
 * 固定六段答案（结论/口径/SQL/数据范围/假设与限制/可继续追问），数字只从
 * run.result 注入；截断、空值、量级异常只标注「仅供参考」，不改数字。
 * 证据包列出 run.json / plan.json / sql / result-sample / reasoning-*，
 * 并回显 queryId、publishVersion、bs-N 与口径来源 assetId。落盘失败只告警。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { upsertRun } from "../../shared/lib/runstore"
import { buildAnswer } from "../lib/answer"
import { QA_ERROR } from "../lib/errors"
import { listEvidence, patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"

const def = tool({
  description:
    "S8/S9 结果校验与交付：对本次结果做行数/截断/空值/量级断言，输出固定六段答案（结论、口径、SQL、数据范围、假设与限制、"
    + "可继续追问），并回显 queryId、publishVersion、bs-N（展示层）与口径来源 assetId。截断或异常只显著标注「仅供参考」，不篡改数字。"
    + "证据包（run.json/plan.json/sql/result-sample/reasoning-*）落盘失败只告警，不影响答案。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    includeRows: z.number().int().min(0).max(50).optional().describe("可选：在返回里附带的结果样本行数，默认 0"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)

      // S9：预算超限也只告警，不能阻断交付。
      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-answer")
      const warnings: string[] = []
      if (!cost.ok) warnings.push("工具调用预算已超出上限，本次答案仍按已完成证据交付。")

      const metric = state.metricAssetId ? state.metricContracts[state.metricAssetId] ?? null : null
      const answer = buildAnswer({
        run: state,
        metric,
        plan: state.plan,
        sql: state.sql,
        validation: state.validation,
        facts: state.facts,
      })

      const schemaLabel = state.schemaVersion ?? `bs-${state.publishVersion}`
      const evidenceFiles = listEvidence(root, args.runId)

      let answerPaths: string[] = []
      try {
        answerPaths = [
          recordEvidence(
            root,
            args.runId,
            "answer.json",
            {
              at: new Date().toISOString(),
              runId: state.runId,
              queryId: state.result?.queryId ?? state.queryId,
              publishVersion: state.publishVersion,
              schemaVersion: schemaLabel,
              metricAssetId: metric?.assetId ?? null,
              sections: answer.sections,
              anomalies: answer.anomalies,
              assumptions: answer.assumptions,
              followUps: answer.followUps,
              disclaimer: answer.disclaimer,
            },
            "qa-answer",
          ),
          recordEvidence(root, args.runId, "answer.md", answer.markdown, "qa-answer"),
        ]
      } catch (error) {
        warnings.push(`答案证据落盘失败（不影响答案）：${error instanceof Error ? error.message : String(error)}`)
      }

      patchRun(root, args.runId, (current) => ({
        ...current,
        stage: "S9",
        warnings: [...new Set([...current.warnings, ...warnings])],
      }))
      try {
        upsertRun(root, { runId: state.runId, kit: "qa", status: "completed" })
      } catch (error) {
        warnings.push(`runstore 收尾失败：${error instanceof Error ? error.message : String(error)}`)
      }

      const includeRows = args.includeRows ?? 0
      return toolOk(
        {
          runId: args.runId,
          markdown: answer.markdown,
          sections: answer.sections,
          anomalies: answer.anomalies,
          assumptions: answer.assumptions,
          followUps: answer.followUps,
          disclaimer: answer.disclaimer,
          queryId: state.result?.queryId ?? state.queryId,
          publishVersion: state.publishVersion,
          schemaVersion: schemaLabel,
          metricAssetId: metric?.assetId ?? null,
          evidence: [...new Set([...evidenceFiles, ...answerPaths.map((file) => file.split("/").pop() ?? file)])].sort(),
          answerPaths,
          warnings,
          rows: includeRows > 0 ? (state.result?.rows ?? []).slice(0, includeRows) : undefined,
          note: "答案数字来自本次结果集；口径原文与 assetId 必须原样保留，禁止改写。",
        },
        { maxBytes: 64 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-answer", def)
