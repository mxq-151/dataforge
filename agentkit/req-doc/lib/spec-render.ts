/**
 * 由 requirement-spec.json 渲染 9 章需求文档骨架（spec 是唯一事实源）。
 *
 * 与旧的 render.ts（由本体视图渲染）并存：有 spec 时必须走本模块，保证文档表格行与
 * spec 条目一一对应、锚点 ID 唯一、表头/章节固定，供 req-validate 做机械漂移检测。
 */
import { renderTable } from "../../shared/lib/table"
import { CHAPTERS, KIT_VERSION, PLACEHOLDER_NEED_INPUT, categoryLabel, normalizeCategory, QUESTION_CATEGORIES } from "./constants"
import type { ReqSpec } from "./spec"

export type SpecRenderOptions = {
  /** specHash 在渲染前已计算；不传则从 trace 读取。 */
  specHash?: string
  generatedAt?: string
  /** 文档标题使用的业务名；缺省取 requirement.businessName。 */
  domainName?: string
}

export type SpecChapter = { id: number; title: string; lines: string[] }

function cell(value: unknown): string {
  const text = value === undefined || value === null ? "" : String(value)
  const cleaned = text.replace(/\|/g, "／").replace(/\r?\n/g, " ").trim()
  return cleaned === "" ? "—" : cleaned
}

function listCell(values: unknown[] | undefined): string {
  return values && values.length > 0 ? values.map(cell).join("、") : "—"
}

function computationText(spec: ReqSpec["metrics"][number]): string {
  const computation = spec.computation
  if (computation.kind === "agg") return `${computation.fn ?? "agg"}（agg）`
  return `${computation.kind}（${computation.formula ?? "未声明"}）`
}

function metricIdCell(spec: ReqSpec["metrics"][number]): string {
  if (spec.assetId) return `\`${spec.assetId}\``
  if (spec.proposedId) return `\`${spec.proposedId}\`（拟新增）`
  return "—"
}

function chapter1(spec: ReqSpec): string[] {
  const lines: string[] = []
  lines.push(
    `- 需求标题：${cell(spec.requirement.title)}`,
    `- 业务域：${listCell([spec.requirement.businessName, ...spec.requirement.domainCodes])}`,
    `- 需求提出方：${cell(spec.requirement.requestedBy)}`,
    "",
    "用户需求原文：",
    "",
    spec.requirement.userRequirement
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n"),
    "",
    `业务目标与使用对象：${PLACEHOLDER_NEED_INPUT}`,
  )
  return lines
}

function chapter2(spec: ReqSpec): string[] {
  const lines: string[] = []
  if (spec.dimensions.length > 0) {
    lines.push(
      "### 分析维度",
      "",
      renderTable(
        ["维度码", "维度", "枚举值", "解析状态"],
        spec.dimensions.map((dimension) => [
          cell(dimension.code),
          cell(dimension.name),
          listCell(dimension.enumValues),
          cell(dimension.resolution),
        ]),
      ),
      "",
    )
  }
  const deliveryMetrics = spec.delivery.flatMap((item) => item.metrics)
  lines.push(
    "### 可分析场景",
    "",
    `本章共 ${spec.dimensions.length} 个分析维度，${deliveryMetrics.length} 个可分析指标。`,
    "",
    `分析场景与业务实体/关系：${PLACEHOLDER_NEED_INPUT}`,
  )
  return lines
}

function chapter3(spec: ReqSpec): string[] {
  if (spec.metrics.length === 0) {
    return ["本章共 0 个指标。", "", "本次需求未声明指标定义，需在需求确认后补充。"]
  }
  const lines: string[] = [`本章共 ${spec.metrics.length} 个指标。`, ""]
  lines.push(
    renderTable(
      ["编号", "指标", "指标类型", "资产/提议 ID", "口径", "计算方式", "来源表", "来源列", "单位", "时间绑定", "更新频率", "校验"],
      spec.metrics.map((metric) => [
        metric.id,
        cell(metric.name),
        cell(metric.indicatorKind),
        metricIdCell(metric),
        cell(metric.caliber),
        cell(computationText(metric)),
        cell(metric.source.table),
        listCell(metric.source.fields),
        cell(metric.unit),
        cell(
          [metric.timeBinding.eventTimeField, metric.timeBinding.grain, metric.timeBinding.partitionField]
            .filter(Boolean)
            .join(" / "),
        ),
        cell(metric.refresh),
        cell(metric.validation.status),
      ]),
    ),
    "",
  )
  const divisions = spec.metrics.filter((metric) => (metric.computation.formula ?? "").includes("/"))
  if (divisions.length > 0) {
    lines.push("### 含除法的表达式指标（除零语义）", "")
    for (const metric of divisions) {
      lines.push(
        `- ${metric.id} ${metric.name}：${cell(metric.computation.formula)}；空值处理：${cell(metric.computation.nullHandling)}`,
      )
    }
    lines.push("")
  }
  lines.push(`口径解读与计算示例：${PLACEHOLDER_NEED_INPUT}`)
  return lines
}

