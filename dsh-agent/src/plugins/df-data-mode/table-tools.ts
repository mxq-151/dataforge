/**
 * 问数流程第 3 步：按本轮关联表（去重后）读取完整表本体。
 *
 * <p>POST /ontology/v2/ask-data/table-context：
 * 请求 {table_asset_ids, publish_version?}；tableAssetIds 必须来自本轮 data_resolve_metrics 从
 * 指标/清洗规则/字段定义、asset_id 路径与 hits[].chain 中提取的 related_tables[].asset_id。
 * 返回每张表的字段定义、指标定义与物化计划（plans_on_table）、清洗规则、质检规则、上下游与字段级血缘，
 * 供逐项判断与 ADS→DWS→DIM→DWD→ODS 选层及第 4 步生成 SQL 校验。</p>
 */
import { defineTool, arrayOf, objSchema, str } from "../../sdk/define-tool"
import type { AskDataTableContextResponseVO } from "../../core/gateway/client"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import {
  MAX_TABLE_CONTEXT_ATTEMPTS,
  MAX_WORKFLOW_ROUNDS,
  rememberDiscoveredVersion,
  requestedVersion,
} from "./state"

const MAX_TABLE_IDS = 10

function normalizeTableIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: tableAssetIds 必须是字符串数组")
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: tableAssetIds 数组项必须为字符串")
    }
    const id = item.trim()
    if (!id) continue
    if (!out.includes(id)) out.push(id)
  }
  if (out.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: tableAssetIds 必填且不能为空（传入本轮 related_tables 的关联表资产 ID）")
  }
  if (out.length > MAX_TABLE_IDS) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: tableAssetIds 单次最多 ${MAX_TABLE_IDS} 张表`)
  }
  return out
}

export function createTableTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_table_context",
      description: [
        "第 3 步（读取完整表本体）：把第 1 步检索结果（hits/asset_definitions/related_tables，以及 decision.suggested_rule_asset_ids/suggested_field_asset_ids）中提取并去重的关联表资产 ID 提交 POST /ontology/v2/ask-data/table-context，获取每张表的完整表本体。",
        "请求体 {table_asset_ids, publish_version?}：tableAssetIds 必填 1~10 张（去重），只能使用本轮 data_resolve_metrics 返回的 related_tables[].asset_id；不得臆造表 ID 或跳过本步直接凭检索片段生成 SQL。",
        "返回每张表的：表元数据与 layer、fields（字段完整定义）、metrics（指标定义及 plans_on_table 物化计划：allowed_group_by/time_field/query_applicable_filters/covered_predicate_ids/fallback_table）、cleaning_rules（清洗规则与 asset_id/target_field_ids/target_table_id/source_table_id/raw_sql 等，adhoc 校验可直接引用其 asset_id）、quality_rules（质检规则）、lineage（上下游表/血缘边/字段级血缘）。",
        "missing_table_ids 表示表不存在、未发布或无权访问，不得当作可用表；同一轮最多调用 3 次，新的 data_resolve_metrics 检索会清空旧表本体快照，需按新的 related_tables 重新读取。",
      ].join("\n"),
      parameters: objSchema(
        {
          tableAssetIds: {
            ...arrayOf(str),
            description: "关联表资产 ID 列表（必填，1~10 张，去重；来自本轮 data_resolve_metrics 的 related_tables[].asset_id）",
          },
        },
        ["tableAssetIds"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        if (state.exhausted) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "table_context",
              code: ErrCodes.E_REPAIR_LIMIT,
              round: state.round,
              maxRounds: MAX_WORKFLOW_ROUNDS,
              repairExhausted: true,
              nextAction: `已完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验，必须停止自动重试，把 issues 与口径歧义交还用户确认后再试。`,
            },
            error: {
              code: ErrCodes.E_REPAIR_LIMIT,
              message: `问数流程已用完 ${MAX_WORKFLOW_ROUNDS} 轮，请停止自动重试并交还用户确认`,
            },
          }
        }
        const resolution = state.resolution
        if (!resolution) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_RESOLVE_REQUIRED: 当前轮尚未调用 data_resolve_metrics 提取关联表；请先完成第 1 步",
          )
        }
        const tableAssetIds = normalizeTableIds(args.tableAssetIds)
        const allowed = new Set(resolution.relatedTableIds ?? [])
        for (const id of tableAssetIds) {
          if (!allowed.has(id)) {
            throw new ToolFailure(
              ErrCodes.E_ARGS,
              `E_TABLE_NOT_FROM_RESOLVE: tableAssetIds 中的 ${id} 不在本轮 data_resolve_metrics 返回的 related_tables 中；请从本轮关联表提取结果选择表资产 ID`,
            )
          }
        }
        if (state.tableContextAttempts >= MAX_TABLE_CONTEXT_ATTEMPTS) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "table_context",
              code: ErrCodes.E_TABLE_CONTEXT_LIMIT,
              round: state.round,
              attempts: state.tableContextAttempts,
              limit: MAX_TABLE_CONTEXT_ATTEMPTS,
              tableContextExhausted: true,
              nextAction: `本轮已调用 data_table_context ${MAX_TABLE_CONTEXT_ATTEMPTS} 次，不得继续重试；请使用已有表本体生成 SQL 并校验，或向用户说明缺失来源。`,
            },
            error: {
              code: ErrCodes.E_TABLE_CONTEXT_LIMIT,
              message: `当前轮最多调用 data_table_context ${MAX_TABLE_CONTEXT_ATTEMPTS} 次，已达上限`,
            },
          }
        }

        const requested = requestedVersion(exec.agent, state, runtime)
        const response: AskDataTableContextResponseVO = await gateway.client.tableContext({
          table_asset_ids: tableAssetIds,
          ...(typeof requested === "number" ? { publish_version: requested } : {}),
        })
        state.tableContextAttempts += 1

        const responseVersion = typeof response.publish_version === "number" ? response.publish_version : requested
        const discovered = rememberDiscoveredVersion(exec.agent, state, runtime, responseVersion, requested)
        const publishVersion = typeof discovered === "number" ? discovered : responseVersion
        if (typeof publishVersion !== "number") {
          throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, "POST /ontology/v2/ask-data/table-context 未返回 publish_version")
        }
        const tables = Array.isArray(response.tables) ? response.tables : []
        const missingTableIds = Array.isArray(response.missing_table_ids) ? response.missing_table_ids : []
        const warnings = Array.isArray(response.warnings) ? response.warnings : []
        state.tableContext = {
          publishVersion,
          tableAssetIds,
          tables,
          missingTableIds,
        }

        const remaining = Math.max(0, MAX_TABLE_CONTEXT_ATTEMPTS - state.tableContextAttempts)
        const nextAction = missingTableIds.length > 0
          ? `部分表未返回（missing_table_ids: ${missingTableIds.join("、")}）：不得当作可用表；请核对关联表提取或向用户说明缺失来源，必要时调整 question/query_slots 重新检索。`
          : `已读取 ${tables.length} 张表完整本体：请按 decision 路由（metric 使用标准指标；adhoc 按本体资源生成自定义指标 SQL）从聚合维度（metrics[].plans_on_table.allowed_group_by）、过滤条件（query_applicable_filters / materialized_filters）、指标定义、清洗规则（cleaning_rules）、字段来源（fields）、质检规则（quality_rules）、血缘（lineage）逐项判断是否符合需求，并按 ADS → DWS → DIM → DWD → ODS 与降层证明选择数据层，再生成 SQL 并调用 data_validate_sql。`
        return ok({
          ok: true,
          stage: "table_context",
          publishVersion,
          tableAssetIds,
          tables,
          missing_table_ids: missingTableIds,
          warnings,
          round: state.round,
          maxRounds: MAX_WORKFLOW_ROUNDS,
          tableContextAttempt: state.tableContextAttempts,
          maxTableContextAttempts: MAX_TABLE_CONTEXT_ATTEMPTS,
          remainingTableContextAttempts: remaining,
          nextAction,
        })
      },
    }),
  ]
}
