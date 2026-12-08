/**
 * S6 汇总与落盘（编排器独占）。
 *
 * 硬约束（防止措辞放大置信度）：
 * - 只从 `.diag/runs/<runId>/findings.json` 读结论，**不接受**模型在本工具参数里重述 verdict；
 * - 结论级别不得高于引擎画像声明的上限（超过就由本工具确定性下调，并写进 unknowns）；
 * - category=UNRESOLVED 时强制 rootCause=null / confidence=0 / level=L4；
 * - confidence<0.5 时不允许停在 L1/L2，一律下调到 L3。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "../../../shared/legacy-tool"
import { z } from "zod"
import {
  CODES,
  capabilitiesFullPath,
  capabilitiesPath,
  clampVerdict,
  evidenceDir,
  findingsPath,
  profileOf,
  reportPath,
  schedulerFindingsPath,
  type Level,
} from "../lib/constants"
import { mergeReportGaps } from "../lib/capability"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { loadScope } from "../lib/scope"
import {
  CapabilityReportSchema,
  EvidencePackSchema,
  FindingSchema,
  renderReport,
  type CapabilityReport,
  type EvidencePack,
  type Finding,
  type NextStep,
  type Report,
} from "../lib/schema"
import { nowIso, readJson, writeJsonAtomic, writeTextAtomic } from "../../../shared/lib/io"
import { sha256 } from "../../../shared/lib/util"

/**
 * 「已尝试的取证」不能由模型自述（容易漏报），直接从本轮落盘的证据包还原：
 * 每个 pack 的 channel / 行数 / 调用次数 / 是否截断 / 降级原因都是确定性事实。
 */
function readEvidencePacks(root: string, runId: string): EvidencePack[] {
  const dir = evidenceDir(root, runId)
  if (!fs.existsSync(dir)) return []
  const packs: EvidencePack[] = []
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    const parsed = EvidencePackSchema.safeParse(readJson(path.join(dir, file)))
    if (parsed.success) packs.push(parsed.data)
  }
  return packs.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/**
 * 完整能力表只给报告/运维使用：包含 backend、配置键与 metricSemantics。
 * 旧 run 的 capabilities.json 就是完整能力表，这里做兼容读取。
 */
function readFullCapabilities(root: string, runId: string): CapabilityReport | null {
  const full = CapabilityReportSchema.safeParse(readJson(capabilitiesFullPath(root, runId)))
  if (full.success) return full.data
  const legacy = CapabilityReportSchema.safeParse(readJson(capabilitiesPath(root, runId)))
  return legacy.success ? legacy.data : null
}

/** 引擎的建议优先，编排器只补调度/运维动作；按 action 去重。 */
function mergeNextSteps(recommendations: NextStep[], nextSteps: NextStep[]): NextStep[] {
  const seen = new Set<string>()
  return [...recommendations, ...nextSteps].filter((step) => {
    if (seen.has(step.action)) return false
    seen.add(step.action)
    return true
  })
}

function collectAttempted(packs: EvidencePack[]): Report["attempted"] {
  return packs.slice(0, 20).map((pack) => ({
    step: pack.step,
    channel: pack.channel
      ? `${pack.channel.serviceType}/${pack.channel.componentId}/${pack.channel.stream}`
      : pack.step === "s2-config"
        ? "config.query"
        : pack.step === "s2-task-definition"
          ? "schedule.task-definition"
          : "metrics.query",
    result: [
      pack.scan.degraded ? "degraded" : "ok",
      `${pack.scan.lines} lines`,
      `${pack.scan.pages} calls`,
      pack.scan.truncated ? "truncated" : "",
    ].filter(Boolean).join(", "),
    note: pack.scan.degradationReason ?? pack.gaps[0]?.reason,
  }))
}

