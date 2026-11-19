import { describe, expect, it } from "vitest"
import { isReadForbidden, isWriteAllowed } from "../plugin/guard"

const ROOT = "/work/run"

describe("写盘闸", () => {
  it("只放行 {服务类型}/ 与 .diag/，拒绝源码与需求目录", () => {
    expect(isWriteAllowed(ROOT, "spark/data_check/report.md")).toBe(true)
    expect(isWriteAllowed(ROOT, ".diag/runs/r1/findings.json")).toBe(true)
    expect(isWriteAllowed(ROOT, "src/app.ts")).toBe(false)
    expect(isWriteAllowed(ROOT, "docs/req.md")).toBe(false)
    expect(isWriteAllowed(ROOT, "../escape.md")).toBe(false)
  })
})

describe("读取闸", () => {
  it("拦截证据包正文", () => {
    expect(isReadForbidden(ROOT, ".diag/runs/r1/evidence/s2-logs-abc.json")).toBe(true)
    expect(isReadForbidden(ROOT, "/work/run/.diag/runs/r1/evidence/s2-logs-abc.json")).toBe(true)
  })

  it("拦截日志原文（.log/.out/.err）", () => {
    expect(isReadForbidden(ROOT, "logs/ds-worker.log")).toBe(true)
    expect(isReadForbidden(ROOT, "spark/stdout.out")).toBe(true)
    expect(isReadForbidden(ROOT, "spark/stderr.err")).toBe(true)
  })

  it("放行结论/元数据文件与项目源码", () => {
    for (const file of [
      ".diag/runs/r1/scope.json",
      ".diag/runs/r1/capabilities.json",
      ".diag/runs/r1/findings.json",
      ".diag/runs/r1/upstream.json",
      ".diag/runs/r1/gate.json",
      ".diag/runs/r1/audit.json",
      ".diag/runs/r1/scheduler-findings.json",
      ".diag/runs/r1/handoff/hudi.json",
      "spark/data_check/report.md",
      "src/app.ts",
    ]) {
      expect(isReadForbidden(ROOT, file)).toBe(false)
    }
  })

  it("证据目录前缀匹配不误伤同名前缀目录", () => {
    expect(isReadForbidden(ROOT, ".diag/runs/r1/evidence-notes.json")).toBe(false)
    expect(isReadForbidden(ROOT, ".diag/runs/r1/evidence/nested/x.json")).toBe(true)
  })
})
