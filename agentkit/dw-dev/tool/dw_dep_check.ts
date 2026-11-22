/**
 * dw_dep_check：依赖存在性 + DAG 环检测 + 任务名/调度三方一致（设计文档 5.3 / G4）。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { checkDependencies } from "../lib/deps"
import { fail, findingSummary, ok, resolveRoot, verdictOf } from "../lib/toolkit"

export default tool({
  description:
    "依赖校验：扫描 code/ 代码头 @依赖 建 DAG，校验依赖存在性（task_registry active 或 external_tasks 白名单）、" +
    "环检测、任务名=文件名=登记值、scheduling.depends_on 与 @依赖 双向一致、参数映射。",
  args: {
    project: z.string().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const result = checkDependencies(root, args.project ?? "dw_project")
      return ok({
        action: "dep_check",
        tasks: result.nodes.length,
        order: result.order,
        passed: result.findings.every((finding) => finding.level !== "blocker"),
        verdict: verdictOf(result.findings),
        findings: findingSummary(result.findings, 50),
        dag: result.nodes.map((node) => ({
          task: `${node.project}.${node.taskName}`,
          file: node.file,
          dependsOn: node.deps.map((dep) => `${dep.project}.${dep.task}`),
        })),
      })
    } catch (error) {
      return fail(error)
    }
  },
})
