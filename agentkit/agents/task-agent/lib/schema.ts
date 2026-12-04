/**
 * 运行时契约（zod）。所有落盘的 JSON 都必须先过这里的校验再用，
 * 避免模型写出「看起来对但字段缺失」的 findings 被当成结论。
 *
 * 命名与方案 §7.3 一一对应：Scope / EvidencePack / Finding / Report。
 */
import { z } from "zod"
import { ALL_ENGINES, VERDICT_CATEGORIES } from "./constants"

export const EngineSchema = z.enum(ALL_ENGINES as unknown as [string, ...string[]])
export const ModeSchema = z.enum(["FAILED", "SLOW"])
export const LevelSchema = z.enum(["L1", "L2", "L3", "L4"])
export const CategorySchema = z.enum(VERDICT_CATEGORIES as unknown as [string, ...string[]])
export const ConfidenceSchema = z.number().min(0).max(1)

const RefMapSchema = z.record(z.string(), z.string())

// ── 通道 ────────────────────────────────────────────────────────────────
/** 后端五层模型的四元组 + stream：serviceType → componentId → hostId → dataTypeId。 */
export const ChannelSchema = z.object({
  serviceType: z.string().min(1),
  componentId: z.string().min(1),
  hostId: z.string().min(1),
  dataTypeId: z.enum(["log.service", "log.task"]),
  stream: z.enum(["stdout", "stderr", "slowquery"]),
  refKey: z.string().optional(),
  requiredAnyRefs: z.array(z.string()).optional(),
  label: z.string().optional(),
})
export type Channel = z.infer<typeof ChannelSchema>

export const ChannelRefSchema = z.object({
  serviceType: z.string().min(1),
  componentId: z.string().min(1),
  hostId: z.string().min(1),
  dataTypeId: z.enum(["log.service", "log.task"]),
  stream: z.enum(["stdout", "stderr", "slowquery"]),
  ref: RefMapSchema,
})

// ── 目标 ────────────────────────────────────────────────────────────────
export const TimeRangeSchema = z.object({
  start: z.string().optional(),
  end: z.string().optional(),
})

export const TargetSchema = z.object({
  engine: z.string().min(1),
  cluster: z.string().default("default"),
  taskName: z.string().optional(),
  deployMode: z.enum(["cluster", "client", "unknown"]).default("unknown"),
  taskInstanceId: z.string().optional(),
  applicationId: z.string().optional(),
  appId: z.string().optional(),
  jobId: z.string().optional(),
  ref: RefMapSchema.default({}),
  timeRange: TimeRangeSchema.optional(),
})
export type Target = z.infer<typeof TargetSchema>

export const CandidateSchema = z.object({
  engine: z.string().min(1),
  cluster: z.string().default("default"),
  confidence: z.enum(["exact", "derived", "guessed"]),
  source: z.string().min(1),
  refs: RefMapSchema,
  channels: z.array(ChannelSchema).default([]),
  deployMode: z.enum(["cluster", "client", "unknown"]).default("unknown"),
  evidence: z.string().optional(),
})
export type Candidate = z.infer<typeof CandidateSchema>

// ── 能力 ────────────────────────────────────────────────────────────────
export const SignalSchema = z.object({
  signal: z.string().min(1),
  status: z.enum(["available", "unavailable", "unverified"]),
  via: z.string().optional(),
  dataTypeId: z.string().optional(),
  stream: z.string().optional(),
  reason: z.string().optional(),
  /** 类型化能力码：NOT_CONFIGURED / DATA_TYPE_NOT_IMPLEMENTED / STREAM_NOT_SUPPORTED / INVALID_ARGUMENT ... */
  code: z.string().optional(),
  detail: z.string().optional(),
  need: z.string().optional(),
  /** 需要补齐的配置键或接口；不可用时不得为空。 */
  requirements: z.array(z.string()).default([]),
  verified: z.boolean().optional(),
})
export type Signal = z.infer<typeof SignalSchema>

/** 目录里的指标语义聚合项（metricSemantics[]）。 */
export const MetricCatalogViewSchema = z.object({
  serviceType: z.string().optional(),
  componentId: z.string().optional(),
  name: z.string().min(1),
  type: z.string().nullish(),
  unit: z.string().nullish(),
  rateApplicable: z.boolean().optional(),
  pattern: z.string().nullish(),
  discoveryMode: z.string().optional(),
  available: z.boolean().optional(),
  typeKnown: z.boolean().optional(),
  discoverySource: z.string().nullish(),
  manual: z.boolean().optional(),
  note: z.string().nullish(),
})
export type MetricCatalogView = z.infer<typeof MetricCatalogViewSchema>