export default tool({
  description:
    "S6：读取 findings.json 渲染最终报告并落盘（{服务类型}/{作业标识}/*.md + *.json）。不得在参数里重述结论；结论级别超过引擎上限或置信度不足时会被确定性下调。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    extraUnknowns: z.array(z.string()).optional().describe("额外需要标注为「未验证」的事项"),
    nextSteps: z
      .array(z.object({ action: z.string(), owner: z.string().optional(), expectedGain: z.string().optional() }))
      .optional()
      .describe("建议的下一步（只描述动作，不执行）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      const profile = profileOf(scope.engine)

      const raw = readJson<unknown>(findingsPath(root, args.runId))
      if (!raw) {
        return toolFail(CODES.SCHEMA, `未找到 findings.json（runId=${args.runId}）。请先由引擎 agent 写入结论。`)
      }
      const parsed = FindingSchema.safeParse(raw)
      if (!parsed.success) {
        return toolFail(
          CODES.SCHEMA,
          `findings.json 不合法：${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
        )
      }
      const finding = parsed.data
      const ceiling: Level = profile?.ceiling ?? "L4"
      const clamped = clampVerdict({
        category: finding.verdict.category,
        level: finding.verdict.level,
        confidence: finding.verdict.confidence,
        ceiling,
      })

      const unknowns = [...finding.unknowns, ...clamped.notes, ...(args.extraUnknowns ?? [])]
      const diagnosable = (profile?.evidenceTier ?? "none") !== "none"
      const packs = readEvidencePacks(root, args.runId)

      // DS 侧结论：唯一来源 diag-scheduler；只分列展示，不并入引擎 verdict。
      const schedulerRaw = readJson<unknown>(schedulerFindingsPath(root, args.runId))
      const schedulerParsed = schedulerRaw ? FindingSchema.safeParse(schedulerRaw) : null
      const schedulerFinding = schedulerParsed?.success ? schedulerParsed.data : null
      const conflict = Boolean(
        schedulerFinding
        && schedulerFinding.verdict.category !== "UNRESOLVED"
        && finding.verdict.category !== "UNRESOLVED"
        && schedulerFinding.verdict.category !== finding.verdict.category,
      )

      // agent 只写逻辑缺口；这里用完整能力表确定性地补齐运维细节（配置键/接口）。
      // 调度侧缺口与引擎缺口按 signal 合并，避免报告缺一半。
      const findingGapsWithScheduler = [...finding.gaps]
      for (const gap of schedulerFinding?.gaps ?? []) {
        const existing = findingGapsWithScheduler.find((item) => item.signal === gap.signal)
        if (existing) {
          existing.requirements = [...new Set([...existing.requirements, ...gap.requirements])]
          existing.neededInterface = existing.neededInterface ?? gap.neededInterface
          existing.code = existing.code ?? gap.code
        } else {
          findingGapsWithScheduler.push(gap)
        }
      }
      const gaps = mergeReportGaps(
        findingGapsWithScheduler,
        readFullCapabilities(root, args.runId),
        profile?.gaps ?? [],
      )

      const report: Report = {
        runId: args.runId,
        title: `${profile?.label ?? scope.engine} 任务诊断报告（${scope.mode === "FAILED" ? "失败排查" : "性能变慢"}）`,
        engine: scope.engine,
        mode: scope.mode,
        diagnosable,
        ceiling,
        ceilingReason: profile?.ceilingReason ?? "未登记引擎，无证据能力",
        evidenceTier: profile?.evidenceTier ?? "none",
        fingerprintVersion: [...packs].reverse().find((pack) => pack.fingerprintVersion)?.fingerprintVersion,
        target: scope.target ?? ({} as never),
        verdict: {
          category: finding.verdict.category,
          subCategory: finding.verdict.subCategory,
          rootCause: finding.verdict.category === "UNRESOLVED" ? null : finding.verdict.rootCause,
          confidence: finding.verdict.category === "UNRESOLVED" ? 0 : finding.verdict.confidence,
          level: clamped.level,
        },
        phase: finding.phase,
        evidence: finding.evidence,
        attempted: collectAttempted(packs),
        gaps,
        unknowns,
        nextSteps: mergeNextSteps(finding.recommendations ?? [], args.nextSteps ?? []),
        scheduler: schedulerFinding
          ? {
              source: "diag-scheduler",
              findingsPath: schedulerFindingsPath(root, args.runId).replace(`${root}/`, ""),
              verdict: {
                category: schedulerFinding.verdict.category,
                subCategory: schedulerFinding.verdict.subCategory,
                rootCause:
                  schedulerFinding.verdict.category === "UNRESOLVED"
                    ? null
                    : schedulerFinding.verdict.rootCause,
                confidence:
                  schedulerFinding.verdict.category === "UNRESOLVED"
                    ? 0
                    : schedulerFinding.verdict.confidence,
                level: schedulerFinding.verdict.category === "UNRESOLVED" ? "L4" : schedulerFinding.verdict.level,
              },
              phase: schedulerFinding.phase,
              evidence: schedulerFinding.evidence,
              conflict,
            }
          : null,
        generatedAt: nowIso(),
      }

      const file = reportPath(root, {
        engine: scope.engine,
        mode: scope.mode,
        taskName: scope.target?.taskName,
        jobId: scope.target?.jobId,
        applicationId: scope.target?.applicationId,
        appId: scope.target?.appId,
        taskInstanceId: scope.target?.taskInstanceId,
      })
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const markdown = renderReport(report)
      writeTextAtomic(file, markdown)
      writeJsonAtomic(file.replace(/\.md$/, ".json"), report)

      return toolOk({
        runId: args.runId,
        reportPath: path.relative(root, file),
        reportJsonPath: path.relative(root, file.replace(/\.md$/, ".json")),
        reportHash: `sha256:${sha256(markdown)}`,
        level: clamped.level,
        ceiling,
        clamped: clamped.notes.length > 0,
        clampNotes: clamped.notes,
        diagnosable,
        scheduler: schedulerFinding
          ? {
              source: "diag-scheduler",
              level: report.scheduler?.verdict.level ?? null,
              conflict,
            }
          : null,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
