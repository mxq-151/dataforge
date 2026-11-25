/** 本体视图 → 9 章 Markdown。纯函数：同样输入必得同样输出（不引入时间以外的随机量）。 */
import { renderTable } from "../../shared/lib/table"
import type { OntologyDataset } from "../../shared/lib/dataset"
import { CHAPTERS, PLACEHOLDER_NEED_INPUT, categoryLabel, QUESTION_CATEGORIES, type QuestionCategory } from "./constants"
import { datasetGaps, displayTargets, type DomainView, type QuestionView } from "./model"

export type RenderedChapter = { id: number; title: string; lines: string[] }

const EMPTY = "（本体中暂无该类实体）"

function cell(value: unknown): string {
  if (value === null || value === undefined) return "—"
  const text = String(value).trim()
  return text === "" ? "—" : text
}

function displayIds(dataset: OntologyDataset, ids: string[]): string {
  if (ids.length === 0) return "—"
  return displayTargets(dataset, ids).join("、")
}

function computationText(kind: string, agg?: string, formula?: string): string {
  if (kind === "agg") return agg ?? "agg"
  if (kind === "derived" || kind === "expr") return formula ? `${kind}（${formula}）` : kind
  if (kind === "unknown" && formula) return `formula（${formula}）`
  return "未声明"
}

function chapter1(view: DomainView, dataset: OntologyDataset): string[] {
  const lines: string[] = []
  if (view.description) {
    lines.push(view.description, "")
  }
  lines.push(
    `- 主题域：${view.name}（域码 ${view.code}${view.db ? `，库 ${view.db}` : ""}）`,
    `- 数据版本：snapshot \`${dataset.snapshotId}\` / instanceVersion ${cell(dataset.instanceVersion)} / release ${cell(dataset.releaseVersion)}`,
    `- 数据状态：${dataset.status}（快照完整性 ${dataset.integrity}，manifest 门禁 ${dataset.gating}）`,
  )
  if (view.weak) lines.push(`- 域归属：weak（${view.weakReasons.join("；") || "生成期未给出原因"}）`)
  lines.push("")

  if (view.goals.length === 0) {
    lines.push("本体中尚未登记业务目标（BusinessGoal），无法给出需求背景与使用对象。", "")
    return lines
  }
  lines.push(
    renderTable(
      ["编号", "业务目标", "说明", "使用对象", "决策场景"],
      view.goals.map((goal) => [
        cell(goal.code),
        cell(goal.name),
        cell(goal.description),
        cell(goal.users?.join("、")),
        cell(goal.scenarios?.join("、")),
      ]),
    ),
    "",
  )
  return lines
}

function chapter2(view: DomainView, dataset: OntologyDataset): string[] {
  if (view.scenes.length === 0) {
    return ["本体中尚未登记可分析场景（AnalyticScene），本章无法给出场景清单。", ""]
  }
  return [
    renderTable(
      ["编号", "分析场景", "说明", "支撑目标", "涉及维度"],
      view.scenes.map((scene) => [
        cell(scene.code),
        cell(scene.name),
        cell(scene.description),
        displayIds(dataset, scene.goalIds),
        displayIds(dataset, scene.dimensionIds),
      ]),
    ),
    "",
  ]
}