export const EngineCapabilitySchema = z.object({
  engine: z.string().min(1),
  cluster: z.string().default("default"),
  diagnosable: z.enum(["full", "partial", "none"]),
  signals: z.array(SignalSchema).default([]),
  diagnosisTypes: z.array(ModeSchema).default([]),
  limits: z.object({
    maxLines: z.number().optional(),
    maxBytes: z.number().optional(),
    maxComponents: z.number().optional(),
    maxVertices: z.number().optional(),
  }).default({}),
  /** 目录声明了且后端实现的结构化证据（如 exception_summary）。 */
  evidence: z.array(z.string()).default([]),
  /** 运行时发现到的指标语义；供引擎 agent 解析指标所属组件与 rate 适用性。 */
  metricSemantics: z.array(MetricCatalogViewSchema).default([]),
  /** 本次运行额外授权的跨引擎共享通道（DS 任务日志）。 */
  sharedChannelIds: z.array(z.string()).default([]),
})
export type EngineCapability = z.infer<typeof EngineCapabilitySchema>

export const CapabilityReportSchema = z.object({
  runId: z.string().min(1),
  generatedAt: z.string().min(1),
  engines: z.array(EngineCapabilitySchema),
  degraded: z.boolean().default(false),
})
export type CapabilityReport = z.infer<typeof CapabilityReportSchema>

// ── Agent 可见的能力视图 ────────────────────────────────────────────────
/**
 * 引擎 agent 只能看到「逻辑通道」：id / status / stream / coverage。
 * 存储后端、采集方式、配置键、指标目录属于运维细节，只写入 capabilities.full.json，
 * 由 local-diag-save-report 在渲染报告时确定性合并，避免污染 agent 的推理。
 */
export const AgentChannelSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["available", "unavailable", "unverified"]),
  stream: z.string().optional(),
  coverage: z.string().min(1),
  refKey: z.string().optional(),
  note: z.string().optional(),
})
export type AgentChannel = z.infer<typeof AgentChannelSchema>

export const AgentCapabilityGapSchema = z.object({
  signal: z.string().min(1),
  reason: z.string().min(1),
  code: z.string().optional(),
  /** 逻辑能力缺口（不含配置键/后端名）。 */
  neededCapability: z.string().min(1),
})
export type AgentCapabilityGap = z.infer<typeof AgentCapabilityGapSchema>

export const AgentCapabilityReportSchema = z.object({
  runId: z.string().min(1),
  generatedAt: z.string().min(1),
  engine: z.string().min(1),
  cluster: z.string().default("default"),
  mode: ModeSchema,
  deployMode: z.enum(["cluster", "client", "unknown"]).default("unknown"),
  diagnosable: z.enum(["full", "partial", "none"]),
  ceiling: LevelSchema,
  ceilingReason: z.string().min(1),
  evidenceTier: z.string().min(1),
  /** 目录已实现的结构化证据名（如 exception_summary）；不暴露后端。 */
  evidence: z.array(z.string()).default([]),
  channels: z.array(AgentChannelSchema).default([]),
  sharedChannels: z.array(AgentChannelSchema).default([]),
  metrics: z.object({
    available: z.boolean(),
    families: z.array(z.string()).default([]),
    autoLimit: z.number().int().positive(),
  }),
  gaps: z.array(AgentCapabilityGapSchema).default([]),
  notes: z.array(z.string()).default([]),
})
export type AgentCapabilityReport = z.infer<typeof AgentCapabilityReportSchema>

// ── 作用域票据 ──────────────────────────────────────────────────────────
export const ScopeSchema = z.object({
  runId: z.string().min(1),
  engine: z.string().min(1),
  mode: ModeSchema,
  createdAt: z.string().min(1),
  target: TargetSchema.nullable(),
  allowedChannels: z.array(ChannelSchema),
  forbiddenChannels: z.array(z.object({ channelKey: z.string(), reason: z.string() })).default([]),
  budget: z.object({ calls: z.number().int().positive(), scanBytes: z.number().int().positive() }),
})
export type Scope = z.infer<typeof ScopeSchema>

// ── 证据包 ──────────────────────────────────────────────────────────────
export const SignatureSchema = z.object({

  id: z.string(),
  signature: z.string(),
  level: z.enum(["FATAL", "ERROR", "WARN", "INFO", "DEBUG", "UNKNOWN"]),
  count: z.number().int().nonnegative(),
  firstSeen: z.string().nullable(),
  lastSeen: z.string().nullable(),
  firstLine: z.number().int().nonnegative(),
  lastLine: z.number().int().nonnegative(),
  exceptionClass: z.string().nullable(),
  samples: z.array(
    z.object({
      line: z.number().int().nonnegative(),
      text: z.string(),
      context: z.array(z.string()),
    }),
  ),
})

