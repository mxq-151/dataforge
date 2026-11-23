/**
 * extract-context 的入口闸：用户在「需求编写」任务里问「你是谁」，不得被当成业务名称开跑。
 *
 * 这里直接调 tool.execute（不经过 opencode），断言返回值与副作用：
 * - 拦下时必须 ok=false / E00，且**不写** .work/context.json（否则后续工具会带着错名字继续跑）；
 * - 正常业务名照常抽取；
 * - 已有同名文档时不拦（历史文档名可能很怪，续写/审查不该被打断）。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { procsRoot } from "../../shared/lib/procs"
import { activeRunId } from "../lib/constants"
import { seedRun, testWorkPath, TEST_RUN_ID } from "../test-helpers"
import extractContext from "./extract-context"

let root: string

function context() {
  return { directory: root } as any
}

async function run(args: Record<string, unknown>) {
  const raw = await extractContext.execute(args as any, context())
  return JSON.parse(String(raw)) as Record<string, any>
}

function reply(data: unknown, code = 200, httpStatus = 200) {
  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    text: async () => JSON.stringify({ code, message: code === 200 ? "ok" : "fail", data }),
  } as unknown as Response
}

function stubFetch(handler: (url: URL) => Response | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      return handler(url) ?? reply(null, 404)
    }),
  )
}

const SEARCH = {
  tables: [{ assetType: "table", id: 101, title: "订单明细", subtitle: "test_db.order_detail" }],
  columns: [],
  indicators: [],
}

function happyHandler(url: URL): Response | null {
  if (url.pathname === "/api/asset/search") return reply(SEARCH)
  if (url.pathname === "/api/asset/table/101") {
    return reply({
      id: 101,
      databaseName: "test_db",
      tableName: "order_detail",
      tableComment: "订单明细表",
      columns: [{ columnName: "order_id", columnType: "bigint" }],
    })
  }
  if (url.pathname.endsWith("/indicators")) return reply([])
  if (url.pathname.endsWith("/quality")) return reply({ ruleCount: 0 })
  return null
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-s0-"))
  seedRun(root)
  fs.mkdirSync(path.join(root, "docs"), { recursive: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
  fs.rmSync(root, { recursive: true, force: true })
})

describe("S0 入口闸：对话不能被当业务名称", () => {
  it("「你是谁」被拦下且不写 context.json", async () => {
    const result = await run({ businessName: "你是谁" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E00_BUSINESS_NAME_INVALID")
    expect(result.wroteContext).toBe(false)
    expect(result.hint).toContain("不是流水线失败")
    expect(fs.existsSync(path.join(root, ".work", "context.json"))).toBe(false)
    expect(fs.existsSync(path.join(root, "docs", "你是谁_开发需求.md"))).toBe(false)
  })

  it("confirmed=true 时按用户坚持的名字继续", async () => {
    const result = await run({ businessName: "你是谁", confirmed: true })
    expect(result.ok).toBe(true)
    expect(result.targetFile).toBe("requirement-docs/")
  })

  it("已有奇怪名字的文档时放行（续写/审查场景）", async () => {
    fs.writeFileSync(path.join(root, "docs", "你是谁_开发需求.md"), "# 你是谁 开发需求\n")
    const result = await run({ businessName: "你是谁" })
    expect(result.ok).toBe(true)
    expect(result.exists).toBe(true)
  })
})

describe("S0 入口闸：探索请求强制走 probe", () => {
  it("「看下 test_db 的表」不建业务 run，直接生成 probe 证据", async () => {
    stubFetch(happyHandler)
    const before = activeRunId(root)
    const result = await run({ businessName: "看下 test_db 的表" })

    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_PROBE_REQUIRED")
    expect(result.probeRequired).toBe(true)
    expect(result.nextAction).toBe("probe-catalog")
    expect(result.probeId).toMatch(/^probe-/)
    expect(fs.existsSync(result.evidencePath)).toBe(true)
    expect(result.tables[0]).toMatchObject({ ref: "test_db.order_detail" })
    expect(result.createdBusinessRun).toBe(false)
    expect(result.generatedDocs).toBe(false)
    expect(result.wroteContext).toBe(false)
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(false)
    expect(activeRunId(root)).toBe(before)
    expect(before).toBe(TEST_RUN_ID)
    expect(fs.existsSync(path.join(root, "docs", "看下 test_db 的表_开发需求.md"))).toBe(false)
    expect(fs.existsSync(path.join(procsRoot(root), "probes", result.probeId))).toBe(true)
  })

  it("confirmed=true 不能绕过探索路由", async () => {
    stubFetch(happyHandler)
    const result = await run({ businessName: "test_db 里有哪些表", confirmed: true })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_PROBE_REQUIRED")
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(false)
  })

  it("probe 接口不可达时降级返回，仍不建业务 run", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down")
      }),
    )
    const result = await run({ businessName: "test_db 表主题" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("E_PROBE_REQUIRED")
    expect(result.status).toBe("unavailable")
    expect(result.createdBusinessRun).toBe(false)
    expect(result.wroteContext).toBe(false)
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(false)
    expect(result.note).toContain("第 9 章")
  })
})

describe("S0 入口闸：正常业务名不受影响", () => {
  it("抽取标题树并写 context.json", async () => {
    const result = await run({ businessName: "订单域" })
    expect(result.ok).toBe(true)
    expect(result.targetFile).toBe("requirement-docs/")
    const saved = JSON.parse(fs.readFileSync(testWorkPath(root, "context.json"), "utf8"))
    expect(saved.businessName).toBe("订单域")
    expect(saved.requestText).toBe("")
    expect(result.hasRequestText).toBe(false)
  })

  it("剥掉包裹符号后按干净名字落上下文", async () => {
    const result = await run({ businessName: "`会员`" })
    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("会员")
    expect(result.targetFile).toBe("requirement-docs/")
  })
})

describe("S0 需求描述：落盘、返回与截断", () => {
  it("requestText 写入 context.json 并在返回值标记 hasRequestText", async () => {
    const requestText = "我想看履约时效和退款率，重点关注超时订单。"
    const result = await run({ businessName: "订单域", requestText })
    expect(result.ok).toBe(true)
    expect(result.hasRequestText).toBe(true)
    const saved = JSON.parse(fs.readFileSync(testWorkPath(root, "context.json"), "utf8"))
    expect(saved.requestText).toBe(requestText)
    expect(saved.requestTextTruncated).toBe(false)
  })

  it("超长需求描述被截断并标记 truncated", async () => {
    const result = await run({ businessName: "订单域", requestText: "需".repeat(5000) })
    expect(result.ok).toBe(true)
    expect(result.requestTextTruncated).toBe(true)
    const saved = JSON.parse(fs.readFileSync(testWorkPath(root, "context.json"), "utf8"))
    expect(saved.requestText.length).toBeLessThan(5000)
    expect(saved.requestText.endsWith("（已截断）")).toBe(true)
  })

  it("E00 被拦下时不清理、不写 context.json", async () => {
    const stale = path.join(root, ".work", "data-inventory.json")
    fs.mkdirSync(path.dirname(stale), { recursive: true })
    fs.writeFileSync(stale, "{}")
    const result = await run({ businessName: "你是谁", requestText: "随便" })
    expect(result.ok).toBe(false)
    expect(fs.existsSync(stale)).toBe(true)
  })
})

describe("S0 清理上一轮推断产物", () => {
  it("成功进入 S0 时清掉 data-inventory/goals/goal-selection", async () => {
    const workDir = path.join(root, ".work")
    fs.mkdirSync(workDir, { recursive: true })
    for (const name of ["data-inventory.json", "goals.json", "goal-selection.json"]) {
      fs.writeFileSync(path.join(workDir, name), "{}")
    }

    const result = await run({ businessName: "订单域" })
    expect(result.ok).toBe(true)
    for (const name of ["data-inventory.json", "goals.json", "goal-selection.json"]) {
      expect(fs.existsSync(testWorkPath(root, name)), `${name} 应被清理`).toBe(false)
    }
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(true)
  })
})
