/** 网关编排集成测试：mock /api/ontology/v2/* server，验证校验编排、草稿/直提分路、回执锚定、schema 同步。 */
import fs from "node:fs"
import nodeHttp from "node:http"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { OntologyClient, normalizeViolations } from "../../src/core/gateway/client"
import { assertSubmittable, checkReferences, submitOrchestrated, validateOrchestrated } from "../../src/core/gateway/orchestrate"
import { compileSchemas, persistSchemas } from "../../src/core/gateway/schema-sync"
import { VdsStore } from "../../src/core/vds/store"
import type { EntityCommit } from "../../src/shared/model"
import { workspaceLayout } from "../../src/sdk/workspace"
import type { AddressInfo } from "node:net"

interface Capture {
  calls: Array<{ method: string; path: string; body: unknown }>
  respond(req: { method: string; path: string; body: unknown }): { status: number; body: unknown }
}

let server: nodeHttp.Server
let baseUrl: string
let capture: Capture
let root: string
let store: VdsStore

const DOC = `## N1 表清单

| entityId | layerCode | engine |
|---|---|---|
| dwd_order | dwd | hive |

## N5 指标

\`\`\`df-entity Metric metric_gmv
name: GMV
computation:
  kind: agg
  fn: sum
  fromField: [dwd_order/pay_amt]
additivity: additive
relations:
  usesCleaning: [cleanver_x_v1]
\`\`\`
`

