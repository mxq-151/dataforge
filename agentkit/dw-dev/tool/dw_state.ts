/**
 * dw_state：状态机唯一读写入口（设计文档 4.5.9）。
 * orchestrator 只调用本工具，不直接写 procs 下的 dw-dev/state.json。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { GATES, REPORTS_DIR, newDwRunId, runDir } from "../lib/constants"
import { recordChildResult } from "../lib/child-results"
import { expectedArtifacts, loadContract } from "../lib/contract"
import { renderRunViews } from "../lib/render"
import {
  approveAddBudget,
  budgetStatus,
  bumpAttempt,
  checkExpected,
  finishStage,
  getRun,
  initRun,
  logEvent,
  recordUsage,
  registerArtifact,
  rejectArtifact,
  reopenContract,
  resumeRun,
  reviewRun,
  setBudget,
  setExpected,
  startStage,
  statusSummary,
  usageSummary,
  validateArtifact,
} from "../lib/state"
import { estimateBudget, estimateCost, loadPrices } from "../lib/usage"
import { fail, ok, requireArg, resolveRoot } from "../lib/toolkit"

const ACTIONS = [
  "status",
  "init",
  "start",
  "finish",
  "bump",
  "register",
  "validate",
  "reject",
  "expected",
  "reopen",
  "review",
  "resume",
  "log",
  "usage",
  "budget",
  "record_usage",
  "render",
  "child_result",
] as const

export default tool({
  description:
    "数仓开发 run 状态机：init/start/finish/bump/register/validate/reject/expected/reopen/review/resume/log/usage/budget/record_usage/render/child_result/status。" +
    "所有跨 agent、跨 Gate、跨 session 的状态只能经本工具落盘；child_result 按 agent 覆盖写最新回传。",
  args: {
    action: z.enum(ACTIONS),
    runId: z.string().optional(),
    reqPath: z
      .string()
      .optional()
      .describe("需求输入：requirement-docs/ 目录，或旧 docs/{业务}_开发需求.md"),
    deliveryPath: z
      .string()
      .optional()
      .describe("交付映射路径；缺省时按旧同名规则或 req-doc handoff 指针解析"),
    stage: z.enum(GATES).optional(),
    verdict: z.enum(["pass", "fail", "blocked"]).optional(),
    reason: z.string().optional(),
    reasons: z.array(z.string()).optional(),
    idempotencyKey: z.string().optional(),
    autoShip: z.boolean().optional(),
    waiver: z.boolean().optional().describe("仅 G3.5：人工放行设计评审，需同时给 approver 与 reason"),
    force: z.boolean().optional(),
    path: z.string().optional(),
    kind: z.string().optional(),
    producedBy: z.string().optional(),
    outputFqn: z.string().optional(),
    project: z.string().optional(),
    agent: z.string().optional(),
    target: z.string().optional(),
    detail: z.record(z.string(), z.unknown()).optional(),
    refs: z.array(z.string()).max(20).optional().describe("结构化引用路径，供保留清理判断"),
    approver: z.string().optional(),
    approve: z.boolean().optional(),
    model: z.string().optional(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    cachedTokens: z.number().int().nonnegative().optional(),
    usd: z.number().nonnegative().optional(),
    budgetMode: z.enum(["status", "set", "approve_add"]).optional(),
    attempt: z.number().int().nonnegative().optional(),
    by: z.enum(["agent", "stage"]).optional(),
    operator: z.string().optional(),
    tables: z.number().int().nonnegative().optional(),
    out: z.string().optional(),
    childResult: z
      .object({
        status: z.enum(["ok", "partial", "failed", "blocked"]),
        summary: z.string(),
        evidenceRefs: z.array(z.string()).optional(),
        artifacts: z.array(z.string()).optional(),
        gaps: z.array(z.string()).optional(),
        budgetSpent: z.record(z.string(), z.number()).optional(),
        needs: z.array(z.string()).optional(),
        sessionId: z.string().optional(),
      })
      .optional()
      .describe("子代理回传的 ChildResult；按 agent 覆盖写入 child-results/<agent>.json"),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = args.runId ?? (args.action === "init" ? newDwRunId() : "")
      switch (args.action) {
        case "init": {
          const reqPath = requireArg(args.reqPath, "reqPath")
          // 先确认需求输入真实存在，避免建出到 G1 才报「文档缺失」的空 run。
          const reqAbsolute = path.isAbsolute(reqPath) ? reqPath : path.join(root, reqPath)
          if (!fs.existsSync(reqAbsolute)) {
            throw new Error(
              `需求输入不存在：${reqPath}；请先运行「需求编写」生成 requirement-docs/{domain}，或确认路径`,
            )
          }
          const estimate =
            args.usd ??
            (args.tables !== undefined
              ? estimateBudget(loadPrices(root), args.model ?? "default", args.tables)
              : 0)
          const run = initRun(root, {
            runId,
            reqPath,
            deliveryPath: args.deliveryPath,
            operator: args.operator,
            budgetEstUsd: estimate,
          })
          return ok({ action: "init", run: statusSummary(root, run.runId) })
        }
        case "start": {
          const run = startStage(root, runId, requireArg(args.stage, "stage"))
          return ok({ action: "start", run: statusSummary(root, run.runId) })
        }
        case "finish": {
          const stage = requireArg(args.stage, "stage")
          const result = finishStage(root, {
            runId,
            stageId: stage,
            verdict: requireArg(args.verdict, "verdict"),
            reasons: args.reasons ?? (args.reason ? [args.reason] : []),
            decidedBy: args.waiver ? args.approver ?? args.agent ?? "human" : args.agent ?? "tool",
            idempotencyKey: args.idempotencyKey,
            autoShip: args.autoShip,
            waiver: args.waiver,
          })
          if (args.childResult) {
            recordChildResult(root, runId, args.agent ?? "unknown", {
              stage,
              ...args.childResult,
              evidenceRefs: args.childResult.evidenceRefs ?? [],
              artifacts: args.childResult.artifacts ?? [],
              gaps: args.childResult.gaps ?? [],
            })
          }
          const views = renderRunViews(root, runId)
          const report = stage === "G7" ? path.join(runDir(root, runId), REPORTS_DIR, "docs_report.json") : null
          return ok({
            action: "finish",
            duplicate: result.duplicate,
            blocked: result.blocked,
            attempt: result.attempt,
            currentStage: result.currentStage,
            status: result.run.status,
            views,
            docsReport: report && fs.existsSync(report) ? report : null,
          })
        }
        case "bump": {
          const count = bumpAttempt(root, runId, requireArg(args.stage, "stage"), requireArg(args.path, "path"), args.reason)
          return ok({ action: "bump", count, run: statusSummary(root, runId) })
        }
        case "register": {
          const artifact = registerArtifact(root, {
            runId,
            path: requireArg(args.path, "path"),
            kind: args.kind ?? "code",
            producedBy: args.producedBy ?? args.agent ?? "unknown",
            outputFqn: args.outputFqn,
            project: args.project,
          })
          return ok({ action: "register", artifact })
        }
        case "validate": {
          const artifact = validateArtifact(root, runId, requireArg(args.path, "path"))
          return ok({ action: "validate", artifact })
        }
        case "reject": {
          const artifact = rejectArtifact(root, runId, requireArg(args.path, "path"), args.reason ?? "")
          return ok({ action: "reject", artifact })
        }
        case "expected": {
          const stage = requireArg(args.stage, "stage")
          const { contract, findings } = loadContract(root, runId)
          if (!contract) throw new Error(findings.map((item) => item.msg).join("; ") || "契约不存在")
          const items = expectedArtifacts(contract)
          const expected = setExpected(root, runId, stage, items)
          const check = checkExpected(root, runId, stage)
          return ok({ action: "expected", stage, expectedCount: Object.keys(expected).length, check })
        }
        case "reopen": {
          const run = reopenContract(root, runId, requireArg(args.approver, "approver"), requireArg(args.reason, "reason"))
          return ok({ action: "reopen", run: statusSummary(root, run.runId) })
        }
        case "review": {
          const run = reviewRun(root, runId, Boolean(args.approve), args.reason)
          return ok({ action: "review", run: statusSummary(root, run.runId) })
        }
        case "resume": {
          const result = resumeRun(root, runId, Boolean(args.force))
          return ok({ action: "resume", stage: result.stage, forced: result.forced, run: statusSummary(root, runId) })
        }
        case "log": {
          logEvent(root, runId, {
            agent: args.agent ?? "unknown",
            action: args.action ?? "log",
            stageId: args.stage,
            target: args.target,
            detail: args.detail,
            refs: args.refs,
          })
          return ok({ action: "log" })
        }
        case "usage": {
          return ok({ action: "usage", summary: usageSummary(root, runId), budget: budgetStatus(root, runId) })
        }
        case "budget": {
          if (args.budgetMode === "set") {
            const run = setBudget(root, runId, requireArg(args.usd, "usd"))
            return ok({ action: "budget", mode: "set", budget: budgetStatus(root, run.runId) })
          }
          if (args.budgetMode === "approve_add") {
            const run = approveAddBudget(root, runId, requireArg(args.usd, "usd"))
            return ok({ action: "budget", mode: "approve_add", budget: budgetStatus(root, run.runId) })
          }
          return ok({ action: "budget", budget: budgetStatus(root, runId) })
        }
        case "record_usage": {
          const model = args.model ?? "default"
          const inputTokens = args.inputTokens ?? 0
          const outputTokens = args.outputTokens ?? 0
          const cachedTokens = args.cachedTokens ?? 0
          const costUsd = estimateCost(loadPrices(root), { model, inputTokens, outputTokens, cachedTokens })
          const record = recordUsage(root, runId, {
            agent: args.agent ?? "unknown",
            stageId: args.stage,
            attempt: args.attempt,
            model,
            inputTokens,
            outputTokens,
            cachedTokens,
            costUsd,
            artifactPath: args.path,
          })
          return ok({ action: "record_usage", record, budget: budgetStatus(root, runId) })
        }
        case "render": {
          const views = renderRunViews(root, runId)
          return ok({ action: "render", views, out: args.out })
        }
        case "child_result": {
          if (!args.childResult) throw new Error("child_result 需要 childResult")
          const record = recordChildResult(root, runId, requireArg(args.agent, "agent"), {
            stage: args.stage ?? null,
            ...args.childResult,
            evidenceRefs: args.childResult.evidenceRefs ?? [],
            artifacts: args.childResult.artifacts ?? [],
            gaps: args.childResult.gaps ?? [],
          })
          return ok({ action: "child_result", record })
        }
        case "status":
        default: {
          if (!getRun(root, runId)) throw new Error(`run 不存在：${runId}`)
          return ok({ action: "status", run: statusSummary(root, runId) })
        }
      }
    } catch (error) {
      return fail(error)
    }
  },
})
