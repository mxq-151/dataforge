/**
 * 常量与路径：章节清单、指标列、外部引用、规则表 R01–R20、目录路径。
 *
 * 本文件被 .opencode/tool/* 以相对路径导入；写盘闸已迁至 agentkit/shared/plugin/guard.ts。
 * .opencode/lib/** 不会被 opencode 自动注册为 tool（注册扫描只匹配
 * .opencode/{tool,tools}/*.{ts,js}），因此这里的导出不会污染工具列表。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic } from "../../shared/lib/io"
import {
  kitRoot as sharedKitRoot,
  procsIndexPath,
  procsRoot,
  readRunMeta,
  upsertIndexRun,
  upsertRunMeta,
} from "../../shared/lib/procs"

export { nowIso, readJson, updateJson, writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"

// ── 路径 ────────────────────────────────────────────────────────────────
export const RUN_FILE = "run.json"
/** 旧单文件产物目录：仅用于读取旧文档并迁移，不再写入。 */
export const DOCS_DIR = "docs"
/** 最终需求文档目录：每个主题域一个目录，目录内是一份合成文档，不含业务名/索引/交付映射。 */
export const REQUIREMENT_DOCS_DIR = "requirement-docs"
export const DOC_SUFFIX = "_开发需求.md"
export const REVIEW_SUFFIX = "_审查报告.md"

/** 外部引用缺失时的统一占位文本（用户规范：不得虚构枚举）。 */
export const PLACEHOLDER_NEED_INPUT = "需用户提供该章节内容"

// ── 章节 ────────────────────────────────────────────────────────────────
export type ChapterId = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
export const CHAPTER_IDS: ChapterId[] = [1, 2, 3, 4, 5, 6, 7, 8, 9]

export type ChapterOwner = "chapter-writer" | "metrics-writer"

export type ChapterDef = {
  id: ChapterId
  /** 渲染用正式标题（不含编号） */
  title: string
  /** 解析用的标题包含词（不含编号，兼容无编号写法） */
  match: string
  /** 是否强制带编号：仅第 3 章为 true */
  numbered: boolean
  owner: ChapterOwner
}

export const CHAPTERS: ChapterDef[] = [
  { id: 1, title: "需求背景", match: "需求背景", numbered: false, owner: "chapter-writer" },
  { id: 2, title: "可分析场景梳理", match: "可分析场景", numbered: false, owner: "chapter-writer" },
  { id: 3, title: "数据指标", match: "数据指标", numbered: true, owner: "metrics-writer" },
  { id: 4, title: "数据范围与加工逻辑", match: "数据范围", numbered: false, owner: "chapter-writer" },
  { id: 5, title: "数据时效要求", match: "数据时效", numbered: false, owner: "chapter-writer" },
  { id: 6, title: "数据输出方式", match: "数据输出方式", numbered: false, owner: "chapter-writer" },
  { id: 7, title: "质量检查要求", match: "质量检查要求", numbered: false, owner: "chapter-writer" },
  { id: 8, title: "优先级与验收标准", match: "优先级与验收标准", numbered: false, owner: "chapter-writer" },
  { id: 9, title: "待确认问题", match: "待确认问题", numbered: false, owner: "chapter-writer" },
]

export function chapterDef(id: ChapterId): ChapterDef {
  const def = CHAPTERS.find((c) => c.id === id)
  if (!def) throw new Error(`未知章节：${id}`)
  return def
}

// ── 指标表 ──────────────────────────────────────────────────────────────
/** 第 3 章指标表：必须且仅这 7 列，顺序固定。 */
export const METRIC_FIELDS = [
  { key: "name", label: "指标名称", required: true },
  { key: "domain", label: "主题域", required: true },
  { key: "definition", label: "业务定义", required: true },
  { key: "caliber", label: "计算口径", required: true },
  { key: "filter", label: "过滤条件", required: false },
  { key: "dimensions", label: "下钻维度", required: true },
  { key: "scenario", label: "应用场景", required: true },
] as const

