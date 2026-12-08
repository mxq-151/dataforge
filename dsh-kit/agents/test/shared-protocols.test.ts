import { afterEach, describe, expect, it } from "vitest"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { classifyToolResult } from "../../shared/tools/tool-result"
import {
  beginRepair,
  createReviewBudget,
  grantRecoveryRetry,
  mergeBudgets,
  recordFailedReview,
  remainingRepairs,
  type ReviewBudget,
} from "../../shared/lib/review-budget"
import {
  compactBrief,
  deleteSessionBriefs,
  latestSessionBrief,
  queryBriefs,
  resetSessionBriefStoreForTest,
  saveSessionBrief,
  type SessionBrief,
} from "../../shared/lib/session-brief"
import { buildRunIdentity, identityScope } from "../../shared/lib/run-identity"
import { deleteSessionData } from "../index"
import { loadAgentState, saveAgentState } from "../../shared/lib/agentkit-store"
import {
  hardFilter,
  rebaseBrief,
  verifyCandidate,
  type RecallQuery,
  type VerifiedBrief,
} from "../../shared/recovery"
import { applyIntentAnswer, parsePending, recognizeIntent, selectPendingCandidate } from "../../shared/lib/intent"
import { aggregateCodeReview, emptyReviewPlan, receiptFromResult } from "../code-agent/lib/review-gate"
import { deriveImplementationStatus } from "../code-agent/lib/doc-ledger"
import { ledgerFromLegacyMarkdown } from "./support/requirement-model-fixture"
import { sha256 } from "../../shared/lib/util"

const roots: string[] = []
function tempRoot(prefix = "protocol-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(root)
  return root
}

afterEach(() => {
  resetSessionBriefStoreForTest()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function identity(root: string, overrides: { userKey?: string | null; sessionId?: string; directory?: string } = {}) {
  return buildRunIdentity({
    hostKey: "mock-host",
    tenantId: "t1",
    userKey: overrides.userKey === undefined ? "u1" : overrides.userKey,
    projectRoot: root,
    directory: overrides.directory ?? root,
    sessionId: overrides.sessionId ?? "s1",
  })
}

function budget(overrides: Partial<ReviewBudget> = {}): ReviewBudget {
  return { ...createReviewBudget({ gate: "docs.req", budgetCycleKey: "cycle-1" }), ...overrides }
}

function brief(root: string, sessionId: string, overrides: Partial<SessionBrief> = {}): SessionBrief {
  const now = new Date().toISOString()
  const id = identity(root, { sessionId })
  return {
    briefId: `brief_${sessionId}`,
    schemaVersion: 1,
    source: { sessionId, agentId: "docs-agent", createdAt: now, updatedAt: now, trigger: "checkpoint" },
    identity: {
      hostKey: id.hostKey,
      tenantId: id.tenantId,
      userKey: id.userKey,
      projectCode: id.projectCode,
      projectRoot: id.projectRoot,
      directory: id.directory,
    },
    objectiveKey: "obj-1",
    runStatus: "running",
    scope: { docPath: "docs/sales/sales_开发需求.md" },
    phase: "writing",
    facts: { docHash: "hash-doc", artifactPath: "docs/sales/sales_开发需求.md" },
    reviewBudgets: { "docs.req": budget() },
    artifacts: [{ kind: "doc", path: "docs/sales/sales_开发需求.md", hash: "hash-doc" }],
    openIssues: [],
    decisions: [],
    rejected: [],
    nextActions: [],
    stale: false,
    staleReasons: [],
    omitted: {},
    ...overrides,
  }
}

function verified(item: SessionBrief, overrides: Partial<VerifiedBrief> = {}): VerifiedBrief {
  return {
    sourceSessionId: item.source.sessionId,
    agentId: item.source.agentId,
    score: 80,
    brief: item,
    explicit: true,
    validArtifacts: item.artifacts,
    stale: false,
    staleReasons: [],
    openIssues: item.openIssues,
    mergedBudgets: item.reviewBudgets,
    ...overrides,
  }
}

const DOC_STAGES = new Set(["intake", "writing", "req-review", "designing", "design-review", "finalize", "blocked"])

describe("tool-result 分类", () => {
  it("网络/认证/超时/协议错误是 execution=failed，不产生 verdict", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ok: false, code: "E_HTTP_500", message: "server" }, "transient"],
      [{ ok: false, code: "E_UNAUTHENTICATED", message: "auth", status: 401 }, "permission"],
      [{ ok: false, code: "E_TIMEOUT", message: "timeout" }, "transient"],
      [{ ok: false, code: "E_JSON_PARSE", message: "bad json" }, "protocol"],
    ]
    for (const [raw, kind] of cases) {
      const result = classifyToolResult(raw, { check: true, producesVerdict: true })
      expect(result.execution).toBe("failed")
      expect(result.verdict).toBeUndefined()
      expect(result.failureKind).toBe(kind)
    }
  })

  it("检查工具的业务失败是 succeeded + verdict=failed；同一结果重复解析不改变分类", () => {
    const raw = { ok: false, code: "E_CLEANING_EMPTY", message: "缺清洗规则", issues: [{ code: "E_CLEANING_EMPTY" }] }
    const first = classifyToolResult(raw, { check: true, producesVerdict: true })
    const second = classifyToolResult(JSON.stringify(raw), { check: true, producesVerdict: true })
    expect(first).toMatchObject({ execution: "succeeded", verdict: "failed", code: "E_CLEANING_EMPTY" })
    expect(second).toMatchObject({ execution: "succeeded", verdict: "failed" })
    expect(first.issues).toHaveLength(1)
    expect(classifyToolResult({ ok: false, code: "E_TEST", message: "boom" }).execution).toBe("failed")
  })
})

