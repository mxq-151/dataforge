/**
 * 指标分批提交：内置 R08（全局唯一）/ R09（口径五项）/ R11（维度格式）/ R18（字段形状）即时校验。
 * 整批原子：任一条不通过则整批不落盘，返回逐条原因。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { recordChildResult, validateEvidenceRefs } from "../lib/child-results"
import { refreshRunState } from "../lib/run-state"
import {
  CALIBER_PARTS,
  DELIVERY_LAYERS,
  DIMENSION_NONE,
  METRIC_BATCH_LIMIT,
  METRIC_KEYS,
  nowIso,
  readJson,
  ruleOf,
  secPath,
  snapshotSection,
  updateJson,
  workPath,
  type SectionState,
} from "../lib/constants"
import { MetricSchema, checkMetricShape } from "../lib/schema"

type Rejected = { index: number; name: string | null; rule: string; code: string; issues: string[] }

/** 被拒时随错误回传的契约，避免模型去翻工具源码确认顺序/枚举。 */
const EXPECTED_METRIC_CONTRACT = {
  fieldOrder: METRIC_KEYS,
  caliberFields: CALIBER_PARTS.map((part) => part.key),
  enums: {
    layer: DELIVERY_LAYERS,
    nullHandling: ["zero", "exclude", "keep_null"],
  },
  rules: {
    shortName: "小写字母开头的 snake_case，<= 32 字符",
    domainCode: "小写英文字母/数字",
    dimensions: "多个维度用「、」，层级用「→」，不混用逗号/分号",
  },
}

/** R11：维度写法（分隔符、层级箭头、「无」的独占性）。 */
function checkDimensionText(value: string): string[] {
  const issues: string[] = []
  if (value !== DIMENSION_NONE) {
    if (/[,，;；]/.test(value)) issues.push("多个维度请用「、」分隔，不要使用逗号或分号")
    if (/->/.test(value)) issues.push("层级请用「→」由粗到细，不要用半角 ->")
    if ((value.match(/（/g) ?? []).length !== (value.match(/）/g) ?? []).length) {
      issues.push("括号不闭合，层级说明请写成「时间（日→周→月）」")
    }
  } else if (value.trim() !== DIMENSION_NONE) {
    issues.push("确实无需下钻的指标请只填「无」")
  }
  return issues
}

