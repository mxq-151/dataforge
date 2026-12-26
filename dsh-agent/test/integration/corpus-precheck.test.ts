import fs from "node:fs"
import nodeHttp from "node:http"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-semspec-gateway"
import { apply as applyCodeMode } from "../../src/plugins/df-code-mode"
import { collectCorpusWorkspace, type CorpusPrecheckResponse } from "../../src/core/code/corpus-precheck"

let server: nodeHttp.Server
let port: number
const requests: Array<Record<string, unknown>> = []
let nextResponse: CorpusPrecheckResponse

function write(workspace: string, rel: string, content: string): void {
  const abs = path.join(workspace, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, "utf8")
}

function createWorkspaceHost(workspace: string): TestHost {
  const host = createHost()
  const config = { workspaceRoot: workspace, apiHost: `http://127.0.0.1:${port}`, codeAuthToken: "code-token" }
  applyVds(host, config)
  applyGateway(host, config)
  applyCodeMode(host, config)
  return host
}

function startMock(): Promise<nodeHttp.Server> {
  const app = nodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8")
      const pathname = (req.url ?? "").split("?")[0]!
      if (pathname === "/v1/run-context") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ apiHost: `http://${req.headers.host}`, identity: {} }))
        return
      }
      if (pathname === "/api/semspec/binding/corpus/dry-run" && req.method === "POST") {
        requests.push(JSON.parse(bodyText) as Record<string, unknown>)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ code: 0, message: "ok", data: nextResponse }))
        return
      }
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ code: 404, message: "nf" }))
    })
  })
  return new Promise((resolve) => app.listen(0, "127.0.0.1", () => resolve(app)))
}

beforeAll(async () => {
  server = await startMock()
  port = (server.address() as AddressInfo).port
})

afterAll(() => {
  server.close()
})

beforeEach(() => {
  requests.length = 0
})

