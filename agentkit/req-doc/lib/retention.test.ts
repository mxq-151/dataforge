import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { procsRoot } from "../../shared/lib/procs"
import { activeRunId, runDir, workPath } from "./constants"
import { applyRetention, planRetention } from "./retention"
import { newProbeId, probeDir, probeEvidencePath, writeProbe } from "./probes"
import { seedRun } from "../test-helpers"

let root = ""

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-retention-"))
  seedRun(root)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function writeRevision(chapter: number, revision: number): string {
  const file = path.join(runDir(root, activeRunId(root)!), "revisions", `sec${chapter}`, `${String(revision).padStart(4, "0")}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ chapter, revision }))
  const old = new Date("2020-01-01T00:00:00.000Z")
  fs.utimesSync(file, old, old)
  return file
}

function writeProbeAt(createdAt: string): string {
  const id = newProbeId()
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
  return id
}

function writeOrphan(createdAt: string): string {
  const id = `probe-orphan-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const dir = probeDir(root, id)
  fs.mkdirSync(dir, { recursive: true })
  const date = new Date(createdAt)
  fs.utimesSync(dir, date, date)
  return id
}

function clearActiveRun(): void {
  const file = path.join(procsRoot(root), "index.json")
  const index = JSON.parse(fs.readFileSync(file, "utf8"))
  index.activeByKit = { ...index.activeByKit, "req-doc": null }
  fs.writeFileSync(file, JSON.stringify(index))
}

describe("req-doc retention：引用可达性 + 窗口", () => {
  it("被 review refs 引用的旧 revision 保留，未引用的旧 revision 删除", () => {
    const referenced = writeRevision(1, 1)
    const stale = writeRevision(1, 2)
    writeRevision(1, 3)
    writeRevision(1, 4)
    writeRevision(1, 5)
    fs.writeFileSync(
      workPath(root, "review.json"),
      JSON.stringify({ businessName: "订单域", findings: [{ id: "C1", refs: ["revisions/sec1/0001.json"] }] }),
    )
    const plan = planRetention(root, { windowDays: 30 })
    expect(plan.deletes).toContain(stale)
    expect(plan.deletes).not.toContain(referenced)
  })

  it("apply 生成 inventory 摘要并写 retention.cleanup 审计事件", () => {
    writeRevision(1, 1)
    writeRevision(1, 2)
    writeRevision(1, 3)
    writeRevision(1, 4)
    writeRevision(1, 5)
    fs.writeFileSync(
      workPath(root, "data-inventory.json"),
      JSON.stringify({
        businessName: "订单域",
        stats: { tables: 1 },
        tables: [{ id: 1, ref: "db.t", name: "t" }],
        indicators: [{ name: "m", code: "m" }],
        quality: [],
        evidence: [],
        gaps: [],
        previews: [{ rows: [[1, 2, 3]] }],
        errors: [{ message: "long error text" }],
      }),
    )
    applyRetention(root, planRetention(root, { windowDays: 30 }))
    const summary = JSON.parse(
      fs.readFileSync(path.join(runDir(root, activeRunId(root)!), "evidence", "data-inventory.summary.json"), "utf8"),
    )
    expect(summary.stats).toEqual({ tables: 1 })
    expect(summary.previews).toBeUndefined()
    const events = fs.readFileSync(path.join(runDir(root, activeRunId(root)!), "events.ndjson"), "utf8")
    expect(events).toContain("\"retention.cleanup\"")
  })
})

describe("req-doc retention：探索目录", () => {
  it("TTL 到期的 probe 与孤儿目录在 apply 时删除，并写入审计事件", () => {
    const stale = writeProbeAt("2020-01-01T00:00:00.000Z")
    const orphan = writeOrphan("2020-01-01T00:00:00.000Z")
    const fresh = writeProbeAt(new Date().toISOString())

    const plan = planRetention(root, { windowDays: 30 })
    expect(plan.probeDeletes).toEqual(
      expect.arrayContaining([probeDir(root, stale), probeDir(root, orphan)]),
    )
    expect(plan.probeKept).toContain(fresh)

    applyRetention(root, plan)
    expect(fs.existsSync(probeDir(root, stale))).toBe(false)
    expect(fs.existsSync(probeDir(root, orphan))).toBe(false)
    expect(fs.existsSync(probeDir(root, fresh))).toBe(true)
    const events = fs.readFileSync(path.join(runDir(root, activeRunId(root)!), "events.ndjson"), "utf8")
    expect(events).toContain("\"probeDeleted\"")
  })

  it("没有活跃业务 run 时仍能单独清理探索目录", () => {
    clearActiveRun()
    expect(activeRunId(root)).toBeNull()
    const orphan = writeOrphan("2020-01-01T00:00:00.000Z")
    const fresh = writeProbeAt(new Date().toISOString())

    const plan = planRetention(root)
    expect(plan.runId).toBe("")
    expect(plan.deletes).toEqual([])
    expect(plan.probeDeletes).toEqual([probeDir(root, orphan)])

    applyRetention(root, plan)
    expect(fs.existsSync(probeDir(root, orphan))).toBe(false)
    expect(fs.existsSync(probeDir(root, fresh))).toBe(true)
  })
})
