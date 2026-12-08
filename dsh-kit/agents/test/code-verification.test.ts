import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { inspectProjectTests, verifyCodeSyntax } from "../../shared/code-artifact/verification"
import { aggregateCodeReview, emptyReviewPlan, receiptFromResult } from "../code-agent/lib/review-gate"

const runner = (result: Record<string, unknown>) => async () => ({
  exitCode: 0, stdout: "", stderr: "", timedOut: false, ...result,
})

describe("code verification evidence", () => {
  it("Python 语法失败为 error，解释器缺失为 unavailable", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-verification-"))
    try {
      const failed = await verifyCodeSyntax({
        workspace, files: ["python/ads/a.py"],
        runner: runner({ exitCode: 1, stderr: "SyntaxError" }),
      })
      expect(failed.status).toBe("failed")
      expect(failed.issues[0]).toMatchObject({ code: "E_PYTHON_SYNTAX", severity: "error", status: "failed" })

      const missing = await verifyCodeSyntax({
        workspace, files: ["python/ads/a.py"],
        runner: runner({ spawnError: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }),
      })
      expect(missing.status).toBe("unavailable")
      expect(missing.issues[0]).toMatchObject({ severity: "warning", status: "unavailable" })
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })

  it("JVM 无构建工程时 unavailable，不要求纯 SQL 构建", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-verification-jvm-"))
    try {
      const missing = await verifyCodeSyntax({ workspace, files: ["spark-app/src/main/scala/com/dw/ads/A.scala"] })
      expect(missing.status).toBe("unavailable")
      expect(missing.issues[0].code).toBe("W_JVM_BUILD_UNAVAILABLE")
      const sql = await verifyCodeSyntax({ workspace, files: ["sqls/ads/a.sql"] })
      expect(sql.status).toBe("not-required")
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })

  it("unavailable 回执为 partial，聚合不得 passed", () => {
    const plan = emptyReviewPlan({ scopeHash: "scope", requiredChecks: ["code-check"] })
    const receipt = receiptFromResult({
      check: "code-check", generation: 0, scopeHash: "scope",
      result: { ok: true, verificationStatus: "unavailable", issues: [] },
    })
    expect(receipt.verdict).toBe("partial")
    expect(receipt.unavailable).toBe(true)
    const aggregate = aggregateCodeReview(plan, [receipt], "scope")
    expect(aggregate.complete).toBe(true)
    expect(aggregate.passed).toBe(false)

    const compileReceipt = receiptFromResult({
      check: "code-check", generation: 0, scopeHash: "scope",
      result: { ok: false, verificationStatus: "failed", issues: [{ code: "E_JVM_COMPILE", severity: "error" }] },
    })
    const compileReview = aggregateCodeReview(plan, [compileReceipt], "scope")
    expect(compileReview.passed).toBe(false)
    expect(compileReview.ownerStage).toBe("app-design")
  })

  it("测试存在与未发现分别报告 not-run/no-tests，均不声称测试通过", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-test-evidence-"))
    try {
      expect(inspectProjectTests(workspace, ["sqls/dwd/a.sql"]).status).toBe("no-tests")
      fs.mkdirSync(path.join(workspace, "python/tests"), { recursive: true })
      expect(inspectProjectTests(workspace, ["python/ods/a.py"])).toMatchObject({ status: "not-run" })
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })
})
