/** 由 contract 渲染 9 章数仓设计文档（人读，事实全部来自 contract/spec）。 */
import { KIT_VERSION } from "./constants"
import { physicalTable } from "./contract"
import type { DwContract, RequirementSpec } from "./types"

const cell = (value: unknown): string => String(value ?? "").replace(/\|/g, "／").replace(/\r?\n/g, " ")

function table(columns: string[], rows: unknown[][]): string {
  if (!rows.length) return "（无）"
  const head = `| ${columns.join(" | ")} |`
  const rule = `|${columns.map(() => "----------").join("|")}|`
  return [head, rule, ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`)].join("\n")
}

export function renderDesignDoc(
  contract: DwContract,
  spec: RequirementSpec,
  extras: { tests?: string[]; excluded?: Array<{ assetId: string; reason: string }> } = {},
): string {
  const acceptance = contract.sourceBindings.filter((binding) => binding.kind === "acceptance")
  const lines: string[] = []
  lines.push(`# ${contract.scope.businessName} 数仓设计`)
  lines.push("")
  lines.push(`> 需求规格：${contract.source.specId} v${contract.source.specVersion} specHash=\`${contract.source.specHash}\``)
  lines.push(`> 契约：${contract.contractId} v${contract.contractVersion} contractHash=\`${contract.trace.contractHash ?? ""}\``)
  lines.push(`> 生成方式：dw-dev ${KIT_VERSION}；DDL/代码由契约生成`)
  lines.push(`> 本次运行固定使用开始时的发布版`)
  lines.push("")

  lines.push("## 1. 需求与范围")
  lines.push("")
  lines.push(`- 业务域：${contract.scope.businessName}（${contract.scope.domainCodes.join("、") || "未声明"}）`)
  lines.push(`- handoff：${contract.source.handoffId}；dw-dev run：${contract.source.runId}`)
  lines.push(`- 目标引擎：${contract.scope.targetEngine}；目标库：${contract.scope.targetDatabase}`)
  lines.push(`- 覆盖度：需求条目 ${contract.metricBindings.length + contract.cleaningBindings.length + contract.qualityBindings.length + contract.freshnessBindings.length + contract.deliveryObjects.length + acceptance.length} 条`)
  lines.push("")

  lines.push("## 2. 总体架构与分层")
  lines.push("")
  lines.push(table(
    ["层", "表", "粒度", "状态"],
    contract.targetTables.map((item) => [item.layer, item.name, item.grain, item.status]),
  ))
  lines.push("")

  lines.push("## 3. 数据模型")
  lines.push("")
  lines.push(table(
    ["表", "层", "主键", "分区", "生命周期(天)", "需求条目"],
    contract.targetTables.map((item) => [item.name, item.layer, item.primaryKey.join("、"), item.partition.field, item.lifecycle.ttlDays, item.reqRefs.join(",")]),
  ))
  lines.push("")

  lines.push("## 4. 指标实现")
  lines.push("")
  lines.push(table(
    ["需求", "指标", "落点", "公式", "粒度", "单位"],
    contract.metricBindings.map((binding) => [
      binding.reqRef,
      binding.assetId,
      `${physicalTable(contract, binding.target.table)}.${binding.target.column}`,
      binding.formula,
      binding.grain,
      binding.unit ?? "",
    ]),
  ))
  lines.push("")

  lines.push("## 5. 清洗与质检")
  lines.push("")
  lines.push(table(
    ["规则", "类型", "目标", "执行任务", "状态"],
    [
      ...contract.cleaningBindings.map((binding) => [binding.ruleId, "cleaning", binding.target.table, binding.execution.task ?? "", binding.status]),
      ...contract.qualityBindings.map((binding) => [binding.ruleId, "quality", binding.targets.join("、"), binding.implementation.task ?? "", binding.status]),
    ],
  ))
  lines.push("")

  lines.push("## 6. 调度与时效")
  lines.push("")
  lines.push(table(
    ["任务", "作业", "cron", "读", "写", "依赖"],
    contract.tasks.map((task) => [task.taskId, task.jobName, task.schedule.cron, task.reads.join(","), task.writes.join(","), task.dependsOn.join(",")]),
  ))
  lines.push("")
  lines.push(table(
    ["时效", "对象", "刷新", "SLA", "可行"],
    contract.freshnessBindings.map((binding) => [binding.reqRef, binding.appliesTo.join("、"), binding.refresh, JSON.stringify(binding.sla), binding.feasible ? "是" : `否：${binding.reason ?? ""}`]),
  ))
  lines.push("")

  lines.push("## 7. 血缘与追溯")
  lines.push("")
  lines.push(table(
    ["血缘", "上游", "下游", "产出任务", "需求条目"],
    contract.lineage.map((edge) => [edge.id, edge.upstream, edge.downstream, edge.producedBy, edge.reqRefs.join(",")]),
  ))
  lines.push("")

  lines.push("## 8. 验收与回滚")
  lines.push("")
  lines.push(table(
    ["验收", "说明"],
    acceptance.map((binding) => [binding.reqRef, binding.notes ?? binding.fields.join("、")]),
  ))
  lines.push("")
  lines.push(`- 测试模板：${extras.tests?.length ? extras.tests.join("、") : "（无）"}`)
  lines.push("- 回滚：contract 冻结后不可手改；失败回滚只丢弃本批新建 draft，已 commit/已发布资产由人工决定后续版本。")
  lines.push("")

  lines.push("## 9. 缺口与待确认")
  lines.push("")
  lines.push(table(
    ["编号", "说明", "阻断"],
    contract.gaps.map((gap) => [gap.ref ?? gap.code, gap.message, gap.blocking ? "是" : "否"]),
  ))
  lines.push("")
  if (extras.excluded?.length) {
    lines.push(table(["排除资产", "原因"], extras.excluded.map((item) => [item.assetId, item.reason])))
  }
  lines.push("")
  return lines.join("\n")
}
