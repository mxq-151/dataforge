/**
 * 问数结果展示方案（data_present_result）：
 * data_run_sql 成功执行后，由 data-agent 提交右侧「问数结果」看板的视图与布局方案。
 *
 * - 每个视图通过 sql 引用当前会话已成功执行过的查询（按执行 ID 优先、SQL 文本其次匹配），
 *   工具不接收数据行，避免模型复制/篡改查询结果；
 * - 视图类型覆盖 table / bar / line / area / pie / scatter / kpi；
 * - layout 为 12 列网格：{x:0-11, y>=0, w:1-12, h:1-12}，x+w<=12，视图之间不得重叠；
 * - encoding 的列名必须来自对应查询结果 columns（结果含列信息时强校验）；
 * - 返回规范化后的展示方案（含权威 executedSql / executionId），前端据此渲染看板。
 */
import { defineTool, objSchema, str, arrayOf } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok } from "./presenters"
import { findExecutedQuery } from "./state"
import { asRecord, jsonLength, renderJson, SUMMARY_BUDGETS, truncateText, type RenderPart } from "./summary"

const VIEW_TYPES = ["table", "bar", "line", "area", "pie", "scatter", "kpi"] as const
type ViewType = (typeof VIEW_TYPES)[number]
const MAX_VIEWS = 12
const GRID_COLUMNS = 12
const MAX_LAYOUT_SPAN = 12

interface NormalizedLayout {
  x: number
  y: number
  w: number
  h: number
}

interface NormalizedEncoding {
  x?: string
  y?: string[]
  series?: string
  name?: string
  value?: string
  unit?: string
}