export const METRIC_COLUMNS: string[] = METRIC_FIELDS.map((f) => f.label)
export const METRIC_KEYS: string[] = METRIC_FIELDS.map((f) => f.key)

// ── 交付映射（内部产物，不渲染进需求文档正文） ──────────────────────────
export const DELIVERY_SUFFIX = "_交付映射.json"
export const DELIVERY_LAYERS = ["ods", "dwd", "dws", "dim", "ads"] as const
export type DeliveryLayer = (typeof DELIVERY_LAYERS)[number]
export const SHORT_NAME_RE = /^[a-z][a-z0-9_]*$/
export const DOMAIN_CODE_RE = /^[a-z][a-z0-9]*$/
export const REQUIREMENT_ID_RE = /^REQ-[A-Za-z0-9][A-Za-z0-9_-]*$/
export const SHORT_NAME_MAX = 32

// ── 第 5 章：归一化刷新周期（与 dw-dev 的 period 后缀明确映射） ─────────
export type RefreshFrequency = {
  code: "realtime" | "hourly" | "daily" | "weekly" | "monthly"
  label: string
  /** dw-dev 同步表后缀（ods/dwd/dim） */
  sync: string
  /** dw-dev 窗口表后缀（dws/ads） */
  window: string
}

export const REFRESH_FREQUENCIES: RefreshFrequency[] = [
  { code: "realtime", label: "实时", sync: "hi", window: "1h" },
  { code: "hourly", label: "小时", sync: "hf", window: "1h" },
  { code: "daily", label: "日", sync: "df", window: "1d" },
  { code: "weekly", label: "周", sync: "df", window: "1w" },
  { code: "monthly", label: "月", sync: "df", window: "1m" },
]

export const REFRESH_CODES = ["realtime", "hourly", "daily", "weekly", "monthly"] as const

export function refreshFrequencyOf(code: string | undefined | null): RefreshFrequency | null {
  if (!code) return null
  return REFRESH_FREQUENCIES.find((item) => item.code === code) ?? null
}

/** 旧文档/旧 payload 只有自由文本时，按关键词推断归一化枚举；推断不出返回 null。 */
export function inferRefreshFrequency(text: string | undefined | null): RefreshFrequency | null {
  if (!text) return null
  if (/实时|准实时/.test(text)) return refreshFrequencyOf("realtime")
  if (/小时|hour/i.test(text)) return refreshFrequencyOf("hourly")
  if (/周|week/i.test(text)) return refreshFrequencyOf("weekly")
  if (/月|month/i.test(text)) return refreshFrequencyOf("monthly")
  if (/日|天|daily|T\+1|次日/i.test(text)) return refreshFrequencyOf("daily")
  return null
}

/** 统一取第 5 章的刷新周期：优先枚举，其次按旧自由文本推断。 */
export function refreshFrequencyFromPayload(payload: any): RefreshFrequency | null {
  return refreshFrequencyOf(payload?.frequency) ?? inferRefreshFrequency(payload?.updateFrequency)
}

// ── 第 7 章：质量规则词表（与平台 7 类唯一事实源对齐，并映射到 dw-dev） ──
export type QualityRuleType = {
  code: string
  label: string
  /** dw-dev quality_rules.rule_type；无一对一枚举时为 null（需在契约中人工确认） */
  dwRuleType: string | null
  /** true 表示 7 类到 5 类有损，契约必须写 business_rule_type 保留原语义 */
  lossy: boolean
}

export const QUALITY_RULE_TYPES: QualityRuleType[] = [
  { code: "PRIMARY_KEY_UNIQUE", label: "主键唯一性", dwRuleType: "pk_unique", lossy: false },
  { code: "NOT_NULL", label: "非空", dwRuleType: "null_rate", lossy: false },
  { code: "VALUE_RANGE", label: "值域", dwRuleType: "value_range", lossy: false },
  { code: "ROW_COUNT_FLUCTUATION", label: "行数波动", dwRuleType: "row_count_fluctuation", lossy: false },
  { code: "ROW_COUNT_MOM", label: "行数环比", dwRuleType: "row_count_fluctuation", lossy: true },
  { code: "UPSTREAM_DOWNSTREAM_RECON", label: "上下游对账", dwRuleType: "reconcile", lossy: false },
  { code: "METRIC_CONSISTENCY", label: "口径一致性", dwRuleType: "reconcile", lossy: true },
]

