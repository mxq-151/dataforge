/**
 * code-plan-validate：校验 harness 产出的执行计划报告。
 *
 * 输入 plans/plan-report.json（契约见 lib/plan-contract.ts），比对：
 * - tables ↔ 表白名单（发布版资产 ∪ 文档设计表；expectedTables 已交接时越界 error）；
 * - joins ↔ 发布版本体业务 Schema 的语义 JOIN 证据（已建模但键不匹配 error；
 *   未建模表对 warning）。
 * 与 code-check 的静态校验互补：静态是快检兜底，执行计划是 DataFrame API 的深检。
 */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { readTextFile } from "../../../shared/lib/util"
import { toolFail, toolResult } from "../../../shared/lib/http"
import { fetchPublishedTables, getWhitelist, mergeWhitelist, stringArrayFrom } from "../lib/whitelist"
import { getJoinEvidence } from "../lib/ontology-evidence"
import { parsePlanReport, summarizePlanReport, validatePlanReport } from "../lib/plan-contract"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"

export const planValidateTool: ToolDefinition<{ planPath?: string }, Record<string, unknown>> = {
  name: "code-plan-validate",
  description:
    "校验执行计划报告（plans/plan-report.json）：计划表 ⊆ 表白名单（发布版资产 ∪ 文档设计表），JOIN 键对 ↔ 本体语义 JOIN 证据。先由 code-run-harness 生成报告。",
  inputSchema: z.object({
    planPath: z.string().optional().describe("计划报告路径，缺省 plans/plan-report.json"),
  }),
  outputSchema: successObjectSchema({
    ok: z.boolean(),
    issues: z.array(ToolIssueSchema),
    planPath: z.string().min(1),
  }),
  async execute(args, ctx) {
    const planPath = args.planPath ?? "plans/plan-report.json"
    const absolute = path.join(ctx.workspace, planPath)
    let text: string
    try {
      text = readTextFile(ctx.workspace, planPath)
    } catch {
      return toolFail("E_PLAN_REPORT_MISSING", `计划报告不存在：${planPath}；先运行 code-run-harness 生成`, {
        planPath,
      })
    }
    const parsed = parsePlanReport(text)
    if (!parsed.ok) {
      return toolFail("E_PLAN_REPORT_INVALID", parsed.message, { planPath })
    }
    const report = parsed.report

    let whitelist = getWhitelist(ctx.sessionId)
    const inherited = [
      ...new Set([
        ...stringArrayFrom(ctx.input, "publishedTables"),
        ...stringArrayFrom(ctx.guardFacts, "publishedTables"),
        ...stringArrayFrom(ctx.guardFacts?.plan, "tables"),
      ]),
    ]
    const expectedTables = [
      ...new Set([...stringArrayFrom(ctx.input, "expectedTables"), ...stringArrayFrom(ctx.guardFacts, "expectedTables")]),
    ]
    if (!whitelist || whitelist.tables.size === 0) {
      // 续跑时进程内缓存为空：优先用 facts/run input 交接的表，避免把发布版源表判成越界。
      const fetched = inherited.length > 0 ? { tables: [], warnings: [] } : await fetchPublishedTables(ctx)
      const tables = [...new Set([...inherited, ...expectedTables, ...fetched.tables])]
      if (tables.length > 0) {
        whitelist = mergeWhitelist(ctx.sessionId, tables, expectedTables.length > 0)
      }
    } else if (inherited.length > 0) {
      whitelist = mergeWhitelist(ctx.sessionId, inherited, whitelist.strict)
    }
    if (!whitelist || whitelist.tables.size === 0) {
      return toolFail("E_PLAN_WHITELIST_UNAVAILABLE", "表白名单不可用（资产清单读取失败且未交接 expectedTables），无法校验计划表", {
        planPath,
      })
    }
    const evidence = await getJoinEvidence(ctx)
    const result = validatePlanReport(report, { tables: whitelist.tables, strict: whitelist.strict, evidence })
    return toolResult({
      ok: result.ok,
      issues: result.issues,
      planPath,
      absolutePath: absolute,
      ...summarizePlanReport(report),
      analysisError: report.analysisError ?? null,
      ontologyRelationCount: evidence?.relationCount ?? null,
    })
  },
}
