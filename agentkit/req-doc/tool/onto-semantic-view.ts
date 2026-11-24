/**
 * onto-semantic-view：语义视图构建 / 读取。
 *
 * build  → POST /ontology/v1/semantic-views/build
 * latest → GET  /ontology/v1/semantic-views/latest
 * get    → GET  /ontology/v1/semantic-views/{viewVersion}
 * list   → GET  /ontology/v1/semantic-views
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  buildSemanticView,
  getSemanticView,
  latestSemanticView,
  listSemanticViews,
} from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

const ACTIONS = ["build", "latest", "get", "list"] as const

export default tool({
  description:
    "语义视图：build 触发构建；latest 读最新视图；get 按 viewVersion 读历史视图；list 列出版本。"
    + "视图仍走后端关系表，authStatus/tableKind 等字段原样返回。",
  args: {
    action: z.enum(ACTIONS),
    label: z.string().optional().describe("build 用：视图标签"),
    providerId: z.string().optional().describe("build 用：数据源 provider"),
    viewVersion: z.number().int().positive().optional().describe("get 必填：视图版本号"),
    database: z.string().optional().describe("latest/get 用：限定库"),
    table: z.string().optional().describe("latest/get 用：限定表"),
    includeFields: z.boolean().optional().describe("latest/get 用：是否包含字段"),
    maxTables: z.number().int().min(1).max(500).optional().describe("latest/get 用：表上限"),
    limit: z.number().int().min(1).max(200).optional().describe("list 用：条数上限"),
  },
  async execute(args) {
    if (args.action === "build") {
      const result = await buildSemanticView({ label: args.label, providerId: args.providerId })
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

    if (args.action === "get") {
      if (!args.viewVersion) {
        return toolFail("E_INVALID_REQUEST", "get 需要 viewVersion", {
          action: args.action,
          status: "bad_request",
          requirements: ["viewVersion"],
        })
      }
      const result = await getSemanticView(args.viewVersion, {
        database: args.database,
        table: args.table,
        includeFields: args.includeFields,
        maxTables: args.maxTables,
      })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, data: result.data, meta: result.meta, warning: result.warning }, { maxBytes: 128 * 1024 })
    }

    if (args.action === "latest") {
      const result = await latestSemanticView({
        database: args.database,
        table: args.table,
        includeFields: args.includeFields,
        maxTables: args.maxTables,
      })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, data: result.data, meta: result.meta, warning: result.warning }, { maxBytes: 128 * 1024 })
    }

    const result = await listSemanticViews(args.limit)
    if (result.status !== "ok") {
      return toolFail(result.code, result.message, {
        action: args.action,
        status: result.status,
        retryable: result.retryable,
        meta: result.meta,
      })
    }
    return toolOk({ action: args.action, views: result.data, meta: result.meta }, { maxBytes: 64 * 1024 })
  },
})
