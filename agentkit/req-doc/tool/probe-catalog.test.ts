/**
 * probe-catalog / probes：临时探索不占业务 run、证据可复用、清理有界。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { procsRoot } from "../../shared/lib/procs"
import { activeRunId } from "../lib/constants"
import { mergeProbeInventory, newProbeId, probeDir, probeEvidencePath, pruneProbes, writeProbe } from "../lib/probes"
import { seedRun } from "../test-helpers"
import probeCatalog from "./probe-catalog"
import dataInventory from "./data-inventory"

let root: string

function context() {
  return { directory: root } as any
}

function reply(data: unknown, code = 200, httpStatus = 200) {
  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    text: async () => JSON.stringify({ code, message: code === 200 ? "ok" : "fail", data }),
  } as unknown as Response
}

function stubFetch(handler: (url: URL) => Response | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      return handler(url) ?? reply(null, 404)
    }),
  )
}

const SEARCH = {
  tables: [{ assetType: "table", id: 101, title: "订单明细", subtitle: "test_db.order_detail" }],
  columns: [],
  indicators: [],
}

function happyHandler(url: URL): Response | null {
  if (url.pathname === "/api/asset/search") return reply(SEARCH)
  if (url.pathname === "/api/asset/table/101") {
    return reply({
      id: 101,
      databaseName: "test_db",
      tableName: "order_detail",
      tableComment: "订单明细表",
      columns: [{ columnName: "order_id", columnType: "bigint", columnComment: "订单号" }],
    })
  }
  if (url.pathname.endsWith("/indicators")) return reply([])
  if (url.pathname.endsWith("/quality")) return reply({ ruleCount: 0 })
  return null
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-probe-"))
  process.env.DATAFORGE_API_HOST = "http://api.test"
  process.env.DATAFORGE_AUTH_TOKEN = "token-xxx"
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.DATAFORGE_API_HOST
  delete process.env.DATAFORGE_AUTH_TOKEN
  fs.rmSync(root, { recursive: true, force: true })
})

describe("probe-catalog：临时探索", () => {
  it("只写 probes/，不建业务 run、不写 docs", async () => {
    stubFetch(happyHandler)
    const result = JSON.parse(String(await probeCatalog.execute({ keywords: ["test_db"] }, context())))

    expect(result.ok).toBe(true)
    expect(result.probeId).toMatch(/^probe-/)
    expect(result.createdBusinessRun).toBe(false)
    expect(result.generatedDocs).toBe(false)
    expect(fs.existsSync(result.evidencePath)).toBe(true)
    expect(fs.existsSync(path.join(procsRoot(root), "runs"))).toBe(false)
    expect(fs.existsSync(path.join(root, "docs"))).toBe(false)
    expect(activeRunId(root)).toBeNull()
    expect(result.tables[0]).toMatchObject({ ref: "test_db.order_detail", name: "订单明细表" })
  })
})

describe("probes：清理规则", () => {
  function writeProbeAt(id: string, createdAt: string) {
    fs.mkdirSync(probeDir(root, id), { recursive: true })
    writeProbe(root, {
      probeId: id,
      keywords: ["x"],
      databaseName: null,
      topic: null,
      env: null,
      note: null,
      status: "ok",
      evidencePath: probeEvidencePath(root, id),
      tableCount: 0,
      indicatorCount: 0,
    })
    const file = path.join(probeDir(root, id), "probe.json")
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
    manifest.createdAt = createdAt
    fs.writeFileSync(file, JSON.stringify(manifest))
    return file
  }

  function probeDirs(): string[] {
    const dir = path.join(procsRoot(root), "probes")
    if (!fs.existsSync(dir)) return []
    return fs.readdirSync(dir).filter((name) => name.startsWith("probe-"))
  }

  it("超过 maxProbes 时删除最旧条目", () => {
    const ids = [newProbeId(), newProbeId(), newProbeId()]
    ids.forEach((id, index) => writeProbeAt(id, `2026-01-0${index + 1}T00:00:00.000Z`))

    const cleanup = pruneProbes(root, { maxProbes: 1, ttlDays: 3650 })
    expect(cleanup.kept).toHaveLength(1)
    expect(cleanup.deleted).toHaveLength(2)
    expect(fs.existsSync(probeDir(root, cleanup.deleted[0]))).toBe(false)
  })

  it("没有 probe.json 的孤儿目录按目录年龄回收", () => {
    const orphan = `probe-orphan-${Date.now()}`
    const dir = probeDir(root, orphan)
    fs.mkdirSync(dir, { recursive: true })
    const old = new Date("2020-01-01T00:00:00.000Z")
    fs.utimesSync(dir, old, old)

    const cleanup = pruneProbes(root)
    expect(cleanup.deleted).toContain(orphan)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it("新建前先清理，总数不会超过 20（不再出现 21）", async () => {
    const base = Date.now()
    for (let index = 0; index < 20; index += 1) {
      writeProbeAt(newProbeId(), new Date(base - (index + 1) * 60_000).toISOString())
    }
    stubFetch(happyHandler)
    const result = JSON.parse(String(await probeCatalog.execute({ keywords: ["test_db"] }, context())))

    expect(result.ok).toBe(true)
    expect(result.cleanup.deleted).toHaveLength(1)
    expect(probeDirs()).toHaveLength(20)
    expect(fs.existsSync(probeDir(root, result.probeId))).toBe(true)
  })
})

describe("data-inventory：复用 probe 证据", () => {
  it("本次检索失败时用 probe 证据降级为 partial", async () => {
    seedRun(root)
    const probeId = newProbeId()
    const file = probeEvidencePath(root, probeId)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const probeInventory = {
      businessName: "",
      requestText: "",
      queriedAt: "2026-01-01T00:00:00.000Z",
      source: "asset-catalog",
      status: "ok",
      env: null,
      keywords: ["test_db"],
      stats: {
        tableCount: 1,
        candidateCount: 1,
        indicatorCount: 0,
        qualityCount: 0,
        previewCount: 0,
        evidenceCount: 1,
        httpCalls: 1,
        httpCallLimit: 32,
        budgetExhausted: false,
      },
      candidates: [{ id: 501, ref: "test_db.order_detail", name: "订单明细", via: "table" }],
      tables: [
        { id: 501, ref: "test_db.order_detail", name: "订单明细", detailStatus: "ok", via: "table" },
      ],
      indicators: [],
      quality: [],
      previews: [],
      evidence: [{ kind: "table", id: 501, ref: "test_db.order_detail", name: "订单明细", reason: "probe" }],
      errors: [],
      gaps: [],
    }
    fs.writeFileSync(file, JSON.stringify(probeInventory))
    writeProbe(root, {
      probeId,
      keywords: ["test_db"],
      databaseName: null,
      topic: null,
      env: null,
      note: null,
      status: "ok",
      evidencePath: file,
      tableCount: 1,
      indicatorCount: 0,
    })

    stubFetch((url) => (url.pathname === "/api/asset/search" ? reply(null, 401) : null))
    const result = JSON.parse(
      String(await dataInventory.execute({ businessName: "订单域", probeId }, context())),
    )

    expect(result.status).toBe("partial")
    expect(result.tables.some((item: any) => item.id === 501)).toBe(true)
    expect(result.probe.probeId).toBe(probeId)
    expect(result.gaps.join("\n")).toContain("probe")
  })
})

describe("mergeProbeInventory：去重", () => {
  it("不覆盖本次已检索到的同 id 表", () => {
    const base: any = {
      tables: [{ id: 1, ref: "a", name: "A", detailStatus: "ok" }],
      indicators: [],
      quality: [],
      previews: [],
      evidence: [],
      stats: { tableCount: 1, candidateCount: 1, indicatorCount: 0, qualityCount: 0, previewCount: 0, evidenceCount: 0, httpCalls: 1, httpCallLimit: 32, budgetExhausted: false },
      status: "ok",
      gaps: [],
    }
    const probe: any = { status: "ok", stats: base.stats, tables: [{ id: 1, ref: "a", name: "A2", detailStatus: "ok" }, { id: 2, ref: "b", name: "B", detailStatus: "ok" }] }
    mergeProbeInventory(base, probe, "probe-x", "file")
    expect(base.tables).toHaveLength(2)
    expect(base.tables[0].name).toBe("A")
  })
})
