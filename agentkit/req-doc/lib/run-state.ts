/**
 * req-doc 中央状态视图（state.json）。
 *
 * 事实源仍然是 chapters/secN.json、decisions/**、reviews/**、evidence/**；
 * 本文件只做“阶段 + 章节状态 + 门禁结论 + 关键决策事件”的派生汇聚，
 * 不复制章节 payload、证据正文或审查条目，可随时由 refreshRunState 重建。
 */
import { nowIso, readJson, writeJsonAtomic } from "../../shared/lib/io"
import { normalizeHost, procsRoot, runRoot } from "../../shared/lib/procs"
import {
  CHAPTER_IDS,
  type ChapterId,
  activeRunId,
  readRunState,
  secPath,
  workPath,
} from "./constants"

export type ReqDocStage = "S0" | "S0.5" | "S0.6" | "S1" | "S2" | "S3"

export type StageDecision = {
  at: string
  by: string
  type: string
  summary: string
  refs?: string[]
}

type GateState = {
  status: "pass" | "fail" | "skip"
  blocking: number
  checkedAt: string | null
  file: string
}

export type ReqDocStateView = {
  schemaVersion: 1
  /** 明示这是派生视图，事实源见 sources。 */
  derived: true
  runId: string
  businessName: string | null
  projectRoot: string
  host: string
  procsRoot: string
  runRoot: string
  updatedAt: string
  stage: {
    current: ReqDocStage
    updatedAt: string
    reason: string
  }
  chapters: Record<
    string,
    {
      status: "missing" | "submitted" | "patched"
      revision: number
      writerSessionId: string | null
      updatedAt: string | null
    }
  >
  gates: {
    json: GateState | null
    logic: GateState | null
    goalGrounding: GateState | null
    s2: GateState | null
    review: {
      open: number
      blocker: number
      fixed: number
      readyForFinalize: boolean
      updatedAt: string | null
      file: string
    } | null
    finalize: { ok: boolean; blocking: number; wroteAt: string; file: string | null } | null
  }
  decisions: StageDecision[]
  sources: string[]
}

export type RefreshOptions = {
  decision?: Omit<StageDecision, "at"> & { at?: string }
  finalize?: { ok: boolean; blocking: number; file: string | null }
  resetFinalize?: boolean
}

export function runStatePath(root: string): string {
  return workPath(root, "state.json")
}

function readFileJson<T>(file: string): T | null {
  try {
    return readJson<T>(file)
  } catch {
    return null
  }
}

function gateOf(
  report: { generatedAt?: string; blocking?: number } | null,
  file: string,
  opts: { skipped?: boolean; errors?: unknown[] } = {},
): GateState | null {
  if (!report) return null
  const blocking = typeof report.blocking === "number" ? report.blocking : opts.errors?.length ?? 0
  return {
    status: opts.skipped ? "skip" : blocking > 0 ? "fail" : "pass",
    blocking,
    checkedAt: report.generatedAt ?? null,
    file,
  }
}

/**
 * 重建并落盘 state.json。所有字段都从现有文件推导；
 * 只有 decisions 与 finalize 结论需要从上一次 state 继承。
 */
