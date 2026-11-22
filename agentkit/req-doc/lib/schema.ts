/**
 * 共享 zod schema：指标、口径五项、场景、质量规则、验收标准、审查结论。
 * 运行时依赖 zod（package.json 声明，版本需与本机 opencode 的 zod 主版本一致）。
 */
import { z } from "zod"
import {
  CALIBER_PARTS,
  DELIVERY_LAYERS,
  DOMAIN_CODE_RE,
  METRIC_FIELDS,
  METRIC_KEYS,
  OUTPUT_TYPES,
  PRIORITIES,
  QUALITY_RULE_LABELS,
  REFRESH_CODES,
  REQUIREMENT_ID_RE,
  SHORT_NAME_MAX,
  SHORT_NAME_RE,
  qualityRuleTypeOf,
  type ChapterId,
} from "./constants"

const CALIBER_LABEL: Record<string, string> = Object.fromEntries(CALIBER_PARTS.map((p) => [p.key, p.label]))
const METRIC_LABEL: Record<string, string> = Object.fromEntries(METRIC_FIELDS.map((f) => [f.key, f.label]))

/**
 * 单元格文本：非空、禁竖线、禁换行。
 * 采用「提交时拒绝」而不是「渲染时转义」——静默替换会丢信息，也会掩盖模型错误。
 */
export const cell = (label: string, min = 1) =>
  z
    .string()
    .refine((v) => v.trim().length >= min, { message: `${label} 不能为空` })
    .refine((v) => !v.includes("|"), { message: `${label} 禁止出现竖线 "|"` })
    .refine((v) => !/[\r\n]/.test(v), { message: `${label} 禁止换行` })

const optionalCell = (label: string) =>
  z
    .string()
    .refine((v) => !v.includes("|"), { message: `${label} 禁止出现竖线 "|"` })
    .refine((v) => !/[\r\n]/.test(v), { message: `${label} 禁止换行` })

// ── 交付映射种子（内部字段，不渲染进正文） ──────────────────────────────
const seedText = (label: string) =>
  z
    .string()
    .min(1, `${label}不能为空`)
    .refine((v) => !v.includes("|"), { message: `${label}禁止出现竖线 "|"` })
    .refine((v) => !/[\r\n]/.test(v), { message: `${label}禁止换行` })

export const DeliverySeedSchema = z
  .object({
    shortName: z
      .string()
      .min(1)
      .max(SHORT_NAME_MAX)
      .regex(SHORT_NAME_RE, "短名必须是小写字母开头的 snake_case"),
    domainCode: z.string().min(1).regex(DOMAIN_CODE_RE, "域码必须是小写英文字母/数字"),
    layer: z.enum(DELIVERY_LAYERS),
    /** 以下为 B5 口径要素：由需求侧一次写死，G2 只按值消费，不再临时推导。 */
    formula: seedText("公式").refine((v) => !/\bdw\.[a-z]/.test(v), {
      message: "公式只能使用业务短名，不得出现 FQN",
    }),
    unit: seedText("单位"),
    precision: z.number().int().min(0).max(6),
    nullHandling: z.enum(["zero", "exclude", "keep_null"]),
    dedupRule: seedText("去重规则"),
    timeField: seedText("时间字段"),
    sla: seedText("SLA"),
    owner: seedText("负责人"),
  })
  .strict()

export type DeliverySeed = z.infer<typeof DeliverySeedSchema>

// ── 指标 ────────────────────────────────────────────────────────────────
export const CaliberSchema = z
  .object({
    objectScope: cell(CALIBER_LABEL.objectScope),
    counting: cell(CALIBER_LABEL.counting),
    timeBasis: cell(CALIBER_LABEL.timeBasis),
    validity: cell(CALIBER_LABEL.validity),
    attribution: cell(CALIBER_LABEL.attribution),
  })
  .strict()