export type Signature = z.infer<typeof SignatureSchema>

export const MetricPointSchema = z.object({
  family: z.string().optional(),
  name: z.string().min(1),
  scope: z.string().optional(),
  component: z.string().optional(),
  sourceMetric: z.string().optional(),
  value: z.union([z.number(), z.string()]).nullable(),
  unit: z.string().optional(),
  /** AVAILABLE / ZERO / UNAVAILABLE / NOT_SUPPORTED；与后端 RuntimeMetric 逐字一致。 */
  availability: z.string().optional(),
  reason: z.string().nullish(),
  verified: z.boolean().optional(),
  unavailable: z.boolean().optional(),
})

export type MetricPoint = z.infer<typeof MetricPointSchema>

export const FactSchema = z.object({
  key: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  source: z.string().min(1),
})

export type Fact = z.infer<typeof FactSchema>

export const GapSchema = z.object({
  signal: z.string().min(1),
  reason: z.string().min(1),
  code: z.string().optional(),
  /** 需要补齐的配置键 / 接口；不可用时不得为空。 */
  requirements: z.array(z.string()).default([]),
  neededInterface: z.string().optional(),
})
export type Gap = z.infer<typeof GapSchema>

/** 引擎结构化异常（Flink exception_summary）；不拍平成日志行。 */
export const ConcurrentExceptionSchema = z.object({
  exceptionName: z.string().nullish(),
  rootCause: z.string().nullish(),
  taskName: z.string().nullish(),
  timestamp: z.string().nullish(),
  taskManagerId: z.string().nullish(),
  endpoint: z.string().nullish(),
  stackTrace: z.string().nullish(),
  stackTraceTruncated: z.boolean().optional(),
  stackTraceChars: z.number().optional(),
})
export type ConcurrentException = z.infer<typeof ConcurrentExceptionSchema>

export const EvidenceExceptionSchema = ConcurrentExceptionSchema.extend({
  serverTruncated: z.boolean().optional(),
  failureLabels: z.record(z.string(), z.string()).optional(),
  concurrentExceptions: z.array(ConcurrentExceptionSchema).default([]),
})
export type EvidenceException = z.infer<typeof EvidenceExceptionSchema>

export const EvidencePackSchema = z.object({
  runId: z.string().min(1),
  engine: z.string().min(1),
  step: z.string().min(1),
  channel: ChannelRefSchema.optional(),
  fingerprintVersion: z.string().optional(),
  scan: z.object({
    bytes: z.number().int().nonnegative().default(0),
    lines: z.number().int().nonnegative().default(0),
    pages: z.number().int().nonnegative().default(0),
    truncated: z.boolean().default(false),
    degraded: z.boolean().default(false),
    degradationReason: z.string().nullish(),
  }),
  signatures: z.array(SignatureSchema).default([]),
  metrics: z.array(MetricPointSchema).default([]),
  /** 结构化异常摘要；与 signatures 并列，避免把异常压成日志行。 */
  exceptions: z.array(EvidenceExceptionSchema).default([]),
  facts: z.array(FactSchema).default([]),
  gaps: z.array(GapSchema).default([]),
  createdAt: z.string().min(1),
})
export type EvidencePack = z.infer<typeof EvidencePackSchema>

// ── 结论 ────────────────────────────────────────────────────────────────
export const EvidenceItemSchema = z.object({
  kind: z.enum(["log_signature", "metric", "fact", "config", "exception"]),
  /** 证据来源域：engine / ds-shared / upstream / scheduler；引用 ds-task-* 必须标 ds-shared。 */
  source: z.enum(["engine", "ds-shared", "upstream", "scheduler"]).optional(),
  packPath: z.string().optional(),
  signatureId: z.string().optional(),
  locator: z.string().optional(),
  quote: z.string().optional(),
  count: z.number().optional(),
  metric: z.string().optional(),
  value: z.union([z.number(), z.string(), z.boolean(), z.null()]).optional(),
})

export const NextStepSchema = z.object({
  action: z.string().min(1),
  owner: z.string().optional(),
  expectedGain: z.string().optional(),
})
export type NextStep = z.infer<typeof NextStepSchema>