export const QUALITY_RULE_LABELS = QUALITY_RULE_TYPES.map((item) => item.label)

export function qualityRuleTypeOf(value: string | undefined | null): QualityRuleType | null {
  if (!value) return null
  const text = value.trim()
  return QUALITY_RULE_TYPES.find((item) => item.code === text || item.label === text) ?? null
}

/** 每批提交的指标上限（跨批由 run 目录下的 sec3.json 累积去重）。 */
export const METRIC_BATCH_LIMIT = 5

/** 计算口径五项要素（用户规范已展开，属「已解析」的外部引用）。 */
export const CALIBER_PARTS = [
  { key: "objectScope", label: "统计对象与粒度" },
  { key: "counting", label: "计数与去重" },
  { key: "timeBasis", label: "时间口径" },
  { key: "validity", label: "有效性限定" },
  { key: "attribution", label: "归属与分摊" },
] as const

export const DIMENSION_NONE = "无"
export const OUTPUT_TYPES = ["报表", "看板", "接口", "导出文件", "下游系统"] as const
export const PRIORITIES = ["P0", "P1", "P2"] as const

// ── 外部引用（未给出枚举的严格按用户原文标注，不得自造取值） ──────────
export type ExternalReference = {
  key: string
  label: string
  chapter: ChapterId
  resolved: boolean
  hint: string
}

export const EXTERNAL_REFERENCES: ExternalReference[] = [
  {
    key: "refreshCycle",
    label: "刷新周期与时效口径",
    chapter: 5,
    resolved: true,
    hint: "已在 REFRESH_FREQUENCIES 归一化为 realtime/hourly/daily/weekly/monthly，并映射到 dw-dev 的 period 后缀。",
  },
  {
    key: "qualityRuleType",
    label: "数据质量规则类型",
    chapter: 7,
    resolved: true,
    hint: "已在 QUALITY_RULE_TYPES 与平台 7 类词表对齐，并给出到 dw-dev quality_rules.rule_type 的显式映射。",
  },
  {
    key: "caliberFive",
    label: "计算口径五项要素",
    chapter: 3,
    resolved: true,
    hint: "五项已在本文件 CALIBER_PARTS 展开，属于可完整落地的规则。",
  },
]

export const UNRESOLVED_REFERENCES = EXTERNAL_REFERENCES.filter((r) => !r.resolved)

// ── R15：文档中禁止出现的技术术语（业务语言约束） ──────────────────────
export const TECH_TERMS: { term: string; pattern: RegExp }[] = [
  { term: "SQL", pattern: /\bSQL\b/i },
  { term: "库表", pattern: /库表/ },
  { term: "字段名", pattern: /字段名/ },
  { term: "表名", pattern: /表名/ },
  { term: "数仓分层", pattern: /\b(ODS|DWD|DWS|ADS)\b/ },
  { term: "引擎/存储名", pattern: /\b(Hive|Spark|Flink|Kafka|Doris|ClickHouse|MySQL|PostgreSQL)\b/i },
]

// ── 规则表 R01–R20 ──────────────────────────────────────────────────────
export type Severity = "error" | "warning" | "info"
export type RuleOwner =
  | "md-validator"
  | "submit-chapter"
  | "submit-metrics-batch"
  | "validate-json"
  | "check-logic-graph"
  | "finalize-doc"
  | "guard"

export type RuleDef = {
  id: string
  title: string
  owner: RuleOwner
  severity: Severity
  code: string
  detail: string
}

/**
 * 每条规则在系统内只有一个权威执行点（owner）。
 * 下游工具不得重复实现同一规则，只允许消费上一步产出的错误码。
 */
