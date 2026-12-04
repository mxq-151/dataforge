/**
 * data-agent 的五个问数工具。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { queryTargets, resolveTerm, runQuery, semanticContext, validateQuery } from "../../shared/lib/backend"
import { publishVersionOf } from "../../shared/lib/context"
import { toolFail, toolOk } from "../../../shared/lib/http"

export const resolveTermTool: ToolDefinition<{ q: string }, Record<string, unknown>> = {
  name: "data-resolve-term",
  description: "把用户说法解析为本体术语；歧义/未命中时返回候选，不得自行认定。",
  inputSchema: z.object({ q: z.string().min(1) }),
  outputSchema: z.any(),
  async execute(args) {
    const result = await resolveTerm({ q: args.q })
    if (result.status !== "ok") {
      return { status: "UNAVAILABLE", candidates: [], term: undefined }
    }
    return {
      status: result.data.status,
      term: result.data.term ?? undefined,
      candidates: result.data.candidates ?? [],
    }
  },
}

export const semanticContextTool: ToolDefinition<
  { terms: string[]; include?: Array<"metric" | "entity" | "relation" | "enum"> },
  Record<string, unknown>
> = {
  name: "data-semantic-context",
  description: "取发布版的指标口径、实体、关系与枚举；只返回语义上下文，不含版本号。",
  inputSchema: z.object({
    terms: z.array(z.string()).default([]),
    include: z.array(z.enum(["metric", "entity", "relation", "enum"])).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args, ctx) {
    const result = await semanticContext({
      publishVersion: publishVersionOf(ctx),
      terms: args.terms,
      include: args.include ?? ["metric", "entity", "relation", "enum"],
      limit: 50,
    })
    if (result.status !== "ok") {
      return { metrics: [], entities: [], relations: [], warnings: [`语义上下文不可用：${result.message}`] }
    }
    return {
      metrics: result.data.metrics,
      entities: result.data.entities,
      relations: result.data.relations,
      warnings: result.data.warnings ?? [],
    }
  },
}

export const queryTargetsTool: ToolDefinition<{ datasourceId?: number }, Record<string, unknown>> = {
  name: "data-query-targets",
  description: "列出当前用户可见的数据源与表（含 permitted/denyReason）；只读权限由后端过滤。",
  inputSchema: z.object({ datasourceId: z.number().int().positive().optional() }),
  outputSchema: z.any(),
  async execute(args, ctx) {
    const result = await queryTargets({
      publishVersion: publishVersionOf(ctx),
      datasourceId: args.datasourceId,
    })
    if (result.status !== "ok") {
      throw new Error(`查询目标不可用：${result.message}`)
    }
    return { targets: result.data.targets }
  },
}

export const validateSqlTool: ToolDefinition<{ datasourceId: number; sql: string }, unknown> = {
  name: "data-validate-sql",
  description: "静态校验只读 SQL（不执行）。valid=false 时工具返回失败，必须先修正 SQL。",
  inputSchema: z.object({ datasourceId: z.number().int().positive(), sql: z.string().min(1) }),
  outputSchema: z.any(),
  async execute(args, ctx) {
    const result = await validateQuery({
      publishVersion: publishVersionOf(ctx),
      datasourceId: args.datasourceId,
      sql: args.sql,
      maxRows: 5_000,
    })
    if (result.status !== "ok") {
      return toolFail("E_SQL_VALIDATE_UNAVAILABLE", result.message, { detail: result })
    }
    if (!result.data.valid || !result.data.readOnly) {
      return toolFail("E_SQL_INVALID", "SQL 未通过只读静态校验", {
        errors: result.data.errors,
        warnings: result.data.warnings,
      })
    }
    return toolOk({
      valid: true,
      readOnly: true,
      errors: [],
      warnings: result.data.warnings,
      referencedTables: result.data.referencedTables,
      referencedColumns: result.data.referencedColumns,
    })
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
  async execute(args, ctx) {
    const result = await runQuery({
      publishVersion: publishVersionOf(ctx),
      datasourceId: args.datasourceId,
      sql: args.sql,
      maxRows: args.maxRows ?? 500,
      timeoutMs: 60_000,
    })
    if (result.status !== "ok") {
      return toolFail("E_SQL_RUN_FAILED", result.message, { detail: result })
    }
    return toolOk({
      columns: result.data.columns,
      rows: result.data.rows,
      rowCount: result.data.rowCount,
      truncated: result.data.truncated,
      elapsedMs: result.data.elapsedMs,
      warnings: result.data.warnings ?? [],
    })
  },
}