function chapter4(spec: ReqSpec): string[] {
  const tables = [...new Set(spec.metrics.map((metric) => metric.source.table).filter(Boolean))]
  const lines: string[] = []
  lines.push(
    `本章共 ${spec.cleaningRules.length} 条清洗规则，覆盖 ${tables.length} 张来源表。`,
    "",
  )
  if (tables.length > 0) {
    lines.push(
      "### 数据范围（来源表）",
      "",
      renderTable(
        ["来源表", "来源字段", "支撑指标"],
        tables.map((table) => {
          const fields = [...new Set(spec.metrics.filter((metric) => metric.source.table === table).flatMap((metric) => metric.source.fields))]
          const refs = spec.metrics.filter((metric) => metric.source.table === table).map((metric) => metric.id)
          return [cell(table), listCell(fields), listCell(refs)]
        }),
      ),
      "",
    )
  }
  if (spec.cleaningRules.length > 0) {
    lines.push(
      "### 数据清洗规则",
      "",
      renderTable(
        ["编号", "规则编码", "阶段", "动作", "目标表", "目标字段", "范围", "参数", "幂等", "物化", "校验"],
        spec.cleaningRules.map((rule) => [
          rule.id,
          cell(rule.ruleCode),
          cell(rule.phase),
          cell(rule.action),
          cell(rule.target.table),
          listCell(rule.target.fields),
          cell(rule.scope),
          cell(JSON.stringify(rule.params ?? {})),
          cell(rule.idempotency),
          cell(rule.materialization),
          cell(rule.validation.status),
        ]),
      ),
      "",
    )
  }
  lines.push(`加工步骤与血缘说明：${PLACEHOLDER_NEED_INPUT}`)
  return lines
}

function chapter5(spec: ReqSpec): string[] {
  const lines: string[] = [`本章共 ${spec.freshness.length} 条时效要求。`, ""]
  if (spec.freshness.length > 0) {
    lines.push(
      renderTable(
        ["编号", "适用对象", "更新频率", "产出时限", "最大延迟(分钟)", "分区字段", "依赖任务", "校验"],
        spec.freshness.map((item) => [
          item.id,
          item.appliesTo.map((target) => `${target.kind}:${target.ref}`).join("、") || "—",
          cell(item.refresh),
          cell(item.latencyText || `${item.latency.target} ${item.latency.deadlineLocalTime}`),
          cell(item.latency.maxDelayMinutes),
          cell(item.partitionField),
          listCell(item.dependsOnTasks),
          cell(item.validation.status),
        ]),
      ),
      "",
    )
  }
  lines.push(`调度建议与 SLA：${PLACEHOLDER_NEED_INPUT}`)
  return lines
}

function chapter6(spec: ReqSpec): string[] {
  const lines: string[] = [`本章共 ${spec.delivery.length} 个交付对象。`, ""]
  if (spec.delivery.length > 0) {
    lines.push(
      renderTable(
        ["编号", "交付对象", "状态", "分层", "承载表", "支撑指标", "校验"],
        spec.delivery.map((item) => [
          item.id,
          cell(item.name),
          cell(item.status),
          cell(item.layerCode),
          listCell(item.deliveredTables),
          listCell(item.metrics),
          cell(item.validation.status),
        ]),
      ),
      "",
    )
  }
  lines.push(`使用方与交付方式：${PLACEHOLDER_NEED_INPUT}`)
  return lines
}

function chapter7(spec: ReqSpec): string[] {
  const lines: string[] = [`本章共 ${spec.qualityRules.length} 条质检规则。`, ""]
  if (spec.qualityRules.length > 0) {
    lines.push(
      renderTable(
        ["编号", "规则类型", "目标", "严重级别", "表达式/阈值", "补救动作", "触发方式", "校验"],
        spec.qualityRules.map((rule) => [
          rule.id,
          cell(rule.ruleType),
          rule.targets.map((target) => `${target.kind}:${target.assetId ?? target.ref ?? "—"}`).join("、") || "—",
          cell(rule.severity),
          cell(rule.expression ?? rule.threshold),
          cell(rule.remediation),
          cell(rule.trigger),
          cell(rule.validation.status),
        ]),
      ),
      "",
    )
  }
  lines.push(`质量检查阈值与升级路径：${PLACEHOLDER_NEED_INPUT}`)
  return lines
}