function chapter3(view: DomainView, dataset: OntologyDataset): string[] {
  if (view.metrics.length === 0) {
    return ["本体中该主题域没有指标（Metric），本章无法给出数据指标。", ""]
  }
  const lines: string[] = []
  lines.push(
    renderTable(
      ["指标名称", "实例 ID", "口径", "聚合方式", "来源列（fromField）", "单位", "维度", "更新频率"],
      view.metrics.map((metric) => [
        cell(metric.name),
        `\`${metric.id}\``,
        cell(metric.caliber),
        cell(computationText(metric.computation.kind, metric.computation.agg, metric.computation.formula)),
        cell(metric.sourceFields.map((field) => field.display).join("、")),
        cell(metric.unit),
        cell(metric.dimensions.map((dimension) => dimension.name).join("、")),
        cell(metric.refresh),
      ]),
    ),
    "",
  )

  // v0.4：ratio 已移除，跨表除法由 expr 承载——列出含除法的表达式指标的除零语义。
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

  const derived = view.metrics.filter((metric) => metric.computation.kind === "derived")
  if (derived.length > 0) {
    lines.push("### 派生指标", "")
    for (const metric of derived) {
      lines.push(
        `- ${metric.name}：派生自 ${displayIds(dataset, metric.computation.derivedFrom ?? [])}；计算式 ${cell(metric.computation.formula)}`,
      )
    }
    lines.push("")
  }

  const sla = view.metrics.filter((metric) => metric.sla)
  if (sla.length > 0) {
    lines.push(
      "### 指标级 SLA",
      "",
      renderTable(["指标", "SLA"], sla.map((metric) => [cell(metric.name), cell(metric.sla)])),
      "",
    )
  }

  const grain = view.metrics.filter((metric) => metric.grain || metric.timeField)
  if (grain.length > 0) {
    lines.push(
      "### 统计粒度与时间字段",
      "",
      renderTable(
        ["指标", "粒度", "时间字段"],
        grain.map((metric) => [cell(metric.name), cell(metric.grain), cell(metric.timeField)]),
      ),
      "",
    )
  }
  return lines
}

function chapter4(view: DomainView): string[] {
  if (view.tables.length === 0) {
    return ["该主题域没有包含任何来源表（contains），无法给出数据范围。", ""]
  }
  const lines: string[] = []
  lines.push(
    renderTable(
      ["来源表", "表类型", "说明", "字段数"],
      view.tables.map((table) => [cell(table.display), cell(table.kind), cell(table.comment), String(table.fields.length)]),
    ),
    "",
  )
  for (const table of view.tables) {
    lines.push(
      `### ${table.display}${table.kind ? `（${table.kind}）` : ""}`,
      "",
      table.comment ? `${table.comment}\n` : "",
      table.fields.length === 0
        ? "（该表没有 SourceField 实体）"
        : renderTable(
            ["字段", "类型", "可空", "说明"],
            table.fields.map((field) => [
              cell(field.column),
              cell(field.type),
              field.nullable === undefined ? "—" : field.nullable ? "是" : "否",
              cell(field.comment),
            ]),
          ),
      "",
    )
  }
  lines.push("### 加工步骤", "", PLACEHOLDER_NEED_INPUT, "")
  return lines
}

function chapter5(view: DomainView): string[] {
  const lines: string[] = []
  if (view.timeRequirements.length === 0) {
    lines.push("本体中未登记域级时效要求（TimeRequirement）。", "")
  } else {
    lines.push(
      renderTable(
        ["编号", "产出时限", "更新频率", "最大延迟", "说明"],
        view.timeRequirements.map((item) => [
          cell(item.code ?? item.id),
          cell(item.deadline),
          cell(item.refresh),
          cell(item.latency),
          cell(item.description),
        ]),
      ),
      "",
    )
  }
  const refreshes = view.metrics.filter((metric) => metric.refresh)
  if (refreshes.length > 0) {
    lines.push(
      "指标级更新频率（仅供对齐，不替代域级时效要求）：",
      "",
      renderTable(
        ["指标", "更新频率", "SLA"],
        refreshes.map((metric) => [cell(metric.name), cell(metric.refresh), cell(metric.sla)]),
      ),
      "",
    )
  }
  return lines
}

function chapter6(view: DomainView, dataset: OntologyDataset): string[] {
  const lines: string[] = []
  if (view.deliveryObjects.length === 0) {
    lines.push("本体中尚未登记交付对象（DeliveryObject）。", "")
  } else {
    lines.push(
      renderTable(
        ["编号", "交付对象", "分层", "说明", "物化指标"],
        view.deliveryObjects.map((item) => [
          cell(item.code),
          cell(item.name),
          cell(item.layer),
          cell(item.description),
          displayIds(dataset, item.metricIds),
        ]),
      ),
      "",
    )
  }
  lines.push("### 使用方", "", PLACEHOLDER_NEED_INPUT, "")
  return lines
}

