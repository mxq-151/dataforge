/**
 * S8/S9 结果校验与答案组装（确定性）。
 *
 * 数字只从本次结果集注入，不在措辞阶段重算；固定六段答案：
 * 结论 / 口径 / SQL / 数据范围 / 假设与限制 / 可继续追问。
 * 异常（截断、空值、量级）只标注「仅供参考」，不篡改数字。
 */
import type { SemanticMetricVO } from "../../shared/lib/ontology"
import { inlineParams } from "./sql"
import type { QaQueryPlan, QaRunState, QaSql, QaValidation, SemanticFact } from "./types"

export type AnswerSection = { key: string; title: string; content: string }

export type AnswerOutcome = {
  markdown: string
  sections: AnswerSection[]
  anomalies: string[]
  assumptions: string[]
  followUps: string[]
  disclaimer: string | null
}

export type AnswerInput = {
  run: QaRunState
  metric?: SemanticMetricVO | null
  plan?: QaQueryPlan | null
  sql?: QaSql | null
  validation?: QaValidation | null
  facts?: SemanticFact[]
}

const AMOUNT_HINT = /(gmv|amount|revenue|sales|price|金额|销售额|收入|单价|客单价)/i
const NULL_RATIO_ALERT = 0.3

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL"
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2)
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

function columnOfField(field: string): string {
  const parts = field.split(".").filter(Boolean)
  return parts[parts.length - 1] ?? field
}

