import { describe, expect, it } from "vitest"
import guard, { isKitSourceForbidden, isReadForbidden, isWriteAllowed, toolArgsViolation, writeViolation } from "../plugin/guard"

const ROOT = "/work/run"

describe("写闸：需求文档（req-doc 3.0.0 起放行）", () => {
  it("放行 *_开发需求.md 与 requirement-docs/**（doc-writer 写审循环直接编辑）", () => {
    expect(isWriteAllowed(ROOT, "docs/订单域_开发需求.md")).toBe(true)
    expect(writeViolation(ROOT, "docs/订单域_开发需求.md")).toBeNull()
    expect(writeViolation(ROOT, "/work/run/docs/a_开发需求.md")).toBeNull()
  })

  it("放行需求文档之外的文件", () => {
    expect(isWriteAllowed(ROOT, "docs/readme.md")).toBe(true)
    expect(isWriteAllowed(ROOT, "ddl/ods_order.sql")).toBe(true)
  })

  it("放行 requirement-docs/ 文档与章节文件", () => {
    expect(isWriteAllowed(ROOT, "requirement-docs/客户/客户_开发需求.md")).toBe(true)
    expect(writeViolation(ROOT, "requirement-docs/01_需求背景.md")).toBeNull()
    expect(writeViolation(ROOT, "/work/run/requirement-docs/09_待确认问题.md")).toBeNull()
    expect(isWriteAllowed(ROOT, "requirement-docs-backup/01_需求背景.md")).toBe(true)
  })
})

describe("写闸：证据包与状态目录", () => {
  it("拒绝写 .diag/runs/*/evidence/**", () => {
    expect(writeViolation(ROOT, ".diag/runs/r1/evidence/pack.json")).toBe("evidence")
    expect(writeViolation(ROOT, ".diag/runs/r1/evidence-notes.json")).toBeNull()
  })

  it("拒绝写四套状态目录", () => {
    for (const dir of [".docagent", ".dwagent", ".diagagent", ".analysisagent"]) {
      expect(writeViolation(ROOT, `${dir}/state.json`)).toBe("state")
    }
  })

  it("拒绝写 .git / node_modules / 工作区外", () => {
    expect(writeViolation(ROOT, ".git/config")).toBe("blocked")
    expect(writeViolation(ROOT, "node_modules/x/index.js")).toBe("blocked")
    expect(writeViolation(ROOT, "../escape.md")).toBe("escape")
  })
})

describe("写闸：各套件正常产物域", () => {
  it("放行诊断 / 分析 / 代码 / 报告路径", () => {
    for (const file of [
      "spark/data_check/report.md",
      ".diag/runs/r1/findings.json",
      "diagnosis/note.md",
      "analysis/trend.md",
      "src/main/java/App.java",
      "ddl/ods_order.sql",
    ]) {
      expect(isWriteAllowed(ROOT, file)).toBe(true)
    }
  })

  it("状态目录即使带后缀也拒绝（只能由工具写）", () => {
    expect(isWriteAllowed(ROOT, ".analysisagent/state.json.tmp")).toBe(false)
  })
})

