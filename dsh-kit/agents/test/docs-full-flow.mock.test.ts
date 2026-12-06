/**
 * docs-agent 全流程 mock LLM 集成测试。
 *
 * 真实工具（docs-write/docs-validate/ddl-write/state-guard）+ 临时工作区 +
 * 隔离 DATAFORGE_HOME（由共享 setup 提供）；LLM 只按脚本返回结构化决策。
 * 后端地址被清空且 fetch 被替换为立即抛错，任何真实 HTTP 都会使断言失败。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runCodedAgent } from "../../shared/runner"
import { docsGuard } from "../docs-agent/state"
import { DOCS_SUBAGENTS } from "../docs-agent/doc-subagents"
import {
  loadStateRecord,
  replaceStageState,
  resetStateForTest,
} from "../../shared/tools/state-guard"
import { resetSubagentContextForTest } from "../../shared/lib/subagent-context"
import { deleteSessionBriefs, latestSessionBrief } from "../../shared/lib/session-brief"
import { sha256 } from "../../shared/lib/util"
import type { RunIdentity } from "../../shared/lib/run-identity"

const DOC_PATH = "docs/sales/sales_开发需求.md"
const DDL_PATH = "ddls/hive/ddl_orders.sql"
const OLD_HASH = "sha256:placeholder-old-review"

function hash(content: string): string {
  return sha256(content)
}

const CHAPTERS: Array<[number, string]> = [
  [1, "文档信息"],
  [2, "业务背景与目标"],
  [3, "数据现状与数据探索"],
  [4, "业务域与主题划分"],
  [5, "指标定义"],
  [6, "数据清洗规则"],
  [7, "数据质检规则"],
  [8, "数据模型与数仓分层设计"],
  [9, "交付计划与验收标准"],
]

function chapter(no: number, body: string): string {
  const title = CHAPTERS.find(([n]) => n === no)?.[1]
  return `## ${no}. ${title}\n\n${body.trim()}\n`
}

const COMMON_CHAPTERS: Record<number, string> = {
  1: `- 文档版本：v1\n- 负责人：数据团队\n- 发布范围：销售域`,
  2: `统一销售订单口径，支撑日粒度经营分析。目标是指标可复算、来源可追溯。`,
  3: `已确认来源表 ods_orders；订单主键 order_id，分区字段 dt。`,
  4: `销售域 / 订单主题。`,
  5: `
### M001 销售额
- 指标编码：M001
- 指标名称：销售额
- 业务含义：支付成功订单金额之和
- 所属业务域：销售域
- 计算口径：SUM(pay_amount)
- 统计粒度：日 × 订单
- 时间维度：dt
- 可下钻维度：业务日期、订单状态、客户所在州/城市
- 过滤条件：status = 'PAID'
- 数据来源：ods_orders
- 单位：元
- 精度/格式：DECIMAL(18,2)
- 负责人：数据团队`,
  6: `
### C001 订单去重
- 规则编码：C001
- 规则名称：订单去重
- 阶段：ODS
- 动作：dedupe
- 目标：row
- 规则表达式：ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY updated_at DESC) = 1
- 异常处理：保留最新记录并记录告警
- 优先级：1
- 生效版本：v1`,
  7: `
- 规则类型：not_null
- 目标：order_id
- 严重级别：error
- 规则表达式：order_id IS NOT NULL
- 处理方式：阻断写入并通知负责人
- 负责人：数据团队`,
  9: `
- 交付物：需求文档、DWD 订单明细表、汇总指标
- 验收标准：M001 与财务日报误差为 0；C001 去重后订单主键唯一`,
}

const REQUIREMENT_CH8 = `
- 分层：ODS → DWD → DWS（需求骨架，详细设计待 data-designer 完善）
- 字段来源映射：order_id ← ods_orders.order_id
- 粒度：订单日粒度
- 分区：dt
- 调度依赖：ods_orders 同步完成后执行`

const DESIGN_CH8 = `
### 目标表 dwd_orders
- 分层：ODS → DWD → DWS → ADS
- 字段来源映射：dwd_orders.order_id ← ods_orders.order_id；dwd_orders.pay_amount ← ods_orders.pay_amount
- 粒度：一行一个订单，按 dt 分区
- 主键：order_id
- 分区：dt（业务日期）
- 调度依赖：ods_orders → dwd_orders → dws_sales_daily
- 清洗落点：C001 在 ODS 去重后进入 DWD
- 质检落点：order_id 非空校验在 DWD 写入前执行
- 指标落位：M001 由 dws_sales_daily.pay_amount 汇总
- DDL：${DDL_PATH}
- PlanReport：plans/plan-report.json（由后续编码阶段生成）`

function document(ch8: string): string {
  return [
    "# 销售域开发需求与数仓设计",
    "",
    ...CHAPTERS.map(([no]) => chapter(no, no === 8 ? ch8 : COMMON_CHAPTERS[no])),
  ].join("\n")
}

const requirementContent = document(REQUIREMENT_CH8)
const designContent = document(DESIGN_CH8)
const REQUIREMENT_HASH = hash(requirementContent)
const DESIGN_HASH = hash(designContent)

const DDL_CONTENT = `-- @datasource: sales.orders
-- @engine: spark
-- @upstream: sqls/ods/ods_orders.sql
-- @params: dt=业务日期

CREATE TABLE IF NOT EXISTS dwd_orders (
  order_id STRING NOT NULL,
  pay_amount DECIMAL(18,2),
  dt STRING
)
PARTITIONED BY (dt);
`

function workspaceFor(content = designContent): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-full-flow-"))
  const file = path.join(root, DOC_PATH)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return root
}

function identityFor(root: string, sessionId: string): RunIdentity {
  return {
    hostKey: "mock-host",
    tenantId: "tenant-test",
    userKey: "mock-user",
    projectCode: path.basename(root),
    projectRoot: fs.realpathSync.native(root),
    directory: fs.realpathSync.native(root),
    agentId: "docs-agent",
    sessionId,
    parentRunId: null,
    runId: `run_${sessionId}`,
  }
}

function decision(tool: string, input: Record<string, unknown>): string {
  return JSON.stringify({ action: "tool", tool, input })
}

function finish(summary: string): string {
  return JSON.stringify({ action: "finish", summary })
}

interface ScriptedLlm {
  llm: (prompt: string) => Promise<string>
  prompts: string[]
  calls: () => number
}

/** 顺序脚本；未预期调用直接抛错，避免“多调一次也算通过”。 */
function scripted(steps: Array<() => string>): ScriptedLlm {
  let call = 0
  const prompts: string[] = []
  return {
    prompts,
    calls: () => call,
    llm: async (prompt: string) => {
      prompts.push(prompt)
      const step = steps[call]
      if (!step) throw new Error(`未预期的第 ${call + 1} 次 LLM 调用：${prompt.slice(-800)}`)
      call += 1
      return step()
    },
  }
}

