/** 分析报告渲染：结论只能来自调用方给出的 conclusions；没有执行结果时明确写「未形成数据结论」。 */
import { renderTable } from "../../shared/lib/table"
import { ANALYSIS_TYPE_TITLES, type AnalysisType } from "./constants"
import type { MetricDetail } from "./index"

export type ReportDraft = {
  metricCodes: string[]
  sql?: string
  assumptions: string[]
  caveats: string[]
}

export type ReportInput = {
  runId: string
  question: string
  analysisType?: AnalysisType
  createdAt: string
  dataset: {
    snapshotId: string
    instanceVersion: number | null
    releaseVersion?: string
    status: string
    integrity: string
    gating: string
    resolvedBy: string
    unverifiedScope: string[]
    warnings: string[]
  }
  metrics: MetricDetail[]
  drafts: ReportDraft[]
  conclusions?: string[]
  extraCaveats?: string[]
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return "—"
  const text = String(value).trim().replace(/\|/g, "/").replace(/\r?\n/g, " ")
  return text === "" ? "—" : text
}

function section(title: string, lines: string[]): string[] {
  return [`## ${title}`, "", ...(lines.length > 0 ? lines : ["- 无。"]), ""]
}

export function renderReport(input: ReportInput): string {
  const typeTitle = input.analysisType ? ANALYSIS_TYPE_TITLES[input.analysisType] : "未指定"
  const findings = input.conclusions ?? []
  const caveats = [
    ...new Set([
      ...(input.extraCaveats ?? []),
      ...input.dataset.warnings,
      ...input.metrics.flatMap((metric) => metric.caveats.map((item) => `${metric.code} ${item}`)),
      ...input.drafts.flatMap((draft) => draft.caveats),
    ]),
  ]
  const assumptions = [...new Set(input.drafts.flatMap((draft) => draft.assumptions))]
  const metricRows = input.metrics.map((metric) => [
    cell(metric.name),
    cell(metric.code),
    cell(metric.caliber),
    cell(metric.unit),
    cell(metric.timeField),
    cell(metric.sourceFields.map((field) => field.display).join("、")),
  ])
  const sqlBlocks = input.drafts
    .filter((draft) => draft.sql)
    .flatMap((draft) => [`### ${draft.metricCodes.join("、") || "查询草案"}`, "", "```sql", draft.sql as string, "```", ""])

  return [
    `# 数据分析报告 ${input.runId}`,
    "",
    `- 问题：${input.question}`,
    `- 分析类型：${typeTitle}`,
    `- 生成时间：${input.createdAt}`,
    "",
    ...section("1. 问题与范围", [
      `- 问题原文：${input.question}`,
      `- 分析类型：${typeTitle}`,
      "- 范围：仅基于本体发布快照的指标口径与来源字段；本套件没有 SQL 执行通道。",
    ]),
    ...section("2. 数据版本", [
      `- 快照：${input.dataset.snapshotId} / instanceVersion ${cell(input.dataset.instanceVersion)}`,
      `- 发布版本：${cell(input.dataset.releaseVersion)}`,
      `- 数据集状态：${input.dataset.status}（完整性 ${input.dataset.integrity}，门禁 ${input.dataset.gating}，来源 ${input.dataset.resolvedBy}）`,
      `- 未验证范围：${input.dataset.unverifiedScope.length > 0 ? input.dataset.unverifiedScope.join("、") : "无"}`,
    ]),
    ...section(
      "3. 指标口径",
      metricRows.length > 0
        ? [
            renderTable(
              ["指标", "编码", "口径", "单位", "时间字段", "来源列"],
              metricRows,
            ),
            "",
          ]
        : ["本次未解析到任何指标。"],
    ),
    ...section(
      "4. 查询草案（未执行）",
      input.drafts.length > 0
        ? [
            "> 以下 SQL 仅为只读草案，未在任何引擎执行；结果需回到平台查询后回填。",
            "",
            ...sqlBlocks,
            ...(input.drafts.some((draft) => !draft.sql)
              ? ["部分指标无法自动生成 SQL，原因见第 6 章。", ""]
              : []),
          ]
        : ["本次没有生成查询草案。"],
    ),
    ...section(
      "5. 结论",
      findings.length > 0
        ? [...findings.map((item) => `- ${item}`), "", "> 结论需在查询结果回填后才能量化；当前仅为口径与草案级结论。"]
        : ["未形成数据结论：本套件不执行查询，也没有可引用的执行结果。", "", "请在平台执行第 4 章草案并回填结果后再下结论。"],
    ),
    ...section("6. 缺口与假设", [
      ...(caveats.length > 0 ? caveats.map((item) => `- ${item}`) : []),
      ...(assumptions.length > 0 ? assumptions.map((item) => `- 假设：${item}`) : []),
      ...(caveats.length === 0 && assumptions.length === 0 ? ["- 无。"] : []),
    ]),
  ].join("\n")
}