export const MetricSchema = z
  .object({
    name: cell(METRIC_LABEL.name),
    domain: cell(METRIC_LABEL.domain),
    definition: cell(METRIC_LABEL.definition),
    caliber: CaliberSchema,
    filter: optionalCell(METRIC_LABEL.filter),
    dimensions: cell(METRIC_LABEL.dimensions),
    scenario: cell(METRIC_LABEL.scenario),
    /** 内部交付种子：不渲染进正文；缺失时 finalize-doc 按 R19 阻断。 */
    delivery: DeliverySeedSchema.optional(),
  })
  .strict()

export type MetricPayload = z.infer<typeof MetricSchema>

/** R18：业务字段数量/集合/顺序的快速检查（在 zod 之前跑，报错更精确）。 */
export function checkMetricShape(raw: unknown): { ok: boolean; issues: string[] } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, issues: ["指标必须是对象"] }
  }
  const keys = Object.keys(raw as Record<string, unknown>)
  const issues: string[] = []
  const businessKeys = keys.filter((key) => key !== "delivery")
  if (businessKeys.length !== METRIC_KEYS.length) {
    issues.push(`业务字段数应为 ${METRIC_KEYS.length}，实际 ${businessKeys.length}`)
  }
  for (const key of METRIC_KEYS) {
    if (!keys.includes(key)) issues.push(`缺少字段 ${key}（${METRIC_LABEL[key]}）`)
  }
  for (const key of keys) {
    if (key !== "delivery" && !METRIC_KEYS.includes(key)) issues.push(`多余字段 ${key}`)
  }
  const seen = businessKeys.filter((k) => METRIC_KEYS.includes(k))
  const expected = METRIC_KEYS.filter((k) => keys.includes(k))
  if (seen.join(",") !== expected.join(",")) {
    issues.push(`业务字段顺序应为 ${METRIC_KEYS.join(" -> ")}`)
  }
  return { ok: issues.length === 0, issues }
}

// ── 第 1 章 需求背景 ────────────────────────────────────────────────────
/**
 * 目标依据：内部字段，不渲染进正文。
 * 由编排器从 run 目录下的 goal-selection.json 原样带入，writer 不得自行编造。
 */
export const GoalEvidenceSchema = z
  .object({
    kind: z.enum(["table", "indicator", "quality", "preview", "requestText"]),
    ref: z.string().min(1).max(300),
    note: z.string().max(200).optional(),
  })
  .strict()

export const Chapter1Schema = z
  .object({
    requirementId: z
      .string()
      .regex(REQUIREMENT_ID_RE, "需求编号格式应为 REQ-<编号>，例如 REQ-001"),
    dataOwner: cell("数据负责人"),
    businessGoal: cell("业务目标"),
    audiences: z.array(cell("使用对象")).min(1),
    decisionScenes: z.array(cell("决策场景")).min(1),
    expectedValue: cell("期望价值"),
    /** 以下三个字段可选：旧 run 目录下的 sec1.json 没有它们也必须能通过。 */
    goalSource: z.enum(["user", "derived", "derived-confirmed"]).optional(),
    goalConfidence: z.enum(["high", "medium", "low"]).optional(),
    goalEvidence: z.array(GoalEvidenceSchema).max(12).optional(),
  })
  .strict()

// ── 第 2 章 可分析场景梳理（不引入场景编号，规范未要求） ────────────────
export const SceneSchema = z
  .object({
    name: cell("场景名称"),
    purpose: cell("分析目的"),
    dimensions: z.array(cell("分析维度")).min(1),
    granularity: cell("期望数据粒度"),
  })
  .strict()

export const DeliveryDimensionSchema = z
  .object({
    /** 维度中文名（与第 2/3 章的维度叫法一致） */
    name: cell("维度"),
    shortName: z
      .string()
      .min(1)
      .max(SHORT_NAME_MAX)
      .regex(SHORT_NAME_RE, "短名必须是小写字母开头的 snake_case"),
  })
  .strict()

