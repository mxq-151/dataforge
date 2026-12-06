/**
 * Phase 4 共享协议：锁住会“静默放行”的边界判断。
 *
 * 这里只测协议本身，不依赖任何 kit 的业务工具。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  DEFAULT_HANDOFF_BYTES,
  ProtocolError,
  childResult,
  contextPacket,
  handoffFile,
  normalizeChildResult,
  readHandoffFile,
  writeHandoff,
} from "../lib/protocol"

const STATE_DIR = ".diag"
const RUN_ID = "run-1"
const ALLOWED = [{ from: "spark", to: "data-analysis" }]

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-protocol-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/** 返回协议错误码；没抛错就说明发生了静默放行，测试直接失败。 */
function errorCode(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolError)
    return (error as ProtocolError).code
  }
  throw new Error("预期抛错，实际未抛错（静默放行）")
}

function writeRawHandoff(from: string, body: unknown): string {
  const file = handoffFile(root, STATE_DIR, RUN_ID, from)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(body), "utf8")
  return file
}

describe("Handoff 路径与方向边界", () => {
  it("非法 runId（路径穿越）被拒绝", () => {
    expect(
      errorCode(() =>
        writeHandoff({
          root,
          stateDir: STATE_DIR,
          runId: "../escape",
          from: "spark",
          to: "data-analysis",
          payload: { verdict: {} },
          allowed: ALLOWED,
        }),
      ),
    ).toBe("HANDOFF_INVALID")
  })

  it("非法 from（路径穿越）被拒绝", () => {
    expect(errorCode(() => handoffFile(root, STATE_DIR, RUN_ID, "../spark"))).toBe("HANDOFF_INVALID")
  })

  it("方向不在白名单时拒绝写入，且不落盘", () => {
    const file = handoffFile(root, STATE_DIR, RUN_ID, "spark")
    expect(
      errorCode(() =>
        writeHandoff({
          root,
          stateDir: STATE_DIR,
          runId: RUN_ID,
          from: "spark",
          to: "dw-dev",
          payload: { verdict: {} },
          allowed: ALLOWED,
        }),
      ),
    ).toBe("HANDOFF_DIRECTION")
    expect(fs.existsSync(file)).toBe(false)
  })

  it("方向不在白名单时拒绝读取", () => {
    writeRawHandoff("spark", { verdict: { category: "CODE" } })
    expect(
      errorCode(() =>
        readHandoffFile({
          root,
          stateDir: STATE_DIR,
          runId: RUN_ID,
          from: "spark",
          to: "dw-dev",
          allowed: ALLOWED,
        }),
      ),
    ).toBe("HANDOFF_DIRECTION")
  })

  it("写入超过 64KB 上限被拒绝，且不落盘", () => {
    const file = handoffFile(root, STATE_DIR, RUN_ID, "spark")
    expect(
      errorCode(() =>
        writeHandoff({
          root,
          stateDir: STATE_DIR,
          runId: RUN_ID,
          from: "spark",
          to: "data-analysis",
          payload: { blob: "x".repeat(DEFAULT_HANDOFF_BYTES + 100) },
          allowed: ALLOWED,
        }),
      ),
    ).toBe("HANDOFF_TOO_LARGE")
    expect(fs.existsSync(file)).toBe(false)
  })

  it("读取超过 64KB 的旧文件被拒绝", () => {
    writeRawHandoff("spark", {
      runId: RUN_ID,
      fromEngine: "spark",
      blob: "x".repeat(DEFAULT_HANDOFF_BYTES + 100),
    })
    expect(
      errorCode(() =>
        readHandoffFile({
          root,
          stateDir: STATE_DIR,
          runId: RUN_ID,
          from: "spark",
          to: "data-analysis",
          allowed: ALLOWED,
        }),
      ),
    ).toBe("HANDOFF_TOO_LARGE")
  })

  it("文件不存在时返回稳定的 HANDOFF_MISSING", () => {
    expect(
      errorCode(() =>
        readHandoffFile({
          root,
          stateDir: STATE_DIR,
          runId: RUN_ID,
          from: "spark",
          to: "data-analysis",
          allowed: ALLOWED,
        }),
      ),
    ).toBe("HANDOFF_MISSING")
  })

  it("合法写入落在固定路径并可读回", () => {
    const saved = writeHandoff({
      root,
      stateDir: STATE_DIR,
      runId: RUN_ID,
      from: "spark",
      to: "data-analysis",
      payload: { verdict: { category: "CODE" }, gaps: ["g1"] },
      allowed: ALLOWED,
    })
    expect(saved.path).toBe(path.join(STATE_DIR, "runs", RUN_ID, "handoff", "spark.json"))
    expect(saved.bytes).toBeGreaterThan(0)
    const read = readHandoffFile({
      root,
      stateDir: STATE_DIR,
      runId: RUN_ID,
      from: "spark",
      to: "data-analysis",
      allowed: ALLOWED,
    })
    expect(read.data.verdict).toEqual({ category: "CODE" })
    expect(read.data.gaps).toEqual(["g1"])
  })
})