describe("ReviewBudget 幂等与跨 session 合并", () => {
  it("同 verdict hash 只记一次失败；修复额度与 recoveryRetry 不重复追加", () => {
    let current = budget()
    current = recordFailedReview(current, "hash-1")
    current = recordFailedReview(current, "hash-1")
    expect(current.failedReviews).toBe(1)
    current = beginRepair(current)
    current = beginRepair(current)
    expect(current.repairsStarted).toBe(2) // 无 generation 时 beginRepair 由阶段迁移保证只调用一次
    expect(remainingRepairs({ ...current, repairsStarted: 1 })).toBe(0)
    current = { ...current, repairsStarted: 1 }
    current = grantRecoveryRetry(current)
    current = grantRecoveryRetry(current)
    expect(current.recoveryRetryUsed).toBe(1)
    expect(remainingRepairs(current)).toBe(1)
  })

  it("不同 cycle 合并时按最大消耗选择，新 brief 的零预算不能覆盖旧消耗", () => {
    const old = budget({ budgetCycleKey: "cycle-old", failedReviews: 1, repairsStarted: 1, lastVerdictHash: "h" })
    const zero = budget({ budgetCycleKey: "cycle-new" })
    const merged = mergeBudgets([{ "docs.req": zero }, { "docs.req": old }])
    expect(merged["docs.req"]).toMatchObject({ failedReviews: 1, repairsStarted: 1, lastVerdictHash: "h" })
    const sameCycle = mergeBudgets([
      { "docs.req": budget({ failedReviews: 1, repairsStarted: 1 }) },
      { "docs.req": budget({ failedReviews: 2, repairsStarted: 1, recoveryRetryUsed: 1 }) },
    ])
    expect(sameCycle["docs.req"]).toMatchObject({ failedReviews: 2, repairsStarted: 1, recoveryRetryUsed: 1 })
  })
})

