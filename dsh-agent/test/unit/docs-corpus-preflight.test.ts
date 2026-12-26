import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { LOCAL_TO_BACKEND_CODE, resolveLocalIssueCode } from "@dataforge/contracts"
import {
  mapCorpusDiagnosticsToPreflightIssues,
  runDocsCorpusPrecheck,
  summarizeDocsCorpusPrecheck,
  type CorpusPrecheckResponse,
} from "../../src/core/design-doc-model/corpus-preflight"

let root: string

function write(rel: string, content: string): void {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, "utf8")
}

function fakeClient(dryRun: (request: Record<string, unknown>) => Promise<CorpusPrecheckResponse>) {
  return { dryRunCorpus: dryRun } as unknown as Parameters<typeof runDocsCorpusPrecheck>[0]["client"]
}

const OK_RESPONSE: CorpusPrecheckResponse = {
  parserVersion: "sqlparse-v3.0.0",
  snapshotHash: "snap-1",
  status: "OK",
  diagnostics: [],
  stats: {},
  resolvedEngine: "hive",
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-corpus-precheck-"))
  write("docs/olist/olist_数仓设计.md", "# 设计\n")
  write("sql/hive/dwd/a.sql", "SELECT 1;\n")
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("docs-agent 语料预检诊断映射", () => {
  it("已知后端码映射到本地规范码并归类到 2.2/2.3/2.4；未知码保留原码不丢失", () => {
    expect(LOCAL_TO_BACKEND_CODE["metric-component-not-additive"]).toBe("METRIC_COMPONENT_NOT_ADDITIVE")
    expect(resolveLocalIssueCode("METRIC_COMPONENT_NOT_ADDITIVE")).toBe("metric-component-not-additive")
    expect(resolveLocalIssueCode("SOME_FUTURE_BACKEND_CODE")).toBeUndefined()

    const issues = mapCorpusDiagnosticsToPreflightIssues([
      {
        code: "METRIC_COMPONENT_NOT_ADDITIVE",
        severity: "ERROR",
        message: "组件列不是可加聚合",
        relatedCode: "m_gmv",
        location: { filePath: "sql\\hive\\dwd\\a.sql", line: 3, column: 2, statementIndex: 0 },
      },
      {
        code: "QUALITY_ACCEPTANCE_MISMATCH",
        severity: "ERROR",
        message: "验收标准不一致",
        relatedCode: "q01",
        location: { filePath: "sql/hive/order_quality/q01.sql", line: 1 },
      },
      {
        code: "SOME_FUTURE_BACKEND_CODE",
        severity: "warning",
        message: "未知诊断",
        location: { filePath: "ddl/hive/x.sql", line: 7, column: 1 },
      },
    ])
    expect(issues[0]).toMatchObject({
      code: "metric-component-not-additive",
      backendCode: "METRIC_COMPONENT_NOT_ADDITIVE",
      severity: "error",
      itemType: "indicators",
      itemRef: "m_gmv",
      source: "corpus-precheck",
      location: { filePath: "sql/hive/dwd/a.sql", line: 3, column: 2, statementIndex: 0 },
    })
    expect(issues[0]?.fixHint).toContain("SUM/COUNT")
    expect(issues[1]).toMatchObject({
      code: "quality-acceptance-mismatch",
      itemType: "qualityRules",
      itemRef: "q01",
    })
    expect(issues[2]).toMatchObject({
      code: "SOME_FUTURE_BACKEND_CODE",
      backendCode: "SOME_FUTURE_BACKEND_CODE",
      severity: "warning",
      itemType: "artifacts",
      itemRef: "ddl/hive/x.sql",
    })
  })

  it("§6.2/§7.4 主要 SQL 侧诊断码映射矩阵（2.2 指标 / 2.3 清洗 / 2.4 质检 / artifacts）", () => {
    const cases: Array<[string, string, string, string]> = [
      ["METRIC_SOURCE_TABLE_MISMATCH", "metric-source-table-invalid", "indicators", "m_gmv"],
      ["METRIC_TARGET_NOT_MAPPED", "METRIC_TARGET_NOT_MAPPED", "indicators", "m_gmv"],
      ["METRIC_COMPONENT_NOT_FOUND", "metric-component-not-found", "indicators", "m_gmv"],
      ["METRIC_COMPONENT_NOT_ADDITIVE", "metric-component-not-additive", "indicators", "m_gmv"],
      ["METRIC_EXPR_UNSUPPORTED", "metric-expr-unsupported", "indicators", "m_gmv"],
      ["METRIC_UNION_NON_ADDITIVE", "metric-union-non-additive", "indicators", "m_gmv"],
      ["UNION_COLUMN_MISMATCH", "union-column-mismatch", "indicators", "m_gmv"],
      ["METRIC_PERCENT_SCALE_MISSING", "metric-percent-scale-missing", "indicators", "m_gmv"],
      ["METRIC_ROUNDING_MISMATCH", "metric-rounding-mismatch", "indicators", "m_gmv"],
      ["METRIC_RATIO_SPLIT_UNRESOLVED", "metric-ratio-split-unresolved", "indicators", "m_gmv"],
      ["METRIC_USE_EQUIVALENCE_UNPROVEN", "metric-use-equivalence-unproven", "indicators", "m_gmv"],
      ["METRIC_TIME_FIELD_IS_PARTITION", "unresolved-time-reference", "indicators", "m_gmv"],
      ["METRIC_TIME_FIELD_NOT_FOUND", "unresolved-time-event-field", "indicators", "m_gmv"],
      ["METRIC_TIME_REQUIRED_FILTER_UNSATISFIED", "metric-time-required-filter-invalid", "indicators", "m_gmv"],
      ["CLEANING_ON_AGGREGATE_COLUMN", "cleaning-on-aggregate-column", "cleaningRules", "cln_x"],
      ["CLEANING_TARGET_NOT_FOUND", "unresolved-cleaning-target", "cleaningRules", "cln_x"],
      ["QUALITY_ACCEPTANCE_MISMATCH", "quality-acceptance-mismatch", "qualityRules", "q01"],
      ["QUALITY_OUTPUT_ALIAS_INVALID", "quality-output-alias-invalid", "qualityRules", "q01"],
    ]
    for (const [backendCode, localCode, itemType, relatedCode] of cases) {
      const [issue] = mapCorpusDiagnosticsToPreflightIssues([{
        code: backendCode,
        severity: "ERROR",
        message: `诊断 ${backendCode}`,
        relatedCode,
        location: { filePath: "sql/hive/dwd/a.sql", line: 1, column: 1 },
      }])
      expect(issue, backendCode).toMatchObject({ code: localCode, backendCode, itemType, itemRef: relatedCode, severity: "error" })
    }

    const [artifactIssue] = mapCorpusDiagnosticsToPreflightIssues([{
      code: "SQL_OUTPUT_COLUMN_MISMATCH",
      severity: "ERROR",
      message: "输出列与 DDL 顺序不一致",
      location: { filePath: "sql\\hive\\dwd\\a.sql", line: 4, column: 1 },
    }])
    expect(artifactIssue).toMatchObject({
      code: "sql-output-column-mismatch",
      itemType: "artifacts",
      itemRef: "sql/hive/dwd/a.sql",
    })
  })
})

describe("runDocsCorpusPrecheck", () => {
  it("收集工作区语料调用 dry-run，按 workspaceHash 缓存，语料变化后失效", async () => {
    const cache = new Map<string, CorpusPrecheckResponse>()
    const requests: Array<Record<string, unknown>> = []
    let calls = 0
    const client = fakeClient(async (request) => {
      calls += 1
      requests.push(request)
      return {
        ...OK_RESPONSE,
        status: "REJECTED",
        diagnostics: [{
          code: "METRIC_ROUNDING_MISMATCH",
          severity: "ERROR",
          message: "舍入不一致",
          relatedCode: "m_gmv",
          location: { filePath: "sql/hive/dwd/a.sql", line: 2, column: 1 },
        }],
      }
    })
    const docPath = "docs/olist/olist_数仓设计.md"
    const first = await runDocsCorpusPrecheck({ root, client, docPath, cache })
    expect(first.available).toBe(true)
    expect(first.ok).toBe(false)
    expect(first.errorCount).toBe(1)
    expect(first.warningCount).toBe(0)
    expect(first.designDocPath).toBe(docPath)
    expect(first.workspaceHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(first.cacheHit).toBe(false)
    expect(first.issues[0]).toMatchObject({
      code: "metric-rounding-mismatch",
      backendCode: "METRIC_ROUNDING_MISMATCH",
      itemType: "indicators",
      itemRef: "m_gmv",
      severity: "error",
    })
    expect(requests[0]?.designDocPath).toBe(docPath)
    const sentFiles = requests[0]?.files as Array<{ path: string }>
    expect(sentFiles.map((file) => file.path)).toEqual([docPath, "sql/hive/dwd/a.sql"])

    const cached = await runDocsCorpusPrecheck({ root, client, docPath, cache })
    expect(cached.cacheHit).toBe(true)
    expect(cached.workspaceHash).toBe(first.workspaceHash)
    expect(calls).toBe(1)

    write("sql/hive/dwd/a.sql", "SELECT 2;\n")
    const changed = await runDocsCorpusPrecheck({ root, client, docPath, cache })
    expect(changed.cacheHit).toBe(false)
    expect(changed.workspaceHash).not.toBe(first.workspaceHash)
    expect(calls).toBe(2)

    const summary = summarizeDocsCorpusPrecheck(first)
    expect(summary).toMatchObject({
      available: true,
      ok: false,
      status: "REJECTED",
      parserVersion: "sqlparse-v3.0.0",
      snapshotHash: "snap-1",
      errorCount: 1,
      warningCount: 0,
      totalDiagnostics: 1,
    })
    expect((summary.byCode as Array<{ code: string; errorCount: number; fixHint?: string }>)[0]).toMatchObject({
      code: "METRIC_ROUNDING_MISMATCH",
      errorCount: 1,
    })
    expect((summary.byCode as Array<{ fixHint?: string }>)[0]?.fixHint).toContain("ROUND")
  })

  it("后端不可用默认降级 warning；strictUnavailable 升级为 error（不缓存失败结果）", async () => {
    const cache = new Map<string, CorpusPrecheckResponse>()
    let calls = 0
    const client = fakeClient(async () => {
      calls += 1
      throw new Error("connect ECONNREFUSED 127.0.0.1:8082")
    })
    const degraded = await runDocsCorpusPrecheck({ root, client, cache })
    expect(degraded.available).toBe(false)
    expect(degraded.ok).toBe(true)
    expect(degraded.unavailableReason).toContain("ECONNREFUSED")
    expect(degraded.issues[0]).toMatchObject({
      code: "corpus-precheck-unavailable",
      severity: "warning",
      source: "corpus-precheck",
    })
    expect(cache.size).toBe(0)

    const strict = await runDocsCorpusPrecheck({ root, client, cache, strictUnavailable: true })
    expect(strict.available).toBe(false)
    expect(strict.ok).toBe(false)
    expect(strict.issues[0]).toMatchObject({ code: "corpus-precheck-unavailable", severity: "error" })
    expect(calls).toBe(2)

    const summary = summarizeDocsCorpusPrecheck(degraded)
    expect(summary).toMatchObject({ available: false, ok: true })
    expect(String(summary.unavailableReason)).toContain("dry-run")
  })
})
