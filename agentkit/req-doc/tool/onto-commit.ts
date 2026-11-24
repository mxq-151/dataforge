/**
 * onto-commit：唯一本体写入口。
 *
 * 只做两件事：
 * 1. 本地前置检查：status=confirmed、关系名在白名单、columnInventory/usesDimension/formula 占位符；
 * 2. 调 `POST /ontology/v1/instances/commit`，把后端逐实体结果原样带回。
 *
 * 明确不声称交付级闭包：后端 meta.closureEvaluated=false，G9/weak 域闸门不在 commit 执行。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { commitInstances, type EntityCommit, type InvalidateItem } from "../lib/ontology"
import { checkEntityContracts, renderContractIssues } from "../lib/ontology-rules"
import { toolFail, toolOk } from "../lib/result"

export default tool({
  description:
    "提交本体实体到唯一写入口 POST /ontology/v1/instances/commit。"
    + "只接受 status=confirmed；每个实体带 expectedRevision 做乐观锁，entityRevision 必须等于 expectedRevision+1。"
    + "返回逐实体 applied/idempotent/forked/rejected 与 meta.closureEvaluated=false；"
    + "commit 只落盘，不执行交付级 G9 闭包，也不做 weak 域渲染闸门。"
    + "shares 只允许用户确认的共享维表，必须通过 confirmedSharedTables 传入；模型不得自行写 shares。",
  args: {
    projectKey: z.string().min(1).describe("项目 key"),
    runId: z.string().optional().describe("本次 run id；用于回写日志与 run-diff"),
    entities: z.array(z.unknown()).min(1).max(200).describe("EntityCommit 数组：entityId/entityType/scope/domainCode/name/shortName/status/expectedRevision/entityRevision/payload/relations"),
    invalidate: z.array(z.unknown()).optional().describe("失效项数组：{ entityId, expectedRevision? }"),
    confirmedSharedTables: z.array(z.string().min(1)).optional().describe("用户确认的共享维表 id 清单（S1 sharedDimensionTables）；SubjectDomain.shares 只能引用其中的表"),
  },
  async execute(args) {
    const entities = args.entities as EntityCommit[]
    const check = renderContractIssues(
      checkEntityContracts(entities, { confirmedSharedTables: args.confirmedSharedTables }),
    )
    if (!check.ok) {
      return toolFail("E_INVALID_REQUEST", "实体 DTO 前置检查未通过", {
        action: "commit",
        status: "bad_request",
        issues: check.issues,
        warnings: check.warnings,
        requirements: check.requirements,
        hint: "先修 issues 再提交；这不是 SHACL 结果，不要用 /graph/validate 的 ok 覆盖这些契约错误。",
      })
    }

    const result = await commitInstances(args.projectKey, entities, {
      runId: args.runId,
      invalidate: args.invalidate as InvalidateItem[] | undefined,
    })
    if (result.status !== "ok") {
      return toolFail(result.code, result.message, {
        action: "commit",
        status: result.status,
        retryable: result.retryable,
        meta: result.meta,
      })
    }

    return toolOk(
      {
        action: "commit",
        projectKey: args.projectKey,
        runId: args.runId,
        instanceVersion: result.data.instanceVersion,
        results: result.data.results ?? [],
        committed: result.data.committed,
        rejected: result.data.rejected,
        closureEvaluated: result.meta?.closureEvaluated ?? false,
        warning: result.warning,
        warnings: result.meta?.warnings ?? [],
        preflightWarnings: check.warnings,
        note: "commit 只落盘；closureEvaluated=false，交付级 G9 与 weak 域闸门未执行。逐实体 rejected 不代表整批回滚。",
      },
      { maxBytes: 64 * 1024 },
    )
  },
})