describe("SessionBrief 裁剪、滚动、删除与文件降级", () => {
  it("超 8KB 时裁剪 decisions/issues，硬 hash、预算、phase 与外部引用保留", () => {
    const root = tempRoot()
    const large = brief(root, "s-large", {
      decisions: Array.from({ length: 120 }, (_, i) => `decision-${i}-${"x".repeat(120)}`),
      openIssues: Array.from({ length: 30 }, (_, i) => ({
        code: `E${i}`,
        gate: "docs.req",
        ownerStage: "writing",
        message: `issue-${i}-${"y".repeat(80)}`,
        status: "open" as const,
      })),
      facts: {
        docHash: "hash-doc",
        artifactPath: "docs/sales/sales_开发需求.md",
        planHash: "plan-hash",
        scopeHash: "scope-hash",
        modelContentHash: "model-hash",
        huge: "z".repeat(20_000),
      },
    })
    const compact = compactBrief(large)
    expect(JSON.stringify(compact).length).toBeLessThanOrEqual(8_000)
    expect(compact.decisions.length).toBe(8)
    expect(compact.openIssues.length).toBe(12)
    expect(compact.omitted.openIssues).toMatchObject({ omittedCount: 18, externalRef: expect.stringContaining("brief-issues:") })
    expect(compact.facts).toMatchObject({
      docHash: "hash-doc",
      artifactPath: "docs/sales/sales_开发需求.md",
      planHash: "plan-hash",
      scopeHash: "scope-hash",
      modelContentHash: "model-hash",
      openIssueCount: 30,
    })
    expect(compact.phase).toBe("writing")
    expect(compact.reviewBudgets["docs.req"]).toBeTruthy()
  })

  it("每会话只保留 10 份，删除后查询为空；无 userKey 时写 JSON 降级", async () => {
    const root = tempRoot()
    const id = identity(root, { sessionId: "s-roll" })
    for (let index = 0; index < 11; index += 1) {
      saveSessionBrief(brief(root, "s-roll", { briefId: `brief-${index}` }))
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    expect(queryBriefs({ identity: id }).length).toBe(10)
    deleteSessionBriefs("s-roll", id)
    expect(queryBriefs({ identity: id })).toHaveLength(0)

    const fallbackId = identity(root, { sessionId: "s-fallback", userKey: null })
    saveSessionBrief(
      brief(root, "s-fallback", {
        identity: { ...brief(root, "s-fallback").identity, userKey: null },
      }),
    )
    expect(latestSessionBrief("s-fallback", "docs-agent", fallbackId)?.briefId).toBe("brief_s-fallback")
    deleteSessionBriefs("s-fallback", fallbackId)
    expect(latestSessionBrief("s-fallback", "docs-agent", fallbackId)).toBeNull()
  })

  it("deleteSessionData 清理主/子会话状态、台账与 brief，且不误删其他会话", () => {
    const root = tempRoot()
    const id = identity(root, { sessionId: "s-del" })
    const childSession = "s-del:docs-req-writer:run1:1"
    saveAgentState("s-del", "docs-agent", "writing", { docHash: "h" })
    saveAgentState(childSession, "docs-req-writer", "done", {})
    saveAgentState("s-other", "docs-agent", "writing", {})
    saveSessionBrief(brief(root, "s-del"))
    saveSessionBrief(brief(root, "s-other", { briefId: "brief_s-other" }))

    deleteSessionData("s-del")

    expect(loadAgentState("s-del", "docs-agent")).toBeNull()
    expect(loadAgentState(childSession, "docs-req-writer")).toBeNull()
    expect(loadAgentState("s-other", "docs-agent")).toMatchObject({ state: "writing" })
    expect(queryBriefs({ identity: id, sessionId: "s-del" })).toHaveLength(0)
    expect(queryBriefs({ identity: id, sessionId: "s-other" })).toHaveLength(1)
  })
})

describe("RunIdentity 与恢复硬过滤/重定基", () => {
  it("projectRoot realpath 规范化；缺 userKey 时 identityScope=null 而不是空串", () => {
    const root = tempRoot()
    const id = buildRunIdentity({ projectRoot: root, userKey: "u1" })
    expect(id.projectRoot).toBe(fs.realpathSync.native(root))
    expect(identityScope(id)).toMatchObject({ userKey: "u1", projectRoot: id.projectRoot })
    const anonymous = buildRunIdentity({ projectRoot: root })
    expect(anonymous.userKey).toBeNull()
    expect(identityScope(anonymous)).toBeNull()
  })

  it("跨用户/目录/时间窗/墓碑/agent 过滤为 0；显式 session 可越时间窗但不能越身份", () => {
    const root = tempRoot()
    const now = Date.now()
    const old = new Date(now - 200 * 86_400_000).toISOString()
    const candidate = brief(root, "s-old", { source: { ...brief(root, "s-old").source, updatedAt: old } })
    const query: RecallQuery = {
      identity: identity(root),
      input: {},
      agentId: "docs-agent",
      tombstones: new Set(),
      directory: root,
      now,
    }
    expect(hardFilter([candidate], query)).toHaveLength(0)
    expect(hardFilter([candidate], { ...query, input: { sessionId: "s-old" } })).toHaveLength(1)
    expect(hardFilter([candidate], { ...query, input: { sessionId: "s-old" }, tombstones: new Set(["s-old"]) })).toHaveLength(0)
    expect(hardFilter([candidate], { ...query, input: { sessionId: "s-old" }, agentId: "code-agent", compatibleAgentIds: ["code-agent"] })).toHaveLength(0)
    const otherUser = { ...candidate, identity: { ...candidate.identity, userKey: "u2" } }
    expect(hardFilter([otherUser], { ...query, input: { sessionId: "s-old" } })).toHaveLength(0)
    expect(hardFilter([candidate], { ...query, directory: path.join(root, "other") })).toHaveLength(0)
  })

  it("done → answer-only；blocked 无预算 → clarify；显式 retry 恢复一次；未知阶段拒绝", () => {
    const root = tempRoot()
    const done = verified(brief(root, "s-done", { runStatus: "completed", phase: "done" }))
    expect(rebaseBrief({ verified: done, identity: identity(root), currentAgentId: "docs-agent", knownStages: DOC_STAGES, initialStage: "intake" }).kind).toBe("answer-only")

    const blockedBudget = budget({ failedReviews: 1, repairsStarted: 1, lastVerdictHash: "h" })
    const blocked = verified(
      brief(root, "s-blocked", {
        runStatus: "blocked",
        phase: "blocked",
        reviewBudgets: { "docs.req": blockedBudget },
        openIssues: [{ code: "E1", gate: "docs.req", ownerStage: "writing", message: "缺规则", status: "open" }],
      }),
    )
    const base = { verified: blocked, identity: identity(root), currentAgentId: "docs-agent", knownStages: DOC_STAGES, initialStage: "intake" }
    const denied = rebaseBrief(base)
    expect(denied.kind).toBe("clarify")
    const retry = rebaseBrief({ ...base, explicitRecoveryRetry: true })
    expect(retry.kind).toBe("resume-stage")
    if (retry.kind === "resume-stage") {
      expect(retry.stage).toBe("writing")
      expect(retry.reviewBudgets["docs.req"].recoveryRetryUsed).toBe(1)
    }

    const unknown = verified(brief(root, "s-weird", { runStatus: "running", phase: "arbitrary-stage" }))
    expect(rebaseBrief({ ...base, verified: unknown }).kind).toBe("new-task")
  })

  it("verifyCandidate 对本地文档重算 hash，不一致标记 stale", () => {
    const root = tempRoot()
    const content = "# doc\n"
    const file = path.join(root, "docs/sales/sales_开发需求.md")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    const goodHash = sha256(content)
    const item = brief(root, "s-hash", {
      scope: { docPath: "docs/sales/sales_开发需求.md" },
      facts: { docHash: goodHash },
      artifacts: [{ kind: "doc", path: "docs/sales/sales_开发需求.md", hash: goodHash }],
    })
    const valid = verifyCandidate({ sourceSessionId: "s-hash", agentId: "docs-agent", score: 80, brief: item, explicit: true }, identity(root))
    expect(valid.stale).toBe(false)
    fs.appendFileSync(file, "changed")
    const stale = verifyCandidate({ sourceSessionId: "s-hash", agentId: "docs-agent", score: 80, brief: item, explicit: true }, identity(root))
    expect(stale.stale).toBe(true)
    expect(stale.staleReasons.join("\n")).toContain("hash")
  })
})

describe("统一意图与 pendingIntent", () => {
  it("缺参/解释/移交/validate_only/data unsupported 得到对应 disposition", () => {
    expect(recognizeIntent("code-agent", { text: "实现订单汇总" }).disposition).toBe("clarify")
    expect(recognizeIntent("task-agent", { text: "帮我诊断这个失败任务" }).disposition).toBe("clarify")
    expect(recognizeIntent("docs-agent", { text: "解释一下当前文档结论" })).toMatchObject({ intent: "explain", disposition: "answer" })
    expect(recognizeIntent("docs-agent", { text: "交给 code-agent 编码" })).toMatchObject({ intent: "handoff", disposition: "handoff" })
    expect(recognizeIntent("docs-agent", { text: "只校验文档，不要修改" })).toMatchObject({ intent: "validate_only", disposition: "execute" })
    expect(recognizeIntent("data-agent", { text: "查询最近订单销售额" })).toMatchObject({ disposition: "unsupported" })
  })

  it("pendingIntent 可序列化恢复，回答补齐 docPath 后重新执行", () => {
    const pending = {
      token: "rt_1",
      intent: recognizeIntent("code-agent", { text: "实现" }),
      createdAt: new Date().toISOString(),
    }
    const parsed = parsePending({ pendingIntent: pending })
    expect(parsed?.token).toBe("rt_1")
    const answered = applyIntentAnswer(parsed!, { docPath: "docs/sales/sales_开发需求.md" })
    expect(answered.disposition).toBe("execute")
    expect(answered.scope.docPath).toBe("docs/sales/sales_开发需求.md")
    expect(parsePending({})).toBeNull()
  })

  it("候选编号只接受范围内的明确选择；越界不默认选第一个，新任务/普通回答不强制选择", () => {
    const pending = {
      token: "rt_2",
      intent: recognizeIntent("docs-agent", { text: "继续" }),
      createdAt: new Date().toISOString(),
      candidates: [
        { sessionId: "s-a", score: 45 },
        { sessionId: "s-b", score: 35 },
      ],
    }
    expect(selectPendingCandidate(pending, { requestText: "2" })).toEqual({ sessionId: "s-b" })
    expect(selectPendingCandidate(pending, { text: "选择 1" })).toEqual({ sessionId: "s-a" })
    expect(selectPendingCandidate(pending, { requestText: "3" })).toBeUndefined()
    expect(selectPendingCandidate(pending, { requestText: "0" })).toBeUndefined()
    expect(selectPendingCandidate(pending, { requestText: "新任务" })).toBeNull()
    expect(selectPendingCandidate(pending, { requestText: "帮我看看当前状态" })).toBeNull()
    expect(selectPendingCandidate({ ...pending, candidates: undefined }, { requestText: "1" })).toBeNull()
  })
})

describe("code review 聚合与需求台账", () => {
  it("必需检查齐全才通过；旧 generation 回执失效；plan-report 问题归 app-design", () => {
    const plan = emptyReviewPlan({ requiredChecks: ["code-check", "code-plan-validate"], planReportRequired: true, scopeHash: "h" })
    const check = receiptFromResult({ check: "code-check", generation: 0, scopeHash: "h", result: { ok: true, passed: true, issues: [] } })
    const planCheck = receiptFromResult({ check: "code-plan-validate", generation: 0, scopeHash: "h", result: { ok: true, passed: true, issues: [] } })
    expect(aggregateCodeReview(plan, [check]).complete).toBe(false)
    expect(aggregateCodeReview(plan, [check, planCheck])).toMatchObject({ complete: true, passed: true })
    const stale = { ...check, generation: 1 }
    expect(aggregateCodeReview(plan, [stale, planCheck]).missingChecks).toContain("code-check")
    const failedPlan = receiptFromResult({
      check: "code-plan-validate",
      generation: 0,
      scopeHash: "h",
      result: { ok: false, code: "E_PLAN_REPORT_MISSING", issues: [{ code: "E_PLAN_REPORT_MISSING", severity: "error", message: "missing" }] },
    })
    const failed = aggregateCodeReview(plan, [check, failedPlan])
    expect(failed).toMatchObject({ complete: true, passed: false, ownerStage: "app-design" })
  })

  it("台账解析第 5～8 章与交付路径；仅文件存在不是 implemented，hash 匹配的有效检查才是", () => {
    const documentText = [
      "## 5. 指标定义",
      "指标编码：M001",
      "指标名称：销售额",
      "## 6. 数据清洗规则",
      "规则编码：C001",
      "规则名称：去重",
      "动作：dedupe",
      "## 7. 数据质检规则",
      "规则编码：Q001",
      "规则类型：not_null",
      "## 8. 数据模型与数仓分层设计",
      "编码：D001",
      "名称：dwd_orders",
      "DDL：ddls/hive/ddl_orders.sql",
    ].join("\n")
    const deliveryPath = "ddls/hive/ddl_orders.sql"
    const ledger = ledgerFromLegacyMarkdown(documentText, "doc-hash", {
      deliveryObjects: [{ code: "DO-DDL", name: deliveryPath, fields: { path: deliveryPath } }],
    })
    expect(ledger.counts).toMatchObject({ metric: 1, cleaning: 1, quality: 1, design: 1, delivery: 1 })
    expect(ledger.requirements.some((item) => item.type === "delivery" && item.name === deliveryPath)).toBe(true)

    const root = tempRoot()
    const file = "sqls/dwd/m001_orders.sql"
    const absolute = path.join(root, file)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    fs.writeFileSync(absolute, "SELECT 1")
    const contentHash = `sha256:${crypto.createHash("sha256").update("SELECT 1").digest("hex")}`
    const files = [{ path: file, hash: contentHash }]
    const partial = deriveImplementationStatus(ledger, { workspace: root, files, checkPassed: false, currentDocHash: "doc-hash" })
    expect(partial.requirements.find((item) => item.id === "M001")?.status).toBe("partial")
    const noAnchor = deriveImplementationStatus(ledger, { workspace: root, files, checkPassed: true, currentDocHash: "doc-hash" })
    expect(noAnchor.requirements.find((item) => item.id === "M001")?.status).toBe("partial")
    const implemented = deriveImplementationStatus(ledger, {
      workspace: root, files, checkPassed: true, currentDocHash: "doc-hash", anchoredIds: new Set(["M001"]),
    })
    expect(implemented.requirements.find((item) => item.id === "M001")?.status).toBe("implemented")
    fs.appendFileSync(absolute, " -- changed")
    const stale = deriveImplementationStatus(ledger, {
      workspace: root, files, checkPassed: true, currentDocHash: "doc-hash", anchoredIds: new Set(["M001"]),
    })
    expect(stale.requirements.find((item) => item.id === "M001")?.status).toBe("stale")
    const docChanged = deriveImplementationStatus(ledger, { workspace: root, files, checkPassed: true, currentDocHash: "new-doc-hash" })
    expect(docChanged.requirements.every((item) => item.status === "stale")).toBe(true)
  })
})