beforeAll(async () => {
  capture = {
    calls: [],
    respond({ method, path, body }) {
      const env = (data: unknown) => ({ status: 200, body: { code: 0, message: "ok", data } })
      if (path === "/api/ontology/v2/graph/validation") {
        const entities = (body as { entities: EntityCommit[] }).entities
        const violations = entities
          .filter((e) => e.entityType === "Metric" && !(e.payload as Record<string, unknown>)["additivity"])
          .map((e) => ({ entityId: e.entityId, rule: "R-M14", severity: "error", message: "additivity 必填" }))
        return env({ resultState: violations.length > 0 ? "violations" : "ok", violations })
      }
      if (path === "/api/ontology/v2/assets/drafts") {
        return env({ assetId: (body as { assetId: string }).assetId, assetVersion: 3, contentHash: "sha256:draft" })
      }
      if (path === "/api/ontology/v2/assets/commit") {
        const request = body as { assetId: string; entityType: string; content: unknown; batchId?: string }
        return env({ assetId: request.assetId, assetVersion: 1, contentHash: "sha256:c" })
      }
      if (path === "/api/ontology/v2/graph/exists") {
        const ids = (body as { entityIds: string[] }).entityIds
        return env({ exists: ids.filter((id) => id !== "cleanver_x_v1") })
      }
      if (path === "/api/ontology/v2/releases/schema/latest") {
        return env({
          releaseVersion: "v1.23",
          vocabulary: { entityClasses: [{ name: "Metric", label: "指标" }], relations: [], vocabularies: {} },
          constraints: [],
        })
      }
      if (method === "GET" && path.startsWith("/api/ontology/v2/assets/detail")) return env({ entityId: "metric_gmv", entityType: "Metric", payload: {} })
      return { status: 404, body: { code: 404, message: "not found" } }
    },
  }

  server = nodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined
      const path = req.url ?? ""
      capture.calls.push({ method: req.method ?? "GET", path, body })
      const out = capture.respond({ method: req.method ?? "GET", path, body })
      res.writeHead(out.status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(out.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`

  root = fs.mkdtempSync(path.join(os.tmpdir(), "gw-test-"))
  fs.mkdirSync(path.join(root, "docs"), { recursive: true })
  fs.writeFileSync(path.join(root, "docs/DOC.v1.md"), DOC, "utf8")
  store = new VdsStore({ layout: workspaceLayout(root) })
  // 建立 entityId → blockId 锚定（正常由 df-vds run 回执/插入建立）
  const parsed = store.parse("docs/DOC.v1.md", DOC)
  const fence = parsed.blocks.find((b) => b.type === "fence")
  store.setAnchors("docs/DOC.v1.md", [{ entityId: "metric_gmv", entityType: "Metric", artifact: "docs/DOC.v1.md", blockId: fence!.blockId }])
})

afterAll(() => {
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

const metric: EntityCommit = {
  entityId: "metric_gmv",
  entityType: "Metric",
  name: "GMV",
  payload: { name: "GMV", additivity: "additive", computation: { kind: "agg", fn: "sum", fromField: ["dwd_order/pay_amt"] } },
  relations: { usesCleaning: ["cleanver_x_v1"] },
}

describe("校验编排", () => {
  it("单次批量 validation + 违规本地定位（entityId → blockId → docLine）", async () => {
    const client = new OntologyClient({ apiHost: baseUrl })
    const bad = { ...metric, payload: { name: "GMV", computation: { kind: "agg", fn: "sum", fromField: ["dwd_order/pay_amt"] } } }
    const outcome = await validateOrchestrated(store, client, [bad])
    expect(outcome.errorCount).toBe(1)
    const violation = outcome.violations[0]!
    expect(violation.rule).toBe("R-M14")
    expect(violation.blockId).toContain("#N5#fence-1")
    expect(violation.docLine).toBeGreaterThan(0)
    // 只发了一次 POST validation
    expect(capture.calls.filter((c) => c.path.includes("graph/validation")).length).toBe(1)
  })

  it("normalizeViolations 归一化 severity", () => {
    const vs = normalizeViolations({ violations: [{ entityId: "e", rule: "r", severity: "warning", message: "w" }] })
    expect(vs[0]?.level).toBe("warn")
  })
})

describe("引用完整性", () => {
  it("本地锚定未命中 → 远端 exists 兜底 → 缺失清单", async () => {
    const client = new OntologyClient({ apiHost: baseUrl })
    const missing = await checkReferences(store, client, [metric], path.join(root, ".ontology-cache"))
    expect(missing).toEqual([{ entityId: "metric_gmv", ref: "cleanver_x_v1", source: "remote-missing" }])
  })
})

describe("提交编排", () => {
  it("error 未清零拒绝（ONT_PRECONDITION）", async () => {
    const client = new OntologyClient({ apiHost: baseUrl })
    const outcome = await validateOrchestrated(store, client, [{ ...metric, payload: {} }])
    expect(() => assertSubmittable(outcome)).toThrowError(/error 级违规/)
  })

  it("分路：Metric → drafts；SourceEntity/SourceField → commit；回执写回锚定", async () => {
    const client = new OntologyClient({ apiHost: baseUrl })
    const entities: EntityCommit[] = [
      metric,
      { entityId: "dwd_order", entityType: "SourceEntity", payload: { table: "dwd_order", engine: "hive", layerCode: "dwd" } },
      { entityId: "dwd_order/pay_amt", entityType: "SourceField", payload: { column: "pay_amt", type: "DECIMAL(18,2)" } },
      { entityId: "qr_amt", entityType: "QualityRule", payload: { ruleType: "not_null" }, relations: { on: "dwd_order/pay_amt" } },
    ]
    const submitted = await submitOrchestrated(store, client, entities)
    expect(submitted.drafts.map((d) => d.entityType).sort()).toEqual(["Metric", "QualityRule"])
    expect(submitted.committed.map((c) => c.entityType).sort()).toEqual(["SourceEntity", "SourceField"])
    expect(submitted.failed).toHaveLength(0)
    // drafts body 带 entityType/assetId/payload
    const draftCalls = capture.calls.filter((c) => c.path === "/api/ontology/v2/assets/drafts")
    expect(draftCalls.length).toBe(2)
    expect((draftCalls[0]?.body as Record<string, unknown>)["entityType"]).toBeTruthy()
    expect((draftCalls[0]?.body as Record<string, unknown>)["content"]).toBeTruthy()
    // 回执写回 entity_anchor（ontologyVersion 前移、stale 清除）
    const anchor = store.anchors({ entityId: "metric_gmv" })[0]
    expect(anchor?.ontologyVersion).toBe(3)
    // 拓扑序：SourceEntity 先于 SourceField 先于 Metric
    const commitCalls = capture.calls.filter((c) => c.path === "/api/ontology/v2/assets/commit")
    const commitOrder = commitCalls.map((c) => (c.body as { entityType: string }).entityType)
    expect(commitOrder).toEqual(["SourceEntity", "SourceField"])
    expect((commitCalls[0]?.body as { content: unknown }).content).toEqual({
      payload: (entities[1] as EntityCommit).payload,
      relations: {},
    })
  })
})

describe("schema 同步", () => {
  it("同步 → 编译 → 落盘 → current 指针", async () => {
    const client = new OntologyClient({ apiHost: baseUrl })
    const release = await client.schemaLatest()
    const compiled = compileSchemas(release)
    const dir = persistSchemas(path.join(root, ".schema-cache"), compiled)
    expect(fs.existsSync(path.join(dir, "schema.json"))).toBe(true)
    expect(fs.existsSync(path.join(root, ".schema-cache/current.json"))).toBe(true)
  })

  it("发布列表 assetId + 嵌套 payload 归一化为 entityId + 扁平字段", async () => {
    const client = new OntologyClient({
      apiHost: baseUrl,
      fetchImpl: (async () => new Response(JSON.stringify({
        code: 0,
        data: {
          total: 1,
          assets: [{
            assetId: "table:hive/olist_ods/olist_orders",
            entityType: "SourceEntity",
            payload: { payload: { table: "olist_orders", engine: "hive" }, relations: { hasField: ["f1"] } },
          }],
        },
      }), { status: 200 })) as typeof fetch,
    })
    const page = await client.publishedAssets({ entityType: "SourceEntity", includePayload: true })
    expect(page.list[0]).toMatchObject({
      entityId: "table:hive/olist_ods/olist_orders",
      payload: { table: "olist_orders", engine: "hive" },
      relations: { hasField: ["f1"] },
    })
  })

  it("旧后端 /assets/published 返回 405 时回退 /releases/assets", async () => {
    const seen: string[] = []
    const client = new OntologyClient({
      apiHost: baseUrl,
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname
        seen.push(path)
        if (path.endsWith("/assets/published")) {
          return new Response(JSON.stringify({ code: 405, message: "请求方法不支持" }), { status: 405 })
        }
        return new Response(JSON.stringify({
          code: 200,
          data: { total: 1, publishVersion: 2, assets: [{ assetId: "table:hive/olist_ods/olist_orders", entityType: "SourceEntity", payload: { table: "olist_orders" } }] },
        }), { status: 200 })
      }) as typeof fetch,
    })
    const page = await client.publishedAssets({ entityType: "SourceEntity", includePayload: true })
    expect(page.list[0]).toMatchObject({ entityId: "table:hive/olist_ods/olist_orders", payload: { table: "olist_orders" } })
    expect(page.publishVersion).toBe(2)
    expect(seen.some(p => p.endsWith("/releases/assets"))).toBe(true)
  })

  it("401 → ONT_403_ROLE", async () => {
    const client = new OntologyClient({ apiHost: baseUrl, fetchImpl: (async () => new Response(JSON.stringify({ code: 401, message: "未登录" }), { status: 401 })) as typeof fetch })
    await expect(client.schemaLatest()).rejects.toMatchObject({ code: "ONT_403_ROLE" })
  })

  it("envelope 业务失败 → ONT_BACKEND_ERROR", async () => {
    const client = new OntologyClient({
      apiHost: baseUrl,
      fetchImpl: (async () => new Response(JSON.stringify({ code: 500, message: "内部错误", data: null }), { status: 200 })) as typeof fetch,
    })
    await expect(client.schemaLatest()).rejects.toMatchObject({ code: "ONT_BACKEND_ERROR" })
  })
})