function fail(message: string): never {
  throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${message}`)
}

function toInt(value: unknown, label: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Math.trunc(Number(value))
  fail(`${label} 必须是整数`)
}

function normalizeLayout(raw: unknown, index: number): NormalizedLayout {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(`views[${index}].layout 必填，格式 {x, y, w, h}`)
  }
  const record = raw as Record<string, unknown>
  const x = toInt(record.x, `views[${index}].layout.x`)
  const y = toInt(record.y, `views[${index}].layout.y`)
  const w = toInt(record.w, `views[${index}].layout.w`)
  const h = toInt(record.h, `views[${index}].layout.h`)
  if (x < 0 || x >= GRID_COLUMNS) fail(`views[${index}].layout.x 必须在 0~${GRID_COLUMNS - 1} 之间`)
  if (y < 0) fail(`views[${index}].layout.y 不能小于 0`)
  if (w < 1 || w > GRID_COLUMNS) fail(`views[${index}].layout.w 必须在 1~${GRID_COLUMNS} 之间`)
  if (h < 1 || h > MAX_LAYOUT_SPAN) fail(`views[${index}].layout.h 必须在 1~${MAX_LAYOUT_SPAN} 之间`)
  if (x + w > GRID_COLUMNS) fail(`views[${index}].layout 超出 ${GRID_COLUMNS} 列网格（x + w 必须 <= ${GRID_COLUMNS}）`)
  return { x, y, w, h }
}

function normalizeEncoding(raw: unknown, index: number): NormalizedEncoding | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) fail(`views[${index}].encoding 必须是对象`)
  const record = raw as Record<string, unknown>
  const out: NormalizedEncoding = {}
  for (const key of ["x", "series", "name", "value", "unit"] as const) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) out[key] = value.trim()
  }
  const yRaw = record.y
  if (typeof yRaw === "string" && yRaw.trim()) {
    out.y = [yRaw.trim()]
  } else if (Array.isArray(yRaw)) {
    const list: string[] = []
    for (const item of yRaw) {
      if (typeof item === "string" && item.trim() && !list.includes(item.trim())) list.push(item.trim())
    }
    if (list.length > 0) out.y = list
  } else if (yRaw !== undefined && yRaw !== null) {
    fail(`views[${index}].encoding.y 必须是列名字符串数组`)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function assertColumn(columns: string[] | undefined, field: string, label: string, index: number): void {
  if (!columns || columns.length === 0) return
  if (!columns.includes(field)) {
    fail(`views[${index}].encoding.${label}（${field}）不在查询结果列中；可用列：${columns.join("、")}`)
  }
}

/** 按视图类型校验并补齐 encoding（必须使用查询结果真实列名）。 */
function canonicalEncoding(
  type: ViewType,
  encoding: NormalizedEncoding | undefined,
  columns: string[] | undefined,
  index: number,
): NormalizedEncoding | undefined {
  if (type === "table") return encoding
  const enc: NormalizedEncoding = { ...(encoding ?? {}) }
  if (type === "bar" || type === "line" || type === "area") {
    if (!enc.x) fail(`views[${index}]（${type}）必须提供 encoding.x（维度列）`)
    if (!enc.y || enc.y.length === 0) fail(`views[${index}]（${type}）必须提供 encoding.y（数值列数组）`)
    assertColumn(columns, enc.x, "x", index)
    enc.y.forEach((column, i) => assertColumn(columns, column, `y[${i}]`, index))
    if (enc.series) assertColumn(columns, enc.series, "series", index)
    return enc
  }
  if (type === "pie") {
    const name = enc.name ?? enc.x
    const value = enc.value ?? enc.y?.[0]
    if (!name) fail(`views[${index}]（pie）必须提供 encoding.name（分类列）或 encoding.x`)
    if (!value) fail(`views[${index}]（pie）必须提供 encoding.value（数值列）或 encoding.y`)
    assertColumn(columns, name, "name", index)
    assertColumn(columns, value, "value", index)
    return { ...enc, name, value }
  }
  if (type === "scatter") {
    if (!enc.x) fail(`views[${index}]（scatter）必须提供 encoding.x（横轴数值列）`)
    const y = enc.y?.[0]
    if (!y) fail(`views[${index}]（scatter）必须提供 encoding.y（单个数值列数组）`)
    assertColumn(columns, enc.x, "x", index)
    assertColumn(columns, y, "y[0]", index)
    return { ...enc, y: [y] }
  }
  // kpi
  const value = enc.value ?? enc.y?.[0] ?? (columns && columns.length === 1 ? columns[0] : undefined)
  if (!value) fail(`views[${index}]（kpi）必须通过 encoding.value 指定数值列（或结果仅有 1 列）`)
  assertColumn(columns, value, "value", index)
  return { ...enc, value }
}

function overlaps(a: NormalizedLayout, b: NormalizedLayout): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

const LAYOUT_SCHEMA = objSchema(
  {
    x: { type: "integer", minimum: 0, maximum: GRID_COLUMNS - 1, description: "起始列（0~11，12 列网格）" },
    y: { type: "integer", minimum: 0, description: "起始行（从 0 开始，每行约 44px）" },
    w: { type: "integer", minimum: 1, maximum: GRID_COLUMNS, description: "宽度（占列数，1~12；x+w<=12）" },
    h: { type: "integer", minimum: 1, maximum: MAX_LAYOUT_SPAN, description: "高度（占行数，1~12；图表/表格建议 6~8）" },
  },
  ["x", "y", "w", "h"],
)

const ENCODING_SCHEMA = objSchema(
  {
    x: { ...str, description: "横轴/维度列名（bar/line/area/scatter 必填；pie 可用 name 代替）" },
    y: {
      ...arrayOf(str),
      description: "数值列名数组（bar/line/area 可多列；scatter 填 1 个纵轴列；kpi 可用 value 代替）",
    },
    series: { ...str, description: "可选：分组列名（仅 bar/line/area，与单个 y 列搭配）" },
    name: { ...str, description: "pie 的分类列名" },
    value: { ...str, description: "pie/kpi 的数值列名" },
    unit: { ...str, description: "可选：单位（如 元、件、%）" },
  },
  [],
)

const VIEW_SCHEMA = objSchema(
  {
    id: { ...str, description: "可选：视图唯一标识（缺省自动生成 view-N）" },
    type: { type: "string", enum: [...VIEW_TYPES], description: "展示方式：table/bar/line/area/pie/scatter/kpi" },
    title: { ...str, description: "可选：视图标题（建议填写业务语言标题）" },
    sql: { ...str, description: "必填：data_run_sql 成功执行返回的 executedSql 原文（不得改写/编造）" },
    executionId: { ...str, description: "可选：execution.executionId（存在时优先按执行 ID 匹配）" },
    layout: LAYOUT_SCHEMA,
    encoding: ENCODING_SCHEMA,
    note: { ...str, description: "可选：视图说明（如口径提示）" },
  },
  ["type", "sql", "layout"],
)

// ── 模型可见摘要（P1）：仅返回 ok/stage/viewCount/executionIds/title，完整 views 仍走 canonical（前端 input.views 回退）──

function renderPresentSummary(_args: unknown, value: unknown): RenderPart[] {
  const envelope = asRecord(value)
  if (!envelope || envelope.ok !== true) return renderJson(value)
  const data = asRecord(envelope.data)
  if (!data) return renderJson(value)
  const views = Array.isArray(data.views) ? data.views : []
  const executionIds: string[] = []
  for (const view of views) {
    const record = asRecord(view)
    if (record && typeof record.executionId === "string" && record.executionId && !executionIds.includes(record.executionId)) {
      executionIds.push(record.executionId)
    }
  }
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : undefined
  const build = (opts: { title?: string; executionIds: string[]; includeTitle: boolean }) => ({
    ok: true,
    data: {
      ok: true,
      stage: "present",
      viewCount: views.length,
      executionIds: opts.executionIds,
      ...(opts.includeTitle && opts.title ? { title: opts.title } : {}),
    },
  })
  let summary = build({ ...(title ? { title } : {}), executionIds, includeTitle: true })
  if (jsonLength(summary) <= SUMMARY_BUDGETS.present) return renderJson(summary)
  if (title) {
    summary = build({ title: truncateText(title, 100), executionIds, includeTitle: true })
    if (jsonLength(summary) <= SUMMARY_BUDGETS.present) return renderJson(summary)
    summary = build({ executionIds, includeTitle: false })
    if (jsonLength(summary) <= SUMMARY_BUDGETS.present) return renderJson(summary)
  }
  const trimmedIds = [...executionIds]
  while (trimmedIds.length > 0 && jsonLength(summary) > SUMMARY_BUDGETS.present) {
    trimmedIds.pop()
    summary = build({ ...(title ? { title: truncateText(title, 80) } : {}), executionIds: trimmedIds, includeTitle: Boolean(title) })
  }
  return renderJson(summary)
}

export function createPresentTools() {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_present_result",
      description: [
        "第 5 步（结果展示方案，硬性）：data_run_sql 成功执行后调用，把本次回答的数据结果提交为右侧「问数结果」看板；由你根据数据特征自主决定每个视图的展示方式与布局（位置、大小）。",
        "每个视图必须用 sql 引用当前会话已成功执行过的查询（原样填 data_run_sql 返回的 executedSql，不得改写；同一 SQL 可生成多个视图）；工具会校验引用与列名，不匹配会返回错误，先修正后再提交。",
        "type 选型：table（明细表格）、bar（柱状图，类别对比）、line（折线图，时间趋势）、area（面积图，趋势与累计感）、pie（饼图，构成占比，类别不宜过多）、scatter（散点图，相关性）、kpi（单值指标卡）。",
        "encoding 必须使用查询结果真实列名：bar/line/area 填 x（维度列）与 y（数值列数组，可多列），可选 series（分组列，与单个 y 列搭配）；pie 填 name 与 value；scatter 填 x 与 y（单元素数组）；kpi 填 value 与可选 unit；table 可省略 encoding。",
        "layout 为 12 列网格对象 {x, y, w, h}（均整数）：x 为起始列 0~11，y 为起始行（从 0 开始，每行约 44px），w 为占列数 1~12（x+w<=12），h 为占行数 1~12；视图之间不得重叠，超出网格或重叠会被拒绝。",
        "布局建议：KPI 卡片放顶部（如 w=3,h=2 并排），主要图表 w=6~12、h=6~8，明细表格置于下方或右侧（w=6~12、h=6~8）；同一行视图高度对齐。",
        "一次调用提交完整方案（包含本次回答的全部视图，最多 12 个）；只在最终回答前提交一次，失败先按报错修正，不要重复无效提交；后续追问需要更新看板时重新调用并提交完整的新方案（新方案整体替换旧看板）。",
        "只通过本工具提交展示方案：不要在正文重复输出大段表格或图表描述；最终回答仍按固定六段格式输出。",
      ].join("\n"),
      parameters: objSchema(
        {
          title: { ...str, description: "可选：看板标题（用业务语言概括本次问数主题）" },
          views: {
            ...arrayOf(VIEW_SCHEMA),
            minItems: 1,
            maxItems: MAX_VIEWS,
            description: "展示视图列表（1~12 个），每个视图包含展示类型、引用 SQL、布局与编码",
          },
        },
        ["views"],
      ),
      render: renderPresentSummary,
      concurrencySafe: false,
      execute: async (args, exec) => {
        const rawViews = args.views
        if (!Array.isArray(rawViews) || rawViews.length === 0) {
          fail("views 必填且至少包含 1 个视图")
        }
        if (rawViews.length > MAX_VIEWS) {
          fail(`views 最多 ${MAX_VIEWS} 个`)
        }
        const seenIds = new Set<string>()
        const views = rawViews.map((raw, index) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            fail(`views[${index}] 必须是对象`)
          }
          const item = raw as Record<string, unknown>
          const typeRaw = typeof item.type === "string" ? item.type.trim() : ""
          if (!VIEW_TYPES.includes(typeRaw as ViewType)) {
            fail(`views[${index}].type 必须是 ${VIEW_TYPES.join("/")} 之一`)
          }
          const type = typeRaw as ViewType
          const sqlRaw = typeof item.sql === "string" ? item.sql.trim() : ""
          if (!sqlRaw) {
            fail(`views[${index}].sql 必填：请填入 data_run_sql 成功执行返回的 executedSql 原文`)
          }
          const executionId = typeof item.executionId === "string" && item.executionId.trim()
            ? item.executionId.trim()
            : undefined
          const record = findExecutedQuery(exec.agent, sqlRaw, executionId)
          if (!record) {
            throw new ToolFailure(
              ErrCodes.E_ARGS,
              `E_PRESENT_SQL_UNVERIFIED: views[${index}].sql 与当前会话已成功执行的查询不匹配；请先调用 data_run_sql 成功执行，再原样传入其返回的 executedSql（executionId 存在时可改为传入 executionId 与对应 SQL），不得改写或编造 SQL`,
            )
          }
          const layout = normalizeLayout(item.layout, index)
          const encoding = canonicalEncoding(type, normalizeEncoding(item.encoding, index), record.columns, index)
          const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `view-${index + 1}`
          if (seenIds.has(id)) fail(`views[${index}].id 重复：${id}`)
          seenIds.add(id)
          const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : undefined
          const note = typeof item.note === "string" && item.note.trim() ? item.note.trim() : undefined
          return {
            id,
            type,
            ...(title ? { title } : {}),
            sql: record.executedSql,
            ...(record.executionId ? { executionId: record.executionId } : {}),
            layout,
            ...(encoding ? { encoding } : {}),
            ...(note ? { note } : {}),
          }
        })
        for (let i = 0; i < views.length; i += 1) {
          for (let j = i + 1; j < views.length; j += 1) {
            if (overlaps(views[i].layout, views[j].layout)) {
              fail(`views[${i}]（${views[i].id}）与 views[${j}]（${views[j].id}）的 layout 重叠；请调整 x/y/w/h 使任意两视图不重叠`)
            }
          }
        }
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined
        return ok({
          ok: true,
          stage: "present",
          ...(title ? { title } : {}),
          views,
          nextAction:
            "展示方案已提交，右侧「问数结果」看板将按 views 的 type / encoding / layout 渲染；请在最终回答的「结论」段用业务语言总结，不要重复输出大段明细表格或图表描述。",
        })
      },
    }),
  ]
}
