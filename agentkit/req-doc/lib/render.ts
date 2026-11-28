/** 本体模型视图 → 9 章 Markdown。纯函数：同样输入必得同样输出（不引入时间以外的随机量）。 */
import { renderTable } from "../../shared/lib/table"
import { CHAPTERS, KIT_VERSION, PLACEHOLDER_NEED_INPUT, categoryLabel, QUESTION_CATEGORIES, type QuestionCategory } from "./constants"
import type { DocView, QuestionView } from "./model"
import type { OntologyModel } from "./assets-load"

export type RenderedChapter = { id: number; title: string; lines: string[] }

const EMPTY = "（本体清单中暂无该类信息）"

function cell(value: unknown): string {
  if (value === null || value === undefined) return "—"
  const text = String(value).trim()
  return text === "" ? "—" : text
}

function computationText(kind: string, agg?: string, formula?: string): string {
  if (kind === "agg") return agg ?? "agg"
  if (kind === "derived" || kind === "expr") return formula ? `${kind}（${formula}）` : kind
  if (kind === "unknown" && formula) return `formula（${formula}）`
  return "未声明"
}

function fieldCell(field: DocView["tables"][number]["fields"][number]): string[] {
  const flags: string[] = []
  if (field.isPrimaryKey) flags.push("PK")
  if (field.isPartition) flags.push("分区")
  if (field.referencedTable) flags.push(`FK→${field.referencedTable}${field.referencedColumn ? `.${field.referencedColumn}` : ""}`)
  return [
    cell(field.column),
    cell(field.type),
    field.nullable === undefined ? "—" : field.nullable ? "是" : "否",
    [flags.join("，"), cell(field.comment)].filter((item) => item !== "—").join("；") || "—",
  ]
}

function chapter1(view: DocView): string[] {
  const lines: string[] = []
  if (view.domains.length === 0) {
    lines.push("本体平台尚未登记业务域，业务归属需在对话中确认后补写。", "")
  } else {
    lines.push(
      renderTable(
        ["域码", "业务域", "说明"],
        view.domains.map((domain) => [cell(domain.code), cell(domain.name), cell(domain.description)]),
      ),
      "",
    )
  }
  lines.push("业务目标与使用对象：", PLACEHOLDER_NEED_INPUT, "")
  return lines
}

function chapter2(view: DocView): string[] {
  if (view.processes.length === 0) {
    return ["本体平台尚未登记业务过程，本章按用户需求拟写分析场景并标注待确认。", ""]
  }
  return [
    renderTable(
      ["过程码", "业务过程", "说明", "所属业务域", "产出指标"],
      view.processes.map((process) => [
        cell(process.code),
        cell(process.name),
        cell(process.description),
        cell(process.domainCodes.join("、")),
        cell(process.producesMetrics.join("、")),
      ]),
    ),
    "",
  ]
}

function chapter3(view: DocView): string[] {
  if (view.metrics.length === 0) {
    return ["本体清单中没有已发布指标（Metric）。推送需求文档后，后端会按需求生成指标定义提案（approval 待签核）。", ""]
  }
  const lines: string[] = []
  lines.push(
    renderTable(
      ["指标名称", "资产 ID", "口径", "计算方式", "来源表", "来源列", "单位", "更新频率"],
      view.metrics.map((metric) => [
        cell(metric.name),
        `\`${metric.id}\``,
        cell(metric.caliber),
        cell(computationText(metric.computation.kind, metric.computation.agg, metric.computation.formula)),
        cell(metric.sourceTable),
        cell(metric.sourceFields.join("、")),
        cell(metric.unit),
        cell(metric.refresh),
      ]),
    ),
    "",
  )

  const divisions = view.metrics.filter(
    (metric) => metric.computation.kind === "expr" && (metric.computation.formula ?? "").includes("/"),
  )
  if (divisions.length > 0) {
    lines.push("### 含除法的表达式指标（除零语义）", "")
    for (const metric of divisions) {
      lines.push(
        `**${metric.name}（\`${metric.id}\`）**`,
        "",
        `- 计算式：${cell(metric.computation.formula)}`,
        `- 操作数：${cell(Object.keys(metric.computation.operands ?? {}).join("、"))}`,
        `- 空值处理：${cell(metric.computation.nullHandling)}`,
        "",
      )
    }
  }

  const grain = view.metrics.filter((metric) => metric.grain || metric.timeField)
  if (grain.length > 0) {
    lines.push(
      "### 统计粒度与时间字段",
      "",
      renderTable(
        ["指标", "粒度", "时间字段", "可加性"],
        grain.map((metric) => [cell(metric.name), cell(metric.grain), cell(metric.timeField), cell(metric.additivity)]),
      ),
      "",
    )
  }
  return lines
}