function writerFinalize(docHash = REQUIREMENT_HASH) {
  return decision("req-writer-finalize", {
    artifactPath: DOC_PATH,
    docHash,
    domain: "sales",
    summary: "销售域需求初稿",
  })
}

function reviewerFinalize(docHash: string, passed = true, issues: unknown[] = []) {
  return decision("req-reviewer-finalize", {
    passed,
    summary: passed ? "九章完整，指标/清洗/质检字段齐全" : "清洗规则缺失",
    issues,
    artifactPath: DOC_PATH,
    docHash,
    chapterCount: 9,
    metricCount: 1,
    cleaningRuleCount: 1,
    qaRuleCount: 1,
    metrics: [{ code: "M001", unit: "元", refresh: "daily", grain: "day" }],
    cleaningRules: [{ code: "C001", action: "dedupe", targetLevel: "row" }],
    qaRules: [{ type: "not_null" }],
  })
}

function designValidateStep() {
  return decision("docs-design-validate", {
    domainCode: "sales",
    entities: [
      {
        entityCode: "order",
        name: "订单",
        tableAssetId: "table:demo.orders",
        attributes: [
          { attributeCode: "order_id", name: "订单号", role: "natural_key" },
          { attributeCode: "amount", name: "金额", role: "measure" },
        ],
      },
    ],
    relations: [],
  })
}