function dedupe(items: string[]): string[] {
  const out: string[] = []
  for (const item of items) {
    const text = item.trim()
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

function conclusionOf(input: AnswerInput): string {
  const { run } = input
  const result = run.result
  const metricCode = input.plan?.metric.metricCode ?? input.metric?.metricCode ?? "指标"
  if (!result) return "本次未执行查询（缺少可执行结果），以下只给口径与限制，不给数字。"
  if (result.rowCount === 0) return "本次查询未返回数据（空结果）。"
  const first = result.rows[0] ?? {}
  const groupBy = input.plan?.groupBy ?? []
  const value = formatValue(first[metricCode])
  if (groupBy.length === 0) {
    return `本次查询返回 ${metricCode} = ${value}（共 ${result.rowCount} 行）。`
  }
  const top = result.rows.slice(0, 3).map((row) => {
    const labels = groupBy.map((field) => `${columnOfField(field)}=${formatValue(row[columnOfField(field)])}`)
    return `${labels.join(" / ")}：${metricCode}=${formatValue(row[metricCode])}`
  })
  return `按 ${groupBy.map(columnOfField).join("、")} 分组，返回 ${result.rowCount} 行；前 ${top.length} 行为：${top.join("；")}。`
}

function caliberOf(input: AnswerInput): string {
  const lines: string[] = []
  const metric = input.metric
  if (!metric) {
    lines.push("本次未锁定登记指标：不得编造口径；请先完成候选召回与指标锁定。")
  } else {
    lines.push(`指标：${metric.name}（${metric.metricCode}）`)
    lines.push(`口径原文：${metric.caliber || "（发布资产未提供口径原文）"}`)
    lines.push(`来源 assetId：${metric.assetId}`)
    if (metric.unit) lines.push(`单位：${metric.unit}`)
  }
  const facts = (input.facts ?? input.run.facts ?? []).filter((fact) => fact.basis.length > 0).slice(0, 8)
  if (facts.length > 0) {
    lines.push("推理依据（仅作约束/候选，冲突时以 payload/relations 为准）：")
    for (const fact of facts) {
      lines.push(`- ${fact.rule}：${fact.subject} —${fact.predicate}→ ${fact.object}（basis: ${fact.basis.join("、")}）`)
    }
  }
  return lines.join("\n")
}

function sqlOf(input: AnswerInput): string {
  const sql = input.sql ?? input.run.sql
  if (!sql?.sql) return "（本次未生成 SQL）"
  const display = inlineParams(sql.sql, sql.params ?? [])
  return `\`\`\`sql\n${display}\n\`\`\``
}

function dataRangeOf(input: AnswerInput): string {
  const { run } = input
  const plan = input.plan ?? run.plan
  const result = run.result
  const lines: string[] = []
  lines.push(`时间窗：${plan?.timeRange ? `${plan.timeRange.from} ~ ${plan.timeRange.to}（${plan.timeRange.field}）` : "未设置"}`)
  const filters = plan?.filters ?? []
  lines.push(
    `过滤条件：${
      filters.length === 0
        ? "无"
        : filters
            .map((filter) => `${filter.field} ${filter.op} ${formatValue(filter.value)}（${filter.valueBasis}）`)
            .join("；")
    }`,
  )
  if (plan?.groupBy?.length) lines.push(`分组：${plan.groupBy.join("、")}`)
  lines.push(`行数：${result?.rowCount ?? 0}${result?.truncated ? "（已截断）" : ""}`)
  lines.push(`queryId：${result?.queryId ?? run.queryId ?? "（未执行）"}`)
  lines.push(`publishVersion：${run.publishVersion}；schemaVersion：${run.schemaVersion ?? "未登记"}`)
  return lines.join("\n")
}

function assumptionsOf(input: AnswerInput): string[] {
  const { run } = input
  const plan = input.plan ?? run.plan
  const result = run.result
  const validation = input.validation ?? run.validation
  const items: string[] = []
  items.push(...(run.warnings ?? []))
  items.push(...(plan?.warnings ?? []))
  items.push(...(validation?.warnings ?? []))
  items.push(...(result?.warnings ?? []))
  if (result?.truncated) items.push(`结果达到行数上限（${plan?.limit ?? "maxRows"}），只代表前 ${result.rowCount} 行`)
  if (result && result.rowCount === 0) items.push("查询结果为空：已尝试诊断，答案不含数字结论")
  const masked = (result?.columns ?? []).filter((column) => column.masked).map((column) => column.name)
  if (masked.length > 0) items.push(`敏感列已由后端掩码：${masked.join("、")}`)
  if (input.metric && !input.metric.caliber.trim()) items.push("发布资产未提供口径原文，数字仅作参考")
  if (!input.metric) items.push("未锁定登记指标，口径与数字均不可作为正式结论")
  return dedupe(items).slice(0, 12)
}

function followUpsOf(input: AnswerInput): string[] {
  const plan = input.plan ?? input.run.plan
  const metric = input.metric
  const out: string[] = []
  if (plan?.groupBy?.length) {
    out.push(`按「${columnOfField(plan.groupBy[0])}」继续拆分看贡献`)
  }
  const dimensions = (metric?.dimensionCodes ?? []).filter((code) => !plan?.groupBy?.includes(code))
  if (dimensions[0]) out.push(`按「${dimensions[0]}」维度对比`)
  out.push("对比上一个时间窗，看同比/环比变化")
  out.push("下钻到明细行核对异常值")
  return dedupe(out).slice(0, 3)
}

function anomaliesOf(input: AnswerInput): string[] {
  const { run } = input
  const plan = input.plan ?? run.plan
  const result = run.result
  const anomalies: string[] = []
  if (!result) return anomalies
  if (result.truncated) anomalies.push("结果被截断，未覆盖全量数据")
  if (result.rowCount === 0) anomalies.push("结果为空")
  const metricCode = plan?.metric.metricCode ?? input.metric?.metricCode
  if (metricCode) {
    const values = result.rows.map((row) => row[metricCode])
    const nulls = values.filter((value) => value === null || value === undefined).length
    if (values.length > 0 && nulls / values.length > NULL_RATIO_ALERT) {
      anomalies.push(`指标列 ${metricCode} 空值率为 ${Math.round((nulls / values.length) * 100)}%`)
    }
    const hint = `${input.metric?.name ?? ""} ${input.metric?.unit ?? ""} ${input.metric?.indicatorKind ?? ""}`
    if (AMOUNT_HINT.test(hint)) {
      const negativeOrZero = values.some((value) => typeof value === "number" && value <= 0)
      if (negativeOrZero) anomalies.push(`金额类指标 ${metricCode} 出现 0/负数，需核对`)
    }
  }
  const masked = (result.columns ?? []).filter((column) => column.masked)
  if (masked.length > 0) anomalies.push(`敏感列被掩码：${masked.map((column) => column.name).join("、")}`)
  return dedupe(anomalies)
}

export function buildAnswer(input: AnswerInput): AnswerOutcome {
  const anomalies = anomaliesOf(input)
  const assumptions = assumptionsOf(input)
  const followUps = followUpsOf(input)
  const disclaimer = anomalies.length > 0 ? "以上结果仅供参考，请下钻核对后再作为结论使用。" : null
  const metric = input.metric ?? null

  const sections: AnswerSection[] = [
    { key: "conclusion", title: "结论", content: conclusionOf(input) },
    { key: "caliber", title: "口径", content: caliberOf(input) },
    { key: "sql", title: "SQL", content: sqlOf(input) },
    { key: "range", title: "数据范围", content: dataRangeOf(input) },
    {
      key: "assumptions",
      title: "假设与限制",
      content: assumptions.length > 0 ? assumptions.map((item) => `- ${item}`).join("\n") : "- 无",
    },
    {
      key: "followUps",
      title: "可继续追问",
      content: followUps.map((item, index) => `${index + 1}. ${item}`).join("\n"),
    },
  ]

  const markdown = [
    ...sections.map((section) => `## ${section.title}\n${section.content}`),
    ...(disclaimer ? [`\n> ${disclaimer}`] : []),
    ...(metric ? [`\n（口径来源：${metric.assetId}；queryId：${input.run.result?.queryId ?? input.run.queryId ?? "未执行"}）`] : []),
  ].join("\n\n")

  return { markdown, sections, anomalies, assumptions, followUps, disclaimer }
}