function chapter8(spec: ReqSpec): string[] {
  const lines: string[] = [`本章共 ${spec.acceptance.length} 条验收项。`, ""]
  if (spec.acceptance.length > 0) {
    lines.push(
      renderTable(
        ["编号", "验收项", "目标", "优先级", "验证方式", "负责人", "覆盖指标", "覆盖交付", "校验"],
        spec.acceptance.map((item) => [
          item.id,
          cell(item.criterion),
          cell(item.target),
          cell(item.priority),
          cell(item.verification),
          cell(item.owner),
          listCell(item.metrics),
          listCell(item.delivery),
          cell(item.validation.status),
        ]),
      ),
      "",
    )
  }
  lines.push(`验收流程与责任分工：${PLACEHOLDER_NEED_INPUT}`)
  return lines
}

function chapter9(spec: ReqSpec): string[] {
  const notes = new Map<string, string[]>()
  const addNote = (component: string, message: string) => {
    const bucket = notes.get(component) ?? []
    bucket.push(message)
    notes.set(component, bucket)
  }
  for (const section of ["metrics", "cleaningRules", "qualityRules", "freshness", "delivery"] as const) {
    for (const entry of spec[section] as Array<{ id: string; validation: { notes: string[]; status: string } }>) {
      for (const note of entry.validation.notes ?? []) addNote(entry.id, note)
    }
  }
  const blocking = spec.openQuestions.filter((item) => item.blocking && (item.status ?? "open") === "open")
  const lines: string[] = [
    `本章共 ${spec.openQuestions.length} 条待确认问题，其中阻断 ${blocking.length} 条。`,
    "",
  ]
  if (spec.openQuestions.length === 0 && notes.size === 0) {
    lines.push("本期无待确认问题。")
    return lines
  }
  const byCategory = new Map<string, typeof spec.openQuestions>()
  for (const item of spec.openQuestions) {
    const category = normalizeCategory(item.category)
    const bucket = byCategory.get(category) ?? []
    bucket.push(item)
    byCategory.set(category, bucket)
  }
  for (const category of QUESTION_CATEGORIES) {
    const bucket = byCategory.get(category)
    if (!bucket || bucket.length === 0) continue
    lines.push(`### ${categoryLabel(category)}`, "")
    for (const item of bucket) {
      lines.push(
        `- ${item.id}${item.blocking ? "【阻断】" : ""}${item.question}${
          item.affects.length > 0 ? `；影响：${item.affects.join("、")}` : ""
        }${item.impact ? `；影响面：${item.impact}` : ""}${item.status ? `；状态：${item.status}` : ""}`,
      )
    }
    lines.push("")
  }
  if (notes.size > 0) {
    lines.push("### 校验提示", "")
    for (const [id, messages] of notes) {
      for (const message of messages) lines.push(`- ${id}：${message}`)
    }
    lines.push("")
  }
  return lines
}

export function renderSpecChapters(spec: ReqSpec): SpecChapter[] {
  const builders: Record<number, () => string[]> = {
    1: () => chapter1(spec),
    2: () => chapter2(spec),
    3: () => chapter3(spec),
    4: () => chapter4(spec),
    5: () => chapter5(spec),
    6: () => chapter6(spec),
    7: () => chapter7(spec),
    8: () => chapter8(spec),
    9: () => chapter9(spec),
  }
  return CHAPTERS.map((chapter) => ({ id: chapter.id, title: chapter.title, lines: builders[chapter.id]() }))
}

/** 文档头（标题 + 规格指纹块）；repair 后 scope=header 的部分重渲染只替换这一段。 */
export function renderSpecHeader(spec: ReqSpec, options: SpecRenderOptions = {}): string[] {
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const domainName = options.domainName ?? spec.requirement.businessName ?? "待定"
  const specHash = options.specHash ?? spec.trace.specHash ?? "sha256:（待计算）"
  return [
    `# ${domainName} 开发需求`,
    "",
    `> 规格：\`requirement-spec.json\` specId=\`${spec.specId}\` specVersion=${spec.specVersion} specHash=\`${specHash}\`  `,
    `> 清单指纹：contentHash \`${spec.binding.contentHash}\`  `,
    `> 生成方式：dataforge 本体只读投影（req-doc ${KIT_VERSION}）  `,
    "> 本次运行固定使用开始时的发布版（不随平台新发布切换）  ",
    `> 生成时间：${generatedAt}`,
    "",
  ]
}

export function renderSpecDoc(spec: ReqSpec, options: SpecRenderOptions = {}): string {
  const header = renderSpecHeader(spec, options)
  const sections = renderSpecChapters(spec).map((chapter) => [`## ${chapter.id}. ${chapter.title}`, "", ...chapter.lines])
  return [...header, ...sections.flat()].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n"
}
