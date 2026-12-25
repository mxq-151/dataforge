/**
 * 已有代码文件的增量计划：对比设计/任务包期望的锚点与文件内已有锚点，
 * 输出缺失的 @cleaning / @metric（+@metric-time/@metric-drillable/@metric-use）/ @quality 锚点及建议插入行，
 * 供 code_scaffold 返回给模型，避免新增指标/清洗/质检规则时重写整个文件。
 */
import { parseCode } from "../vds/parse-code"
import { renderCleaningAnchorLine } from "./templates"

export interface IncrementalExpectedCleaning {
  code: string
  action?: string
  cleaningVersion?: string
  targetField?: string
  params?: Record<string, unknown>
  executionOrder?: number
}

export interface IncrementalExpectedQuality {
  code: string
  type?: string
  targetTable?: string
  column?: string
  metricRef?: string
}

export interface IncrementalAction {
  kind: "cleaning" | "metric" | "quality"
  code: string
  /** 建议插入的锚点文本（占位符需按设计补齐）。 */
  anchor: string
  /** vds_patchCode insert 的建议行号（插入到该行之前；lineEnd = insertBeforeLine - 1）。 */
  insertBeforeLine: number
  hint: string
}

export interface IncrementalPlan {
  file: string
  artifactKind: "etl" | "quality"
  expected: { metricBindings: string[]; cleaningRules: string[]; qualityRules: string[] }
  present: { metricBindings: string[]; cleaningRules: string[]; qualityRules: string[] }
  missing: { metricBindings: string[]; cleaningRules: string[]; qualityRules: string[] }
  actions: IncrementalAction[]
  upToDate: boolean
  note?: string
}

function commentPrefixOf(file: string): string {
  if (/\.(?:java|scala)$/i.test(file)) return "//"
  if (/\.py$/i.test(file)) return "#"
  return "--"
}

function unique(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const text = String(value ?? "").trim()
    if (!text) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  return out
}

function presentAnchors(content: string, tag: string): string[] {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const pattern = new RegExp(`^\\s*(?:--|\\/\\/|#)\\s*@${escaped}\\s*:\\s*([^\\s]+)`, "gm")
  const out: string[] = []
  for (const match of content.matchAll(pattern)) {
    const code = String(match[1] ?? "").trim().replace(/[:：,]+$/g, "")
    if (code) out.push(code)
  }
  return unique(out)
}

function missingOf(expected: string[], present: string[]): string[] {
  const presentSet = new Set(present.map((item) => item.toLowerCase()))
  return expected.filter((item) => !presentSet.has(item.toLowerCase()))
}