export function refreshRunState(root: string, options: RefreshOptions = {}): ReqDocStateView | null {
  const runId = activeRunId(root)
  if (!runId) return null
  const file = workPath(root, "state.json")
  const previous = readFileJson<ReqDocStateView>(file)
  const context = readFileJson<{ businessName?: string }>(workPath(root, "context.json"))
  const runMeta = readRunState(root)

  const chapters: ReqDocStateView["chapters"] = {}
  for (const id of CHAPTER_IDS) {
    const state = readFileJson<{
      payload?: unknown
      revision?: number
      submittedAt?: string
      writerSessionId?: string
      patchedAt?: string
    }>(secPath(root, id))
    chapters[String(id)] = state
      ? {
          status: state.patchedAt ? "patched" : "submitted",
          revision: state.revision ?? 0,
          writerSessionId: state.writerSessionId ?? null,
          updatedAt: state.patchedAt ?? state.submittedAt ?? null,
        }
      : { status: "missing", revision: 0, writerSessionId: null, updatedAt: null }
  }
  const submittedCount = CHAPTER_IDS.filter((id) => chapters[String(id)]?.status !== "missing").length

  const errorsFile = workPath(root, "errors.json")
  const logicFile = workPath(root, "logic-errors.json")
  const groundingFile = workPath(root, "goal-grounding.json")
  const reviewFile = workPath(root, "review.json")

  const errorsReport = readFileJson<{ generatedAt?: string; errors?: unknown[] }>(errorsFile)
  const logicReport = readFileJson<{ generatedAt?: string; blocking?: number }>(logicFile)
  const groundingReport = readFileJson<{
    generatedAt?: string
    blocking?: number
    skipped?: boolean
  }>(groundingFile)
  const review = readFileJson<{
    findings?: Array<{ severity?: string; status?: string }>
    updatedAt?: string
  }>(reviewFile)

  const jsonGate = gateOf(errorsReport, errorsFile, { errors: errorsReport?.errors })
  const logicGate = gateOf(logicReport, logicFile)
  const goalGate = gateOf(groundingReport, groundingFile, { skipped: groundingReport?.skipped })
  const s2Gate =
    jsonGate && logicGate && goalGate
      ? {
          status:
            jsonGate.status === "pass" && logicGate.status === "pass" && goalGate.status !== "fail"
              ? ("pass" as const)
              : ("fail" as const),
          blocking: jsonGate.blocking + logicGate.blocking + goalGate.blocking,
          checkedAt:
            [jsonGate.checkedAt, logicGate.checkedAt, goalGate.checkedAt]
              .filter(Boolean)
              .sort()
              .pop() ?? null,
          file: workPath(root, "state.json"),
        }
      : null

  const reviewGate = review
    ? (() => {
        const findings = review.findings ?? []
        const open = findings.filter((item) => item.status === "open")
        const blocker = open.filter((item) => item.severity === "blocker").length
        return {
          open: open.length,
          blocker,
          fixed: findings.filter((item) => item.status === "fixed").length,
          readyForFinalize: blocker === 0,
          updatedAt: review.updatedAt ?? null,
          file: reviewFile,
        }
      })()
    : null

  const finalize = options.resetFinalize
    ? null
    : options.finalize ?? previous?.gates.finalize ?? null

  let current: ReqDocStage
  let reason: string
  if (finalize?.ok) {
    current = "S3"
    reason = "finalize-doc 已落盘"
  } else if (reviewGate || submittedCount === CHAPTER_IDS.length) {
    current = "S2"
    reason = reviewGate ? "审查结论已提交，等待收口" : "9 章已齐，进入 S2 复核"
  } else if (submittedCount > 0) {
    current = "S1"
    reason = `章节编写中（${submittedCount}/9）`
  } else if (readFileJson(workPath(root, "goal-selection.json"))) {
    current = "S0.6"
    reason = "业务目标已落定"
  } else if (readFileJson(workPath(root, "data-inventory.json"))) {
    current = "S0.5"
    reason = "数据目录检索已完成"
  } else {
    current = "S0"
    reason = "上下文未抽取或已重置"
  }

  const decisions = [...(previous?.decisions ?? [])]
  if (options.decision) {
    decisions.push({
      at: options.decision.at ?? nowIso(),
      by: options.decision.by,
      type: options.decision.type,
      summary: options.decision.summary,
      refs: options.decision.refs ?? [],
    })
  }

  const state: ReqDocStateView = {
    schemaVersion: 1,
    derived: true,
    runId,
    businessName: context?.businessName ?? runMeta?.businessName ?? null,
    projectRoot: root,
    host: normalizeHost(),
    procsRoot: procsRoot(root),
    runRoot: runRoot(root, runId),
    updatedAt: nowIso(),
    stage: {
      current,
      updatedAt: previous?.stage.current === current ? previous.stage.updatedAt : nowIso(),
      reason,
    },
    chapters,
    gates: {
      json: jsonGate,
      logic: logicGate,
      goalGrounding: goalGate,
      s2: s2Gate,
      review: reviewGate,
      finalize,
    },
    decisions: decisions.slice(-100),
    sources: [
      workPath(root, "context.json"),
      workPath(root, "data-inventory.json"),
      workPath(root, "goal-selection.json"),
      ...CHAPTER_IDS.map((id: ChapterId) => secPath(root, id)),
      errorsFile,
      logicFile,
      groundingFile,
      reviewFile,
    ],
  }
  writeJsonAtomic(file, state)
  return state
}