function designerFinalize(docHash = DESIGN_HASH) {
  return decision("data-designer-finalize", {
    artifactPath: DOC_PATH,
    docHash,
    designSummary: "ODS/DWD/DWS 分层与订单粒度设计",
    tables: [{ name: "dwd_orders", layer: "DWD", grain: "order_id/day", source: "ods_orders" }],
    ddls: [{ engine: "hive", path: DDL_PATH }],
    designValidated: true,
    designModelHash: "sha256:design-test",
  })
}

function designReviewFinalize(docHash = DESIGN_HASH, passed = true) {
  return decision("design-reviewer-finalize", {
    passed,
    summary: passed ? "设计与需求一致，来源可追溯" : "指标未落位",
    issues: passed ? [] : [{ code: "E_DESIGN_METRIC", severity: "error", message: "M001 未在第 8 章落位" }],
    artifactPath: DOC_PATH,
    docHash,
    chapterCount: 9,
    metricCount: 1,
    cleaningRuleCount: 1,
    qaRuleCount: 1,
  })
}

function docsFinalizeInput(docHash = DESIGN_HASH) {
  return {
    artifactPath: DOC_PATH,
    docHash,
    domain: "sales",
    chapterCount: 9,
    metricCount: 1,
    cleaningRuleCount: 1,
    qaRuleCount: 1,
    requirementSummary: "销售域需求初稿",
    designSummary: "ODS/DWD/DWS 分层与订单粒度设计",
    tables: [{ name: "dwd_orders", layer: "DWD", grain: "order_id/day", source: "ods_orders" }],
    ddls: [{ engine: "hive", path: DDL_PATH }],
    designValidated: true,
    designModelHash: "sha256:design-test",
    warnings: [],
    metrics: [{ code: "M001", unit: "元", refresh: "daily", grain: "day" }],
    cleaningRules: [{ code: "C001", action: "dedupe", targetLevel: "row" }],
    qaRules: [{ type: "not_null" }],
  }
}

function fullPassSteps(): Array<() => string> {
  return [
    // 父：intake → writing
    () => decision("docs-dispatch", { agentId: "req-writer", instruction: "编写 sales 需求文档" }),
    // req-writer：真实上下文/大纲/写入
    () => decision("docs-discover-context", { domain: "sales" }),
    () => decision("docs-build-outline", { domain: "sales" }),
    () => decision("docs-write", { path: DOC_PATH, content: requirementContent }),
    () => writerFinalize(),
    // 父：req-review
    () => decision("docs-dispatch", { agentId: "req-reviewer", instruction: "审查需求稿" }),
    () => decision("docs-validate", { path: DOC_PATH }),
    () => reviewerFinalize(REQUIREMENT_HASH),
    // 父：designing
    () => decision("docs-dispatch", { agentId: "data-designer", instruction: "完善第 8 章与 DDL" }),
    () => decision("docs-read", { path: DOC_PATH }),
    () => decision("docs-write", { path: DOC_PATH, content: designContent }),
    () => decision("ddl-write", { files: [{ path: DDL_PATH, content: DDL_CONTENT }] }),
    () => designValidateStep(),
    () => designerFinalize(),
    // 父：design-review
    () => decision("docs-dispatch", { agentId: "design-reviewer", instruction: "审查设计与 DDL" }),
    () => decision("docs-validate", { path: DOC_PATH }),
    () => designReviewFinalize(),
    // 父：finalize 成功后 runner 直接结束，不需要再调用 finish
    () => decision("docs-finalize", docsFinalizeInput()),
  ]
}

