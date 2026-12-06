import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { guardTool, loadStateRecord, resetStateForTest, type GuardConfig } from "../../shared/tools/state-guard"
import { runCodedAgent } from "../../shared/runner"
import { writeTool } from "../docs-agent/tools/write"
import { readTool } from "../docs-agent/tools/read"

const sessions: string[] = []

afterEach(() => {
  for (const session of sessions.splice(0)) {
    resetStateForTest(session, { agentId: "progress-test" } as GuardConfig)
    resetStateForTest(session, { agentId: "data-designer" } as GuardConfig)
  }
})

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "progress-gate-"))
}

function ctxOf(sessionId: string, workspace: string): never {
  return {
    sessionID: sessionId,
    messageID: "msg_test",
    directory: workspace,
    worktree: workspace,
    workspace,
  } as never
}

/** 工具可能返回对象，也可能返回 toolFail/toolOk 的 JSON 字符串。 */
function resultOf(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return JSON.parse(value) as Record<string, unknown>
  return (value ?? {}) as Record<string, unknown>
}

const testConfig: GuardConfig = {
  agentId: "progress-test",
  initial: "work",
  finalStage: "work",
  finalizeTool: "progress-finalize",
  allowed: { work: ["read-a", "write-x"], submit: ["progress-finalize"] },
  advance: {},
  finalizeStages: ["work", "submit"],
  progressPolicy: { maxNoProgress: 3, maxRepeatReads: 1, submitStage: "submit" },
}

function fakeTool(name: string, execute: () => Promise<unknown>) {
  return guardTool(testConfig, name, { description: name, args: {}, execute })
}

describe("进展闸门", () => {
  it("重复只读动作被拦截并推进到收口阶段，收口后只允许 finalize", async () => {
    const sessionId = `pg-unit-${Date.now()}`
    sessions.push(sessionId)
    const workspace = tempWorkspace()
    const ctx = ctxOf(sessionId, workspace)

    const write = fakeTool("write-x", async () => ({ artifactPath: "doc.md", docHash: "h1" }))
    const readA = fakeTool("read-a", async () => ({ artifactPath: "doc.md", docHash: "h1" }))
    const input = { path: "doc.md" }

    expect(resultOf(await write.execute(input, ctx)).code).toBeUndefined()
    expect(loadStateRecord(sessionId, testConfig).state).toBe("work")

    // 第 1 次读取：允许（同时记录重复指纹）。
    expect(resultOf(await readA.execute(input, ctx)).code).toBeUndefined()
    // 第 2 次相同读取：重复超限，被拒绝但计入无进展。
    expect(resultOf(await readA.execute(input, ctx)).code).toBe("E_REPEAT_ACTION")
    // 第 3 次相同读取：无进展达到阈值，强制进入 submit。
    expect(resultOf(await readA.execute(input, ctx)).code).toBe("E_REPEAT_ACTION")
    expect(loadStateRecord(sessionId, testConfig).state).toBe("submit")

    // 收口阶段只允许 finalize，读取被状态机拒绝。
    expect(resultOf(await readA.execute(input, ctx)).code).toBe("E_STATE_TOOL")
  })
})

