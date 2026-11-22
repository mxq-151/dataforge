/**
 * 设计文档的读取路径与陈旧度：报告统一从 reports/ 读，渲染清单只做版本锚点。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { contractPath, metricsPath, reqSpecPath, runDir } from "./constants"
import {
  buildRenderManifest,
  currentSourceShas,
  freshnessFindings,
  readJsonReport,
  readLintReports,
  writeRenderManifest,
} from "./docs"

const temps: string[] = []

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-docs-"))
  temps.push(dir)
  return dir
}

function put(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("dw-dev docs 报告读取", () => {
  it("lint/test/ddl 从 reports/ 读取，不再看 run 根目录", () => {
    const root = tempRoot()
    const runId = "r1"
    const reports = path.join(runDir(root, runId), "reports")
    put(path.join(reports, "lint_report.json"), JSON.stringify({ generatedAt: "t", reports: [{ file: "a.sql", passed: true }] }))
    put(path.join(reports, "test_report.json"), JSON.stringify({ status: "ok", source: "reports" }))
    put(path.join(runDir(root, runId), "test_report.json"), JSON.stringify({ status: "old", source: "root" }))

    expect(readLintReports(root, runId)).toHaveLength(1)
    expect(readJsonReport<{ source: string }>(root, runId, "test_report.json")?.source).toBe("reports")
  })
})

describe("dw-dev docs 陈旧度", () => {
  it("源文件未变通过；契约/规格变更后给出 blocker", () => {
    const root = tempRoot()
    const runId = "r1"
    put(contractPath(root, runId), '{"v":1}\n')
    put(metricsPath(root, runId), "metrics: []\n")
    put(reqSpecPath(root, runId), "requirements: []\n")

    const files = { "00_需求追溯矩阵.md": "matrix", "01_数仓设计说明书.md": "design" }
    const manifest = buildRenderManifest(root, runId, files)
    writeRenderManifest(root, manifest)
    expect(freshnessFindings(root, runId, manifest)).toEqual([])

    fs.writeFileSync(contractPath(root, runId), '{"v":2}\n')
    const stale = freshnessFindings(root, runId, manifest)
    expect(stale.some((item) => item.msg.includes("文档落后于契约/规格"))).toBe(true)
    expect(currentSourceShas(root, runId).contract).toHaveLength(64)
  })

  it("缺少渲染清单时直接 blocker", () => {
    const root = tempRoot()
    const findings = freshnessFindings(root, "r1", null)
    expect(findings[0].msg).toContain("缺少文档渲染清单")
  })
})