describe("读闸：套件实现", () => {
  it("拦截 agents 目录与 .opencode 工具实现", () => {
    expect(isKitSourceForbidden("~/.dataforge/agents/tool/submit-chapter.js")).toBe(true)
    expect(isKitSourceForbidden("/Users/x/.dataforge/agents/tool/chunks/a.js")).toBe(true)
    expect(isKitSourceForbidden(".opencode/tool/x.js")).toBe(true)
    expect(isKitSourceForbidden("grep -rn E12 ~/.dataforge/agents/tool/chunks/x.js")).toBe(true)
    expect(isKitSourceForbidden("cd ~/.dataforge/agents && cat tool/x.js")).toBe(true)
  })

  it("放行工作区普通文件与同名前缀", () => {
    expect(isKitSourceForbidden("src/app.ts")).toBe(false)
    expect(isKitSourceForbidden("docs/.opencode-notes.md")).toBe(false)
    expect(isKitSourceForbidden("/work/.dataforge/agents.md")).toBe(false)
  })

  it("hook 对 grep / glob / bash 都拒绝", async () => {
    const hooks = await guard.server({ directory: ROOT } as never)
    const before = hooks["tool.execute.before"]!
    const call = (tool: string, args: Record<string, unknown>) =>
      before({ tool } as never, { args } as never)

    await expect(call("grep", { path: "~/.dataforge/agents/tool/chunks/a.js" })).rejects.toThrow("D16_KIT_SOURCE_FORBIDDEN")
    await expect(call("glob", { pattern: "**/*.js", path: "/Users/x/.dataforge/agents/tool" })).rejects.toThrow("D16_KIT_SOURCE_FORBIDDEN")
    await expect(call("bash", { command: "grep -rn E12 ~/.dataforge/agents/tool/chunks/x.js" })).rejects.toThrow("D16_KIT_SOURCE_FORBIDDEN")
    await expect(call("bash", { command: "ls src" })).resolves.toBeUndefined()
  })
})

describe("读闸：日志原文与证据包正文", () => {
  it("拦截证据包与日志扩展名", () => {
    expect(isReadForbidden(ROOT, ".diag/runs/r1/evidence/s2-logs.json")).toBe(true)
    expect(isReadForbidden(ROOT, "logs/ds-worker.log")).toBe(true)
    expect(isReadForbidden(ROOT, "spark/stdout.out")).toBe(true)
    expect(isReadForbidden(ROOT, "spark/stderr.err")).toBe(true)
  })

  it("放行结论文件与源码", () => {
    for (const file of [
      ".diag/runs/r1/scope.json",
      ".diag/runs/r1/findings.json",
      ".diag/runs/r1/scheduler-findings.json",
      ".diag/runs/r1/handoff/hudi.json",
      "spark/data_check/report.md",
      "src/app.ts",
    ]) {
      expect(isReadForbidden(ROOT, file)).toBe(false)
    }
  })
})

describe("业务工具参数闸：拦截 schema 外字段", () => {
  it("req-model 收到 question 时报告多余字段与 expected（历史真实踩坑）", () => {
    const violation = toolArgsViolation("req-model", { businessName: "客户画像", question: "客户画像需求" })
    expect(violation).not.toBeNull()
    expect(violation!.unknown).toEqual(["question"])
    expect(violation!.expected).toEqual([
      "businessName",
      "requirement",
      "keywords",
      "modelVersion",
      "keyword",
      "cluster",
      "database",
    ])
  })

  it("合法参数与未知工具放行", () => {
    expect(toolArgsViolation("req-model", { businessName: "销售" })).toBeNull()
    expect(toolArgsViolation("req-validate", { runId: "r", checkGraph: true })).toBeNull()
    expect(toolArgsViolation("some-unknown-tool", { anything: 1 })).toBeNull()
    expect(toolArgsViolation("req-model", null)).toBeNull()
  })

  it("builder 提案工具只能传 projectKey/requirement", () => {
    const violation = toolArgsViolation("bld-propose-metric", { projectKey: "p", requirement: "r", domainCode: "customer" })
    expect(violation!.unknown).toEqual(["domainCode"])
  })

  it("hook 对多余参数抛 E_ARG_UNKNOWN，合法参数放行", async () => {
    const hooks = await guard.server({ directory: ROOT } as never)
    const before = hooks["tool.execute.before"]!
    const call = (tool: string, args: Record<string, unknown>) =>
      before({ tool } as never, { args } as never)

    await expect(call("req-model", { businessName: "b", question: "q" })).rejects.toThrow("E_ARG_UNKNOWN")
    await expect(call("req-model", { businessName: "b", question: "q" })).rejects.toThrow("modelVersion")
    await expect(call("req-model", { businessName: "b" })).resolves.toBeUndefined()
    await expect(call("task", { description: "d", prompt: "p" })).resolves.toBeUndefined()
  })
})
