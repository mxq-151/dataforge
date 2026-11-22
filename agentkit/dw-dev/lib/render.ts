/**
 * 派生视图渲染（设计文档 4.5.9 render / 4.6.6）。
 *
 * gate_log.md 与 blocked_report.md 由 state 渲染，禁止 agent 手写；本模块只读
 * state，不改变判定。
 */
import fs from "node:fs"
import path from "node:path"
import { GATES, runDir, type GateId } from "./constants"
import { budgetStatus, getRun, usageSummary, type RunRecord } from "./state"

function fmtUsd(value: number): string {
  return `$${value.toFixed(4)}`
}

export function gateLogMarkdown(root: string, runId: string): string {
  const run = getRun(root, runId)
  if (!run) throw new Error(`run 不存在：${runId}`)
  const usage = usageSummary(root, runId)
  const budget = budgetStatus(root, runId)
  const lines: string[] = []
  lines.push(`# Gate 日志：${run.runId}`, "")
  lines.push(`- 状态：${run.status}`)
  lines.push(`- 当前阶段：${run.currentStage}`)
  lines.push(`- 需求文档：${run.reqPath}`)
  lines.push(`- 创建/更新：${run.createdAt} / ${run.updatedAt}`)
  lines.push(`- 预算：上限 ${fmtUsd(run.budgetMaxUsd)}，已用 ${fmtUsd(budget.spentUsd)}，剩余 ${fmtUsd(budget.remainingUsd)}（${budget.level}）`)
  if (run.force) lines.push(`- 人工放行：${run.force.by} ${run.force.at} ${run.force.reason}`)
  if (run.reopen) lines.push(`- reopen：${run.reopen.approver} ${run.reopen.at} ${run.reopen.reason}（pending=${run.reopen.pending}）`)
  if (run.review) lines.push(`- 评审：${run.review.status}${run.review.reason ? `（${run.review.reason}）` : ""}`)
  lines.push("", "## 阶段", "", "| 阶段 | 状态 | attempt | 开始 | 结束 |", "| --- | --- | --- | --- | --- |")
  for (const gate of GATES) {
    const stage = run.stages[gate]
    lines.push(`| ${gate} | ${stage.status} | ${stage.attempt} | ${stage.startedAt ?? ""} | ${stage.finishedAt ?? ""} |`)
  }
  lines.push("", "## 最近裁决", "", "| 阶段 | attempt | 裁决 | 判定者 | 原因 |", "| --- | --- | --- | --- | --- |")
  for (const gate of run.gates.slice(-20)) {
    lines.push(`| ${gate.stageId} | ${gate.attempt} | ${gate.verdict} | ${gate.decidedBy} | ${gate.reasons.join("; ").replace(/\|/g, "\\|")} |`)
  }
  lines.push("", "## 产物", "", "| 路径 | kind | 状态 | 产出者 | attempt | sha256 |", "| --- | --- | --- | --- | --- | --- |")
  for (const artifact of Object.values(run.artifacts)) {
    lines.push(`| ${artifact.path} | ${artifact.kind} | ${artifact.status} | ${artifact.producedBy} | ${artifact.attempt} | ${artifact.sha256.slice(0, 12)}… |`)
  }
  lines.push("", "## 成本摘要（4.6.6）", "", "| 维度 | 输入 token | 输出 token | cached | 费用 |", "| --- | --- | --- | --- | --- |")
  lines.push(`| 合计 | ${usage.total.input} | ${usage.total.output} | ${usage.total.cached} | ${fmtUsd(usage.total.costUsd)} |`)
  for (const [agent, item] of Object.entries(usage.byAgent)) {
    lines.push(`| agent:${agent} | ${item.input} | ${item.output} | - | ${fmtUsd(item.costUsd)} |`)
  }
  for (const [stage, item] of Object.entries(usage.byStage)) {
    lines.push(`| stage:${stage} | ${item.input} | ${item.output} | - | ${fmtUsd(item.costUsd)} |`)
  }
  return `${lines.join("\n")}\n`
}

export function blockedReportMarkdown(root: string, runId: string): string {
  const run = getRun(root, runId)
  if (!run) throw new Error(`run 不存在：${runId}`)
  const lastFailed = [...run.gates].reverse().find((gate) => gate.verdict !== "pass")
  const lines: string[] = []
  lines.push(`# 阻塞报告：${run.runId}`, "")
  lines.push(`- 状态：${run.status}`)
  lines.push(`- 当前阶段：${run.currentStage}`)
  if (lastFailed) {
    lines.push(`- 最后失败：${lastFailed.stageId} attempt=${lastFailed.attempt}（${lastFailed.decidedBy}）`)
    for (const reason of lastFailed.reasons) lines.push(`  - ${reason}`)
  }
  lines.push("", "## 重试计数（跨 session 持久化）", "", "| 阶段 | 文件 | 次数 | 最后错误 |", "| --- | --- | --- | --- |")
  for (const item of Object.values(run.attempts)) {
    lines.push(`| ${item.stageId} | ${item.path} | ${item.count} | ${(item.lastError ?? "").replace(/\|/g, "\\|")} |`)
  }
  const budget = budgetStatus(root, runId)
  lines.push("", "## 成本与人工通道", "")
  lines.push(`- 已用 ${fmtUsd(budget.spentUsd)} / 上限 ${fmtUsd(budget.maxUsd)}，剩余 ${fmtUsd(budget.remainingUsd)}`)
  lines.push("- 放行：`/dw-build --resume --run-id " + run.runId + " --force`（写 event 审计）")
  lines.push("- 预算追加：`dw_state budget --run-id " + run.runId + " --approve-add <usd>`")
  lines.push("- 契约解冻：`dw_state reopen --run-id " + run.runId + " --approver <name> --reason \"...\"`")
  lines.push("")
  lines.push("> 未收敛/达到 3 轮上限时停止自动修复；剩余工作量需人工评估。")
  return `${lines.join("\n")}\n`
}

export function writeRunView(root: string, runId: string, name: string, content: string): string {
  const dir = runDir(root, runId)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, content, "utf8")
  return path.relative(root, file).split(path.sep).join("/")
}

export function renderRunViews(root: string, runId: string): string[] {
  const written = [writeRunView(root, runId, "gate_log.md", gateLogMarkdown(root, runId))]
  const run = getRun(root, runId) as RunRecord
  if (run.status === "blocked" || run.status === "budget_paused") {
    written.push(writeRunView(root, runId, "blocked_report.md", blockedReportMarkdown(root, runId)))
  }
  return written
}

export function stageLabel(stage: GateId): string {
  return stage
}
