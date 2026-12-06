/**
 * S1.5 上游取证（编排器独占，全轮只调一次）。
 *
 * runtime/discovery 已下线；任务名解析统一走 S0 的 tele-resolve
 * （metadata/query scope=targets）。这里只落目标与缺口，不再调用已删除端点。
 */
import fs from "node:fs"
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { upstreamPath } from "../lib/constants"
import { toolError } from "../lib/http"
import { toolOk } from "../../../shared/lib/http"
import { loadScope, assertEngine } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso, writeJsonAtomic } from "../../../shared/lib/io"
import type { Fact, Gap } from "../lib/schema"

export default tool({
  description:
    "S1.5：记录目标与上游缺口。任务名解析由 S0 完成；这里只记录仍然缺失的 applicationId / jobId。全轮只需调用一次。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      assertEngine(scope, scope.engine)

      const facts: Fact[] = []
      const gaps: Gap[] = []
      const packPaths: string[] = []
      const taskInstanceId = scope.target?.taskInstanceId
      const applicationId = scope.target?.applicationId || scope.target?.appId
      const jobId = scope.target?.jobId

      facts.push(
        { key: "upstream.engine", value: scope.engine, source: "target" },
        { key: "upstream.cluster", value: scope.target?.cluster ?? null, source: "target" },
        { key: "upstream.taskName", value: scope.target?.taskName ?? null, source: "target" },
        { key: "upstream.applicationId", value: applicationId ?? null, source: "target" },
        { key: "upstream.jobId", value: jobId ?? null, source: "target" },
      )

      if (taskInstanceId) {
        facts.push({ key: "ds.taskInstanceId", value: taskInstanceId, source: "target" })
      }

      if (!applicationId && !jobId) {
        gaps.push({
          signal: "引擎作业标识",
          reason: taskInstanceId
            ? "S0 只解析出 DS taskInstanceId，尚未解析出引擎级 applicationId / jobId"
            : "S0 尚未解析出 applicationId / jobId",
          code: "TARGET_UNRESOLVED",
          requirements: [
            "先调用 tele-resolve(taskName, engine, taskType)，走 metadata/query scope=targets",
            "仍解析不到时，请用户提供 applicationId（Spark）或 jobId（Flink）",
            taskInstanceId
              ? "DS taskInstanceId 已可用：引擎 agent 可通过共享通道 ds-task-* 取调度侧日志"
              : "提供 DS taskInstanceId 后可通过共享通道取调度侧任务日志",
          ],
          neededInterface: null,
        })
      }

      const payload = {
        runId: args.runId,
        engine: scope.engine,
        collectedAt: nowIso(),
        facts,
        gaps,
        packPaths,
      }
      const file = upstreamPath(root, args.runId)
      fs.mkdirSync(file.replace(/\/[^/]+$/, ""), { recursive: true })
      writeJsonAtomic(file, payload)

      const spent = spend(root, args.runId, { calls: 0, bytes: 0 }, "s1.5-upstream")

      return toolOk({
        runId: args.runId,
        upstreamPath: file.replace(`${root}/`, ""),
        facts,
        gaps,
        packPaths,
        note: "引擎 agent 请只读该文件；不要重复读取上游上下文。",
        budget: { callsLeft: spent.remaining.calls, bytesLeft: spent.remaining.bytes },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