export function buildIncrementalPlan(input: {
  file: string
  content: string
  artifactKind: "etl" | "quality"
  metrics?: Array<{ code: string }>
  cleaning?: IncrementalExpectedCleaning[]
  quality?: IncrementalExpectedQuality[]
}): IncrementalPlan {
  const prefix = commentPrefixOf(input.file)
  const expectedMetrics = unique((input.metrics ?? []).map((item) => item.code))
  const expectedCleaningInputs = [...(input.cleaning ?? [])]
    .filter((item) => String(item.code ?? "").trim())
    .sort((a, b) => Number(a.executionOrder ?? 0) - Number(b.executionOrder ?? 0))
  const expectedCleaning = unique(expectedCleaningInputs.map((item) => item.code))
  const expectedQuality = unique((input.quality ?? []).map((item) => item.code))

  const present = {
    // 新协议以 -- @metric: 作为指标定义/物化锚点；旧 @metric-binding 不再计入 present（需迁移）。
    metricBindings: presentAnchors(input.content, "metric"),
    cleaningRules: presentAnchors(input.content, "cleaning"),
    qualityRules: presentAnchors(input.content, "quality"),
  }
  const missing = {
    metricBindings: missingOf(expectedMetrics, present.metricBindings),
    cleaningRules: missingOf(expectedCleaning, present.cleaningRules),
    qualityRules: missingOf(expectedQuality, present.qualityRules),
  }

  const lines = input.content.split(/\r?\n/)
  const parsed = parseCode(input.file, input.content)
  const main = parsed.segments.find((segment) => segment.segmentId === "main")

  let defaultInsertLine = 1
  if (input.artifactKind === "quality") {
    defaultInsertLine = (main?.lineEnd ?? lines.length) + 1
  } else if (main) {
    const start = main.lineStart - 1
    const end = Math.min(main.lineEnd, lines.length)
    let insertBefore = main.lineStart + 1
    for (let i = start; i < end; i += 1) {
      if (/^\s*INSERT\s+(?:OVERWRITE|INTO)\b/i.test(lines[i] ?? "")) {
        insertBefore = i + 1
        break
      }
    }
    defaultInsertLine = insertBefore
  }

  const actions: IncrementalAction[] = []
  if (input.artifactKind === "etl") {
    for (const rule of expectedCleaningInputs) {
      if (!missing.cleaningRules.some((code) => code.toLowerCase() === rule.code.toLowerCase())) continue
      actions.push({
        kind: "cleaning",
        code: rule.code,
        anchor: renderCleaningAnchorLine({
          code: rule.code,
          action: rule.action,
          version: rule.cleaningVersion,
          targetField: rule.targetField,
          params: rule.params,
        }),
        insertBeforeLine: defaultInsertLine,
        hint: "在 main 段对应派生列/过滤语句上方补锚点并实现（未定位到具体列时默认 INSERT 前）；filter-rows/dedupe 的 target 必须为 row；保留已有清洗锚点与实现",
      })
    }
    for (const code of missing.metricBindings) {
      actions.push({
        kind: "metric",
        code,
        anchor: `${prefix} @metric: ${code}`,
        insertBeforeLine: defaultInsertLine,
        hint: "在最终 SELECT 输出项上方补合法 @metric 块并紧邻输出列：-- @metric: <metricCode> → -- @metric-time:（field/grain/role/timezone/alignment/required_filter 6 键齐全）→ -- @metric-drillable: <db.table.col> → 输出列 expr AS <outputAlias>，锚点与输出列之间不得有空行/注释/其他锚点；同列不再写 @metric-use（@metric 直通自动物化）；仅当把其他文件/列已定义的指标绑定到本列时才写 -- @metric-use: <metricCode> column=<outputAlias> 并单独紧邻该输出列正上一行；组件形式（numerator=/denominator=）放文件头。注意：insertBeforeLine 只是缺失指标在 INSERT 前的默认占位，列形式 @metric 块不得插在 INSERT 前（会报 ANCHOR_PLACEMENT_INVALID），必须按实际输出列定位到最终 SELECT 的输出项正上方（必要时补输出列）；保留已有指标锚点",
      })
    }
  } else {
    for (const rule of input.quality ?? []) {
      if (!missing.qualityRules.some((code) => code.toLowerCase() === String(rule.code ?? "").trim().toLowerCase())) continue
      const metricRef = rule.metricRef ? ` metricRef=${rule.metricRef}` : ""
      const fields = rule.column ? ` fields=${rule.column}` : ""
      actions.push({
        kind: "quality",
        code: rule.code,
        anchor: `${prefix} @quality: ${rule.code} type=${rule.type ?? "<ruleType>"} target=${rule.targetTable ?? "<db.table>"}${fields}${metricRef}`,
        insertBeforeLine: defaultInsertLine,
        hint: "在 main 段末尾追加该规则块（锚点 + 完整可解析 SELECT 检查语句），锚点含 target=库.表 且出现在 FROM/JOIN；METRIC_CONSISTENCY 必填 metricRef；保留已有 @quality 规则块",
      })
    }
  }

  const note = actions.length > 1
    ? "多个 actions 可能共享同一 insertBeforeLine：请按 actions 逆序应用 vds_patchCode，或单次 patch 按期望顺序一次性插入；插入后重跑 sandbox 验证。"
    : actions.length > 0
      ? "仅插入缺失锚点与对应实现，保留未变更锚点与 user 手改行；修改后重跑 sandbox 验证。"
      : undefined

  return {
    file: input.file,
    artifactKind: input.artifactKind,
    expected: {
      metricBindings: expectedMetrics,
      cleaningRules: expectedCleaning,
      qualityRules: expectedQuality,
    },
    present,
    missing,
    actions,
    upToDate: actions.length === 0,
    ...(note ? { note } : {}),
  }
}
