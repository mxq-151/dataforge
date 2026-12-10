/** docs-agent 修正循环门禁驱动器（01 §5 W3）：error 违规 4 轮未收敛终止 + 失败报告。
 * 用 mock ontology server + 内存宿主，按 agent 视角顺序调用工具，断言闭环。
 */
import fs from "node:fs"
import nodeHttp from "node:http"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocsMode } from "../../src/plugins/df-docs-mode"
import type { EntityCommit } from "../../src/shared/model"

let root: string
let host: TestHost
let server: nodeHttp.Server
let baseUrl: string

/** mock 本体后端：validation 按 additivity 缺失报错；drafts/commit 发回执。 */
function startMock(): Promise<string> {
  const received = { drafts: [] as unknown[], draftsPut: [] as unknown[], commits: [] as unknown[], heads: 0 }
  const app = nodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined
      const p = (req.url ?? "").split("?")[0]!
      const env = (data: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ code: 0, message: "ok", data }))
      }
      if (p === "/api/ontology/v2/graph/validation") {
        const entities = (body as { entities: EntityCommit[] }).entities
        const violations = entities
          .filter((e) => e.entityType === "Metric" && !(e.payload as Record<string, unknown>)["additivity"])
          .map((e) => ({ entityId: e.entityId, rule: "R-M14", severity: "error", message: "additivity 必填" }))
        return env({ resultState: violations.length ? "violations" : "ok", violations })
      }
      if (req.method === "POST" && p === "/api/ontology/v2/assets/drafts") {
        received.drafts.push(body)
        return env({ assetId: (body as { assetId: string }).assetId, assetVersion: 5, contentHash: "sha256:new" })
      }
      if (req.method === "PUT" && p.startsWith("/api/ontology/v2/assets/drafts/")) {
        received.draftsPut.push(body)
        return env({ assetId: decodeURIComponent(p.split("/")[5] ?? ""), assetVersion: 6, contentHash: "sha256:upd" })
      }
      if (p === "/api/ontology/v2/assets/head") {
        received.heads += 1
        return env({ assetId: new URL(req.url ?? "", "http://x").searchParams.get("assetId"), assetVersion: 5, contentHash: "sha256:prev" })
      }
      if (p === "/api/ontology/v2/assets/commit") {
        received.commits.push(body)
        const entities = (body as { entities: EntityCommit[] }).entities
        return env(entities.map((e) => ({ entityId: e.entityId, assetId: e.entityId, assetVersion: 1, contentHash: "sha256:c" })))
      }
      if (p === "/api/ontology/v2/graph/exists") {
        const ids = (body as { entityIds: string[] }).entityIds
        return env({ exists: ids })
      }
      if (p === "/api/ontology/v2/releases/schema/latest") {
        return env({
          releaseVersion: "v1.23",
          vocabulary: {
            entityClasses: [
              { name: "Metric", label: "指标", relations: ["usesCleaning"] },
              { name: "CleaningVersion", label: "清洗版本" },
              { name: "SourceEntity", label: "表" },
              { name: "SourceField", label: "字段" },
            ],
            relations: [],
            vocabularies: {},
          },
          constraints: [],
        })
      }
      res.writeHead(404)
      res.end(JSON.stringify({ code: 404, message: "nf" }))
    })
  })
  return new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  })
}

beforeAll(async () => {
  baseUrl = await startMock()
  root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-wf-"))
  host = createHost()
  const config = { workspaceRoot: root, apiHost: baseUrl, docsAuthToken: "test-token" }
  applyVds(host, config)
  applyGateway(host, config)
  applyCompiler(host, config)
  applyDocsMode(host, config)
  // schema 同步是异步 fire-and-forget；等一轮让其落缓存
  await new Promise((r) => setTimeout(r, 50))
})

afterAll(() => {
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe("W3 修正循环", () => {
  it("error 违规 → fixLoopGate 4 轮未收敛终止 + 失败报告", async () => {
    const bad = { entityId: "m_bad", entityType: "Metric", payload: { name: "bad", computation: { kind: "agg", fn: "sum", fromField: ["t/x"] } } }
    const validated = (await host.call("ontology_validate", { entities: [bad] })) as {
      ok: boolean
      data?: { errorCount: number; violations: Array<{ level: string; entityId: string; rule: string; message: string }> }
    }
    expect(validated.data?.errorCount).toBe(1)

    let round = 0
    let report: unknown
    for (;;) {
      const gate = (await host.call("docs_fixLoopGate", { round, violations: validated.data!.violations })) as {
        data?: { action: string; failureReport?: unknown }
      }
      if (gate.data!.action === "terminate") {
        report = gate.data!.failureReport
        break
      }
      round += 1
    }
    expect(round).toBe(4)
    expect(report).toMatchObject({ reason: expect.stringContaining("4 轮") })
  })
})
