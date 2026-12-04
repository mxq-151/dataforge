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
import type { ToolDefinition } from "../../types"
import { requireNonEmpty } from "../../shared/lib/context"
import { toolFail } from "../../shared/lib/http"
import {
  fetchPublishedTables,
  getWhitelist,
  mergeWhitelist,
  stringArrayFrom,
  tableViolations,
} from "../lib/whitelist"
import { getDocMetrics } from "../lib/doc-metrics"

export const planTool: ToolDefinition<
  { tables: string[]; metrics: string[]; steps: string[]; designTables?: string[] },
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
  }),
  outputSchema: z.any(),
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

    return { tables, metrics, steps, warnings }
  },
}

