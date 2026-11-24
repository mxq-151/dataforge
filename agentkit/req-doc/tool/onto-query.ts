/**
 * onto-query：只读图查询。
 *
 * - entity  → GET  /ontology/v1/graph/entities?projectKey=&entityId=&format=
 * - query   → POST /ontology/v1/graph/query（仅 SELECT/ASK）
 * - shapes  → GET  /ontology/v1/graph/shapes/{releaseVersion}
 * - graphs  → GET  /ontology/v1/graph/graphs
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { exportGraphEntity, graphList, graphShapes, sparqlQuery } from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

const ACTIONS = ["entity", "query", "shapes", "graphs"] as const

/** 允许 BASE/PREFIX 前缀，但首个操作必须是 SELECT 或 ASK。 */
export function isReadOnlySparql(query: string): boolean {
  const stripped = query.replace(/^\s*(#[^\n]*\n\s*)*/g, "").trim()
  const withoutPrefixes = stripped.replace(
    /^(BASE\s+<[^>]*>\s*|PREFIX\s+[^\s:]*:\s*<[^>]*>\s*)+/gi,
    "",
  )
  return /^(SELECT|ASK)\b/i.test(withoutPrefixes.trim())
}

export default tool({
  description:
    "只读图查询：entity 导出一个实体的 RDF/JSON；query 执行 SPARQL，仅允许 SELECT/ASK；"
    + "shapes 读取指定发布版本的 shapes 图；graphs 列出命名图。写操作一律拒绝。",
  args: {
    action: z.enum(ACTIONS),
    projectKey: z.string().optional().describe("entity/query 用：项目 key"),
    entityId: z.string().optional().describe("entity 必填：实体 id"),
    format: z.string().optional().describe("entity 用：导出格式"),
    query: z.string().optional().describe("query 必填：SPARQL，仅 SELECT/ASK"),
    limit: z.number().int().min(1).max(1000).optional().describe("query 用：结果上限"),
    timeoutMs: z.number().int().min(100).max(60_000).optional().describe("query 用：超时"),
    releaseVersion: z.string().optional().describe("shapes 必填：发布版本"),
  },
  async execute(args) {
    if (args.action === "entity") {
      if (!args.projectKey || !args.entityId) {
        return toolFail("E_INVALID_REQUEST", "entity 需要 projectKey 与 entityId", {
          action: args.action,
          status: "bad_request",
          requirements: ["projectKey", "entityId"],
        })
      }
      const result = await exportGraphEntity(args.projectKey, args.entityId, args.format)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, data: result.data, meta: result.meta, warning: result.warning }, { maxBytes: 64 * 1024 })
    }

    if (args.action === "query") {
      if (!args.query || !isReadOnlySparql(args.query)) {
        return toolFail("E_INVALID_REQUEST", "SPARQL 只允许 SELECT/ASK", {
          action: args.action,
          status: "bad_request",
          requirements: ["把查询改成 SELECT 或 ASK；写操作请走 onto-commit"],
        })
      }
      const result = await sparqlQuery({
        projectKey: args.projectKey,
        query: args.query,
        limit: args.limit,
        timeoutMs: args.timeoutMs,
      })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk(
        { action: args.action, readOnly: true, data: result.data, meta: result.meta, warning: result.warning },
        { maxBytes: 64 * 1024 },
      )
    }

    if (args.action === "shapes") {
      if (!args.releaseVersion) {
        return toolFail("E_INVALID_REQUEST", "shapes 需要 releaseVersion", {
          action: args.action,
          status: "bad_request",
          requirements: ["releaseVersion"],
        })
      }
      const result = await graphShapes(args.releaseVersion)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk(
        { action: args.action, releaseVersion: args.releaseVersion, data: result.data, meta: result.meta },
        { maxBytes: 128 * 1024 },
      )
    }

    const result = await graphList()
    if (result.status !== "ok") {
      return toolFail(result.code, result.message, {
        action: args.action,
        status: result.status,
        retryable: result.retryable,
        meta: result.meta,
      })
    }
    return toolOk({ action: args.action, graphs: result.data, meta: result.meta }, { maxBytes: 64 * 1024 })
  },
})