function chapter7(view: DomainView, dataset: OntologyDataset): string[] {
  const lines: string[] = []
  if (view.qualityRules.length === 0) {
    lines.push("本体中该主题域没有质量检查规则（QualityRule）。", "")
  } else {
    lines.push(
      renderTable(
        ["规则类型", "级别", "作用对象", "失败处置", "说明"],
        view.qualityRules.map((rule) => [
          cell(rule.ruleType),
          cell(rule.severity),
          displayIds(dataset, rule.targetIds),
          cell(rule.remediation.action),
          cell(rule.description),
        ]),
      ),
      "",
    )
    const missing = view.qualityRules.filter((rule) => !rule.remediation.action)
    if (missing.length > 0) {
      lines.push(
        `以下 ${missing.length} 条规则未声明失败处置（remediation），按不可执行处理：${missing
          .map((rule) => rule.ruleType ?? rule.id)
          .join("、")}`,
        "",
      )
    }
  }
  const manifest = dataset.manifest
  if (manifest && (manifest.gate.shapesUnknown || manifest.unverifiedScope.length > 0)) {
    lines.push(
      "### 质量摘要缺口",
      "",
      `- shapes 校验：${manifest.gate.shapesUnknown ? "未执行（shapes 缺失）" : "已执行"}`,
      `- 未验证实体：${manifest.unverifiedScope.length} 个`,
      "",
    )
  }
  return lines
}

function chapter8(view: DomainView, dataset: OntologyDataset): string[] {
  if (view.acceptance.length === 0) {
    return ["本体中该主题域没有验收项（AcceptanceItem）。", ""]
  }
  return [
    renderTable(
      ["编号", "验收项", "门槛", "优先级", "覆盖指标"],
      view.acceptance.map((item) => [
        cell(item.code),
        cell(item.name),
        cell(item.threshold ?? item.criterion),
        cell(item.priority),
        displayIds(dataset, item.metricIds),
      ]),
    ),
    "",
  ]
}

function questionLine(question: QuestionView, dataset: OntologyDataset): string {
  const flags = [question.blocking ? "【阻断】" : "", question.owner ? `（负责人：${question.owner}）` : ""].join("")
  const code = question.code ? `[${question.code}] ` : ""
  const affects = question.affects.length > 0 ? `；影响：${displayIds(dataset, question.affects)}` : ""
  return `- ${flags}${code}${question.question}${affects}`
}

function chapter9(view: DomainView, dataset: OntologyDataset): string[] {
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
    ...datasetGaps(dataset).map((gap) => ({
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
      lines.push(questionLine(question, dataset))
    }
    lines.push("")
  }
  return lines
}

export function renderChapters(view: DomainView, dataset: OntologyDataset): RenderedChapter[] {
  const builders: Record<number, () => string[]> = {
    1: () => chapter1(view, dataset),
    2: () => chapter2(view, dataset),
    3: () => chapter3(view, dataset),
    4: () => chapter4(view),
    5: () => chapter5(view),
    6: () => chapter6(view, dataset),
    7: () => chapter7(view, dataset),
    8: () => chapter8(view, dataset),
    9: () => chapter9(view, dataset),
  }
  return CHAPTERS.map((chapter) => ({
    id: chapter.id,
    title: chapter.title,
    lines: builders[chapter.id](),
  }))
}

export function renderDomainDoc(
  view: DomainView,
  dataset: OntologyDataset,
  options: { generatedAt?: string } = {},
): string {
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const header = [
    `# ${view.name} 开发需求`,
    "",
    `> 生成方式：dataforge 本体发布快照只读投影（req-doc 2.0，不写回本体）  `,
    `> 数据版本：snapshot \`${dataset.snapshotId}\` / instanceVersion ${cell(dataset.instanceVersion)} / release ${cell(dataset.releaseVersion)}  `,
    `> 数据状态：${dataset.status}（快照完整性 ${dataset.integrity}，manifest 门禁 ${dataset.gating}，来源 ${dataset.resolvedBy}）  `,
    `> 生成时间：${generatedAt}`,
    "",
  ]
  if (dataset.status !== "ok") {
    header.push(
      `> 注意：本次快照未达到 ok 状态，未验证/未覆盖范围见第 9 章；下游不得据此宣称已全量校验。`,
      "",
    )
  }
  const sections = renderChapters(view, dataset).map((chapter) => [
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
