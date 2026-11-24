/**
 * onto-run：run 生命周期、回写日志、冲突与 run-diff。
 *
 * create/get/finish/commits/conflicts/diff 对应：
 *   POST /ontology/v1/runs
 *   GET  /ontology/v1/runs/{runId}
 *   POST /ontology/v1/runs/{runId}/finish
 *   GET  /ontology/v1/runs/{runId}/commits
 *   GET  /ontology/v1/runs/{runId}/conflicts
 *   POST /ontology/v1/runs/{runId}/diff
 * list-conflicts → GET /ontology/v1/conflicts
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  createRun,
  diffRun,
  finishRun,
  getRun,
  listConflicts,
  runCommits,
  runConflicts,
} from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

const ACTIONS = ["create", "get", "finish", "commits", "conflicts", "diff", "list-conflicts"] as const
const FINISH_STATUS = ["committed", "closed", "failed"] as const

export default tool({
  description:
    "run 生命周期与差异：create 钉住 kit/ontology/视图/基线版本；get 查状态；finish 收尾；"
    + "commits/conflicts 读回写日志与冲突；diff 产出 G15（diffStatus=unknown 时 findings 为空，不等于没有变化）；"
    + "list-conflicts 查全局冲突。",
  args: {
    action: z.enum(ACTIONS),
    runId: z.string().optional().describe("get/finish/commits/conflicts/diff 必填"),
    projectKey: z.string().optional().describe("create 必填；list-conflicts 可选过滤"),
    kitVersion: z.string().optional().describe("create 用"),
    ontologyVersion: z.string().optional().describe("create 用"),
    semanticViewVersion: z.number().int().positive().optional().describe("create 用"),
    baselineVersion: z.number().int().positive().optional().describe("create 用"),
    notShared: z.boolean().optional().describe("create 用：是否为非共享 run"),
    status: z.enum(FINISH_STATUS).optional().describe("finish 用：committed/closed/failed"),
    limit: z.number().int().min(1).max(500).optional().describe("list-conflicts 用"),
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
      const result = await createRun({
        runId: args.runId,
        projectKey: args.projectKey,
        kitVersion: args.kitVersion,
        ontologyVersion: args.ontologyVersion,
        semanticViewVersion: args.semanticViewVersion,
        baselineVersion: args.baselineVersion,
        notShared: args.notShared,
      })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, data: result.data, meta: result.meta, warning: result.warning }, { maxBytes: 32 * 1024 })
    }

    if (args.action === "list-conflicts") {
      const result = await listConflicts({
        projectKey: args.projectKey,
        limit: args.limit,
      })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, conflicts: result.data, meta: result.meta }, { maxBytes: 64 * 1024 })
    }

    if (!args.runId) {
      return toolFail("E_INVALID_REQUEST", `${args.action} 需要 runId`, {
        action: args.action,
        status: "bad_request",
        requirements: ["runId"],
      })
    }

    if (args.action === "get") {
      const result = await getRun(args.runId)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, data: result.data, meta: result.meta }, { maxBytes: 32 * 1024 })
    }

    if (args.action === "finish") {
      if (!args.status) {
        return toolFail("E_INVALID_REQUEST", "finish 需要 status", {
          action: args.action,
          status: "bad_request",
          requirements: ["status（committed/closed/failed）"],
        })
      }
      const result = await finishRun(args.runId, args.status)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, data: result.data, meta: result.meta }, { maxBytes: 32 * 1024 })
    }

    if (args.action === "commits") {
      const result = await runCommits(args.runId)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, commits: result.data, meta: result.meta }, { maxBytes: 64 * 1024 })
    }

    if (args.action === "conflicts") {
      const result = await runConflicts(args.runId)
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, {
          action: args.action,
          status: result.status,
          retryable: result.retryable,
          meta: result.meta,
        })
      }
      return toolOk({ action: args.action, conflicts: result.data, meta: result.meta }, { maxBytes: 64 * 1024 })
    }

    const result = await diffRun(args.runId)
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
        diffStatus: result.data.diffStatus,
        baselineVersion: result.data.baselineVersion,
        baselineSnapshotId: result.data.baselineSnapshotId,
        instanceVersion: result.data.instanceVersion,
        findings: result.data.findings ?? [],
        summary: result.data.summary,
        meta: result.meta,
        warning: result.warning,
        note:
          result.data.diffStatus === "unknown"
            ? "diffStatus=unknown：无基线/基线快照缺失/本 run 无回写记录；findings 为空不代表没有变化。"
            : undefined,
      },
      { maxBytes: 64 * 1024 },
    )
  },
})
