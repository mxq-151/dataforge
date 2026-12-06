/**
 * code-plan：登记结构化编码计划，并按表白名单与文档指标编码机械校验。
 *
 * 表白名单 = 发布版资产清单（code-context 已并入缓存；缓存为空时本工具补拉一次）
 * ∪ 文档设计表（ctx.input.expectedTables 交接 + designTables 参数显式登记）。
 * - expectedTables 已交接：plan.tables 越界 → toolFail(E_TABLE_NOT_DECLARED)，
 *   ok=false 状态不推进，模型必须改计划；
 * - 未交接：越界只给 warning（设计期新表不在发布版资产里是正常情况），
 *   避免裸跑被硬卡死。
 *
 * 指标对齐：plan.metrics ⊆ 文档第 5 章指标编码（code-load-doc 提取缓存）——
 * 文档里没有的指标 → E_METRIC_NOT_DECLARED；文档没有指标编码时跳过并警告。
 */
import { z } from "zod"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { requireNonEmpty } from "../../../shared/lib/context"
import { toolFail } from "../../../shared/lib/http"
import {
  fetchPublishedTables,
  getWhitelist,
  mergeWhitelist,
  stringArrayFrom,
  tableViolations,
} from "../lib/whitelist"
import { getDocMetrics, getMetricChanges } from "../lib/doc-metrics"
import { plannedScopeHash } from "../lib/doc-ledger"
import { isAllowedPlanPath } from "../lib/code-structure"
import { isProcessingMode, processingModeFileIssues, recommendSparkStyle, type ProcessingMode } from "../lib/processing-mode"

export const planTool: ToolDefinition<
  {
    tables: string[]
    metrics: string[]
    steps: string[]
    designTables?: string[]
    requirementIds?: string[]
    files?: string[]
    planReportRequired?: boolean
    noWorkBasis?: string | null
  },
  Record<string, unknown>
