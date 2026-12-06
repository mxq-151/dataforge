/**
 * data-agent 的四个问数工具。
 *
 * 注意：后端 /ontology/v2/query/** 与 /ontology/v2/business/terms/resolve 已下线
 * （QueryController、BusinessReadController 已删除），四个工具当前只返回显式失败，
 * 不做任何 HTTP 调用。工具名、入参 schema、状态机与注册结构保留，便于后端恢复后重接。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { toolFail } from "../../../shared/lib/http"

/** 统一的下线失败签名：code 区分工具，message 说明可恢复路径。 */
const OFFLINE = "后端接口已下线（QueryController / BusinessReadController 已删除），暂时无法完成问数"

export const resolveTermTool: ToolDefinition<{ q: string }, Record<string, unknown>> = {
  name: "data-resolve-term",
  description: "把用户说法解析为本体术语；歧义/未命中时返回候选，不得自行认定。",
  inputSchema: z.object({ q: z.string().min(1) }),
  outputSchema: z.any(),
  async execute() {
    return toolFail("E_TERM_RESOLVE_OFFLINE", OFFLINE)
  },
}

export const queryTargetsTool: ToolDefinition<{ datasourceId?: number }, Record<string, unknown>> = {
  name: "data-query-targets",
  description: "列出当前用户可见的数据源与表（含 permitted/denyReason）；只读权限由后端过滤。",
  inputSchema: z.object({ datasourceId: z.number().int().positive().optional() }),
  outputSchema: z.any(),
  async execute() {
    return toolFail("E_QUERY_TARGETS_OFFLINE", OFFLINE)
  },
}

export const semanticContextTool: ToolDefinition<
  { termCodes?: string[]; tableAssetIds?: string[] },
  Record<string, unknown>
> = {
  name: "data-semantic-context",
  description: "读取术语/目标表的语义上下文（已建模关系、口径、敏感列）。",
  inputSchema: z.object({
    termCodes: z.array(z.string()).optional(),
    tableAssetIds: z.array(z.string()).optional(),
  }),
  outputSchema: z.any(),
  async execute() {
    return toolFail("E_SEMANTIC_CONTEXT_OFFLINE", OFFLINE)
  },
}

export const validateSqlTool: ToolDefinition<{ datasourceId: number; sql: string }, unknown> = {
  name: "data-validate-sql",
  description: "静态校验只读 SQL（不执行）。valid=false 时工具返回失败，必须先修正 SQL。",
  inputSchema: z.object({ datasourceId: z.number().int().positive(), sql: z.string().min(1) }),
  outputSchema: z.any(),
  async execute() {
    return toolFail("E_SQL_VALIDATE_OFFLINE", OFFLINE)
  },
}

export const runSqlTool: ToolDefinition<
  { datasourceId: number; sql: string; maxRows?: number },
  unknown
> = {
  name: "data-run-sql",
  description: "只读执行已通过静态校验的 SQL；行数/超时/敏感列由后端强制。",
  inputSchema: z.object({
    datasourceId: z.number().int().positive(),
    sql: z.string().min(1),
    maxRows: z.number().int().positive().max(5_000).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 120_000,
  async execute() {
    return toolFail("E_SQL_RUN_OFFLINE", OFFLINE)
  },
}