export const Chapter2Schema = z
  .object({
    scenes: z.array(SceneSchema).min(1),
    /** 内部交付种子：维度英文短名，不渲染进正文。 */
    deliveryDimensions: z.array(DeliveryDimensionSchema).min(1),
  })
  .strict()

// ── 第 4 章 数据范围与加工逻辑 ──────────────────────────────────────────
export const SourceSystemSchema = z
  .object({
    name: cell("源系统名称"),
    businessObject: cell("业务对象"),
    verification: cell("查证依据"),
  })
  .strict()

export const DeliveryObjectSchema = z
  .object({
    /** 业务对象中文名（与第 4 章源系统里的业务对象同名） */
    name: cell("业务对象"),
    shortName: z
      .string()
      .min(1)
      .max(SHORT_NAME_MAX)
      .regex(SHORT_NAME_RE, "短名必须是小写字母开头的 snake_case"),
    domainCode: z.string().min(1).regex(DOMAIN_CODE_RE, "域码必须是小写英文字母/数字"),
    layer: z.enum(DELIVERY_LAYERS),
  })
  .strict()

export const Chapter4Schema = z
  .object({
    timeRange: cell("数据时间范围"),
    sourceSystems: z.array(SourceSystemSchema).min(1),
    processingSteps: z.array(cell("加工步骤")).min(1),
    /** 内部交付种子：表短名/域码/分层，不渲染进正文。 */
    deliveryObjects: z.array(DeliveryObjectSchema).min(1),
  })
  .strict()

// ── 第 5 章 数据时效要求 ────────────────────────────────────────────────
export const Chapter5Schema = z
  .object({
    /** 归一化刷新周期；旧 payload 可只给 updateFrequency 自由文本（由 finalize 推断） */
    frequency: z.enum(REFRESH_CODES).optional(),
    updateFrequency: cell("更新频率").optional(),
    latestAvailableTime: cell("最晚可用时间"),
    historyBackfill: cell("历史回溯范围"),
  })
  .strict()
  .refine((value) => Boolean(value.frequency || value.updateFrequency?.trim()), {
    message: `刷新周期必须从归一化枚举中选择：${REFRESH_CODES.join(" / ")}`,
    path: ["frequency"],
  })

// ── 第 6 章 数据输出方式 ────────────────────────────────────────────────
export const OutputSchema = z
  .object({
    type: z.enum(OUTPUT_TYPES),
    consumer: cell("使用方"),
    access: cell("访问方式"),
  })
  .strict()

export const Chapter6Schema = z.object({ outputs: z.array(OutputSchema).min(1) }).strict()

// ── 第 7 章 质量检查要求 ────────────────────────────────────────────────
export const QualityRuleSchema = z
  .object({
    /** 规则类型取自 QUALITY_RULE_TYPES（编码或中文标签），渲染时统一为标签 */
    ruleType: z
      .string()
      .min(1)
      .refine((value) => qualityRuleTypeOf(value) !== null, {
        message: `规则类型必须是：${QUALITY_RULE_LABELS.join(" / ")}`,
      }),
    description: cell("规则说明"),
    tolerance: cell("可接受偏差"),
  })
  .strict()

export const Chapter7Schema = z.object({ rules: z.array(QualityRuleSchema).min(1) }).strict()

// ── 第 8 章 优先级与验收标准 ────────────────────────────────────────────
export const Chapter8Schema = z
  .object({
    priority: z.enum(PRIORITIES),
    /** 验收标准只要求「可量化」，不引入规范外的三要素结构 */
    criteria: z.array(cell("验收标准")).min(1),
  })
  .strict()

// ── 第 9 章 待确认问题 ──────────────────────────────────────────────────
export const QuestionSchema = z
  .object({
    question: cell("待确认问题"),
    impact: cell("影响说明"),
  })
  .strict()

export const Chapter9Schema = z.object({ questions: z.array(QuestionSchema) }).strict()