export const RULES: RuleDef[] = [
  {
    id: "R01",
    title: "章节完整性",
    owner: "md-validator",
    severity: "error",
    code: "E01_CHAPTER_MISSING",
    detail: "9 个章节标题必须全部存在；按标题包含词匹配，兼容无编号写法。",
  },
  {
    id: "R02",
    title: "章节顺序与唯一性",
    owner: "md-validator",
    severity: "error",
    code: "E02_CHAPTER_ORDER",
    detail: "同一章节标题只能出现一次，且出现顺序必须按 1→9 递增。",
  },
  {
    id: "R03",
    title: "第 3 章仅一张表",
    owner: "md-validator",
    severity: "error",
    code: "E03_CHAPTER3_TABLE_COUNT",
    detail: "「数据指标」章节内除指标表外不得出现任何其他表格。",
  },
  {
    id: "R04",
    title: "指标表 7 列表头",
    owner: "md-validator",
    severity: "error",
    code: "E04_METRIC_HEADER",
    detail: "表头必须等于「指标名称|主题域|业务定义|计算口径|过滤条件|下钻维度|应用场景」，顺序固定。",
  },
  {
    id: "R05",
    title: "表格行结构",
    owner: "md-validator",
    severity: "error",
    code: "E05_TABLE_ROW_SHAPE",
    detail: "每行（含表头行与分隔行）以 | 开头并以 | 结尾，单元格数恰为 7。",
  },
  {
    id: "R06",
    title: "单元格单行、无竖线",
    owner: "md-validator",
    severity: "error",
    code: "E06_CELL_ESCAPE",
    detail: "单元格内不得出现转义竖线 \\|、<br>、&nbsp; 等换行/竖线变通写法。",
  },
  {
    id: "R07",
    title: "第 3 章表格隔离",
    owner: "md-validator",
    severity: "error",
    code: "E07_CHAPTER3_INTRUSION",
    detail: "指标表上下除空行外不得有其他内容，说明性文字须写在标题之前。",
  },
  {
    id: "R08",
    title: "指标名称全局唯一",
    owner: "submit-metrics-batch",
    severity: "error",
    code: "E08_METRIC_DUPLICATE",
    detail: "同一批内、跨批累积、以及与目标文档已有指标之间，名称均不得重复（名称即全链路主键）。",
  },
  {
    id: "R09",
    title: "计算口径五项齐全",
    owner: "submit-metrics-batch",
    severity: "error",
    code: "E09_CALIBER_INCOMPLETE",
    detail: "统计对象与粒度、计数与去重、时间口径、有效性限定、归属与分摊五项缺一即拒收。",
  },
  {
    id: "R10",
    title: "外部引用占位合规",
    owner: "md-validator",
    severity: "error",
    code: "E10_EXTERNAL_REF_FABRICATED",
    detail:
      "刷新周期必须归一化为 realtime/hourly/daily/weekly/monthly，质量规则必须取自平台统一 7 类词表；禁止 d/h/w/m/y/r/f 单字母周期或词表外规则类型。",
  },
  {
    id: "R11",
    title: "下钻维度声明合法",
    owner: "submit-metrics-batch",
    severity: "error",
    code: "E11_DIMENSION_INVALID",
    detail: "多维度用「、」分隔，层级用「→」由粗到细，无下钻填「无」，不得混用逗号/分号或写库表字段名。",
  },
  {
    id: "R12",
    title: "单章 JSON schema 校验",
    owner: "submit-chapter",
    severity: "error",
    code: "E12_SCHEMA",
    detail: "按 schema.ts 中该章节的 zod schema 校验；失败不落盘，返回字段路径级错误。",
  },
  {
    id: "R13",
    title: "JSON 完整性与一致性",
    owner: "validate-json",
    severity: "error",
    code: "E13_JSON_INTEGRITY",
    detail: "sec1–sec9 齐全、chapter 字段与文件编号一致、第 3 章指标数组非空。",
  },
  {
    id: "R14",
    title: "逻辑图一致性（A/B 类）",
    owner: "check-logic-graph",
    severity: "error",
    code: "E14A_* / E14B_*",
    detail: "A 类跨章节引用一致性 + B 类结构化矛盾，全部由代码判定；子码见 check-logic-graph.ts。",
  },
  {
    id: "R15",
    title: "业务语言约束",
    owner: "md-validator",
    severity: "error",
    code: "E15_TECH_TERM",
    detail: "全文不得出现 SQL、库表、字段名、表名、数仓分层、引擎/存储名等技术术语。",
  },
  {
    id: "R16",
    title: "落盘最终门禁",
    owner: "finalize-doc",
    severity: "error",
    code: "E16_FINALIZE_BLOCKED",
    detail: "渲染后必须：MD 校验全绿、无 error 级逻辑问题、无 open 的 blocker 级审查结论、增量合并无冲突。",
  },
  {
    id: "R17",
    title: "非授权写入拦截",
    owner: "guard",
    severity: "error",
    code: "E17_WRITE_FORBIDDEN",
    detail: "对 docs/*_开发需求.md 的 write/edit/apply_patch/shell 重定向一律拦截，唯一写盘路径是 finalize-doc。",
  },
  {
    id: "R18",
    title: "指标对象字段形状",
    owner: "submit-metrics-batch",
    severity: "error",
    code: "E18_METRIC_SHAPE",
    detail:
      "每条指标必须恰好 7 个业务字段（METRIC_KEYS）、缺一或多一均拒收、顺序一致；可选内部字段 delivery（shortName/domainCode/layer）不渲染进正文。",
  },
  {
    id: "R19",
    title: "交付映射完整性",
    owner: "finalize-doc",
    severity: "error",
    code: "E19_DELIVERY_INCOMPLETE",
    detail:
      "最终写盘前必须能生成完整交付映射：第 5 章刷新周期可归一化、每条指标带 delivery 短名/域码/分层、第 2 章维度短名与第 4 章交付对象非空且短名唯一。",
  },
  {
    id: "R20",
    title: "目标有数据依据",
    owner: "check-goal-grounding",
    severity: "error",
    code: "E20_GOAL_UNGROUNDED",
    detail:
      "第 1 章 goalSource=derived 时必须带 goalEvidence；data-inventory 不可用时整条规则 skip，不误判；derived 未确认且第 9 章没有对应确认问题时给 warning；goalSource=user 只做第 2 章场景与目标的一致性提示。",
  },
]