const FindingObjectSchema = z.object({
  runId: z.string().min(1),
  engine: z.string().min(1),
  mode: ModeSchema,
  phase: z.string().min(1),
  verdict: z.object({
    category: CategorySchema,
    subCategory: z.string().optional(),
    rootCause: z.string().nullable(),
    confidence: ConfidenceSchema,
    level: LevelSchema,
  }),
  evidence: z.array(EvidenceItemSchema).default([]),
  rejected: z.array(z.object({ category: z.string(), reason: z.string() })).default([]),
  gaps: z.array(GapSchema).default([]),
  unknowns: z.array(z.string()).default([]),
  /** 引擎侧给出的可执行修复建议；报告会优先展示，编排器只补调度/运维动作。 */
  recommendations: z.array(NextStepSchema).default([]),
  /** 引擎 agent 回传：症状是否指向调度侧（编排器据此触发 diag-scheduler）。 */
  schedulerSideSuspected: z.boolean().optional(),
  createdAt: z.string().min(1),
})

/** RESOURCE/CODE 类结论必须给出可执行修复建议，否则报告只会在描述现象。 */
export const FindingSchema = FindingObjectSchema.superRefine((value, ctx) => {
  if (
    (value.verdict.category === "RESOURCE" || value.verdict.category === "CODE")
    && value.recommendations.length === 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["recommendations"],
      message: "RESOURCE/CODE 结论必须至少给出 1 条 recommendations（修复或下一步验证方案）",
    })
  }
})
export type Finding = z.infer<typeof FindingSchema>

// ── 报告 ────────────────────────────────────────────────────────────────
export const ReportSchema = z.object({
  runId: z.string().min(1),
  title: z.string().min(1),
  engine: z.string().min(1),
  mode: ModeSchema,
  diagnosable: z.boolean(),
  /** 该引擎的结论能力上限（来自 ENGINE_PROFILES，不允许被模型抬高） */
  ceiling: LevelSchema,
  ceilingReason: z.string().min(1),
  evidenceTier: z.enum(["job-executor", "job-vertex-tm", "process-log", "none"]),
  fingerprintVersion: z.string().optional(),
  target: TargetSchema,
  verdict: FindingObjectSchema.shape.verdict,
  phase: z.string().optional(),
  evidence: z.array(EvidenceItemSchema).default([]),
  attempted: z.array(
    z.object({
      step: z.string(),
      channel: z.string(),
      result: z.string(),
      note: z.string().optional(),
    }),
  ).default([]),
  gaps: z.array(GapSchema).default([]),
  unknowns: z.array(z.string()).default([]),
  nextSteps: z.array(NextStepSchema).default([]),
  /**
   * DS 侧结论：唯一来源 diag-scheduler（scheduler-findings.json）。
   * 与引擎结论分列展示，不参与 verdict 合并；冲突只标注，不裁决。
   */
  scheduler: z.object({
    source: z.literal("diag-scheduler"),
    findingsPath: z.string().optional(),
    verdict: FindingObjectSchema.shape.verdict,
    phase: z.string().optional(),
    evidence: z.array(EvidenceItemSchema).default([]),
    /** 引擎与调度两路类别不一致时为 true（只标注，不合并 rootCause）。 */
    conflict: z.boolean().default(false),
  }).nullish(),
  generatedAt: z.string().min(1),
})
export type Report = z.infer<typeof ReportSchema>

// ── 报告渲染（唯一实现，local-diag-save-report 与 local-diag-unsupported-report 共用）──
function cell(text: unknown): string {
  const value = text === null || text === undefined ? "" : String(text)
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
}

