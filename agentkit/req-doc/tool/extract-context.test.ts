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

describe("S0 入口：对话与探索都不再中断", () => {
  it("「你是谁」按占位名开跑并写 context.json", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/asset/search") return reply({ tables: [], columns: [], indicators: [] })
      return null
    })
    const result = await run({ businessName: "你是谁" })
    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("待定")
    expect(result.businessNameSource).toBe("probe")
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(true)
    expect(fs.existsSync(path.join(root, "docs", "你是谁_开发需求.md"))).toBe(false)
  })

  it("confirmed=true 时按用户坚持的名字继续", async () => {
    const result = await run({ businessName: "你是谁", confirmed: true })
    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("你是谁")
    expect(result.targetFile).toBe("requirement-docs/")
  })

  it("已有奇怪名字的文档时放行（续写/审查场景）", async () => {
    fs.writeFileSync(path.join(root, "docs", "你是谁_开发需求.md"), "# 你是谁 开发需求\n")
    const result = await run({ businessName: "你是谁" })
    expect(result.ok).toBe(true)
    expect(result.exists).toBe(true)
    expect(result.businessName).toBe("你是谁")
  })
})

describe("S0 入口：探索请求先 probe，再按占位名开跑", () => {
  it("「看下 test_db 的表」生成 probe 并用库名占位，不建第二套文档", async () => {
    stubFetch(happyHandler)
    const result = await run({ businessName: "看下 test_db 的表" })

    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("test_db数据需求")
    expect(result.businessNameSource).toBe("probe")
    expect(result.probeId).toMatch(/^probe-/)
    expect(result.probe.status).toBe("partial")
    expect(result.probe.stats.tableCount).toBeGreaterThan(0)
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(true)
    expect(result.runId).toBe(TEST_RUN_ID)
    expect(fs.existsSync(path.join(root, "docs", "看下 test_db 的表_开发需求.md"))).toBe(false)
    expect(fs.existsSync(path.join(procsRoot(root), "probes", result.probeId))).toBe(true)
  })

  it("只给库名 test_db 时用库名占位开跑", async () => {
    stubFetch(happyHandler)
    const result = await run({ businessName: "test_db" })

    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("test_db数据需求")
    expect(result.probeId).toMatch(/^probe-/)
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(true)
    expect(result.runId).toBe(TEST_RUN_ID)
  })

  it("confirmed=true 也不能把探索句当成业务名", async () => {
    stubFetch(happyHandler)
    const result = await run({ businessName: "test_db 里有哪些表", confirmed: true })
    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("test_db数据需求")
    expect(result.businessNameSource).toBe("probe")
  })

  it("probe 接口不可达时降级开跑，占位名来自库名线索", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down")
      }),
    )
    const result = await run({ businessName: "test_db 表主题" })
    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("test_db数据需求")
    expect(result.businessNameSource).toBe("probe")
    expect(result.probe.status).toBe("unavailable")
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(true)
    expect(result.note).toContain("第 9 章")
  })

  it("没有任何线索时按「待定」开跑", async () => {
    stubFetch(happyHandler)
    const result = await run({})
    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("待定")
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(true)
  })
})

describe("S0 改名：只改元数据，复用同一 run 与域目录", () => {
  it("已有文档改名时重写业务名行、不动域与 H1", async () => {
    const dir = path.join(root, "requirement-docs/交易")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "01_需求背景.md"), "# 交易 开发需求\n\n> 业务名称：旧业务\n\n## 1. 需求背景\n\n正文\n")
    fs.writeFileSync(path.join(dir, "02_可分析场景梳理.md"), "# 交易 开发需求\n\n> 业务名称：旧业务\n\n## 2. 可分析场景梳理\n\n正文\n")

    const result = await run({ businessName: "新业务域" })

    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("新业务域")
    expect(result.renamedFrom).toBe("旧业务")
    expect(result.businessNameSource).toBe("user")
    expect(result.runId).toBe(TEST_RUN_ID)
    expect(fs.readdirSync(path.join(root, "requirement-docs"))).toEqual(["交易"])
    for (const file of fs.readdirSync(dir)) {
      const markdown = fs.readFileSync(path.join(dir, file), "utf8")
      expect(markdown.startsWith("# 交易 开发需求")).toBe(true)
      expect(markdown).toContain("> 业务名称：新业务域")
      expect(markdown).not.toContain("旧业务")
    }
    expect(result.previousBusinessNames).toContain("旧业务")
  })
})

describe("S0 入口：正常业务名不受影响", () => {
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

  it("对话输入不再中断：按待定开跑并清理旧推断产物", async () => {
    const stale = path.join(root, ".work", "data-inventory.json")
    fs.mkdirSync(path.dirname(stale), { recursive: true })
    fs.writeFileSync(stale, "{}")
    stubFetch((url) => {
      if (url.pathname === "/api/asset/search") return reply({ tables: [], columns: [], indicators: [] })
      return null
    })
    const result = await run({ businessName: "你是谁", requestText: "随便" })
    expect(result.ok).toBe(true)
    expect(result.businessName).toBe("待定")
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(testWorkPath(root, "context.json"))).toBe(true)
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