export default tool({
  description: `分批提交第 3 章指标（每批最多 ${METRIC_BATCH_LIMIT} 条）。内置 R18 字段形状、R09 口径五项、R11 维度格式、R08 全局唯一性校验；整批通过才合并进 run 目录下的 sec3.json。修订本次会话或目标文档已有指标用 mode="upsert"（同名替换），默认 append 拒绝重名。`,
  args: {
    metrics: z.array(z.unknown()).min(1).describe(`指标数组，长度 <= ${METRIC_BATCH_LIMIT}`),
    mode: z
      .enum(["append", "upsert"])
      .optional()
      .describe('写入模式：append（默认，同名拒绝）或 upsert（本次会话已提交的同名指标原位替换）'),
    note: z.string().optional().describe("本批次的说明，例如「第一批：交易域核心指标」"),
    evidenceRefs: z
      .array(z.string().min(1))
      .describe("本次写作实际读取的证据文件路径（取 ContextPacket evidencePaths 中真实存在的绝对路径），不能为空"),
  },
  async execute(args, context) {
    const root = context.directory
    const batch = args.metrics
    const mode = args.mode ?? "append"
    const ruleR08 = ruleOf("R08")
    const ruleR09 = ruleOf("R09")
    const ruleR11 = ruleOf("R11")
    const ruleR18 = ruleOf("R18")

    if (batch.length > METRIC_BATCH_LIMIT) {
      return JSON.stringify({
        ok: false,
        code: "E_BATCH_LIMIT",
        message: `单批最多 ${METRIC_BATCH_LIMIT} 条，本次提交 ${batch.length} 条。请拆分后重提。`,
      })
    }

    const contextInfo = readJson<{ existingMetricNames?: string[] }>(workPath(root, "context.json"))
    const evidence = validateEvidenceRefs(root, args.evidenceRefs)
    if (!evidence.ok) {
      return JSON.stringify({
        ok: false,
        code: evidence.code,
        missing: evidence.missing,
        batchSize: batch.length,
        wrote: false,
        message: evidence.message,
      })
    }
    const sec3File = secPath(root, 3)
    let response = ""
    updateJson<SectionState>(sec3File, (state) => {
      const accumulated: any[] = Array.isArray(state?.payload) ? (state!.payload as any[]) : []

      const docNames = new Set(contextInfo?.existingMetricNames ?? [])
      const sessionIndex = new Map<string, number>()
      accumulated.forEach((metric, index) => {
        if (metric?.name) sessionIndex.set(metric.name, index)
      })
      const batchNames = new Set<string>()

      const rejected: Rejected[] = []
      const accepted: any[] = []

      batch.forEach((raw, index) => {
        const pushReject = (rule: string, code: string, issues: string[], name: string | null) => {
          rejected.push({ index, name, rule, code, issues })
        }

        const shape = checkMetricShape(raw)
        if (!shape.ok) {
          pushReject(ruleR18.id, ruleR18.code, shape.issues, null)
          return
        }
        const candidate = raw as any
        const name = typeof candidate.name === "string" ? candidate.name.trim() : null

        const dimensionIssues = typeof candidate.dimensions === "string" ? checkDimensionText(candidate.dimensions) : []
        if (dimensionIssues.length) {
          pushReject(ruleR11.id, ruleR11.code, dimensionIssues, name)
          return
        }

        const parsed = MetricSchema.safeParse(candidate)
        if (!parsed.success) {
          const issues = parsed.error.issues
          const caliberIssues = issues.filter((issue) => String(issue.path[0]) === "caliber")
          const dimensionSchemaIssues = issues.filter((issue) => String(issue.path[0]) === "dimensions")
          const rest = issues.filter(
            (issue) => String(issue.path[0]) !== "caliber" && String(issue.path[0]) !== "dimensions",
          )
          if (caliberIssues.length) {
            const caliberCount = Object.keys(candidate.caliber ?? {}).length
            pushReject(
              ruleR09.id,
              ruleR09.code,
              [
                ...caliberIssues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
                ...(caliberCount < 5 ? [`五项应齐备，当前仅 ${caliberCount} 项`] : []),
              ],
              name,
            )
            return
          }
          if (dimensionSchemaIssues.length) {
            pushReject(
              ruleR11.id,
              ruleR11.code,
              dimensionSchemaIssues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
              name,
            )
            return
          }
          pushReject(
            ruleR18.id,
            ruleR18.code,
            rest.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
            name,
          )
          return
        }

        const metricName = parsed.data.name.trim()
        if (docNames.has(metricName) && mode === "append") {
          pushReject(
            ruleR08.id,
            ruleR08.code,
            [`指标名称「${metricName}」与目标文档已有指标重复；修订请用 mode="upsert"`],
            metricName,
          )
          return
        }
        if (batchNames.has(metricName)) {
          pushReject(ruleR08.id, ruleR08.code, [`指标名称「${metricName}」在本批内重复`], metricName)
          return
        }
        if (mode === "append" && sessionIndex.has(metricName)) {
          pushReject(
            ruleR08.id,
            ruleR08.code,
            [`指标名称「${metricName}」与本次会话已提交指标重复；修订已提交指标请用 mode="upsert"`],
            metricName,
          )
          return
        }
        batchNames.add(metricName)
        accepted.push(parsed.data)
      })

      if (rejected.length) {
        response = JSON.stringify({
          ok: false,
          batchSize: batch.length,
          acceptedCount: 0,
          rejected,
          expected: EXPECTED_METRIC_CONTRACT,
          message: "整批未写入（批内原子）。按 rejected 与 expected 逐条修正后重提，已通过的条目需一并重提。",
        })
        return undefined
      }

      const merged = [...accumulated]
      let addedCount = 0
      let updatedCount = 0
      for (const metric of accepted) {
        const existing = sessionIndex.get(metric.name)
        if (mode === "upsert" && existing !== undefined) {
          merged[existing] = metric
          updatedCount += 1
        } else {
          sessionIndex.set(metric.name, merged.length)
          merged.push(metric)
          // 目标是覆盖已有域文档里的同名指标：finalize 合并时会按名称替换，不新增行。
          if (mode === "upsert" && docNames.has(metric.name)) updatedCount += 1
          else addedCount += 1
        }
      }
      const nextState: SectionState = {
        chapter: 3,
        payload: merged,
        submittedAt: nowIso(),
        revision: (state?.revision ?? 0) + 1,
        writerSessionId: context.sessionID,
      }
      snapshotSection(root, nextState)
      recordChildResult(root, context.agent || "metrics-writer", {
        status: "ok",
        summary: `第 3 章本批 ${accepted.length} 条已合并（${mode}：更新 ${updatedCount} / 新增 ${addedCount}），revision=${nextState.revision}`,
        evidenceRefs: evidence.paths,
        artifacts: [secPath(root, 3)],
        gaps: [],
        sessionId: context.sessionID,
      })
      refreshRunState(root, {
        decision: {
          by: "metrics-writer",
          type: "metrics.batch",
          summary: `第 3 章${mode === "upsert" ? "更新" : "合并"} ${accepted.length} 条指标（更新 ${updatedCount} / 新增 ${addedCount}）revision=${nextState.revision}`,
          refs: [secPath(root, 3)],
        },
      })
      response = JSON.stringify({
        ok: true,
        mode,
        batchSize: batch.length,
        acceptedCount: accepted.length,
        addedCount,
        updatedCount,
        acceptedNames: accepted.map((metric) => metric.name),
        totalMetrics: merged.length,
        revision: nextState.revision,
        sessionId: context.sessionID,
        note: args.note ?? null,
        message:
          mode === "upsert"
            ? `本批 ${accepted.length} 条已合并（更新 ${updatedCount} / 新增 ${addedCount}），第 3 章当前共 ${merged.length} 条指标。`
            : `本批 ${accepted.length} 条已合并，第 3 章当前共 ${merged.length} 条指标。`,
      })
      return nextState
    })
    return response
  },
})