export function renderReport(report: Report): string {
  const lines: string[] = []
  lines.push(`# ${report.title}`)
  lines.push("")
  lines.push(`- 运行 ID：\`${report.runId}\``)
  lines.push(`- 引擎：\`${report.engine}\`　诊断类型：\`${report.mode}\``)
  lines.push(`- 目标：\`${report.target.cluster}\` / ${report.target.applicationId || report.target.jobId || report.target.taskInstanceId || "（未提供强引用）"}`)
  if (report.target.deployMode && report.target.deployMode !== "unknown") {
    lines.push(`- 部署模式：\`${report.target.deployMode}\``)
  }
  lines.push(`- 证据层级：${report.evidenceTier}　结论上限：${report.ceiling}`)
  lines.push(`- 结论分级：${report.verdict.level}　置信度：${report.verdict.confidence}`)
  lines.push(`- 生成时间：${report.generatedAt}`)
  lines.push("")

  lines.push("## 结论")
  lines.push("")
  if (!report.diagnosable) {
    lines.push("**该类型当前不可诊断。** 下列结论为 `UNRESOLVED`，不构成任何归因。")
    lines.push("")
  }
  lines.push(`- 类别：\`${report.verdict.category}\`${report.verdict.subCategory ? ` / \`${report.verdict.subCategory}\`` : ""}`)
  lines.push(`- 根因：${report.verdict.rootCause ?? "（无法定位）"}`)
  lines.push(`- 证据能力上限说明：${report.ceilingReason}`)
  if (report.phase) lines.push(`- 失败相位：${report.phase}`)
  lines.push("")

  if (report.scheduler) {
    const scheduler = report.scheduler
    lines.push("## 调度侧结论（来源：diag-scheduler）")
    lines.push("")
    lines.push(`- 类别：\`${scheduler.verdict.category}\`${scheduler.verdict.subCategory ? ` / \`${scheduler.verdict.subCategory}\`` : ""}`)
    lines.push(`- 根因：${scheduler.verdict.rootCause ?? "（无法定位）"}`)
    lines.push(`- 结论分级：${scheduler.verdict.level}　置信度：${scheduler.verdict.confidence}`)
    if (scheduler.phase) lines.push(`- 失败相位：${scheduler.phase}`)
    if (scheduler.findingsPath) lines.push(`- 出处：\`${scheduler.findingsPath}\``)
    if (scheduler.conflict) {
      lines.push("")
      lines.push(
        `> 两路结论并列：引擎侧 \`${report.verdict.category}\` / 调度侧 \`${scheduler.verdict.category}\`，`
        + "未做 rootCause 合并，需用户或上层编排器裁决。",
      )
    }
    lines.push("")
    if (scheduler.evidence.length > 0) {
      lines.push("| # | 类型 | 位置 | 内容 |")
      lines.push("|---|---|---|---|")
      scheduler.evidence.forEach((item, index) => {
        const content = item.quote ?? item.locator ?? item.metric ?? ""
        lines.push(
          `| ${index + 1} | ${cell(item.kind)} | ${cell(item.packPath ?? item.locator)} | ${cell(content)} |`,
        )
      })
      lines.push("")
    }
  }

  lines.push("## 证据")
  lines.push("")
  if (report.evidence.length === 0) {
    lines.push("（无有效证据）")
  } else {
    lines.push("| # | 类型 | 位置 | 内容 | 计数 |")
    lines.push("|---|---|---|---|---|")
    report.evidence.forEach((item, index) => {
      // 内容列优先用引文/指标值；模型没给 quote 时退回 locator，避免整列空白。
      const content =
        item.quote ??
        (item.metric
          ? item.metric.includes("=") || item.value === undefined
            ? item.metric
            : `${item.metric} = ${item.value}`
          : item.locator ?? "")
      const count = item.count ?? (typeof item.value === "number" ? item.value : "")
      lines.push(
        `| ${index + 1} | ${cell(item.kind)} | ${cell(item.packPath)} | ${cell(content)} | ${cell(count)} |`,
      )
    })
  }
  lines.push("")

  lines.push("## 已尝试的取证")
  lines.push("")
  if (report.attempted.length === 0) {
    lines.push("（无）")
  } else {
    lines.push("| 步骤 | 通道 | 结果 | 备注 |")
    lines.push("|---|---|---|---|")
    report.attempted.forEach((item) => {
      lines.push(`| ${cell(item.step)} | ${cell(item.channel)} | ${cell(item.result)} | ${cell(item.note ?? "")} |`)
    })
  }
  lines.push("")

  lines.push("## 缺口（neededInterface）")
  lines.push("")
  if (report.gaps.length === 0) {
    lines.push("（无）")
  } else {
    lines.push("| 信号 | 原因 | 需要的接口 |")
    lines.push("|---|---|---|")
    report.gaps.forEach((gap) => {
      lines.push(`| ${cell(gap.signal)} | ${cell(gap.reason)} | ${cell(gap.neededInterface ?? "（未给出）")} |`)
    })
  }
  lines.push("")

  if (report.unknowns.length > 0) {
    lines.push("## 未验证事项")
    lines.push("")
    report.unknowns.forEach((item) => lines.push(`- ${item}`))
    lines.push("")
  }

  if (report.nextSteps.length > 0) {
    lines.push("## 解决方案 / 下一步")
    lines.push("")
    report.nextSteps.forEach((step) => {
      const owner = step.owner ? `（${step.owner}）` : ""
      const gain = step.expectedGain ? ` —— ${step.expectedGain}` : ""
      lines.push(`- ${step.action}${owner}${gain}`)
    })
    lines.push("")
  }

  lines.push("---")
  lines.push("")
  lines.push(
    `> 本报告由 task-diag 套件生成。指纹算法版本：${report.fingerprintVersion ?? "n/a"}；结论不高于 ${report.ceiling}。`,
  )
  lines.push("")
  return lines.join("\n")
}