describe("sandbox_corpusPrecheck 工具", () => {
  it("收集默认语料并调用后端 dry-run，返回聚合摘要与压缩明细", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-precheck-tool-"))
    try {
      write(root, "docs/olist/olist_数仓设计.md", "# 设计\n")
      write(root, "ddl/hive/olist_dwd/dwd_order.sql", "-- ddl\n")
      write(root, "sql/hive/dwd/dwd_order.sql", "SELECT a FROM olist_dwd.dwd_order WHERE dt = '${dt}';")
      write(root, "sql/hive/order_quality/q_order.sql", "-- @quality: q_order type=NOT_NULL target=olist_dwd.dwd_order fields=a\nSELECT COUNT(*) AS abnormal_cnt FROM olist_dwd.dwd_order WHERE dt = '${dt}' AND a IS NULL;")
      write(root, "functions/hive/custom_fn.sql", "-- function\n")
      write(root, "sql/not_engine/ignored.sql", "-- filtered\n")
      const host = createWorkspaceHost(root)
      await new Promise((resolve) => setTimeout(resolve, 10))

      const collection = collectCorpusWorkspace(root)
      nextResponse = {
        parserVersion: "sqlparse-v3.0.0",
        snapshotHash: "snap-it",
        status: "REJECTED",
        resolvedEngine: "hive",
        stats: { ddlFiles: 1, etlFiles: 1, qualityFiles: 1, metrics: 2 },
        diagnostics: [
          { code: "SQL_UNSUPPORTED_CONSTRUCT", severity: "ERROR", message: "bad union", location: { filePath: "sql/hive/dwd/dwd_order.sql", line: 2, column: 1, statementIndex: 0 } },
          { code: "CLEANING_ON_AGGREGATE_COLUMN", severity: "ERROR", message: "bad cleaning", location: { filePath: "sql/hive/dwd/dwd_order.sql", line: 4, column: 1 } },
          { code: "METRIC_EXPR_UNSUPPORTED", severity: "WARNING", message: "window ref", location: { filePath: "sql/hive/order_quality/q_order.sql", line: 1, column: 1 } },
        ],
      }

      const result = await host.call("sandbox_corpusPrecheck", { maxDetails: 1 }) as {
        ok: boolean
        data?: {
          precheckOk: boolean
          errorCount: number
          warningCount: number
          totalDiagnostics: number
          truncated: boolean
          detailsReturned: number
          details: Array<{ code: string; severity: string; filePath?: string; fixHint?: string }>
          byCode: Array<{ code: string; errorCount: number; warningCount: number }>
          receipt: { workspaceHash: string; parserVersion: string; snapshotHash: string; status: string; errorCount: number }
          designDocPath?: string
        }
      }
      expect(result.ok).toBe(true)
      expect(result.data?.precheckOk).toBe(false)
      expect(result.data?.errorCount).toBe(2)
      expect(result.data?.warningCount).toBe(1)
      expect(result.data?.totalDiagnostics).toBe(3)
      expect(result.data?.truncated).toBe(true)
      expect(result.data?.detailsReturned).toBe(1)
      expect(result.data?.details[0]).toMatchObject({ code: "SQL_UNSUPPORTED_CONSTRUCT", severity: "ERROR" })
      expect(result.data?.details[0]?.fixHint).toBeTruthy()
      expect(result.data?.byCode.find((entry) => entry.code === "SQL_UNSUPPORTED_CONSTRUCT")).toMatchObject({ errorCount: 1 })
      expect(result.data?.designDocPath).toBe("docs/olist/olist_数仓设计.md")
      expect(result.data?.receipt).toMatchObject({
        workspaceHash: collection.workspaceHash,
        parserVersion: "sqlparse-v3.0.0",
        snapshotHash: "snap-it",
        status: "REJECTED",
        errorCount: 2,
      })

      expect(requests).toHaveLength(1)
      const sent = requests[0] as {
        files: Array<{ path: string; content: string }>
        designDocPath?: string
      }
      expect(sent.designDocPath).toBe("docs/olist/olist_数仓设计.md")
      expect(sent.files.map((file) => file.path)).toEqual(collection.files.map((file) => file.path))
      expect(sent.files.some((file) => file.path === "sql/not_engine/ignored.sql")).toBe(false)
      expect(sent.files.find((file) => file.path === "sql/hive/dwd/dwd_order.sql")?.content).toContain("SELECT a FROM")

      // filePath 可按文件取全部诊断（不受默认 60 条截断；此例该文件两条）。
      requests.length = 0
      const focused = await host.call("sandbox_corpusPrecheck", { filePath: "sql/hive/dwd/dwd_order.sql" }) as {
        ok: boolean
        data?: { details: Array<{ filePath?: string }>; truncated: boolean; errorCount: number }
      }
      expect(focused.ok).toBe(true)
      expect(focused.data?.details).toHaveLength(2)
      expect(focused.data?.details.every((detail) => detail.filePath === "sql/hive/dwd/dwd_order.sql")).toBe(true)
      expect(focused.data?.truncated).toBe(false)
      expect(focused.data?.errorCount).toBe(2)
      expect(requests).toHaveLength(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("paths 子集自动补齐设计文档；无设计文档时返回 E_ARGS 且不请求后端", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-precheck-paths-"))
    try {
      write(root, "docs/olist/olist_数仓设计.md", "# 设计\n")
      write(root, "functions/hive/custom_fn.sql", "-- f\n")
      const host = createWorkspaceHost(root)
      await new Promise((resolve) => setTimeout(resolve, 10))
      nextResponse = { parserVersion: "sqlparse-v3.0.0", snapshotHash: "snap-ok", status: "OK", diagnostics: [], stats: {} }

      const result = await host.call("sandbox_corpusPrecheck", { paths: ["functions/hive/custom_fn.sql"] }) as {
        ok: boolean
        data?: { precheckOk: boolean; checkedFiles: number; receipt: { status: string } }
      }
      expect(result.ok).toBe(true)
      expect(result.data?.precheckOk).toBe(true)
      expect(result.data?.checkedFiles).toBe(2)
      expect(result.data?.receipt.status).toBe("OK")
      const sent = requests[0] as { files: Array<{ path: string }> }
      expect(sent.files.map((file) => file.path)).toEqual([
        "docs/olist/olist_数仓设计.md",
        "functions/hive/custom_fn.sql",
      ])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }

    const noDocRoot = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-precheck-nodoc-"))
    try {
      write(noDocRoot, "sql/hive/dwd/a.sql", "SELECT 1;")
      const noDocHost = createWorkspaceHost(noDocRoot)
      await new Promise((resolve) => setTimeout(resolve, 10))
      requests.length = 0
      const failed = await noDocHost.call("sandbox_corpusPrecheck", {}) as { ok: boolean; error?: { code: string; message: string } }
      expect(failed.ok).toBe(false)
      expect(failed.error?.code).toBe("E_ARGS")
      expect(failed.error?.message).toContain("设计文档")
      expect(requests).toHaveLength(0)
    } finally {
      fs.rmSync(noDocRoot, { recursive: true, force: true })
    }
  })
})