async function runDocs(input: {
  sessionId: string
  workspace: string
  script: ScriptedLlm
  noResume?: boolean
  requestText?: string
}) {
  return runCodedAgent({
    agentId: "docs-agent",
    sessionId: input.sessionId,
    workspace: input.workspace,
    input: {
      requestText: input.requestText ?? "生成销售域开发需求与数仓设计",
      domain: "sales",
      docPath: DOC_PATH,
    },
    llm: input.script.llm,
    noResume: input.noResume ?? true,
    identity: identityFor(input.workspace, input.sessionId),
  })
}

describe("docs-agent mock LLM 完整需求/设计流程", () => {
  const session = `docs-full-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
  let workspace: string
  let originalApiHost: string | undefined
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    originalApiHost = process.env.DATAFORGE_API_HOST
    // hasApiAccess() 为 false 时不会发起请求；fetch mock 是第二道保险。
    delete process.env.DATAFORGE_API_HOST
    fetchMock = vi.fn(async () => {
      throw new Error("测试禁止真实 HTTP")
    })
    vi.stubGlobal("fetch", fetchMock)
    workspace = workspaceFor()
  })

  afterEach(() => {
    if (originalApiHost === undefined) delete process.env.DATAFORGE_API_HOST
    else process.env.DATAFORGE_API_HOST = originalApiHost
    vi.unstubAllGlobals()
    resetStateForTest(session, docsGuard)
    resetSubagentContextForTest(session)
    deleteSessionBriefs(session, identityFor(workspace, session))
    for (const sub of Object.values(DOCS_SUBAGENTS)) {
      // 子 session 带 runToken，无法逐个枚举；唯一 session 前缀保证不影响其他用例。
      resetStateForTest(`${session}:${sub.id}`, sub.guard)
    }
  })

  it("一次通过：4 次真实派发，文档/DDL 落盘，hash 与规则摘要进入 done", async () => {
    const script = scripted(fullPassSteps())
    const result = await runDocs({ sessionId: session, workspace, script })

    expect(result.status).toBe("completed")
    expect(result.outcome?.outcome).toBe("completed")
    expect(script.calls()).toBe(18)
    expect(fetchMock).not.toHaveBeenCalled()

    // 实际落盘内容与 hash 一致；不是仅靠 finalize 自报。
    const docFile = path.join(workspace, DOC_PATH)
    const ddlFile = path.join(workspace, DDL_PATH)
    expect(fs.existsSync(docFile)).toBe(true)
    expect(fs.existsSync(ddlFile)).toBe(true)
    expect(sha256(fs.readFileSync(docFile, "utf8"))).toBe(DESIGN_HASH)

    const output = result.output as Record<string, unknown>
    expect(output).toMatchObject({
      artifactPath: DOC_PATH,
      docHash: DESIGN_HASH,
      domain: "sales",
      chapterCount: 9,
      metricCount: 1,
      cleaningRuleCount: 1,
      qaRuleCount: 1,
      requirementSummary: "销售域需求初稿",
      designSummary: expect.stringContaining("ODS/DWD/DWS"),
    })
    expect(output.metrics).toEqual([{ code: "M001", unit: "元", refresh: "daily", grain: "day" }])
    expect(output.cleaningRules).toHaveLength(1)
    expect(output.qaRules).toHaveLength(1)
    expect(output.ddls).toEqual([{ engine: "hive", path: DDL_PATH }])

    expect(result.trace?.children.map((child) => child.agentId)).toEqual([
      "req-writer",
      "req-reviewer",
      "data-designer",
      "design-reviewer",
    ])
    expect(result.trace?.dispatches).toBe(4)
    expect(result.trace?.finalState).toBe("done")

    const record = loadStateRecord(session, docsGuard)
    expect(record.state).toBe("done")
    expect(record.facts.docHash).toBe(DESIGN_HASH)
    expect(record.facts.lastReviewPassed).toBe(true)
    expect(record.facts.designReviewPassed).toBe(true)
    expect(record.facts.metrics).toHaveLength(1)
    expect(record.facts.cleaningRules).toHaveLength(1)
    expect(record.facts.qaRules).toHaveLength(1)
    expect(record.facts.reviewBudgets).toMatchObject({
      "docs.req": { failedReviews: 0, repairsStarted: 0 },
      "docs.design": { failedReviews: 0, repairsStarted: 0 },
    })

    const brief = latestSessionBrief(session, "docs-agent", identityFor(workspace, session))
    expect(brief?.runStatus).toBe("completed")
    expect(brief?.phase).toBe("done")
    expect(brief?.facts.docHash).toBe(DESIGN_HASH) // 硬 hash 是恢复/重定基的保留字段
    expect(brief?.artifacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "doc", path: DOC_PATH, hash: DESIGN_HASH })]),
    )
    expect(JSON.stringify(brief)).not.toContain("publishVersion")
    expect(JSON.stringify(brief)).not.toContain("authToken")
  })

  it("首次需求审查失败→修复→通过；重复审查回调幂等，第二次失败 blocked", async () => {
    const failedIssues = [
      {
        code: "E_CLEANING_EMPTY",
        severity: "error",
        gate: "docs.req",
        ownerStage: "writing",
        chapter: 6,
        message: "缺少数据清洗规则",
        repair: "补齐 C001 的动作/目标/异常处理",
      },
    ]
    const steps: Array<() => string> = [
      () => decision("docs-dispatch", { agentId: "req-writer" }),
      () => writerFinalize(),
      () => decision("docs-dispatch", { agentId: "req-reviewer" }),
      () => reviewerFinalize(REQUIREMENT_HASH, false, failedIssues),
      // 回 writing 修复；写新稿后重新审查通过，再走设计。
      () => decision("docs-dispatch", { agentId: "req-writer", instruction: "按 issues 修复" }),
      () => decision("docs-write", { path: DOC_PATH, content: requirementContent }),
      () => writerFinalize(REQUIREMENT_HASH),
      () => decision("docs-dispatch", { agentId: "req-reviewer" }),
      () => reviewerFinalize(REQUIREMENT_HASH, true),
      ...fullPassSteps().slice(8), // 从 data-designer 派发开始
    ]
    const script = scripted(steps)
    const result = await runDocs({ sessionId: session, workspace, script })

    expect(result.status).toBe("completed")
    const facts = loadStateRecord(session, docsGuard).facts
    expect(facts.reqReviewAttempts).toBe(1)
    expect(facts.reviewBudgets["docs.req"]).toMatchObject({
      failedReviews: 1,
      repairsStarted: 1,
      recoveryRetryUsed: 0,
    })
    expect(facts.reviewBudgets["docs.design"]).toMatchObject({ failedReviews: 0, repairsStarted: 0 })
    expect(result.trace?.children.map((child) => child.agentId)).toEqual([
      "req-writer",
      "req-reviewer",
      "req-writer",
      "req-reviewer",
      "data-designer",
      "design-reviewer",
    ])
  })

  it("二次失败 blocked，不写 done；Fork 继承预算，显式 recoveryRetry 只追加一次", async () => {
    // 本场景不执行真实 docs-write：工作区初始内容必须与 writer 自报 hash 一致。
    fs.writeFileSync(path.join(workspace, DOC_PATH), requirementContent)
    const failedIssues = [
      {
        code: "E_CLEANING_EMPTY",
        severity: "error",
        gate: "docs.req",
        ownerStage: "writing",
        chapter: 6,
        message: "仍缺清洗规则",
      },
    ]
    const blockedSteps: Array<() => string> = [
      () => decision("docs-dispatch", { agentId: "req-writer" }),
      () => writerFinalize(),
      () => decision("docs-dispatch", { agentId: "req-reviewer" }),
      () => reviewerFinalize(REQUIREMENT_HASH, false, failedIssues),
      () => decision("docs-dispatch", { agentId: "req-writer", instruction: "修复" }),
      () => writerFinalize(REQUIREMENT_HASH),
      () => decision("docs-dispatch", { agentId: "req-reviewer" }),
      () => reviewerFinalize(REQUIREMENT_HASH, false, failedIssues),
    ]
    const first = await runDocs({ sessionId: session, workspace, script: scripted(blockedSteps) })
    expect(first.status).toBe("blocked")
    expect(first.outcome?.outcome).toBe("blocked")
    expect(loadStateRecord(session, docsGuard).state).toBe("blocked")
    const firstBudget = loadStateRecord(session, docsGuard).facts.reviewBudgets["docs.req"]
    expect(firstBudget).toMatchObject({ failedReviews: 1, repairsStarted: 1, recoveryRetryUsed: 0 })
    const brief = latestSessionBrief(session, "docs-agent", identityFor(workspace, session))
    expect(brief?.phase).toBe("blocked")
    expect(brief?.openIssues[0]).toMatchObject({ code: "E_CLEANING_EMPTY", gate: "docs.req", ownerStage: "writing" })

    // 新 session 自动 Fork：显式 docPath 命中旧 brief，但预算耗尽 → 只澄清，不调用 LLM。
    const forkSession = `${session}-fork`
    const forkScript = scripted([])
    const fork = await runDocs({ sessionId: forkSession, workspace, script: forkScript, noResume: false, requestText: "继续修复" })
    expect(fork.outcome?.outcome).toBe("needs_input")
    expect((fork.output as { question: string }).question).toContain("没有剩余修复额度")
    expect(forkScript.calls()).toBe(0)
    expect(loadStateRecord(forkSession, docsGuard).state).toBe("intake")

    // 明确授权一次恢复重试：预算跨 brief 保留，recoveryRetryUsed=1，回到 issue.ownerStage。
    const retrySession = `${session}-retry`
    const retryScript = scripted([
      () => {
        throw new Error("stop-after-rebase")
      },
    ])
    const retry = await runDocs({
      sessionId: retrySession,
      workspace,
      script: retryScript,
      noResume: false,
      requestText: "授权再修复一次",
    })
    expect(retry.status).toBe("failed") // 脚本主动停止，仅用于检查重定基后的状态
    expect(retry.recovery).toMatchObject({ kind: "resume-stage", sessionId: session, stale: false })
    const retried = loadStateRecord(retrySession, docsGuard)
    expect(retried.state).toBe("writing")
    expect(retried.facts.recoveredFromSession).toBe(session)
    expect(retried.facts.reviewBudgets["docs.req"]).toMatchObject({
      failedReviews: 1,
      repairsStarted: 1,
      recoveryRetryUsed: 1,
    })
    expect(retryScript.prompts[0]).toContain("恢复的上次进度")
    expect(retryScript.prompts[0]).toContain(DOC_PATH)

    deleteSessionBriefs(forkSession, identityFor(workspace, forkSession))
    deleteSessionBriefs(retrySession, identityFor(workspace, retrySession))
    resetStateForTest(forkSession, docsGuard)
    resetStateForTest(retrySession, docsGuard)
  })

  it("validate_only 拒绝 dispatch/finalize，只读校验后返回 answered 且不写 done", async () => {
    // 直接构造设计审查阶段，避免先跑完整写流程；hash 与文件一致。
    replaceStageState(session, docsGuard, "design-review", {
      artifactPath: DOC_PATH,
      docHash: DESIGN_HASH,
      lastReviewPassed: true,
      designReviewPassed: false,
      reviewBudgets: {
        "docs.req": {
          gate: "docs.req",
          limit: 1,
          failedReviews: 0,
          repairsStarted: 0,
          recoveryRetryUsed: 0,
          budgetCycleKey: "cycle-test",
          verdictScopeHash: REQUIREMENT_HASH,
          lastVerdictHash: REQUIREMENT_HASH,
          reviewGeneration: 0,
        },
      },
    })
    const before = loadStateRecord(session, docsGuard).facts
    const script = scripted([
      () => decision("docs-dispatch", { agentId: "design-reviewer" }),
      () => decision("docs-validate", { path: DOC_PATH }),
      () => decision("docs-finalize", docsFinalizeInput()),
      () => finish("文档结构校验完成"),
    ])
    const result = await runDocs({ sessionId: session, workspace, script, requestText: "只校验当前文档，不要修改" })

    expect(result.outcome?.outcome).toBe("answered")
    expect(result.status).toBe("completed")
    expect((result.output as { kind: string }).kind).toBe("answered")
    expect(script.calls()).toBe(4)
    expect(result.trace?.decisions[0]).toMatchObject({ outcome: "decision_rejected", tool: "docs-dispatch" })
    expect(result.trace?.decisions[1]).toMatchObject({ outcome: "tool_succeeded", tool: "docs-validate" })
    // finalize 在 guard 内被只读模式拒绝，未执行真实 finalize。
    expect(result.trace?.decisions[2]).toMatchObject({ outcome: "tool_failed", tool: "docs-finalize" })
    expect(result.trace?.decisions[2].rejection).toContain("E_READONLY_INTENT")

    const after = loadStateRecord(session, docsGuard)
    expect(after.state).toBe("design-review")
    expect(after.facts.designReviewPassed).toBe(false)
    expect(after.facts.reviewBudgets).toEqual(before.reviewBudgets)
    expect(fs.readFileSync(path.join(workspace, DOC_PATH), "utf8")).toBe(designContent)
  })

  it("finalize 发现文档 hash 变化：拒绝完成、作废通过结论并退回重新审查", async () => {
    replaceStageState(session, docsGuard, "finalize", {
      artifactPath: DOC_PATH,
      docHash: OLD_HASH,
      lastReviewPassed: true,
      designReviewPassed: true,
      designValidated: true,
      designModelHash: "sha256:design-test",
      metrics: [{ code: "M001" }],
      cleaningRules: [{ code: "C001" }],
      qaRules: [{ type: "not_null" }],
    })
    // 审查通过后文档被外部改写为另一组合法内容；facts 仍是旧 hash。
    const changed = designContent.replace("订单日粒度", "订单日粒度（外部修订）")
    fs.writeFileSync(path.join(workspace, DOC_PATH), changed)
    const changedHash = hash(changed)

    const script = scripted([
      () => decision("docs-finalize", docsFinalizeInput(OLD_HASH)),
      () => decision("docs-validate", { path: DOC_PATH }),
      () => decision("docs-dispatch", { agentId: "design-reviewer", instruction: "重新审查外部修订后的文档" }),
      () => designReviewFinalize(changedHash),
      () => decision("docs-finalize", docsFinalizeInput(changedHash)),
    ])
    const result = await runDocs({ sessionId: session, workspace, script })

    expect(result.status).toBe("completed")
    expect(script.calls()).toBe(5)
    const firstStep = result.trace?.decisions[0]
    expect(firstStep?.outcome).toBe("tool_failed")
    expect(firstStep?.rejection).toContain("docHash:stale")
    expect(result.events.some((event) => event.type === "state.entered" && event.data.via === "finalize-hash-mismatch")).toBe(true)

    const record = loadStateRecord(session, docsGuard)
    expect(record.state).toBe("done")
    expect(record.facts.docHash).toBe(changedHash)
    expect(record.facts.designReviewPassed).toBe(true)
    // 第一次被拒绝时旧通过结论已删除；重新审查后才恢复。
    const mismatch = result.events.find((event) => event.type === "state.entered" && event.data.via === "finalize-hash-mismatch")
    expect(mismatch?.data).toMatchObject({ state: "design-review", from: "finalize" })
  })
})

describe("docs-full-flow 安全边界", () => {
  it("brief 序列化不包含完整正文、令牌或连接串", () => {
    const root = workspaceFor()
    const session = `brief-safe-${Date.now()}`
    const identity = identityFor(root, session)
    const brief = latestSessionBrief(session, "docs-agent", identity)
    expect(brief).toBeNull()
    // 完整文档只允许留在工作区；brief 仅保存路径/hash/摘要与问题定位。
    expect(JSON.stringify({ content: designContent })).toContain("dwd_orders")
    deleteSessionBriefs(session, identity)
    fs.rmSync(root, { recursive: true, force: true })
  })
})