> = {
  name: "code-plan",
  description:
    "登记结构化编码计划：涉及表、指标、实施步骤。tables 按白名单（发布版资产 ∪ 文档设计表）机械校验：expectedTables 已交接时越界表直接失败（E_TABLE_NOT_DECLARED）；metrics 按文档第 5 章指标编码对齐：不在文档中的指标直接失败（E_METRIC_NOT_DECLARED）；designTables 用于登记文档第 8 章声明的目标表。",
  inputSchema: z.object({
    tables: z.array(z.string()).min(1),
    metrics: z.array(z.string()).default([]),
    steps: z.array(z.string()).min(1),
    designTables: z
      .array(z.string())
      .optional()
      .describe("文档第 8 章声明的目标表（设计侧）；不在发布版资产清单里的表必须在这里登记"),
    requirementIds: z.array(z.string()).optional().describe("本轮覆盖的需求项 ID（指标/清洗/质检/设计）"),
    files: z.array(z.string()).optional().describe("本轮预计新增/修改的文件；零变更时传空数组并给 noWorkBasis"),
    planReportRequired: z.boolean().optional().describe("是否必须生成并校验 plans/plan-report.json，不得在 review 临时决定"),
    noWorkBasis: z.string().nullable().optional().describe("无待实现项且当前 hash 证据齐全时的依据"),
  }),
  outputSchema: successObjectSchema({
    tables: z.array(z.string()),
    metrics: z.array(z.string()),
    steps: z.array(z.string()),
    files: z.array(z.string()),
    scopeHash: z.string().min(1),
    docHash: z.string().min(1),
    planReportRequired: z.boolean(),
    processingMode: z.string(),
  }),
  async execute(args, ctx) {
    const warnings: string[] = []
    let whitelist = getWhitelist(ctx.sessionId)
    if (!whitelist || whitelist.tables.size === 0) {
      // code-context 被跳过或读取失败时兜底补拉一次；失败降级为警告。
      const fetched = await fetchPublishedTables(ctx)
      if (fetched.tables.length > 0) {
        whitelist = mergeWhitelist(ctx.sessionId, fetched.tables, false)
      }
      warnings.push(...fetched.warnings)
    }
    // 文档设计表：run input 的 expectedTables（上游交接，可信）+ designTables（模型登记）。
    const expectedTables = stringArrayFrom(ctx.input, "expectedTables")
    const designTables = [...expectedTables, ...(args.designTables ?? [])]
    if (designTables.length > 0) {
      whitelist = mergeWhitelist(ctx.sessionId, designTables, expectedTables.length > 0)
    }

    const tables = args.tables.map((item) => requireNonEmpty(item, "tables[]"))
    const metrics = args.metrics.map((item) => item.trim()).filter(Boolean)
    const steps = args.steps.map((item) => requireNonEmpty(item, "steps[]"))

    if (!whitelist || whitelist.tables.size === 0) {
      warnings.push("表白名单不可用（资产清单读取失败且未交接 expectedTables），跳过计划表校验")
    } else {
      const violations = tableViolations(tables, whitelist.tables)
      if (whitelist.strict && violations.length > 0) {
        return toolFail(
          "E_TABLE_NOT_DECLARED",
          `计划中的表不在白名单（发布版资产 ∪ 文档设计表）：${violations.join("、")}；改用白名单内的表，或在 designTables 登记文档第 8 章声明的目标表`,
          { tables, violations },
        )
      }
      if (violations.length > 0) {
        warnings.push(`以下表不在白名单（未通过 expectedTables 交接设计表，仅警告）：${violations.join("、")}`)
      }
    }

    // 指标对齐：plan.metrics ⊆ 文档第 5 章指标编码（code-load-doc 提取缓存）。
    const docMetrics = getDocMetrics(ctx.sessionId)
    if (docMetrics && docMetrics.size > 0) {
      const unknownMetrics = [...new Set(metrics.map((item) => item.toUpperCase()))].filter(
        (code) => !docMetrics.has(code),
      )
      if (unknownMetrics.length > 0) {
        return toolFail(
          "E_METRIC_NOT_DECLARED",
          `计划中的指标编码不在文档指标定义（第 5 章）中：${unknownMetrics.join("、")}`,
          { metrics, docMetrics: [...docMetrics] },
        )
      }
    } else if (metrics.length > 0) {
      warnings.push("文档未提取到指标编码，跳过指标对齐校验")
    }

    // 增量约束：只允许新增/调整指标进入本轮计划；未变更指标沿用现有代码，
    // 已删除指标不得继续实现，避免“增量需求触发全量重写”。
    const metricChanges =
      getMetricChanges(ctx.sessionId) ??
      (ctx.guardFacts?.metricChanges as ReturnType<typeof getMetricChanges>)
    if (metricChanges && metrics.length > 0) {
      const normalized = metrics.map((item) => item.toUpperCase())
      const unchanged = normalized.filter((code) => metricChanges.unchanged.includes(code))
      if (unchanged.length > 0) {
        return toolFail(
          "E_INCREMENTAL_METRIC_UNCHANGED",
          `增量编码不得重写未变更指标：${unchanged.join("、")}；只实现新增/调整指标，未变更指标沿用现有代码`,
          { metrics, unchanged, metricChanges },
        )
      }
      const removed = normalized.filter((code) => metricChanges.removed.includes(code))
      if (removed.length > 0) {
        return toolFail(
          "E_METRIC_DELETED",
          `指标已在设计文档标记删除：${removed.join("、")}；不得继续实现，删除代码由 code-write 按设计执行`,
          { metrics, removed, metricChanges },
        )
      }
    }

    const docHash = ctx.guardFacts?.docHash
    if (typeof docHash !== "string" || !docHash) {
      return toolFail("E_STATE_FACTS", "code-plan 缺少已读取的 docHash；先执行 code-load-doc", {
        missing: ["docHash"],
      })
    }
    const files = args.files ?? []
    // 处理模式只能来自集群技术栈或用户显式指定，不能由需求文档/模型自由选择。
    const inputMode = (ctx.input as { processingMode?: unknown } | undefined)?.processingMode
    const mode = ctx.guardFacts?.processingMode ?? inputMode
    if (!isProcessingMode(mode)) {
      return toolFail(
        "E_STACK_UNRESOLVED",
        "尚未确定 processingMode：先调用 code-stack 读取集群技术栈，或在运行输入中显式指定 processingMode",
        { processingMode: mode ?? null },
      )
    }
    const modeIssues = processingModeFileIssues(mode as ProcessingMode, files)
    if (modeIssues.length > 0) {
      return toolFail(
        "E_PROCESSING_MODE_MISMATCH",
        `计划文件与处理模式 ${String(mode)} 不一致：${modeIssues.join("；")}`,
        { processingMode: mode, files, issues: modeIssues },
      )
    }
    if (mode === "spark-sql" || mode === "spark-rdd") {
      const advice = recommendSparkStyle(steps)
      if (mode === "spark-sql" && advice.style === "rdd") {
        warnings.push(`计划步骤更符合 RDD 特征（${advice.reasons.join("、")}）；若确认 SQL 更易维护可继续，否则改用 spark-rdd`)
      }
      if (mode === "spark-rdd" && advice.style === "sql") {
        warnings.push(`计划步骤以结构化 ETL 为主（${advice.reasons.join("、")}）；优先考虑 spark-sql，RDD 仅用于 SQL 难以表达的场景`)
      }
    }
    // 计划文件路径必须实际可写：python/ 根目录、sqls/dim 等非法分层会让 review 永远缺文件。
    const invalidFiles = files.filter((file) => !isAllowedPlanPath(file))
    if (invalidFiles.length > 0) {
      return toolFail(
        "E_PLAN_FILE_PATH",
        `计划文件路径不合法：${invalidFiles.join("、")}；代码文件必须位于 sqls/<ods|dwd|dws|ads>/、python/<ods|dwd|dws|ads>/ 或 spark-app|flink-app/src/main/{java|scala}/{groupId}/<layer>/；计划报告固定为 plans/plan-report.json（由 harness 生成，不能 code-write）`,
        { files, invalidFiles },
      )
    }
    const scopeHash = plannedScopeHash(docHash, files, {
      tables,
      metrics,
      steps,
      requirementIds: args.requirementIds ?? [],
      designTables,
    })
    if (!scopeHash) {
      return toolFail("E_PLAN_FILE_PATH", "计划包含空路径、绝对路径或越界文件，无法计算范围指纹", {
        files,
      })
    }

    return {
      tables,
      metrics,
      steps,
      warnings,
      requirementIds: args.requirementIds ?? [],
      files,
      processingMode: mode,
      // 是否需要执行计划由实际作业形态决定；模型不能通过传 false 摘除该必需检查。
      planReportRequired: args.planReportRequired === true || /spark-app|flink-app|python|plans\//.test(files.join("\n")),
      noWorkBasis: args.noWorkBasis ?? null,
      scopeHash,
      docHash,
    }
  },
}