function chapter4(view: DocView): string[] {
  if (view.tables.length === 0) {
    return ["本次装载没有库表（SourceEntity），无法给出数据范围。", ""]
  }
  const lines: string[] = []
  const byDb = new Map<string, DocView["tables"]>()
  for (const table of view.tables) {
    const key = table.db ?? "（未分组）"
    const bucket = byDb.get(key) ?? []
    bucket.push(table)
    byDb.set(key, bucket)
  }
  for (const [db, tables] of byDb) {
    lines.push(`### 库 ${db}`, "")
    lines.push(
      renderTable(
        ["来源表", "表类型", "说明", "字段数"],
        tables.map((table) => [cell(table.display), cell(table.kind), cell(table.comment), String(table.fields.length)]),
      ),
      "",
    )
    for (const table of tables) {
      lines.push(
        `#### ${table.display}${table.kind ? `（${table.kind}）` : ""}`,
        "",
        table.comment ? `${table.comment}\n` : "",
        table.fields.length === 0
          ? "（该表没有字段信息，可在平台「库表信息」手动补录）"
          : renderTable(["字段", "类型", "可空", "说明（含主键/外键标注）"], table.fields.map(fieldCell)),
        "",
      )
    }
  }

  if (view.tasks.length > 0) {
    lines.push("### 现有加工任务拓扑（DataTask）", "")
    lines.push(
      renderTable(
        ["任务", "读取表", "写出表", "依赖任务"],
        view.tasks.map((task) => [
          cell(task.jobId ? `${task.jobId.namespace ?? ""}/${task.jobId.jobName ?? ""}` : task.id),
          cell(task.reads.join("、")),
          cell(task.writes.join("、")),
          cell(task.dependsOn.join("、")),
        ]),
      ),
      "",
    )
  }
  lines.push("### 加工步骤", "", PLACEHOLDER_NEED_INPUT, "")
  return lines
}

function chapter5(view: DocView): string[] {
  const lines: string[] = []
  const refreshes = view.metrics.filter((metric) => metric.refresh)
  if (refreshes.length === 0) {
    lines.push("本体指标未声明更新频率（refresh）；时效要求需按用户需求补写。", "")
  } else {
    lines.push(
      "指标级更新频率（汇总为调度建议）：",
      "",
      renderTable(
        ["指标", "更新频率", "SLA"],
        refreshes.map((metric) => [cell(metric.name), cell(metric.refresh), cell(metric.sla)]),
      ),
      "",
    )
  }
  const scheduled = view.tasks.filter((task) => task.reads.length > 0 || task.writes.length > 0)
  if (scheduled.length > 0) {
    lines.push("现有任务调度（来源 DataTask 拓扑，仅作时效对齐参考）：", "")
    lines.push(
      renderTable(
        ["任务", "读取表", "写出表"],
        scheduled.map((task) => [
          cell(task.jobId ? String(task.jobId.jobName ?? task.id) : task.id),
          cell(task.reads.join("、")),
          cell(task.writes.join("、")),
        ]),
      ),
      "",
    )
  }
  lines.push("产出时限与最大延迟：", PLACEHOLDER_NEED_INPUT, "")
  return lines
}

function chapter6(): string[] {
  return ["交付对象与使用方需按用户需求补写（本体不再登记 DeliveryObject）。", "", "### 使用方", "", PLACEHOLDER_NEED_INPUT, ""]
}

function chapter7(view: DocView): string[] {
  const lines: string[] = []
  if (view.cleaningRules.length === 0) {
    lines.push("本体清单中没有清洗规则（CleaningRule）；推送需求文档后，后端会按需求生成清洗规则提案（approval 待签核）。", "")
  } else {
    lines.push(
      renderTable(
        ["规则资产", "要点"],
        view.cleaningRules.map((rule) => [
          `\`${rule.id}\``,
          cell(summarizePayload(rule.payload)),
        ]),
      ),
      "",
    )
  }
  lines.push("质量检查要求（触发条件 / 兜底动作 / 升级路径）：", PLACEHOLDER_NEED_INPUT, "")
  return lines
}

function summarizePayload(payload: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(payload)) {
    if (value === null || value === undefined || value === "") continue
    const text = typeof value === "object" ? JSON.stringify(value) : String(value)
    parts.push(`${key}=${text.slice(0, 80)}`)
  }
  return parts.join("；").slice(0, 200) || EMPTY
}

function chapter8(): string[] {
  return ["优先级与验收标准需按用户需求补写（验收标准会随需求存后端，不进本体）。", "", PLACEHOLDER_NEED_INPUT, ""]
}

function questionLine(question: QuestionView): string {
  const flags = [question.blocking ? "【阻断】" : ""].join("")
  const code = question.code ? `[${question.code}] ` : ""
  const affects = question.affects.length > 0 ? `；影响：${question.affects.join("、")}` : ""
  return `- ${flags}${code}${question.question}${affects}`
}

