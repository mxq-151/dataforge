/**
 * onto-load：读取当前实例或单实体修订。
 *
 * - load → POST /ontology/v1/instances/load
 * - revisions → GET /ontology/v1/instances/revisions?projectKey=&entityId=
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { entityRevisions, loadInstances } from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

const ACTIONS = ["load", "revisions"] as const

export default tool({
  description:
    "读取本体实例：load 按 projectKey/entityIds/entityTypes/domainCode/status 加载已确认实例与关系；"
    + "revisions 按 projectKey+entityId 读取修订历史。只读，不校验、不落盘。",
  args: {
    action: z.enum(ACTIONS),
    projectKey: z.string().min(1).describe("项目 key"),
    entityId: z.string().optional().describe("revisions 必填：实体 id"),
    entityIds: z.array(z.string().min(1)).optional().describe("load 用：限定实体 id"),
    entityTypes: z.array(z.string().min(1)).optional().describe("load 用：限定实体类型"),
    domainCode: z.string().optional().describe("load 用：限定域"),
    includeShared: z.boolean().optional().describe("load 用：是否包含共享实体，默认 true"),
    status: z.string().optional().describe("load 用：状态过滤"),
    limit: z.number().int().min(1).max(500).optional().describe("load 用：分页大小"),
    offset: z.number().int().min(0).optional().describe("load 用：分页偏移"),
  },
  async execute(args) {
    if (args.action === "revisions") {
      if (!args.entityId) {
        return toolFail("E_INVALID_REQUEST", "revisions 需要 entityId", {
          action: args.action,
          status: "bad_request",
          requirements: ["提供 entityId"],
        })
      }
      const result = await entityRevisions(args.projectKey, args.entityId)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk(
        {
          action: args.action,
          projectKey: args.projectKey,
          entityId: args.entityId,
          revisions: result.data,
          meta: result.meta,
          warning: result.warning,
        },
        { maxBytes: 64 * 1024 },
      )
    }

    const result = await loadInstances({
      projectKey: args.projectKey,
      entityIds: args.entityIds,
      entityTypes: args.entityTypes,
      domainCode: args.domainCode,
      includeShared: args.includeShared,
      status: args.status,
      limit: args.limit,
      offset: args.offset,
    })
    if (result.status !== "ok") {
      return toolFail(result.code, result.message, {
        action: args.action,
        status: result.status,
        retryable: result.retryable,
        meta: result.meta,
      })
    }

    const data = (result.data ?? {}) as Record<string, unknown>
    return toolOk(
      {
        action: args.action,
        projectKey: args.projectKey,
        ...data,
        meta: result.meta,
        warning: result.warning,
      },
      { maxBytes: 128 * 1024 },
    )
  },
})
