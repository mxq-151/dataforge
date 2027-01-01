/**
 * 按需明细读取（data_get_detail）：取回被模型摘要截断的完整候选资源 / 表上下文段落 / 执行结果行。
 *
 * 安全与边界：
 * - candidates 仅读取 state.resolution.candidateResources（本轮 data_resolve_metrics 已返回的候选）；
 * - table_artifact 仅允许读取 state.tableContext.artifacts 中已存在的 asset_id（top_table_artifact 或
 *   data_get_table_context 返回过的表），未获取的表一律返回 E_ARGS，禁止越权扫描其他表；
 * - execution_rows 优先读取本会话 state.executionResults 旁路缓存，缺失时回退后端
 *   GET /development/execution/result/{executionId}（带用户归属校验），仍无则返回 E_DETAIL_NOT_FOUND；
 * - 单轮最多 2 次、同一会话累计最多 6 次（超限 E_DETAIL_LIMIT），session release 随会话状态清理；
 * - 不修改任何业务状态（仅更新调用计数）。
 */
import type { AskDataCandidateResourceVO, TableArtifact } from "../../core/gateway/client"
import { defineTool, num, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import { beginDetailCall } from "./state"
import { jsonLength, truncateText, TRUNCATED_MARKER } from "./summary"

const KINDS = ["candidates", "table_artifact", "execution_rows"] as const
const CANDIDATE_TYPES = ["field", "metric", "rule", "table"] as const
const ARTIFACT_SECTIONS = ["fields", "metrics", "etl_sql", "quality_sql", "constraints"] as const
const DEFAULT_DETAIL_LIMIT = 20
const MAX_DETAIL_LIMIT = 100
const MAX_DETAIL_INPUT_LENGTH = 256
const MAX_DETAIL_RESPONSE_CHARS = 48_000

type DetailKind = (typeof KINDS)[number]
type CandidateType = (typeof CANDIDATE_TYPES)[number]
type ArtifactSection = (typeof ARTIFACT_SECTIONS)[number]

function parseOffset(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: offset 必须为大于等于 0 的整数")
  }
  return value
}

function parseLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_DETAIL_LIMIT
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DETAIL_LIMIT) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: limit 必须为 1–${MAX_DETAIL_LIMIT} 的整数`)
  }
  return value
}

function optionalEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须为字符串（${allowed.join(" / ")}）`)
  }
  const text = value.trim()
  if (!text) return undefined
  if (!allowed.includes(text as T)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须为 ${allowed.join(" / ")} 之一`)
  }
  return text as T
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必填且不能为空`)
  }
  const text = value.trim()
  if (text.length > MAX_DETAIL_INPUT_LENGTH) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 长度不能超过 ${MAX_DETAIL_INPUT_LENGTH}`)
  }
  return text
}

function cropArrayToBudget(items: unknown[], base: Record<string, unknown>, field: string): Record<string, unknown> {
  const kept = [...items]
  let truncated = false
  while (kept.length > 1 && jsonLength({ ...base, [field]: kept }) > MAX_DETAIL_RESPONSE_CHARS) {
    kept.pop()
    truncated = true
  }
  return {
    ...base,
    [field]: kept,
    ...(truncated ? { truncated: { sections: [field] } } : {}),
  }
}

function buildTableArtifactDetail(
  artifact: TableArtifact | Record<string, unknown>,
  assetId: string,
  section?: ArtifactSection,
): Record<string, unknown> {
  const record = artifact as Record<string, unknown>
  if (!section) {
    const payload: Record<string, unknown> = { asset_id: assetId, artifact: record }
    if (jsonLength(payload) > MAX_DETAIL_RESPONSE_CHARS) {
      return {
        ...payload,
        truncated: {
          sections: ["artifact"],
          hint: 'artifact 过大，请改用 section（fields / metrics / etl_sql / quality_sql / constraints）分段读取',
        },
      }
    }
    return payload
  }
  const fallback = section === "etl_sql"
    ? ""
    : section === "fields" || section === "metrics" || section === "quality_sql"
      ? []
      : null
  const value = record[section] !== undefined ? record[section] : fallback
  const payload: Record<string, unknown> = { asset_id: assetId, section, value }
  if (jsonLength(payload) <= MAX_DETAIL_RESPONSE_CHARS) return payload
  if (typeof value === "string") {
    return {
      ...payload,
      value: truncateText(value, MAX_DETAIL_RESPONSE_CHARS - 200, TRUNCATED_MARKER),
      truncated: { sections: [section] },
    }
  }
  if (Array.isArray(value)) return cropArrayToBudget(value, payload, "value")
  return payload
}

export function createDetailTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_get_detail",
      description: [
        "按需取回被工具摘要截断的完整明细（默认不调用）：仅当工具摘要带 truncated 标记且确实缺少生成 SQL/回答所需证据时调用；单轮最多 2 次、同一会话累计最多 6 次（超限返回 E_DETAIL_LIMIT，不得重试）。",
        "kind=candidates：可选 type=field/metric/rule/table 过滤，分页读取本轮 data_resolve_metrics 的完整 candidate_resources，返回 {total, items, offset, limit}。",
        "kind=table_artifact：必填 asset_id（必须是本轮 top_table_artifact 或 data_get_table_context 已返回过的表，否则 E_ARGS 拒绝未获取表的访问）；可选 section=fields/metrics/etl_sql/quality_sql/constraints 只取该段全文，不传返回完整表上下文。",
        "kind=execution_rows：必填 executionId，分页读取本会话已执行查询的结果行（优先本地缓存，缺失时回退后端执行结果接口），返回 {executionId, columns, rows, rowCount, offset, limit}。",
        "offset 为大于等于 0 的整数（默认 0）；limit 默认 20、上限 100。",
      ].join("\n"),
      parameters: objSchema(
        {
          kind: { type: "string", enum: [...KINDS], description: "读取类型：candidates / table_artifact / execution_rows" },
          type: { type: "string", enum: [...CANDIDATE_TYPES], description: "kind=candidates 时可选：按候选资源类型过滤" },
          asset_id: { ...str, description: "kind=table_artifact 时必填：本轮已返回过的表 asset_id" },
          section: { type: "string", enum: [...ARTIFACT_SECTIONS], description: "kind=table_artifact 时可选：只读取该段全文" },
          executionId: { ...str, description: "kind=execution_rows 时必填：data_run_sql 返回的 executionId" },
          offset: { ...num, minimum: 0, description: "分页偏移（默认 0）" },
          limit: { ...num, minimum: 1, maximum: MAX_DETAIL_LIMIT, description: "分页条数（默认 20，上限 100）" },
        },
        ["kind"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, gateway } = dataToolContext(config, exec.agent)
        const kindRaw = args.kind
        if (typeof kindRaw !== "string" || !KINDS.includes(kindRaw as DetailKind)) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: kind 必须为 candidates / table_artifact / execution_rows 之一")
        }
        const kind = kindRaw as DetailKind
        const offset = parseOffset(args.offset)
        const limit = parseLimit(args.limit)

        if (kind === "candidates") {
          const type = optionalEnum(args.type, CANDIDATE_TYPES, "type")
          const resolution = state.resolution
          if (!resolution) {
            throw new ToolFailure(
              ErrCodes.E_ARGS,
              "E_RESOLVE_REQUIRED: 当前尚未调用 data_resolve_metrics，无候选资源可查；请先执行第 1 步",
            )
          }
          beginDetailCall(state)
          const all: AskDataCandidateResourceVO[] = resolution.candidateResources ?? []
          const filtered = type ? all.filter(item => item.asset_type === type) : all
          const items = filtered.slice(offset, offset + limit)
          const payload: Record<string, unknown> = {
            total: filtered.length,
            offset,
            limit,
            items,
          }
          if (jsonLength(payload) > MAX_DETAIL_RESPONSE_CHARS) {
            return ok(cropArrayToBudget(items, { ...payload, items: [] }, "items"))
          }
          return ok(payload)
        }

        if (kind === "table_artifact") {
          const assetId = requiredString(args.asset_id, "asset_id")
          const section = optionalEnum(args.section, ARTIFACT_SECTIONS, "section")
          const artifact = state.tableContext?.artifacts?.[assetId]
          if (!artifact) {
            throw new ToolFailure(
              ErrCodes.E_ARGS,
              `E_ARGS: 未获取该表上下文（asset_id=${assetId}）；仅允许读取本轮 top_table_artifact 或 data_get_table_context 已返回过的表`,
            )
          }
          beginDetailCall(state)
          return ok(buildTableArtifactDetail(artifact, assetId, section))
        }

        // execution_rows
        const executionId = requiredString(args.executionId, "executionId")
        beginDetailCall(state)
        let columns: string[] | undefined
        let rows: unknown[][] | undefined
        const cached = state.executionResults.get(executionId)
        if (cached) {
          columns = cached.columns
          rows = cached.rows
        } else {
          let response: Awaited<ReturnType<typeof gateway.client.getExecutionResult>>
          try {
            response = await gateway.client.getExecutionResult(executionId)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            throw new ToolFailure(
              ErrCodes.E_DETAIL_NOT_FOUND,
              `E_DETAIL_NOT_FOUND: 未找到 executionId=${executionId} 的执行结果（${message}）；可基于 data_run_sql 摘要中的 preview 行作答`,
            )
          }
          if (response.code !== 0 && response.code !== 200) {
            throw new ToolFailure(
              ErrCodes.E_DETAIL_NOT_FOUND,
              `E_DETAIL_NOT_FOUND: 未找到 executionId=${executionId} 的执行结果（${response.message ?? `code ${response.code}`}）；可能已过期或不属于当前会话`,
            )
          }
          const execData = response.data
          if (!execData || (execData.success === false && !Array.isArray(execData.rows))) {
            throw new ToolFailure(
              ErrCodes.E_DETAIL_NOT_FOUND,
              `E_DETAIL_NOT_FOUND: 未找到 executionId=${executionId} 的执行结果（${execData?.errorMessage ?? "backend 未返回结果"}）；可基于 data_run_sql 摘要中的 preview 行作答`,
            )
          }
          columns = Array.isArray(execData.columns) ? execData.columns.map(column => String(column)) : []
          rows = Array.isArray(execData.rows)
            ? execData.rows.map(row => Array.isArray(row) ? [...row] : [row])
            : []
        }
        const allRows = rows ?? []
        const total = allRows.length
        const page = allRows.slice(offset, offset + limit)
        const payload: Record<string, unknown> = {
          executionId,
          columns: columns ?? [],
          rows: page,
          rowCount: total,
          offset,
          limit,
        }
        if (jsonLength(payload) > MAX_DETAIL_RESPONSE_CHARS) {
          return ok(cropArrayToBudget(page, { ...payload, rows: [] }, "rows"))
        }
        return ok(payload)
      },
    }),
  ]
}
