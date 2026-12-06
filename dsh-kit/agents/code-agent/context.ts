/**
 * code-agent 专属上下文策略。
 *
 * 设计稿 §9.2：code-agent 的输入围绕“需求台账 → 计划 → 本轮文件 → 检查回执”。
 * 共享层只负责预算/清单，本文件决定每个阶段保留哪些 facts、丢弃哪些大结果。
 *
 * 注意：当前需求台账只有第 5 章指标编码已结构化；清洗/质检/设计项的完整解析
 * 尚未实现，因此这里输出的是“已有台账字段 + 待解析标记”，不伪造 implemented。
 */
import { defaultContextManager, pickFields, type BuildSubInputParams, type DistillInput, type MainContextInput, type SelectInput, type SubagentContextManager } from "../../shared/context-manager"
import { buildContextBundle, factArray, factRecord, pickFactFields, type ContextCandidate } from "../../shared/context-bundle"
import type { SubagentRunRecord } from "../../shared/lib/subagent-context"

const REVIEW_ISSUE_LIMIT = 12
const FILE_LIMIT = 40
const METRIC_LIMIT = 80

function inputRecord(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  // 兼容旧调用：code-agent 的 parentInput 可能直接是文档路径字符串。
  if (typeof input === "string" && input.trim()) return { docPath: input.trim() }
  return {}
}

function issueSummary(value: unknown): { total: number; issues: unknown[] } {
  const all = Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []
  const issues = all
    .slice(-REVIEW_ISSUE_LIMIT)
    .map((item) => {
      const issue = item as Record<string, unknown>
      return {
        code: issue.code,
        severity: issue.severity,
        message: issue.message,
        path: issue.path,
        ownerStage: issue.ownerStage,
        repair: issue.repair,
      }
    })
  return { total: all.length, issues }
}

function fileSummary(value: unknown): { total: number; files: unknown[] } {
  const all = Array.isArray(value) ? value : []
  const files = all.slice(-FILE_LIMIT).map((item) => {
    if (!item || typeof item !== "object") return item
    const file = item as Record<string, unknown>
    return { path: file.path, hash: file.hash, bytes: file.bytes, status: file.status }
  })
  return { total: all.length, files }
}

function codeCandidates(input: MainContextInput): ContextCandidate[] {
  const { state, facts } = input
  const base = inputRecord(input.input)
  const candidates: ContextCandidate[] = []
  const scope = {
    docPath: facts.docPath ?? base.docPath,
    docHash: facts.docHash ?? base.expectedDocHash ?? base.docHash,
    domain: facts.domain ?? base.domain,
    objective: base.instruction ?? base.objective,
    requirementIds: Array.isArray(base.requirementIds) ? base.requirementIds : undefined,
  }

  candidates.push({
    key: "code.scope",
    sourceId: "run-input+facts",
    layer: "baseline",
    required: true,
    itemCount: 1,
    value: scope,
  })

  if (state === "intake") {
    candidates.push({
      key: "code.intake",
      sourceId: "code-load-doc",
      layer: "stage",
      required: true,
      value: {
        requiredAction: "读取需求文档、校验 docHash，并建立指标/需求范围",
        expectedDocHash: base.expectedDocHash,
        note: "尚未建立完整需求台账时，不得仅凭文件存在判定 implemented",
      },
    })
    return candidates
  }

  const metricCodes = factArray(facts, "metricCodes")
  candidates.push({
    key: "code.requirement-ledger",
    sourceId: "code-load-doc",
    layer: "baseline",
    itemCount: metricCodes.length,
    value: {
      metricCodes: metricCodes.slice(0, METRIC_LIMIT),
      metricCount: metricCodes.length,
      omittedMetricCodes: Math.max(0, metricCodes.length - METRIC_LIMIT),
      // 完整清洗/质检/设计台账待 code-agent 需求解析器补齐。
      ledgerStatus: "metrics-only",
      pendingParsers: ["cleaningRules", "qualityRules", "designTables", "implementationStatus"],
    },
  })

  const plan = factRecord(facts, "plan")
  if (plan) {
    candidates.push({
      key: "code.plan",
      sourceId: "code-plan",
      layer: "stage",
      required: state === "coding" || state === "app-design" || state === "review" || state === "finalize",
      value: {
        tables: plan.tables,
        metrics: plan.metrics,
        steps: plan.steps,
        ...(plan.requirementIds !== undefined ? { requirementIds: plan.requirementIds } : {}),
        ...(plan.files !== undefined ? { files: plan.files } : {}),
        ...(plan.reviewPlan !== undefined ? { reviewPlan: plan.reviewPlan } : {}),
      },
    })
  }

  const files = factArray(facts, "files")
  const sqlFiles = factArray(facts, "sqlFiles")
  const jobFiles = factArray(facts, "jobFiles")
  if (state === "coding" || state === "app-design" || state === "review" || state === "finalize") {
    const allFiles = fileSummary(files)
    candidates.push({
      key: "code.files",
      sourceId: "code-dispatch",
      layer: "stage",
      itemCount: files.length,
      returnedCount: allFiles.files.length,
      value: {
        files: allFiles.files,
        total: allFiles.total,
        sqlFiles: fileSummary(sqlFiles).files,
        jobFiles: fileSummary(jobFiles).files,
        omittedCount: Math.max(0, files.length - allFiles.files.length),
      },
    })
  }

  const lastCheck = factRecord(facts, "lastCheck")
  if (lastCheck) {
    const checkIssues = issueSummary(lastCheck.issues)
    candidates.push({
      key: "code.last-check",
      sourceId: "code-check",
      layer: state === "review" ? "stage" : "history",
      required: state === "review" || state === "finalize",
      itemCount: checkIssues.total,
      returnedCount: checkIssues.issues.length,
      value: {
        ok: lastCheck.ok,
        passed: lastCheck.passed,
        summary: lastCheck.summary,
        issues: checkIssues.issues,
        totalIssues: checkIssues.total,
      },
    })
  }

  const planIssues = factArray(facts, "lastPlanIssues")
  if (planIssues.length > 0) {
    const mapped = issueSummary(planIssues)
    candidates.push({
      key: "code.plan-issues",
      sourceId: "code-plan-validate",
      layer: state === "review" || state === "app-design" ? "stage" : "history",
      itemCount: mapped.total,
      returnedCount: mapped.issues.length,
      value: { issues: mapped.issues, totalIssues: mapped.total },
    })
  }

  if (state === "review" || state === "finalize") {
    candidates.push({
      key: "code.review-gate",
      sourceId: "code-guard",
      layer: "stage",
      required: true,
      value: {
        reviewAttempts: facts.reviewAttempts ?? 0,
        jobStarted: facts.jobStarted === true,
        rule: "必需检查齐全后只聚合一次；任一单项通过不得提前 finalize",
      },
    })
  }

  return candidates
}

