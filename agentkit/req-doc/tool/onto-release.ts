/**
 * onto-release：本体约束包发布与读取。
 *
 * publish → POST /ontology/v1/releases
 * latest  → GET  /ontology/v1/releases/latest
 * get     → GET  /ontology/v1/releases/{version}
 * list    → GET  /ontology/v1/releases
 * revoke  → POST /ontology/v1/releases/{version}/revoke
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  getRelease,
  latestRelease,
  listReleases,
  publishRelease,
  revokeRelease,
} from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

const ACTIONS = ["publish", "latest", "get", "list", "revoke"] as const

export default tool({
  description:
    "本体约束包：publish 发布不可变 releaseVersion（vocabulary/constraints 原样透传）；"
    + "latest/get/list 读取；revoke 撤销指定版本。发布与撤销需要后端 SUPER_ADMIN 权限。",
  args: {
    action: z.enum(ACTIONS),
    releaseVersion: z.string().optional().describe("publish 必填：发布版本号"),
    version: z.string().optional().describe("get/revoke 必填：版本号"),
    vocabulary: z.unknown().optional().describe("publish 用：词表 JSON"),
    constraints: z.unknown().optional().describe("publish 用：约束 IR JSON"),
    signature: z.string().optional().describe("publish 用：签名"),
    signatureAlg: z.string().optional().describe("publish 用：签名算法"),
    entityClassCount: z.number().int().min(0).optional().describe("publish 用：实体类数"),
    relationCount: z.number().int().min(0).optional().describe("publish 用：关系数"),
    limit: z.number().int().min(1).max(200).optional().describe("list 用"),
    offset: z.number().int().min(0).optional().describe("list 用"),
  },
  async execute(args) {
    if (args.action === "publish") {
      if (!args.releaseVersion) {
        return toolFail("E_INVALID_REQUEST", "publish 需要 releaseVersion", {
          action: args.action,
          status: "bad_request",
          requirements: ["releaseVersion"],
        })
      }
      const result = await publishRelease({
        releaseVersion: args.releaseVersion,
        vocabulary: args.vocabulary,
        constraints: args.constraints,
        signature: args.signature,
        signatureAlg: args.signatureAlg,
        entityClassCount: args.entityClassCount,
        relationCount: args.relationCount,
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
      const result = await latestRelease()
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

    if (args.action === "get" || args.action === "revoke") {
      if (!args.version) {
        return toolFail("E_INVALID_REQUEST", `${args.action} 需要 version`, {
          action: args.action,
          status: "bad_request",
          requirements: ["version"],
        })
      }
      const result = args.action === "get" ? await getRelease(args.version) : await revokeRelease(args.version)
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

    const result = await listReleases(args.limit, args.offset)
    if (result.status !== "ok") {
      return toolFail(result.code, result.message, {
        action: args.action,
        status: result.status,
        retryable: result.retryable,
        meta: result.meta,
      })
    }
    return toolOk({ action: args.action, releases: result.data, meta: result.meta }, { maxBytes: 64 * 1024 })
  },
})
