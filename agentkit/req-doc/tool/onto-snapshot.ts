/**
 * onto-snapshot：创建 / 读取不可变快照。
 *
 * create → POST /ontology/v1/snapshots
 * get    → GET  /ontology/v1/snapshots/{snapshotId}
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { createSnapshot, getSnapshot } from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

const ACTIONS = ["create", "get"] as const
const PURPOSES = ["baseline", "run", "render", "manual"] as const

export default tool({
  description:
    "本体快照：create 按 projectKey/purpose/label 创建只读快照；get 按 snapshotId 读取完整实体。"
    + "快照不可变，可用于交付归档与 run 基线。",
  args: {
    action: z.enum(ACTIONS),
    projectKey: z.string().optional().describe("create 必填：项目 key"),
    purpose: z.enum(PURPOSES).optional().describe("create 用：baseline/run/render/manual"),
    label: z.string().optional().describe("create 用：快照标签"),
    snapshotId: z.string().optional().describe("get 必填：快照 id"),
  },
  async execute(args) {
    if (args.action === "create") {
      if (!args.projectKey) {
        return toolFail("E_INVALID_REQUEST", "create 需要 projectKey", {
          action: args.action,
          status: "bad_request",
          requirements: ["projectKey"],
        })
      }
      const result = await createSnapshot({
        projectKey: args.projectKey,
        purpose: args.purpose,
        label: args.label,
      })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, data: result.data, meta: result.meta }, { maxBytes: 64 * 1024 })
    }

    if (!args.snapshotId) {
      return toolFail("E_INVALID_REQUEST", "get 需要 snapshotId", {
        action: args.action,
        status: "bad_request",
        requirements: ["snapshotId"],
      })
    }
    const result = await getSnapshot(args.snapshotId)
    if (result.status !== "ok") {
      return toolFail(result.code, result.message, {
        action: args.action,
        status: result.status,
        retryable: result.retryable,
        meta: result.meta,
      })
    }
    return toolOk({ action: args.action, data: result.data, meta: result.meta }, { maxBytes: 128 * 1024 })
  },
})
