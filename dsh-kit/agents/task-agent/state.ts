/**
 * task-agent 编排器的状态机（阶段表唯一事实源）。
 *
 * 分支/回退由 observe（事实提取）+ advance（结果感知路由）表达：
 * - tele-capabilities 三分支：diagnosable=none → report；SLOW → diagnose；FAILED → preflight；
 * - local-common-check-evidence：diagnose 首查 → review；review 复查不通过回 diagnose（最多一次），
 *   第二次仍不通过则带缺口落报告；
 * - preflight 里的辅助取证只停留刷新事实，不推进。
 */
import type { GuardConfig, ParsedToolResult } from "../../shared/tools/state-guard"
import {
  auditEvidenceFromResult,
  reportEvidenceFromResult,
  validateTaskFinalize,
} from "./lib/finalize-evidence"

/** 深度查找对象树里第一个指定键的值。 */
function deepFind(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = deepFind(item, key)
      if (found !== undefined) return found
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  if (record[key] !== undefined) return record[key]
  for (const item of Object.values(record)) {
    const found = deepFind(item, key)
    if (found !== undefined) return found
  }
  return undefined
}

const asStr = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined

const modeOf = (value: unknown): "FAILED" | "SLOW" | undefined =>
  value === "FAILED" || value === "SLOW" ? value : undefined

const taskObserve: NonNullable<GuardConfig["observe"]> = {
  "tele-resolve": (result, input, facts) => ({
    mode:
      modeOf((input as { mode?: unknown })?.mode) ??
      modeOf(deepFind(result, "mode")) ??
      facts.mode,
    taskType: asStr(deepFind(result, "taskType")),
  }),
  "tele-capabilities": (result, _input, facts) => ({
    mode: facts.mode ?? modeOf(deepFind(result, "mode")),
    diagnosable: asStr(deepFind(result, "diagnosable")),
  }),
  "local-common-check-evidence": (result, _input, facts, context) => {
    const auditEvidence = auditEvidenceFromResult(result, context.workspace ?? context.directory)
    return {
      reviewAttempts: Number(facts.reviewAttempts ?? 0) + 1,
      // 失败/缺失回执必须清掉旧 pass，避免修复 findings 前的 audit 被继续使用。
      auditEvidence,
    }
  },
  "local-diag-save-report": (result, _input, _facts, context) => ({
    reportEvidence: reportEvidenceFromResult(result, "diagnosis", context.workspace ?? context.directory),
  }),
  "local-diag-unsupported-report": (result, _input, _facts, context) => ({
    reportEvidence: reportEvidenceFromResult(result, "unsupported", context.workspace ?? context.directory),
  }),
}

const taskAdvance: GuardConfig["advance"] = {
  "tele-resolve": "resolve",
  // 能力判定后的三分支：none 短路落报告；SLOW 跳过 preflight；FAILED 先 preflight。
  "tele-capabilities": (_input, _current, result, facts) => {
    const diagnosable = facts.diagnosable ?? asStr(deepFind(result, "diagnosable"))
    if (diagnosable === "none") return "report"
    const mode = facts.mode ?? modeOf(deepFind(result, "mode"))
    return mode === "SLOW" ? "diagnose" : "preflight"
  },
  // 事实快照/取证工具：只停留刷新，不推进。
  "local-diag-upstream-context": (_input, current) => current,
  "tele-upstream": "diagnose",
  // preflight 里的辅助取证不推进，主路径由 tele-upstream 收口。
  "tele-logs": (_input, current) => (current === "preflight" ? current : "diagnose"),
  "tele-task-definition": (_input, current) => (current === "preflight" ? current : "diagnose"),
  "tele-metrics": "diagnose",
  "tele-exceptions": "diagnose",
  "tele-instances": "diagnose",
  "tele-lineage": "diagnose",
  "tele-compare": "diagnose",
  "tele-config": "diagnose",
  "tele-kafka-offsets": "diagnose",
  "local-common-record-evidence": (_input, current) => current,
  "local-common-budget": (_input, current) => current,
  // 复核：diagnose 首查 → review；review 复查不通过回 diagnose（最多一次），
  // 第二次复核仍不通过则带缺口落报告。
  "local-common-check-evidence": (_input, current, result: ParsedToolResult, facts) => {
    // pass 是当前工具契约；缺省/ passed 仅保留旧测试与旧回执兼容，finalize 仍要求磁盘 pass=true。
    const ok = result.ok !== false && result.pass !== false && result.passed !== false
    if (current === "review") {
      if (ok) return "report"
      return Number(facts.reviewAttempts ?? 0) >= 3 ? "report" : "diagnose"
    }
    return "review"
  },
  "local-diag-save-report": "report",
  "local-diag-unsupported-report": "report",
}

export const taskGuard: GuardConfig = {
  agentId: "task-agent",
  initial: "triage",
  finalStage: "report",
  finalizeTool: "task-finalize",
  labels: {
    triage: "对话分诊",
    resolve: "解析任务目标",
    capabilities: "判定诊断能力",
    preflight: "上游/门禁取证",
    diagnose: "引擎取证",
    review: "证据复核",
    report: "落报告",
  },
  notes: {
    capabilities:
      "分支：diagnosable=none → 直接 report 落 unsupported 报告；mode=SLOW → 跳过 preflight 直接到 diagnose；FAILED → 先 preflight。",
    preflight: "仅 FAILED/校验门禁类进入；tele-upstream 取证后进入 diagnose。SLOW 不应处于本阶段。",
    review: "复核不通过可回 diagnose 重新取证（最多一次）；第二次仍不通过则带缺口落报告。",
  },
  allowed: {
    triage: ["tele-resolve", "task-finalize"],
    resolve: ["tele-resolve", "tele-capabilities"],
    capabilities: ["tele-capabilities", "local-diag-upstream-context", "task-dispatch"],
    preflight: [
      "tele-upstream",
      "tele-task-definition",
      "local-diag-upstream-context",
      "tele-logs",
      "task-dispatch",
    ],
    diagnose: [
      "tele-logs",
      "tele-metrics",
      "tele-exceptions",
      "tele-instances",
      "tele-lineage",
      "tele-compare",
      "tele-config",
      "tele-kafka-offsets",
      "tele-task-definition",
      "local-common-check-evidence",
      "local-common-record-evidence",
      "local-common-budget",
      "task-dispatch",
    ],
    review: [
      "local-common-check-evidence",
      "local-common-record-evidence",
      "local-common-budget",
      "local-diag-save-report",
      "local-diag-unsupported-report",
      "task-dispatch",
    ],
    report: ["local-diag-save-report", "local-diag-unsupported-report", "task-finalize"],
  },
  observe: taskObserve,
  advance: taskAdvance,
  finalizeStages: ["triage", "report"],
  reviewGates: ["task.evidence"],
  reviewBudget: {
    gates: ["task.evidence"],
    cycleKey: (gate, facts, objectiveKey) => String(facts.budgetCycleKey ?? objectiveKey ?? `${gate}:task`),
    verdictScopeHash: (facts) => {
      const report = facts.reportEvidence as { reportHash?: unknown } | undefined
      return String(facts.scopeHash ?? report?.reportHash ?? facts.reportPath ?? "")
    },
  },
  finalizeGuard: (input, facts, context) => validateTaskFinalize(input, facts, context),
}