function distillCodeOutput(input: DistillInput): { instruction?: unknown; output?: unknown } | undefined {
  if (input.status !== "completed") return undefined
  const output = input.output
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined
  const record = output as Record<string, unknown>
  if (input.agentId === "sql-developer" || input.agentId === "job-developer") {
    return {
      output: pickFields(record, {
        files: FILE_LIMIT,
        check: undefined,
        planReport: undefined,
        summary: undefined,
      }),
    }
  }
  return undefined
}

/** 同一子 agent 只保留最近结论；失败/阻断保留，供下一次派发参考。 */
function selectCodeHistory({ history, target }: SelectInput): SubagentRunRecord[] {
  const latestByAgent = new Map<string, SubagentRunRecord>()
  for (const record of history) latestByAgent.set(record.agentId, record)
  const latest = [...latestByAgent.values()].sort((left, right) => left.seq - right.seq)
  if (target === "job-developer") return latest
  // SQL 开发不需要重复看到 job 报告的大对象；保留其摘要即可。
  return latest.map((record) =>
    record.agentId === "job-developer" && record.output && typeof record.output === "object"
      ? { ...record, output: pickFields(record.output as Record<string, unknown>, { files: 10, summary: undefined, planReport: undefined }) }
      : record,
  )
}

function buildCodeSubInput({ parentInput, instruction, facts }: BuildSubInputParams): Record<string, unknown> {
  const base = inputRecord(parentInput)
  return {
    ...base,
    instruction: instruction ?? base.instruction,
    docPath: facts.docPath ?? base.docPath,
    docHash: facts.docHash ?? base.docHash,
    domain: facts.domain ?? base.domain,
    plan: facts.plan,
    metricCodes: facts.metricCodes,
    files: facts.files,
    expectedTables: Array.isArray(base.expectedTables) ? base.expectedTables : [],
    previousIssues: [
      ...issueSummary(factRecord(facts, "lastCheck")?.issues).issues,
      ...issueSummary(facts.lastPlanIssues).issues,
    ],
  }
}

export const codeContextManager: SubagentContextManager = {
  ...defaultContextManager,
  id: "code-agent",
  distill: distillCodeOutput,
  select: selectCodeHistory,
  buildInput: buildCodeSubInput,
  main: {
    omitFactKeys: ["lastCheck", "lastPlanIssues", "plan", "files", "sqlFiles", "jobFiles"],
    buildInitialContext: ({ facts, input, workspace }) =>
      buildContextBundle(codeCandidates({ state: "intake", facts, input, workspace }), {
        totalChars: 36_000,
        baselineRatio: 0.25,
        stageRatio: 0.55,
        historyRatio: 0.2,
      }),
    buildStageContext: ({ state, facts, input, workspace }) =>
      buildContextBundle(codeCandidates({ state, facts, input, workspace }), {
        totalChars: 36_000,
        baselineRatio: 0.25,
        stageRatio: 0.55,
        historyRatio: 0.2,
      }),
  },
}

/** 供测试与后续需求台账实现复用：提取 code facts 的轻量摘要。 */
export function codeFactsSummary(facts: Record<string, unknown>): Record<string, unknown> {
  return pickFactFields(facts, ["docPath", "docHash", "domain", "metricCodes", "plan", "files", "sqlFiles", "jobFiles", "reviewAttempts", "jobStarted"])
}
