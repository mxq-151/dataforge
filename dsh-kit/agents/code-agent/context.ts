/**
 * code-agent 专属上下文策略。
 *
 * 设计稿 §9.2：code-agent 的输入围绕“需求台账 → 计划 → 本轮文件 → 检查回执”。
 * 共享层只负责预算/清单，本文件决定每个阶段保留哪些 facts、丢弃哪些大结果。
 *
 * 需求台账覆盖第 5～8 章；主状态只看计数、变更 ID 和覆盖缺口，完整需求细节
 * 由派发输入按本轮计划切片，避免父状态与子 agent 输入重复注入全文。
 */
import { defaultContextManager, pickFields, type BuildSubInputParams, type DistillInput, type MainContextInput, type SelectInput, type SubagentContextManager } from "../../shared/context-manager"
import { buildContextBundle, factArray, factRecord, pickFactFields, type ContextCandidate } from "../../shared/context-bundle"
import type { SubagentRunRecord } from "../../shared/lib/subagent-context"
import { JOB_ENGINE_GUIDANCE, resolveJobEngines, type JobEngine } from "../../shared/code-artifact/code-structure"
import { buildRequirementSlice, requirementRefOnly } from "./lib/requirement-slice"
import { readVerifiedDocLedger } from "./lib/doc-ledger"

const REVIEW_ISSUE_LIMIT = 12
const FILE_LIMIT = 40
const METRIC_LIMIT = 80
const REVIEW_STATES = new Set(["review", "finalize"])

