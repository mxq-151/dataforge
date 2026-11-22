import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { activeRunId, runDir, workPath } from "./constants"
import { applyRetention, planRetention } from "./retention"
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
    expect(plan.deletes).toContain(path.relative(root, stale).split(path.sep).join("/"))
    expect(plan.deletes).not.toContain(path.relative(root, referenced).split(path.sep).join("/"))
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