export function ruleOf(id: string): RuleDef {
  const rule = RULES.find((r) => r.id === id)
  if (!rule) throw new Error(`未知规则：${id}`)
  return rule
}

// ── 状态目录与路径 ──────────────────────────────────────────────────────
export type RunIndexEntry = {
  runId: string
  businessName: string
  status: "active" | "archived"
  createdAt: string
  updatedAt: string
}

export type RunIndex = {
  version: 1
  activeByKit: Record<string, string | null>
  runs: RunIndexEntry[]
}

/** 运行标识：与业务名解耦，只作目录/状态键；业务名只负责显示与文件名。 */
export type ReqRunState = {
  runId: string
  businessName: string
  /** 主 agent 会话 id，仅作溯源，不承担身份。 */
  parentSessionId: string | null
  parentSessionIdSource: "tool-context" | "unavailable"
  createdAt: string
  updatedAt: string
  previousBusinessNames?: string[]
}

export function isSafeReqRunId(runId: string): boolean {
  return /^[0-9A-Za-z_-]{6,64}$/.test(runId)
}

/** `yyyyMMddTHHmmss-{6位随机}`，文件系统安全、可按时间排序。 */
export function newReqRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "")
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`
}

export function indexPath(root: string): string {
  return procsIndexPath(root)
}

/** 当前项目在机器级 procs 下的 req-doc run 目录。 */
export function runDir(root: string, runId: string): string {
  return sharedKitRoot(root, runId, "req-doc")
}

export function readRunIndex(root: string): any | null {
  return readJson<any>(indexPath(root))
}

export function activeRunId(root: string): string | null {
  return readRunIndex(root)?.activeByKit?.["req-doc"] ?? null
}

/** 旧扁平文件名 → 新 run 目录内的位置；调用方不需要感知目录拆分。 */
const WORK_FILE_MAP: Record<string, string> = {
  "context.json": "inputs/context.json",
  "data-inventory.json": "evidence/data-inventory.json",
  "goals.json": "decisions/goals.json",
  "goal-selection.json": "decisions/goal-selection.json",
  "review.json": "reviews/review.json",
  "goal-grounding.json": "reviews/goal-grounding.json",
  "logic-errors.json": "reviews/logic-errors.json",
  "errors.json": "reviews/errors.json",
  "budget.json": "budget/budget.json",
  "run.json": "run.json",
}

function mapWorkParts(parts: string[]): string[] {
  if (parts.length !== 1) return parts
  const name = parts[0]
  if (/^sec[1-9]\.json$/.test(name)) return ["chapters", name]
  const mapped = WORK_FILE_MAP[name]
  return mapped ? mapped.split("/") : parts
}

export function workPath(root: string, ...parts: string[]): string {
  const runId = activeRunId(root)
  if (!runId) throw new Error("没有 active runId；请先执行 extract-context（S0）")
  return path.join(runDir(root, runId), ...mapWorkParts(parts))
}

export function revisionPath(root: string, chapter: number, revision: number): string {
  const runId = activeRunId(root)
  if (!runId) throw new Error("没有 active runId；请先执行 extract-context（S0）")
  return path.join(runDir(root, runId), "revisions", `sec${chapter}`, `${String(revision).padStart(4, "0")}.json`)
}

export function readRunState(root: string): ReqRunState | null {
  const runId = activeRunId(root)
  if (!runId) return null
  const meta = readRunMeta(root, runId)
  const kit = meta?.kits?.["req-doc"] as Partial<ReqRunState> | undefined
  if (!kit || typeof kit.businessName !== "string") return null
  return {
    runId,
    businessName: kit.businessName,
    parentSessionId: kit.parentSessionId ?? null,
    parentSessionIdSource: kit.parentSessionIdSource ?? "unavailable",
    createdAt: meta?.createdAt ?? nowIso(),
    updatedAt: meta?.updatedAt ?? nowIso(),
    previousBusinessNames: kit.previousBusinessNames ?? [],
  }
}

export function writeRunState(root: string, state: ReqRunState): void {
  upsertRunMeta(root, state.runId, "req-doc", {
    businessName: state.businessName,
    parentSessionId: state.parentSessionId,
    parentSessionIdSource: state.parentSessionIdSource,
    previousBusinessNames: state.previousBusinessNames ?? [],
  })
  upsertIndexRun(root, state.runId, "req-doc", undefined, { active: true })
}

export type RunEvent = {
  ts: string
  runId: string
  type: string
  refs?: string[]
  detail?: unknown
}

/** 追加写 run 级事件（清理、决策、迁移），供审计与引用可达性使用。 */
export function appendRunEvent(
  root: string,
  event: Omit<RunEvent, "ts" | "runId"> & { runId?: string },
): void {
  const runId = event.runId ?? activeRunId(root)
  if (!runId) return
  const record: RunEvent = { ts: nowIso(), runId, ...event }
  const file = path.join(runDir(root, runId), "events.ndjson")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8")
}

export function secPath(root: string, id: ChapterId): string {
  return workPath(root, `sec${id}.json`)
}

/** 旧单文件路径：只读迁移入口。 */
export function legacyDocPath(root: string, businessName: string): string {
  return path.join(root, DOCS_DIR, `${businessName}${DOC_SUFFIX}`)
}

export function requirementDocsDir(root: string): string {
  return path.join(root, REQUIREMENT_DOCS_DIR)
}

/** 主题域目录名：中文保留语义，只去掉路径分隔符与控制字符；无名字时用「待定」。 */
export function safeDomainDirName(name: string | undefined | null): string {
  const cleaned = String(name ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .trim()
  return (cleaned || "待定").slice(0, 40)
}

/** 单个主题域目录：`requirement-docs/{domain}/`。 */
export function domainDocDir(root: string, domain: string): string {
  return path.join(requirementDocsDir(root), safeDomainDirName(domain))
}

/** 合成文档文件名：`{domain}_开发需求.md`，与旧扁平单文件命名一致。 */
export function domainDocFileName(domain: string): string {
  return `${safeDomainDirName(domain)}${DOC_SUFFIX}`
}

/** 单个主题域的最终合成文档：`requirement-docs/{domain}/{domain}_开发需求.md`。 */
export function domainDocPath(root: string, domain: string): string {
  return path.join(domainDocDir(root, domain), domainDocFileName(domain))
}

/** 旧版章节文件名：`01_需求背景.md`，仅用于识别与迁移历史产物。 */
export function chapterFileName(id: ChapterId): string {
  return `${String(id).padStart(2, "0")}_${chapterDef(id).title}.md`
}

export function chapterFilePath(root: string, id: ChapterId, domain?: string): string {
  const dir = domain ? domainDocDir(root, domain) : requirementDocsDir(root)
  return path.join(dir, chapterFileName(id))
}

/** 交付映射是机器交接产物，放在 run 的 outputs，不进入最终业务文档目录。 */
export function deliveryOutputPath(root: string): string {
  const runId = activeRunId(root)
  if (!runId) throw new Error("没有 active runId；请先执行 extract-context（S0）")
  return path.join(runDir(root, runId), "outputs", "delivery-map.json")
}

/** 按域的交付映射：`outputs/domains/{domain}/delivery-map.json`，域之间互不覆盖。 */
export function domainDeliveryOutputPath(root: string, domain: string): string {
  const runId = activeRunId(root)
  if (!runId) throw new Error("没有 active runId；请先执行 extract-context（S0）")
  return path.join(runDir(root, runId), "outputs", "domains", safeDomainDirName(domain), "delivery-map.json")
}

/** 本轮域划分的机器可读清单（含每张表的归属依据），供下游按域定位。 */
export function domainMapRunPath(root: string): string {
  const runId = activeRunId(root)
  if (!runId) throw new Error("没有 active runId；请先执行 extract-context（S0）")
  return path.join(runDir(root, runId), "outputs", "domains.json")
}

export function reviewReportRunPath(root: string): string {
  const runId = activeRunId(root)
  if (!runId) throw new Error("没有 active runId；请先执行 extract-context（S0）")
  return path.join(runDir(root, runId), "reviews", "review-report.md")
}

/** req-doc → dw-dev 的机器级交接指针（不放在最终业务目录）。 */
export function reqHandoffPath(root: string): string {
  return path.join(procsRoot(root), "req-doc", "handoff.json")
}

export type SectionState = {
  chapter: ChapterId
  payload: any
  submittedAt: string
  revision: number
  /**
   * 写入该章的 writer 子会话 id（工具自动记录，不渲染）。
   * 修订时编排器把它作为 task 的 task_id，复用同一子会话，避免冷启动与重读。
   */
  writerSessionId?: string
  /** 最近一次由 patch-chapter 字段级修订的时间（无则为空）。 */
  patchedAt?: string
}

/** 每次提交/修订写一份 revision 快照，供评审对比上一版。 */
export function snapshotSection(root: string, state: SectionState): void {
  writeJsonAtomic(revisionPath(root, state.chapter, state.revision), state)
}

/** 读取已提交的全部章节中间态；缺失的章节返回 undefined。 */
export function loadSections(root: string): Partial<Record<ChapterId, any>> {
  const result: Partial<Record<ChapterId, any>> = {}
  for (const id of CHAPTER_IDS) {
    const state = readJson<SectionState>(secPath(root, id))
    if (state && state.payload !== undefined) result[id] = state.payload
  }
  return result
}