function chapter9(view: DocView): string[] {
  const merged: QuestionView[] = [
    ...view.questions,
    ...view.gaps.map((gap) => ({
      code: gap.code,
      question: gap.question,
      category: gap.category,
      blocking: gap.blocking,
      affects: gap.affects,
      source: "derived" as const,
    })),
  ]
  const dedup = new Map<string, QuestionView>()
  for (const item of merged) {
    const key = `${item.category}|${item.question}`
    const existing = dedup.get(key)
    if (!existing || (item.blocking && !existing.blocking)) dedup.set(key, item)
  }
  const questions = [...dedup.values()]
  if (questions.length === 0) return ["本期无待确认问题。", ""]

  const lines: string[] = []
  const blocking = questions.filter((item) => item.blocking).length
  lines.push(`共 ${questions.length} 条待确认问题，其中阻断 ${blocking} 条。`, "")
  const byCategory = new Map<QuestionCategory, QuestionView[]>()
  for (const question of questions) {
    const bucket = byCategory.get(question.category) ?? []
    bucket.push(question)
    byCategory.set(question.category, bucket)
  }
  for (const category of QUESTION_CATEGORIES) {
    const bucket = byCategory.get(category)
    if (!bucket || bucket.length === 0) continue
    lines.push(`### ${categoryLabel(category)}`, "")
    for (const question of bucket.sort((a, b) => Number(b.blocking) - Number(a.blocking))) {
      lines.push(questionLine(question))
    }
    lines.push("")
  }
  return lines
}

export function renderChapters(view: DocView): RenderedChapter[] {
  const builders: Record<number, () => string[]> = {
    1: () => chapter1(view),
    2: () => chapter2(view),
    3: () => chapter3(view),
    4: () => chapter4(view),
    5: () => chapter5(view),
    6: () => chapter6(),
    7: () => chapter7(view),
    8: () => chapter8(),
    9: () => chapter9(view),
  }
  return CHAPTERS.map((chapter) => ({
    id: chapter.id,
    title: chapter.title,
    lines: builders[chapter.id](),
  }))
}

export function renderDocDoc(
  view: DocView,
  model: OntologyModel,
  options: { generatedAt?: string } = {},
): string {
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const filterParts = [
    model.filters?.keyword ? `keyword=${model.filters.keyword}` : null,
    model.filters?.database ? `database=${model.filters.database}` : null,
    model.filters?.cluster ? `cluster=${model.filters.cluster}` : null,
  ].filter(Boolean)
  // 检索口径进文档头：读者需要知道「这些表/指标是怎么被选中的」，而不是以为清单是全量。
  const retrieval = model.retrieval
  const retrievalLine =
    retrieval && retrieval.status !== "PINNED"
      ? `> 资源检索：${retrieval.terms.slice(0, 6).join("、") || "—"}（${retrieval.status}${retrieval.stale ? "，索引滞后" : ""}${retrieval.relaxed.length > 0 ? `，放宽 ${retrieval.relaxed.join("/")}` : ""}）  `
      : null
  const header = [
    `# ${view.dirName} 开发需求`,
    "",
    `> 生成方式：dataforge 本体生命周期清单只读投影（req-doc ${KIT_VERSION}，推送需求文档后由后端生成提案）  `,
    `> 状态修订：modelVersion \`${model.modelVersion}\` / manifestHash \`${cell(model.manifestHash)}\`  `,
    `> 清单发布时间：${cell(model.publishedAt)} / 清单条目 ${cell(model.entryCount)}  `,
    `> 装载范围：表 ${model.tables.length}/${model.tableTotal}${filterParts.length > 0 ? `（过滤：${filterParts.join("，")}）` : ""}，指标 ${model.metrics.length}/${model.metricTotal}，业务域 ${view.domains.length}，业务过程 ${view.processes.length}  `,
    ...(retrievalLine ? [retrievalLine] : []),
    `> 生成时间：${generatedAt}`,
    "",
  ]
  if (model.truncated || model.issues.some((issue) => issue.severity === "warning")) {
    header.push(
      `> 注意：本次装载存在截断或未完整读取的范围（见第 9 章），下游不得据此宣称已全量校验。`,
      "",
    )
  }
  const sections = renderChapters(view).map((chapter) => [
    `## ${chapter.id}. ${chapter.title}`,
    "",
    ...chapter.lines,
  ])
  return [...header, ...sections.flat()].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n"
}

/** 逐章切片，用于重复渲染时报告变更范围（不静默覆盖）。 */
export function splitChapters(markdown: string): Map<number, string> {
  const result = new Map<number, string>()
  const lines = markdown.split(/\r?\n/)
  let current: number | null = null
  let buffer: string[] = []
  const flush = () => {
    if (current !== null) result.set(current, buffer.join("\n").trim())
  }
  for (const line of lines) {
    const match = /^##\s+([1-9])\.\s+/.exec(line)
    if (match) {
      flush()
      current = Number(match[1])
      buffer = [line]
    } else if (current !== null) {
      buffer.push(line)
    }
  }
  flush()
  return result
}
