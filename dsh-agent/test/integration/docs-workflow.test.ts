/** docs-agent 工作流脚本化驱动器（01 §5）：W1 全量初版 / W2 增量迭代 / W3 修正循环。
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

const GMV_YAML = [
  "name: 订单成交总额",
  "computation:",
  "  kind: agg",
  "  fn: sum",
  "  fromField: [dwd_order/pay_amt]",
  "additivity: additive",
  "sourceTable: dwd_order",
  "unit: 元",
]

describe("W1 全量初版", () => {
  it("骨架 → 填充 → 抽取校验 → 提交 → 锚定 → commitVersion", async () => {
    // ① 上下文包 + 骨架
    const pack = (await host.call("docs.contextPack", {})) as { ok: boolean; data?: { artifacts: unknown[] } }
    expect(pack.ok).toBe(true)
    const scaffold = (await host.call("docs.scaffold", { kind: "design", domain: "ORDER", version: 1 })) as { ok: boolean; data?: { artifact: string } }
    expect(scaffold.ok).toBe(true)
    const artifact = scaffold.data!.artifact

    // ② 表清单行（patchLines 插入数据行）
    const n1 = ((await host.call("vds.searchBlocks", { artifact, pattern: "layerCode" })) as { ok: boolean; data?: Array<{ blockId: string; docLine: number }> }).data!
    expect(n1.length).toBe(1)
    const headerLine = n1[0]!.docLine
    await host.call("vds.patchLines", {
      patches: [
        {
          blockId: n1[0]!.blockId,
          op: "insert",
          lineStart: headerLine + 2,
          lineEnd: headerLine + 1,
          contextBefore: "|---|---|---|---|---|",
          newContent: ["| dwd_order | dwd | hive | detail | order_id |"],
        },
      ],
    }).then((r) => expect(r).toMatchObject({ ok: true }))

    // ③ 指标围栏（struct.draft → insertFence 落位）
    const draft = (await host.call("struct.draft", {
      entityType: "Metric",
      entityId: "metric_gmv",
      payload: Object.fromEntries(GMV_YAML.map((line) => [line.split(":")[0]!, line.split(":").slice(1).join(":").trim()])),
    })) as { ok: boolean }
    expect(draft.ok).toBe(true)
    // struct.draft 返回的是 fenceLines 文本，这里按行写回（驱动器模拟）
    const draft2 = (await host.call("struct.draftMany", {
      drafts: [{ entityType: "Metric", entityId: "metric_gmv", payload: { name: "订单成交总额", computation: { kind: "agg", fn: "sum", fromField: ["dwd_order/pay_amt"] }, additivity: "additive", sourceTable: "dwd_order", unit: "元" } }],
    })) as { ok: boolean; data?: { fences: Array<{ fenceLines: string[] }> } }
    const yamlLines = draft2.data!.fences[0]!.fenceLines.slice(1, -1)
    const inserted = (await host.call("vds.insertFence", { artifact, module: "N5", entityType: "Metric", entityId: "metric_gmv", yamlLines })) as {
      ok: boolean
      data?: { blockId: string }
    }
    expect(inserted.ok).toBe(true)

    // ③b 建表声明围栏（N2 声明式，fields[] → SourceField）
    await host
      .call("vds.insertFence", {
        artifact,
        module: "N2",
        entityType: "SourceEntity",
        entityId: "dwd_order",
        yamlLines: [
          "table: dwd_order",
          "engine: hive",
          "tableKind: detail",
          "layerCode: dwd",
          "partitionKeys: [dt]",
          "fields:",
          "  - column: pay_amt",
          "    type: DECIMAL(18,2)",
          "    name: 支付金额",
        ],
      })
      .then((r) => expect(r).toMatchObject({ ok: true }))

    // ④ 抽取 + 本地校验
    const extract = (await host.call("compile.extractToEntities", { artifact })) as { ok: boolean; data?: { entities: EntityCommit[]; violations: unknown[] } }
    expect(extract.ok).toBe(true)
    const entityIds = extract.data!.entities.map((e) => e.entityId)
    expect(entityIds).toContain("dwd_order")
    expect(entityIds).toContain("metric_gmv")
    expect(entityIds).toContain("dwd_order/pay_amt")

    // ⑤ 校验 → 直提 + 草稿
    const validated = (await host.call("ontology.validate", { entities: extract.data!.entities })) as { ok: boolean; data?: { errorCount: number } }
    expect(validated.data?.errorCount).toBe(0)
    const machine = extract.data!.entities.filter((e) => ["SourceEntity", "SourceField"].includes(e.entityType))
    const semantic = extract.data!.entities.filter((e) => e.entityType === "Metric")
    const committed = (await host.call("ontology.commitMachineAsset", { entities: machine })) as { ok: boolean; data?: { committed: unknown[] } }
    expect(committed.data?.committed.length).toBe(2)
    const drafted = (await host.call("ontology.createDraft", { entities: semantic })) as { ok: boolean; data?: { drafts: Array<{ assetVersion: number }> } }
    expect(drafted.data?.drafts[0]?.assetVersion).toBe(5)

    // ⑥ 锚定 + run 末一次版本提交
    await host.call("vds.commitVersion", { artifact, requirementId: "REQ-1", entitiesCommitted: entityIds })
    const outline = (await host.call("vds.readOutline", { artifact })) as { ok: boolean; data?: { version: number } }
    expect(outline.data?.version).toBe(2)
    // 事件流
    const types = host.events.map((e) => e.type)
    expect(types).toContain("ontology.committed")
    expect(types).toContain("ontology.draft.created")
    expect(types).toContain("vds.version.committed")
  })
})

describe("W2 增量迭代", () => {
  it("修改指标口径 → 混合载荷校验 → PUT 草稿更新（乐观锁）→ 新版本", async () => {
    const artifact = "docs/DW-ORDER.v1.design.md"
    // 定位指标围栏，改 unit 行
    const hit = ((await host.call("vds.searchBlocks", { artifact, pattern: "unit: 元" })) as { ok: boolean; data?: Array<{ blockId: string; docLine: number }> }).data!
    expect(hit.length).toBe(1)
    const block = ((await host.call("vds.readBlock", { blockId: hit[0]!.blockId })) as { ok: boolean; data?: { lines: string[]; lineStart: number } }).data!
    const unitLine = block!.lineStart + block!.lines.findIndex((l) => l.startsWith("unit:"))
    // 用 readBlock 拿该行指纹
    const line = ((await host.call("vds.readBlock", { blockId: hit[0]!.blockId, lineRange: [unitLine, unitLine] })) as { ok: boolean; data?: { lines: string[] } }).data!.lines[0]!
    const crypto = await import("node:crypto")
    const fp = "sha256:" + crypto.createHash("sha256").update(line, "utf8").digest("hex")
    const patched = await host.call("vds.patchLines", {
      patches: [{ blockId: hit[0]!.blockId, op: "replace", lineStart: unitLine, lineEnd: unitLine, oldFingerprint: fp, newContent: ["unit: 分"] }],
    })
    expect(patched).toMatchObject({ ok: true })

    // 混合载荷：变更实体 + 未变但被引用实体一起送（驱动器简化：同两实体）
    const extract = (await host.call("compile.extractToEntities", { artifact })) as { ok: boolean; data?: { entities: EntityCommit[] } }
    expect(((extract.data!.entities.find((e) => e.entityId === "metric_gmv")?.payload as Record<string, unknown>)["unit"])).toBe("分")
    const validated = (await host.call("ontology.validate", { entities: extract.data!.entities })) as { ok: boolean; data?: { errorCount: number } }
    expect(validated.data?.errorCount).toBe(0)
    // metric 已有锚定版本（v5）→ PUT 更新
    const anchors = ((await host.call("vds.readOutline", { artifact })) as { ok: boolean }).ok
    expect(anchors).toBe(true)
    const drafted = (await host.call("ontology.createDraft", { entities: extract.data!.entities.filter((e) => e.entityType === "Metric") })) as {
      ok: boolean
      data?: { drafts: Array<{ assetVersion: number }> }
    }
    expect(drafted.data?.drafts[0]?.assetVersion).toBe(6)
    await host.call("vds.commitVersion", { artifact, requirementId: "REQ-1" })
    const outline = (await host.call("vds.readOutline", { artifact })) as { ok: boolean; data?: { version: number } }
    expect(outline.data?.version).toBe(3)
  })
})

describe("W3 修正循环", () => {
  it("error 违规 → fixLoopGate 4 轮未收敛终止 + 失败报告", async () => {
    const bad = { entityId: "m_bad", entityType: "Metric", payload: { name: "bad", computation: { kind: "agg", fn: "sum", fromField: ["t/x"] } } }
    const validated = (await host.call("ontology.validate", { entities: [bad] })) as {
      ok: boolean
      data?: { errorCount: number; violations: Array<{ level: string; entityId: string; rule: string; message: string }> }
    }
    expect(validated.data?.errorCount).toBe(1)

    let round = 0
    let report: unknown
    for (;;) {
      const gate = (await host.call("docs.fixLoopGate", { round, violations: validated.data!.violations })) as {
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
