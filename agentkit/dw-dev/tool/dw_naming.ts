/**
 * dw_naming：命名注册表唯一写入口（设计文档 3.1E/F）。
 * naming-guardian 在 G3 调用；其他 agent 只读 summary。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { splitFqn } from "../lib/constants"
import {
  formatCheckColumn,
  formatCheckTable,
  loadRegistry,
  normalizeName,
  registerTask,
  registrySummary,
  reserveColumn,
  reserveDomain,
  reserveMetric,
  reserveTable,
  bindMetricOutput,
  equivalentDefinition,
} from "../lib/registry"
import { fail, ok, requireArg, resolveRoot } from "../lib/toolkit"

const ACTIONS = ["format", "domain", "reserve_table", "reserve_column", "metric", "bind_metric", "task", "summary", "synonym"] as const

export default tool({
  description:
    "命名注册表：格式校验、domain/表/字段 reserve、指标编码注册与 output 绑定、任务登记、冲突/同义检查。" +
    "G3 只有 naming-guardian 调用；格式校验由脚本强判，模型无权豁免。",
  args: {
    action: z.enum(ACTIONS),
    fqn: z.string().optional(),
    tableFqn: z.string().optional(),
    column: z.string().optional(),
    definition: z.string().optional(),
    dataType: z.string().optional(),
    cnName: z.string().optional(),
    domain: z.string().optional(),
    metricCode: z.string().optional(),
    metricName: z.string().optional(),
    grain: z.string().optional(),
    outputFqn: z.string().optional(),
    taskName: z.string().optional(),
    project: z.string().optional(),
    path: z.string().optional(),
    kind: z.enum(["task", "dqc", "external"]).optional(),
    name: z.string().optional(),
    runId: z.string().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      switch (args.action) {
        case "format": {
          const fqn = requireArg(args.fqn, "fqn")
          const parts = splitFqn(fqn)
          if (!parts) {
            return ok({
              action: "format",
              fqn,
              passed: false,
              findings: [{ code: "N01_NAME_FORMAT", rule: "FQN", msg: `FQN 格式不合法：${fqn}` }],
            })
          }
          const findings = parts.column ? formatCheckColumn(parts.column) : formatCheckTable(parts.table)
          return ok({ action: "format", fqn, passed: findings.length === 0, findings })
        }
        case "domain": {
          const record = reserveDomain(root, {
            domain: requireArg(args.domain, "domain"),
            definition: requireArg(args.definition, "definition"),
            runId: args.runId,
          })
          return ok({ action: "domain", record, registry: registrySummary(root) })
        }
        case "reserve_table": {
          const record = reserveTable(root, {
            fqn: requireArg(args.fqn, "fqn"),
            definition: requireArg(args.definition, "definition"),
            cnName: args.cnName,
            runId: args.runId,
          })
          return ok({ action: "reserve_table", record })
        }
        case "reserve_column": {
          const record = reserveColumn(root, {
            tableFqn: requireArg(args.tableFqn, "tableFqn"),
            column: requireArg(args.column, "column"),
            definition: requireArg(args.definition, "definition"),
            dataType: requireArg(args.dataType, "dataType"),
            cnName: args.cnName,
            runId: args.runId,
          })
          return ok({ action: "reserve_column", record })
        }
        case "metric": {
          const record = reserveMetric(root, {
            metricCode: requireArg(args.metricCode, "metricCode"),
            metricName: requireArg(args.metricName ?? args.metricCode, "metricName"),
            domain: requireArg(args.domain, "domain"),
            definition: requireArg(args.definition, "definition"),
            grain: args.grain,
            runId: args.runId,
          })
          return ok({ action: "metric", record })
        }
        case "bind_metric": {
          const record = bindMetricOutput(root, requireArg(args.metricCode, "metricCode"), requireArg(args.outputFqn, "outputFqn"))
          return ok({ action: "bind_metric", record })
        }
        case "task": {
          const record = registerTask(root, {
            taskName: requireArg(args.taskName, "taskName"),
            project: args.project ?? "dw_project",
            kind: args.kind ?? "task",
            outputFqn: args.outputFqn,
            path: args.path,
            runId: args.runId,
          })
          return ok({ action: "task", record })
        }
        case "synonym": {
          const name = requireArg(args.name ?? args.column, "name")
          const definition = requireArg(args.definition, "definition")
          const registry = loadRegistry(root)
          const normalized = normalizeName(name)
          const conflicts = Object.values(registry.objects).filter(
            (item) =>
              item.objectType === "column" &&
              normalizeName(item.shortName) === normalized &&
              !equivalentDefinition(item.definition, definition),
          )
          return ok({ action: "synonym", name, conflicts: conflicts.map((item) => item.fqn), passed: conflicts.length === 0 })
        }
        case "summary":
        default:
          return ok({ action: "summary", registry: registrySummary(root) })
      }
    } catch (error) {
      return fail(error)
    }
  },
})