describe("Handoff 信封字段", () => {
  it("payload 里的保留键不能覆盖信封", () => {
    writeHandoff({
      root,
      stateDir: STATE_DIR,
      runId: RUN_ID,
      from: "spark",
      to: "data-analysis",
      payload: {
        schemaVersion: 99,
        runId: "fake-run",
        from: "fake-from",
        to: "dw-dev",
        usage: "evidence",
        fromEngine: "fake-engine",
        verdict: { category: "CODE" },
      },
      allowed: ALLOWED,
    })
    const read = readHandoffFile({
      root,
      stateDir: STATE_DIR,
      runId: RUN_ID,
      from: "spark",
      to: "data-analysis",
      allowed: ALLOWED,
    })
    expect(read.data.schemaVersion).toBe(1)
    expect(read.data.runId).toBe(RUN_ID)
    expect(read.data.from).toBe("spark")
    expect(read.data.to).toBe("data-analysis")
    expect(read.data.fromEngine).toBe("spark")
    expect(read.data.usage).toBe("lead-only")
    expect(read.data.verdict).toEqual({ category: "CODE" })
  })

  it("旧 handoff 没有 schemaVersion/to 时仍可解析", () => {
    writeRawHandoff("spark", {
      runId: RUN_ID,
      fromEngine: "spark",
      createdAt: "2026-01-01T00:00:00.000Z",
      verdict: { category: "RESOURCE" },
      gaps: ["BASELINE_MISSING"],
    })
    const read = readHandoffFile({
      root,
      stateDir: STATE_DIR,
      runId: RUN_ID,
      from: "spark",
      to: "data-analysis",
      allowed: ALLOWED,
    })
    expect(read.data.schemaVersion).toBeUndefined()
    expect(read.data.verdict).toEqual({ category: "RESOURCE" })
    expect(read.data.gaps).toEqual(["BASELINE_MISSING"])
  })
})

describe("ChildResult 归一化", () => {
  it("旧式纯文本回传回退为 null，由调用方按文本处理", () => {
    expect(normalizeChildResult("结论：疑似资源不足，证据见 findings.json")).toBeNull()
    expect(normalizeChildResult(null)).toBeNull()
    expect(normalizeChildResult(["ok"])).toBeNull()
  })

  it("partial 的 gaps 原样保留，缺省数组补空", () => {
    const result = normalizeChildResult({
      status: "partial",
      summary: "部分通道不可用",
      gaps: ["DOWNSTREAM_UNVERIFIED", "BASELINE_MISSING"],
    })
    expect(result).not.toBeNull()
    expect(result?.status).toBe("partial")
    expect(result?.gaps).toEqual(["DOWNSTREAM_UNVERIFIED", "BASELINE_MISSING"])
    expect(result?.evidenceRefs).toEqual([])
    expect(result?.artifacts).toEqual([])
    expect(result?.budgetSpent).toEqual({})
    expect(result?.needs).toEqual([])
    expect(result?.schemaVersion).toBe(1)
  })

  it("failed / blocked 保留为无有效结论状态，不误判为 ok", () => {
    for (const status of ["failed", "blocked"] as const) {
      const result = normalizeChildResult({ status, summary: "无法完成" })
      expect(result?.status).toBe(status)
      expect(result?.status).not.toBe("ok")
      expect(result?.status).not.toBe("partial")
    }
  })

  it("未知 status 不回退成 ok，而是返回 null", () => {
    expect(normalizeChildResult({ status: "done", summary: "..." })).toBeNull()
  })

  it("childResult 构造器补 schemaVersion 与空数组", () => {
    const result = childResult({ status: "ok", summary: "完成" })
    expect(result.schemaVersion).toBe(1)
    expect(result.evidenceRefs).toEqual([])
    expect(result.artifacts).toEqual([])
    expect(result.gaps).toEqual([])
    expect(result.budgetSpent).toEqual({})
    expect(result.needs).toEqual([])
  })
})

describe("ContextPacket 缺省回退", () => {
  it("空输入只补 schemaVersion，不凭空造字段", () => {
    const packet = contextPacket({})
    expect(packet).toEqual({ schemaVersion: 1 })
    expect("objective" in packet).toBe(false)
    expect("extras" in packet).toBe(false)
  })

  it("缺字段时保留已有字段与 extras，不报错", () => {
    const packet = contextPacket({
      runId: RUN_ID,
      extras: { engine: "spark" },
    })
    expect(packet.schemaVersion).toBe(1)
    expect(packet.runId).toBe(RUN_ID)
    expect(packet.extras).toEqual({ engine: "spark" })
    expect(packet.scopePath).toBeUndefined()
    expect(packet.returnContract).toBeUndefined()
  })

  it("显式 schemaVersion 可覆盖默认值", () => {
    const packet = contextPacket({ schemaVersion: 2, runId: RUN_ID })
    expect(packet.schemaVersion).toBe(2)
  })
})