function compactFiles(facts: Record<string, unknown>): Array<{ path: string; hash?: unknown }> {
  const byPath = new Map<string, { path: string; hash?: unknown }>()
  for (const key of ["files", "sqlFiles", "jobFiles"]) {
    for (const item of factArray(facts, key)) {
      if (!item || typeof item !== "object") continue
      const file = item as Record<string, unknown>
      if (typeof file.path !== "string" || !file.path) continue
      // 去重：files 已包含 sqlFiles/jobFiles，review 不需要三份重复清单。
      if (!byPath.has(file.path)) byPath.set(file.path, { path: file.path, hash: file.hash })
    }
  }
  return [...byPath.values()]
}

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
    processingMode: facts.processingMode,
    processingModeSource: facts.processingModeSource,
    workloadType: facts.workloadType,
    workloadSource: facts.workloadSource,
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

  if (facts.processingMode || facts.clusterStack) {
    candidates.push({
      key: "code.stack",
      sourceId: "code-stack",
      layer: "baseline",
      required: state === "planning" || state === "coding" || state === "app-design",
      value: {
        processingMode: facts.processingMode,
        workloadType: facts.workloadType,
        workloadSource: facts.workloadSource,
        workloadInference: facts.workloadInference,
        source: facts.processingModeSource,
        clusterName: facts.clusterName,
        capabilities: facts.clusterStack,
        reasons: factArray(facts, "stackReasons"),
        warnings: factArray(facts, "stackWarnings"),
      },
    })
  }

  const metricCodes = factArray(facts, "metricCodes")
  const metricChanges = factRecord(facts, "metricChanges")
  const ledger = factRecord(facts, "requirementLedger")
  const coverage = factRecord(facts, "requirementCoverage")
  const inReview = REVIEW_STATES.has(state)
  candidates.push({
    key: "code.requirement-ledger",
    sourceId: "code-load-doc",
    layer: inReview ? "history" : "baseline",
    itemCount: metricCodes.length,
    value: inReview
      ? {
          metricCount: metricCodes.length,
          incremental: facts.incremental === true,
          deletedMetricCodes: factArray(facts, "deletedMetricCodes"),
          adjustedMetricCodes: factArray(facts, "adjustedMetricCodes"),
          changeCounts: {
            added: Array.isArray(metricChanges?.added) ? metricChanges.added.length : 0,
            changed: Array.isArray(metricChanges?.changed) ? metricChanges.changed.length : 0,
            removed: Array.isArray(metricChanges?.removed) ? metricChanges.removed.length : 0,
          },
        }
      : {
          metricCodes: metricCodes.slice(0, METRIC_LIMIT),
          metricCount: metricCodes.length,
          omittedMetricCodes: Math.max(0, metricCodes.length - METRIC_LIMIT),
          incremental: facts.incremental === true,
          changeIds: {
            added: factArray(metricChanges, "added"),
            changed: factArray(metricChanges, "changed"),
            removed: factArray(metricChanges, "removed"),
          },
          deletedMetricCodes: factArray(facts, "deletedMetricCodes"),
          adjustedMetricCodes: factArray(facts, "adjustedMetricCodes"),
          ledgerCounts: ledger?.counts,
          ledgerWarnings: ledger?.warnings,
          coverage: coverage
            ? {
                required: coverage.requiredCount,
                mapped: coverage.mappedCount,
                uncovered: coverage.uncoveredRequirements,
                stale: coverage.staleRequirements,
              }
            : undefined,
        },
  })

  const plan = factRecord(facts, "plan")
  if (plan) {
    candidates.push({
      key: "code.plan",
      sourceId: "code-plan",
      layer: "stage",
      required: state === "coding" || state === "app-design" || state === "review" || state === "finalize",
      value: inReview
        ? {
            tables: plan.tables,
            metrics: plan.metrics,
            stepCount: Array.isArray(plan.steps) ? plan.steps.length : 0,
            files: plan.files,
            reviewPlan: plan.reviewPlan,
          }
        : {
            planHash: facts.scopeHash,
            tables: plan.tables,
            metrics: plan.metrics,
            stepCount: Array.isArray(plan.steps) ? plan.steps.length : 0,
            ...(plan.requirementIds !== undefined ? { requirementIds: plan.requirementIds } : {}),
            ...(plan.files !== undefined ? { files: plan.files } : {}),
            coverage: plan.requirementCoverage,
            ...(plan.reviewPlan !== undefined ? { reviewPlan: plan.reviewPlan } : {}),
          },
    })
  }

  const files = factArray(facts, "files")
  const sqlFiles = factArray(facts, "sqlFiles")
  const jobFiles = factArray(facts, "jobFiles")
  if (state === "coding" || state === "app-design" || state === "review" || state === "finalize") {
    if (inReview) {
      const merged = compactFiles(facts)
      candidates.push({
        key: "code.files",
        sourceId: "code-dispatch",
        layer: "stage",
        itemCount: merged.length,
        returnedCount: merged.length,
        value: {
          files: merged,
          total: merged.length,
          pendingReviewFiles: factArray(facts, "reviewPendingFiles"),
        },
      })
    } else {
      const allFiles = fileSummary(files)
      candidates.push({
        key: "code.files",
        sourceId: "code-dispatch",
        layer: "stage",
        itemCount: files.length,
        returnedCount: allFiles.files.length,
        value: {
          // files 已合并 sqlFiles/jobFiles；只保留一份路径+hash，避免重复清单。
          files: allFiles.files,
          total: allFiles.total,
          omittedCount: Math.max(0, files.length - allFiles.files.length),
        },
      })
    }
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
        processingMode: facts.processingMode,
        workloadType: facts.workloadType,
        jobEngines: factArray(facts, "jobEngines"),
        pendingReviewFiles: factArray(facts, "reviewPendingFiles"),
        rule: "未变更文件可复用上一轮通过回执；只检查 pendingReviewFiles；必需检查齐全后只聚合一次",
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

function buildCodeSubInput({ parentInput, instruction, facts, workspace, priorTargetRuns = 0, objective }: BuildSubInputParams): Record<string, unknown> {
  const base = inputRecord(parentInput)
  const planned = factRecord(facts, "plan")
  const plannedEngines = Array.isArray(facts.jobEngines)
    ? (facts.jobEngines as unknown[]).filter((engine): engine is JobEngine =>
        engine === "spark" || engine === "flink" || engine === "python",
      )
    : []
  const jobEngines = plannedEngines.length > 0 ? plannedEngines : resolveJobEngines(planned?.files, facts)
  const firstDispatch = priorTargetRuns === 0
  const docPath = String(facts.docPath ?? base.docPath ?? "")
  const docHash = String(facts.docHash ?? base.docHash ?? "")
  let requirementInput: Record<string, unknown> = {
    requirementRefs: Array.isArray(planned?.requirementIds) ? planned.requirementIds : facts.requirementIds,
    requirementHash: docHash,
  }
  if (workspace && docPath) {
    const verified = readVerifiedDocLedger(workspace, docPath, docHash || undefined, {
      designModelPath: typeof facts.designModelPath === "string" ? facts.designModelPath : undefined,
      designModelHash: typeof facts.designModelHash === "string" ? facts.designModelHash : undefined,
    })
    if (verified.ledger && verified.model && verified.documentHash) {
      const slice = buildRequirementSlice({
        docHash: verified.documentHash,
        plan: planned ?? undefined,
        facts,
        ledger: verified.ledger,
        model: verified.model,
      })
      if (firstDispatch) {
        requirementInput = {
          requirementRefs: slice.requirementRefs,
          requirementHash: slice.contentHash,
          requirementSlice: slice,
          // 同时提供常用顶层字段，兼容已有子 agent 输入读取方式。
          metrics: slice.metrics,
          cleaningRules: slice.cleaningRules,
          qualityRules: slice.qualityRules,
          designMappings: slice.designMappings,
          acceptanceItems: slice.acceptanceItems,
          deliveryObjects: slice.deliveryObjects,
          openQuestions: slice.openQuestions,
          assumptions: slice.assumptions,
        }
      } else {
        requirementInput = requirementRefOnly(slice)
      }
    } else if (firstDispatch) {
      requirementInput = {
        requirementRefs: [],
        requirementHash: docHash,
        requirementSliceError: `${verified.code ?? "E_REQUIREMENT_MODEL_INVALID"}：${verified.message ?? "需求模型不可用，请先由父 agent 修复并重新 code-load-doc"}`,
      }
    }
  } else if (firstDispatch) {
    requirementInput = { requirementRefs: [], requirementHash: docHash, requirementSliceError: "缺少 workspace/docPath，无法读取已验证需求模型" }
  }
  const objectiveText = typeof objective === "string" ? objective : base.requestText
  const instructionText = instruction ?? base.instruction
  return {
    ...base,
    ...(objectiveText && objectiveText !== instructionText ? { objective: objectiveText } : {}),
    instruction: instructionText,
    requestText: base.requestText ?? objectiveText,
    docPath,
    docHash,
    domain: facts.domain ?? base.domain,
    processingMode: facts.processingMode,
    processingModeSource: facts.processingModeSource,
    workloadType: facts.workloadType,
    // 首次仍给计划全文；后续只给 hash/步骤与待检文件，避免重复。
    ...(firstDispatch
      ? {
          plan: facts.plan,
          metricCodes: facts.metricCodes,
          metricChanges: facts.metricChanges,
          files: facts.files,
        }
      : {
          planRef: {
            scopeHash: facts.scopeHash,
            reviewGeneration: facts.reviewPlan ? (facts.reviewPlan as Record<string, unknown>).reviewGeneration : undefined,
            currentStep: facts.jobStarted ? "app-design" : "coding",
            pendingReviewFiles: factArray(facts, "reviewPendingFiles"),
          },
        }),
    ...requirementInput,
    deletedMetricCodes: facts.deletedMetricCodes,
    incremental: facts.incremental === true,
    publishedTables: firstDispatch ? facts.publishedTables : undefined,
    expectedTables: Array.isArray(base.expectedTables) ? base.expectedTables : [],
    jobEngines,
    engineGuidance: firstDispatch
      ? Object.fromEntries(jobEngines.map((engine) => [engine, JOB_ENGINE_GUIDANCE[engine]]))
      : undefined,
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
  return pickFactFields(facts, ["docPath", "docHash", "domain", "processingMode", "processingModeSource", "workloadType", "workloadSource", "workloadInference", "clusterStack", "metricCodes", "metricChanges", "deletedMetricCodes", "incremental", "plan", "files", "sqlFiles", "jobFiles", "jobEngines", "reviewAttempts", "jobStarted"])
}