describe("docs-write 按章替换与 docs-read 未变化短路", () => {
  it("section 模式只替换目标章并保留其他章节", () => {
    const workspace = tempWorkspace()
    const docPath = "docs/sales/sales_开发需求.md"
    const sessionId = `pg-section-${Date.now()}`
    const ctx = ctxOf(sessionId, workspace)
    const base = [
      "# 销售域",
      "## 1. 文档信息",
      "第一章",
      "## 2. 业务背景与目标",
      "第二章",
      "## 8. 数据模型与数仓分层设计",
      "旧设计",
      "## 9. 交付计划与验收标准",
      "第九章",
    ].join("\n\n")

    const full = resultOf(writeTool.execute({ path: docPath, content: base }, ctx))
    expect(full.mode).toBe("full")
    expect(typeof full.docHash).toBe("string")
    const section = resultOf(
      writeTool.execute({ path: docPath, content: "新设计 ODS/DWD/DWS", section: 8 }, ctx),
    )
    expect(section).toMatchObject({ mode: "section", section: 8 })
    expect(section.docHash).not.toBe(full.docHash)

    const merged = fs.readFileSync(path.join(workspace, docPath), "utf8")
    expect(merged).toContain("## 8. 数据模型与数仓分层设计")
    expect(merged).toContain("新设计 ODS/DWD/DWS")
    expect(merged).not.toContain("旧设计")
    expect(merged).toContain("第一章")
    expect(merged).toContain("第九章")
    expect(merged.indexOf("新设计")).toBeLessThan(merged.indexOf("## 9."))

    const missing = resultOf(writeTool.execute({ path: docPath, content: "x", section: 7 }, ctx))
    expect(missing).toMatchObject({ code: "E_DOC_SECTION" })
  })

  it("相同 hash 的第二次读取只返回大纲", () => {
    const workspace = tempWorkspace()
    const docPath = "docs/sales/sales_开发需求.md"
    const sessionId = `pg-read-${Date.now()}`
    const base = "## 1. 文档信息\n内容\n"
    writeTool.execute({ path: docPath, content: base }, ctxOf(sessionId, workspace))

    const first = resultOf(readTool.execute({ path: docPath }, ctxOf(sessionId, workspace))) as {
      docHash: string
      content?: string
    }
    expect(first.content).toContain("## 1. 文档信息")

    const second = resultOf(
      readTool.execute(
        { path: docPath },
        { ...(ctxOf(sessionId, workspace) as object), guardFacts: { lastReadDocHash: first.docHash } } as never,
      ),
    ) as { unchanged?: boolean; content?: string; outline?: string[] }
    expect(second.unchanged).toBe(true)
    expect(second.content).toBeUndefined()
    expect(second.outline).toEqual(expect.arrayContaining(["## 1. 文档信息"]))

    const forced = resultOf(
      readTool.execute(
        { path: docPath, force: true },
        { ...(ctxOf(sessionId, workspace) as object), guardFacts: { lastReadDocHash: first.docHash } } as never,
      ),
    ) as { content?: string }
    expect(forced.content).toContain("## 1. 文档信息")
  })
})

describe("data-designer 空转收敛", () => {
  it("写入后连续重复读取会自动进入 submit 并 finalize，而不是耗尽 30 步", async () => {
    const workspace = tempWorkspace()
    const docPath = "docs/sales/sales_开发需求.md"
    fs.mkdirSync(path.join(workspace, "docs", "sales"), { recursive: true })
    fs.writeFileSync(
      path.join(workspace, docPath),
      "## 1. 文档信息\n内容\n## 8. 数据模型与数仓分层设计\n旧设计\n## 9. 交付计划与验收标准\n第九章\n",
    )
    const sessionId = `pg-designer-${Date.now()}`
    sessions.push(sessionId)

    const originalApiHost = process.env.DATAFORGE_API_HOST
    delete process.env.DATAFORGE_API_HOST
    try {
      const states: string[] = []
      let wrote = false
      let validated = false
      const result = await runCodedAgent({
        agentId: "data-designer",
        sessionId,
        workspace,
        input: { artifactPath: docPath },
        noResume: true,
        llm: async (_prompt, meta) => {
          states.push(meta.state)
          if (meta.state === "submit") {
            return JSON.stringify({
              action: "tool",
              tool: "data-designer-finalize",
              input: {
                artifactPath: docPath,
                docHash: "hash",
                designSummary: "done",
                tables: [],
                ddls: [],
                designValidated: true,
                designModelHash: "sha256:design-test",
              },
            })
          }
          if (!wrote) {
            wrote = true
            return JSON.stringify({
              action: "tool",
              tool: "docs-write",
              input: { path: docPath, section: 8, content: "新设计 ODS/DWD/DWS" },
            })
          }
          if (!validated) {
            validated = true
            return JSON.stringify({
              action: "tool",
              tool: "docs-design-validate",
              input: {
                domainCode: "order",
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
              },
            })
          }
          return JSON.stringify({ action: "tool", tool: "docs-read", input: { path: docPath } })
        },
      })

      expect(result.status).toBe("completed")
      expect(result.steps).toBeLessThanOrEqual(8)
      expect(states).toContain("submit")
      expect(
        result.trace?.decisions.some((step) => (step.rejection ?? "").includes("E_REPEAT_ACTION")),
      ).toBe(true)
      expect(loadStateRecord(sessionId, { agentId: "data-designer" } as GuardConfig).state).toBe("done")
    } finally {
      if (originalApiHost === undefined) delete process.env.DATAFORGE_API_HOST
      else process.env.DATAFORGE_API_HOST = originalApiHost
    }
  })
})
