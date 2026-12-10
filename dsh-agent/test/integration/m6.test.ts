/** M6 集成测试：analyzer 指标/回放对比 + 编排接缝（发布→影响分析→入队→缺口回流）。 */
import fs from "node:fs"
import nodeHttp from "node:http"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { computeMetrics, compareReports } from "../../src/core/analyzer/metrics"
import { enqueueCodeTasks, dequeueCodeTasks, reflowOpenQuestions } from "../../src/core/orchestrator/seam"
import { OntologyClient } from "../../src/core/gateway/client"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocsMode } from "../../src/plugins/df-docs-mode"
import { apply as applyAnalyzer } from "../../src/plugins/df-analyzer"
import { apply as applyOrchestrator } from "../../src/plugins/df-orchestrator"
import { apply as applyPresets } from "../../src/plugins/df-presets"
import { Events } from "../../src/shared/events"

let root: string
let host: TestHost
let server: nodeHttp.Server

beforeAll(async () => {
  const app = nodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const p = (req.url ?? "").split("?")[0]!
      const env = (data: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ code: 0, message: "ok", data }))
      }
      if (p === "/api/ontology/v2/releases/assets") {
        const pv = Number(new URL(req.url ?? "", "http://x").searchParams.get("publishVersion") ?? 13)
        return env({ list: pv >= 13 ? [{ entityId: "metric_gmv", entityType: "Metric", payload: { name: "GMV" } }] : [] })
      }
      if (p === "/api/ontology/v2/assets/commit") {
        const entities = (body_of(chunks) as { entities: unknown[] }).entities
        return env(entities.map((e) => ({ entityId: (e as { entityId: string }).entityId, assetId: (e as { entityId: string }).entityId, assetVersion: 1, contentHash: "x" })))
      }
      res.writeHead(404)
      res.end(JSON.stringify({ code: 404, message: "nf" }))
    })
  })
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
  server = app
  const port = (server.address() as AddressInfo).port
  root = fs.mkdtempSync(path.join(os.tmpdir(), "m6-"))
  host = createHost()
  const config = { workspaceRoot: root, apiHost: `http://127.0.0.1:${port}` }
  applyVds(host, config)
  applyGateway(host, config)
  applyCompiler(host, config)
  applyDocsMode(host, config)
  applyAnalyzer(host, config)
  applyOrchestrator(host, config)
})

function body_of(chunks: Buffer[]): unknown {
  return chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined
}

afterAll(() => {
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe("analyzer", () => {
  it("事件指标统计 + A/B 对比", async () => {
    // 单文档：scaffold 生成 docs/ORDER/ORDER_数仓设计.md，补丁写入自由章节后提交
    const scaffold = (await host.call("docs_scaffold", { kind: "design", domain: "ORDER" })) as { data?: { artifact: string } }
    const artifact = scaffold.data!.artifact
    const hit = ((await host.call("vds_searchBlocks", { artifact, pattern: "请描述业务背景" })) as { data?: Array<{ blockId: string; docLine: number }> }).data![0]!
    await host.call("vds_patchLines", {
      patches: [{ blockId: hit.blockId, op: "replace", lineStart: hit.docLine, lineEnd: hit.docLine, newContent: ["把订单数据接入数仓，用于成交金额与订单量统计。"] }],
    })
    await host.call("vds_commitVersion", { artifact })

    const metrics = (await host.call("analyzer_metrics", {})) as { data?: { patches: number; versions: { total: number } } }
    expect(metrics.data?.patches).toBeGreaterThanOrEqual(1)
    expect(metrics.data?.versions.total).toBeGreaterThanOrEqual(2)

    const report = (await host.call("analyzer_report", {})) as { data?: { eventCount: number } }
    expect(report.data?.eventCount).toBeGreaterThan(0)

    // A/B 对比（compareReports 纯函数）
    const { EventLog: EL } = await import("../../src/sdk/event-log")
    const el = new EL(path.join(root, ".vds/events.jsonl"))
    const m1 = computeMetrics(el, { to: "2100-01-01" })
    const m2 = computeMetrics(el)
    const cmp = compareReports(m1, m2)
    expect(cmp["patches"]).toBeDefined()
  })
})

describe("编排接缝", () => {
  it("影响分析 → 任务包入队 → 队列消费", async () => {
    // 建立代码侧锚定（模拟 code run 曾实现 metric_gmv）
    const file = "sql/hive/dwd/dwd_order_etl.sql"
    fs.mkdirSync(path.join(root, "sql/hive/dwd"), { recursive: true })
    fs.writeFileSync(path.join(root, file), "-- @segment header\n-- @publish: 12\n-- @entity: metric_gmv\n\n-- @segment main\nSELECT 1;\n", "utf8")
    const store = (host as unknown as Record<string, unknown>).vds as import("../../src/core/vds/store").VdsStore
    store.ensureVersioned(file)

    const analysis = (await host.call("orchestrator_impactAnalysis", { publishVersion: 13, previousPublishVersion: 12 })) as {
      data?: Array<{ taskId: string; impacted: unknown[]; codeHits: unknown[] }>
    }
    // 上一版空 → metric_gmv 为 added；代码侧锚定命中 → 生成任务包
    void analysis

    const enqueued = (await host.call("orchestrator_enqueueCodeTasks", { publishVersion: 13, previousPublishVersion: 12 })) as { data?: { queued: number } }
    expect(enqueued.data?.queued).toBeGreaterThan(0)
    const queue = (await host.call("orchestrator_queuedTasks", {})) as { data?: Array<{ taskId: string }> }
    expect(queue.data?.length).toBeGreaterThan(0)

    // released 事件触发入队（监听路径）：新基线任务入队
    host.emit(Events.ontologyReleased, { publishVersion: 14 })
    await new Promise((r) => setTimeout(r, 100))
    const queue2 = (await host.call("orchestrator_queuedTasks", {})) as { data?: Array<{ taskId: string; baseline: { publishVersion: number } }> }
    expect(queue2.data!.some((t) => t.baseline.publishVersion === 14)).toBe(true)
  })

  it("缺口清单 → OpenQuestion 机器直提", async () => {
    const reflowed = (await host.call("orchestrator_reflowOpenQuestions", {
      gaps: [{ entityId: "dwd_order", missingField: "partitionKeys", reason: "缺分区字段，无法实现增量过滤" }],
    })) as { data?: { created: string[] } }
    expect(reflowed.data?.created[0]).toMatch(/^oq_code_gap_/)
  })

  it("dequeueCodeTasks/enqueueCodeTasks 原子写", () => {
    const items = dequeueCodeTasks(root)
    expect(items.length).toBeGreaterThan(0)
    enqueueCodeTasks(root, [])
    expect(dequeueCodeTasks(root).length).toBe(items.length)
  })
})

describe("presets", () => {
  it("docs/code/analyze 三 preset 注册（agentPresets 服务桩）", () => {
    const registered: string[] = []
    const presetHost = createHost() as unknown as Record<string, unknown>
    presetHost.agentPresets = {
      register: (def: { id: string }) => {
        registered.push(def.id)
        return Promise.resolve(() => Promise.resolve())
      },
    }
    applyPresets(presetHost as never)
    expect(registered).toEqual(["dataforge-docs", "dataforge-code", "dataforge-analyze"])
  })
})