// ── C 类审查结论 ────────────────────────────────────────────────────────
export const ReviewCategory = [
  "self-consistency", // 自洽
  "measurability", // 可度量
  "data-feasibility", // 可落数
  "attribution", // 分摊合理
] as const

export const ReviewFindingSchema = z
  .object({
    id: cell("finding id"),
    category: z.enum(ReviewCategory),
    severity: z.enum(["blocker", "major", "minor"]),
    chapter: z.number().int().min(1).max(9),
    metric: z.string().optional(),
    claim: cell("问题描述"),
    /** 必须引用原文片段，禁止无证据结论 */
    evidence: cell("证据"),
    suggestion: cell("修改建议"),
    status: z.enum(["open", "fixed", "accepted"]).default("open"),
    /** 结构化引用：章节 revision、证据文件或交付映射，供引用可达性清理使用。 */
    refs: z.array(z.string()).max(20).optional(),
  })
  .strict()

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>

export const ReviewFileSchema = z
  .object({
    businessName: z.string(),
    findings: z.array(ReviewFindingSchema),
    updatedAt: z.string(),
  })
  .strict()

// ── 章节 schema 注册表 ──────────────────────────────────────────────────
export const CHAPTER_PAYLOAD_SCHEMAS: Partial<Record<ChapterId, z.ZodTypeAny>> = {
  1: Chapter1Schema,
  2: Chapter2Schema,
  4: Chapter4Schema,
  5: Chapter5Schema,
  6: Chapter6Schema,
  7: Chapter7Schema,
  8: Chapter8Schema,
  9: Chapter9Schema,
}

/** 章节字段契约：工具拒绝时随错误一起回传，模型不必再翻工具源码或盲试字段。 */
export const CHAPTER_FIELD_SPEC: Partial<
  Record<ChapterId, { fields: string[]; enums?: Record<string, readonly string[]> }>
> = {
  1: {
    fields: [
      "requirementId",
      "dataOwner",
      "businessGoal",
      "audiences",
      "decisionScenes",
      "expectedValue",
      "goalSource?",
      "goalConfidence?",
      "goalEvidence?",
    ],
    enums: {
      goalSource: ["user", "derived", "derived-confirmed"],
      goalConfidence: ["high", "medium", "low"],
    },
  },
  2: {
    fields: [
      "scenes[].name",
      "scenes[].purpose",
      "scenes[].dimensions",
      "scenes[].granularity",
      "deliveryDimensions[].name",
      "deliveryDimensions[].shortName",
    ],
  },
  4: {
    fields: [
      "timeRange",
      "sourceSystems[].name",
      "sourceSystems[].businessObject",
      "sourceSystems[].verification",
      "processingSteps",
      "deliveryObjects[].name",
      "deliveryObjects[].shortName",
      "deliveryObjects[].domainCode",
      "deliveryObjects[].layer",
    ],
    enums: { layer: DELIVERY_LAYERS },
  },
  5: {
    fields: ["frequency", "latestAvailableTime", "historyBackfill"],
    enums: { frequency: REFRESH_CODES },
  },
  6: {
    fields: ["outputs[].type", "outputs[].consumer", "outputs[].access"],
    enums: { type: OUTPUT_TYPES },
  },
  7: {
    fields: ["rules[].ruleType", "rules[].description", "rules[].tolerance"],
    enums: { ruleType: QUALITY_RULE_LABELS },
  },
  8: {
    fields: ["priority", "criteria"],
    enums: { priority: PRIORITIES },
  },
  9: {
    fields: ["questions[].question", "questions[].impact"],
  },
}

export function chapterFieldSpec(chapter: ChapterId) {
  return CHAPTER_FIELD_SPEC[chapter] ?? null
}

/** 把 zod 错误折叠成紧凑的 "path: message" 数组，便于低成本回传模型。 */
export function flattenIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const at = issue.path.length ? issue.path.join(".") : "(root)"
    return `${at}: ${issue.message}`
  })
}
