/**
 * runstore 单测：schema 迁移、版本链、幂等 UPSERT、交付登记/新鲜度/重命名、聚合视图。
 * 每个用例用独立 projectRoot（procsRoot 按 basename 分库），天然互不污染。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import {
  countArtifactVersions,
  getDeliverable,
  getLatestArtifact,
  getLatestExchange,
  getRunState,
  insertArtifact,
  insertExchange,
  insertRunEvent,
  listArtifactVersions,
  recordToolCall,
  registerDeliverable,
  renameDeliverable,
  runstoreEnabled,
  RUNSTORE_SCHEMA_VERSION,
  upsertRun,
  upsertRunState,
  usageByAgent,
  upsertUsageMessages,
  verifyDeliverable,
} from "./runstore"

const roots: string[] = []

// Security Center 会拦截 /var/folders 系统临时目录上的删除/写入（EPERM / disk I/O error），
// 因此 runstore 测试的 DATAFORGE_HOME 放在工作区 .tmp 下（.gitignore 已忽略，不主动清理）。
const WORKSPACE_TMP = path.resolve(import.meta.dirname, "..", "..", "..", "agentkit", ".tmp")

function tmpRoot(name: string): string {
  const home = path.join(WORKSPACE_TMP, `${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  fs.mkdirSync(home, { recursive: true })
  process.env.DATAFORGE_HOME = home
  roots.push(home)
  return path.join(home, "workspace")
}

function procsDb(root: string): string {
  // 与 procs.ts 的布局一致：<DATAFORGE_HOME>/<host>/procs/<code>/procs.db
  const home = path.resolve(root, "..")
  const host = "localhost_8082"
  return path.join(home, "localhost_8082", "procs", path.basename(root), "procs.db")
}

function openReader(root: string): DatabaseSync {
  return new DatabaseSync(procsDb(root))
}

function sha1File(file: string): string {
  return crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex")
}

function seedRun(root: string, runId: string): void {
  upsertRun(root, { runId, kit: "req-doc", businessName: "测试业务", modelVersion: 7, status: "running" })
  insertRunEvent(root, { runId, kit: "req-doc", type: "run.created", actor: "onto-retrieve" })
}

// 临时目录不主动清理：跨连接的 WAL/journal 文件在删除时易受安全策略拦截，
// 且 mkdtempSync 的目录留在系统临时路径由 OS 回收即可。

describe("runstore kit 开关（纯逻辑）", () => {
  it("默认仅 req-doc 启用；DATAFORGE_RUNSTORE_KITS 覆盖", () => {
    const previous = process.env.DATAFORGE_RUNSTORE_KITS
    try {
      delete process.env.DATAFORGE_RUNSTORE_KITS
      expect(runstoreEnabled("req-doc")).toBe(true)
      expect(runstoreEnabled("dw-dev")).toBe(false)
      process.env.DATAFORGE_RUNSTORE_KITS = "dw-dev,data-analysis"
      expect(runstoreEnabled("dw-dev")).toBe(true)
      expect(runstoreEnabled("req-doc")).toBe(false)
      process.env.DATAFORGE_RUNSTORE_KITS = "off"
      expect(runstoreEnabled("req-doc")).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.DATAFORGE_RUNSTORE_KITS
      else process.env.DATAFORGE_RUNSTORE_KITS = previous
    }
  })
})

describe("runstore schema", () => {
  it("首次写入自动建库并写入 schema_version", () => {
    const root = tmpRoot("schema")
    seedRun(root, "req-20260101-000000-aaaa")
    expect(fs.existsSync(procsDb(root))).toBe(true)
    const db = openReader(root)
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }
    expect(Number(meta.value)).toBe(RUNSTORE_SCHEMA_VERSION)
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => String((row as { name: string }).name))
    for (const name of ["runs", "invocations", "tool_calls", "run_events", "exchanges", "run_states", "artifacts", "usage_messages", "deliverables", "meta"]) {
      expect(tables).toContain(name)
    }
    const views = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'view'").get() as { c: number }
    expect(Number(views.c)).toBeGreaterThanOrEqual(9)
    db.close()
  })

  it("同 root 复用连接，重复 upsertRun 不产生重复行", () => {
    const root = tmpRoot("reuse")
    seedRun(root, "req-20260101-000000-bbbb")
    seedRun(root, "req-20260101-000000-bbbb")
    const db = openReader(root)
    const count = db.prepare("SELECT COUNT(*) AS c FROM runs").get() as { c: number }
    expect(Number(count.c)).toBe(1)
    db.close()
  })
})

describe("run_states", () => {
  it("UPSERT 当前态，getRunState 读回一致", () => {
    const root = tmpRoot("state")
    const runId = "req-20260101-000000-cccc"
    seedRun(root, runId)
    upsertRunState(root, { runId, kit: "req-doc", state: { businessName: "测试业务", doc: null }, businessName: "测试业务" })
    upsertRunState(root, {
      runId,
      kit: "req-doc",
      state: { businessName: "测试业务", doc: { docPath: "/tmp/doc.md", revision: 2 } },
      businessName: "测试业务",
      docPath: "/tmp/doc.md",
    })
    const row = getRunState(root, runId, "req-doc")
    expect(row).not.toBeNull()
    expect(row?.docPath).toBe("/tmp/doc.md")
    expect((row?.state.doc as { revision: number }).revision).toBe(2)
  })
})

describe("artifacts", () => {
  it("版本自动递增，parent_id 成链，最新版内容正确", () => {
    const root = tmpRoot("artifact")
    const runId = "req-20260101-000000-dddd"
    seedRun(root, runId)
    const first = insertArtifact(root, { runId, producer: "doc-reviewer", kind: "review", name: "review.json", content: '{"round":1}' })
    const second = insertArtifact(root, { runId, producer: "doc-reviewer", kind: "review", name: "review.json", content: '{"round":2}' })
    const third = insertArtifact(root, { runId, producer: "doc-reviewer", kind: "review", name: "review.json", content: '{"round":3}' })
    expect([first?.version, second?.version, third?.version]).toEqual([1, 2, 3])
    expect(second?.parentId).toBe(first?.id)
    expect(third?.parentId).toBe(second?.id)
    const latest = getLatestArtifact(root, runId, "review", "review.json")
    expect(latest?.version).toBe(3)
    expect(latest?.content).toBe('{"round":3}')
    expect(listArtifactVersions(root, runId, "review", "review.json")).toHaveLength(3)
    expect(countArtifactVersions(root, runId, "review")).toBe(3)
  })

  it("doc-version 按 docPath 全局计版本（跨 run 血缘）", () => {
    const root = tmpRoot("docver")
    const docPath = path.join(root, "requirement-docs", "销售域", "销售域_开发需求.md")
    fs.mkdirSync(path.dirname(docPath), { recursive: true })
    const runA = "req-20260101-000000-eeee"
    const runB = "req-20260101-000000-ffff"
    seedRun(root, runA)
    seedRun(root, runB)
    const v1 = insertArtifact(root, { runId: runA, kind: "doc-version", name: docPath, content: "v1" })
    const v2 = insertArtifact(root, { runId: runB, kind: "doc-version", name: docPath, content: "v2" })
    expect(v1?.version).toBe(1)
    expect(v2?.version).toBe(2)
    expect(v2?.parentId).toBe(v1?.id)
  })

  it("超过 64KB 的正文落 blob，内容寻址可取回", () => {
    const root = tmpRoot("blob")
    const runId = "req-20260101-000000-aaaa"
    seedRun(root, runId)
    const big = "x".repeat(70 * 1024)
    const artifact = insertArtifact(root, { runId, kind: "skeleton", name: "skeleton.md", content: big })
    expect(artifact?.storage).toBe("blob")
    expect(artifact?.blobPath).toBeTruthy()
    expect(fs.existsSync(artifact?.blobPath ?? "")).toBe(true)
    expect(artifact?.contentHash).toBe(crypto.createHash("sha1").update(big).digest("hex"))
    const again = insertArtifact(root, { runId, kind: "skeleton", name: "skeleton2.md", content: big })
    expect(again?.blobPath).toBe(artifact?.blobPath)
  })
})

describe("exchanges", () => {
  it("追加式保留，getLatestExchange 取最新一条", () => {
    const root = tmpRoot("exchange")
    const runId = "req-20260101-000000-bbbb"
    seedRun(root, runId)
    insertExchange(root, { runId, kind: "handoff", fromAgent: "doc-orchestrator", toAgent: "dw-dev", summary: "第一轮", payload: { round: 1 } })
    insertExchange(root, { runId, kind: "handoff", fromAgent: "doc-orchestrator", toAgent: "dw-dev", summary: "第二轮", payload: { round: 2 } })
    const latest = getLatestExchange(root, runId, "handoff")
    expect(latest?.summary).toBe("第二轮")
    expect((latest?.payload as { round: number }).round).toBe(2)
    const db = openReader(root)
    const count = db.prepare("SELECT COUNT(*) AS c FROM exchanges WHERE run_id = ?").get(runId) as { c: number }
    expect(Number(count.c)).toBe(2)
    db.close()
  })
})

describe("usage_messages", () => {
  const tokens = (total: number) => ({ input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total })

  it("重复采集 UPSERT 幂等，不产生重复行", () => {
    const root = tmpRoot("usage")
    const runId = "req-20260101-000000-cccc"
    seedRun(root, runId)
    const message = { runId, sessionId: "s1", messageId: "m1", agent: "doc-writer", tokens: tokens(100), cost: 0.01 }
    upsertUsageMessages(root, "req-doc", [message])
    upsertUsageMessages(root, "req-doc", [{ ...message, tokens: tokens(150), cost: 0.02 }])
    const db = openReader(root)
    const rows = db.prepare("SELECT total_tokens, cost FROM usage_messages WHERE session_id = 's1' AND message_id = 'm1'").all()
    expect(rows).toHaveLength(1)
    expect(Number((rows[0] as { total_tokens: number }).total_tokens)).toBe(150)
    db.close()
  })

  it("usageByAgent 按 agent 聚合（in_run_window=1）", () => {
    const root = tmpRoot("usage-agg")
    const runId = "req-20260101-000000-dddd"
    seedRun(root, runId)
    upsertUsageMessages(root, "req-doc", [
      { runId, sessionId: "s1", messageId: "m1", agent: "doc-writer", tokens: tokens(100), cost: 0.1 },
      { runId, sessionId: "s1", messageId: "m2", agent: "doc-writer", tokens: tokens(50), cost: 0.05 },
      { runId, sessionId: "s2", messageId: "m3", agent: "doc-reviewer", tokens: tokens(30), cost: 0.03 },
      { runId, sessionId: "s2", messageId: "m4", agent: "doc-reviewer", tokens: tokens(10), cost: 0.01, inRunWindow: false },
    ])
    const byAgent = usageByAgent(root, runId)
    expect(byAgent).toHaveLength(2)
    const writer = byAgent.find((row) => row.agent === "doc-writer")
    expect(writer?.messages).toBe(2)
    expect(writer?.total).toBe(150)
    const reviewer = byAgent.find((row) => row.agent === "doc-reviewer")
    expect(reviewer?.total).toBe(30)
  })
})

describe("deliverables", () => {
  function seedWithDeliverable(root: string, runId: string, docPath: string, body: string): void {
    seedRun(root, runId)
    recordToolCall(root, {
      runId,
      kit: "req-doc",
      tool: "req-render",
      agent: "doc-writer",
      sessionId: "s1",
      messageId: "m1",
      attempt: 1,
      argsHash: "hash1",
      argBytes: 10,
      args: { runId },
      resultCode: "OK",
      ok: true,
      resultBytes: 100,
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:01.000Z",
      durationMs: 1000,
    })
    upsertUsageMessages(root, "req-doc", [{ runId, sessionId: "s1", messageId: "m1", agent: "doc-writer", tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 }, total: 30 }, cost: 0.3 }])
    insertArtifact(root, { runId, producer: "doc-reviewer", kind: "review", name: "review.json", content: JSON.stringify({ pass: true }) })
    fs.mkdirSync(path.dirname(docPath), { recursive: true })
    fs.writeFileSync(docPath, body, "utf8")
    registerDeliverable(root, { runId, kit: "req-doc", fsPath: docPath, kind: "requirement-doc", title: "销售域", dirName: "销售域" })
  }

  it("登记：hash 与文件一致，汇总快照（tool_calls/usage/verdict）冻结", () => {
    const root = tmpRoot("deliverable")
    const docPath = path.join(root, "doc.md")
    const runId = "req-20260101-000000-eeee"
    seedWithDeliverable(root, runId, docPath, "交付正文")
    const record = getDeliverable(root, docPath)
    expect(record?.contentHash).toBe(sha1File(docPath))
    expect(record?.status).toBe("final")
    expect(record?.usageTokens).toBe(30)
    expect(record?.usageCost).toBeCloseTo(0.3)
    expect(record?.reviewVerdict).toBe("pass")
    expect(verifyDeliverable(root, docPath)).toBe("matched")
  })

  it("新鲜度：内容被改 → mutated；文件被删 → missing；未登记 → unregistered", () => {
    const root = tmpRoot("freshness")
    const docPath = path.join(root, "doc.md")
    const runId = "req-20260101-000000-ffff"
    seedWithDeliverable(root, runId, docPath, "交付正文")
    fs.writeFileSync(docPath, "用户手动修改后的正文", "utf8")
    expect(verifyDeliverable(root, docPath)).toBe("mutated")
    fs.rmSync(docPath)
    expect(verifyDeliverable(root, docPath)).toBe("missing")
    expect(verifyDeliverable(root, path.join(root, "other.md"))).toBe("unregistered")
  })

  it("新 run 交付同一路径：旧行置 superseded，登记与时间线入账", () => {
    const root = tmpRoot("supersede")
    const docPath = path.join(root, "doc.md")
    const runA = "req-20260101-000000-aaaa"
    seedWithDeliverable(root, runA, docPath, "第一版")
    const runB = "req-20260101-000000-bbbb"
    seedWithDeliverable(root, runB, docPath, "第二版")
    const latest = getDeliverable(root, docPath)
    expect(latest?.runId).toBe(runB)
    const db = openReader(root)
    const rows = db.prepare("SELECT run_id, status FROM deliverables WHERE fs_path = ? ORDER BY id").all(docPath)
    expect(rows).toHaveLength(2)
    expect(String((rows[0] as { status: string }).status)).toBe("superseded")
    expect(String((rows[1] as { status: string }).status)).toBe("final")
    const events = db.prepare("SELECT COUNT(*) AS c FROM run_events WHERE type = 'deliverable.registered'").get() as { c: number }
    expect(Number(events.c)).toBe(2)
    db.close()
  })

  it("重命名同步：deliverables/run_states/artifacts 路径一起跟随", () => {
    const root = tmpRoot("rename")
    const oldPath = path.join(root, "old", "doc.md")
    const runId = "req-20260101-000000-cccc"
    seedWithDeliverable(root, runId, oldPath, "正文")
    upsertRunState(root, { runId, kit: "req-doc", state: { docPath: oldPath }, docPath: oldPath })
    insertArtifact(root, { runId, kind: "delivery-map", name: oldPath, content: "{}" })
    fs.mkdirSync(path.dirname(oldPath), { recursive: true })
    const newPath = path.join(root, "new", "renamed.md")
    fs.mkdirSync(path.dirname(newPath), { recursive: true })
    fs.renameSync(oldPath, newPath)
    expect(renameDeliverable(root, oldPath, newPath)).toBe(true)
    expect(getDeliverable(root, newPath)?.runId).toBe(runId)
    expect(getDeliverable(root, oldPath)).toBeNull()
    expect(verifyDeliverable(root, newPath)).toBe("matched")
    expect(getRunState(root, runId, "req-doc")?.docPath).toBe(newPath)
    expect(getLatestArtifact(root, runId, "delivery-map", newPath)?.version).toBe(1)
  })
})

describe("run_events", () => {
  it("里程碑追加，可按 run 回放", () => {
    const root = tmpRoot("events")
    const runId = "req-20260101-000000-dddd"
    seedRun(root, runId)
    insertRunEvent(root, { runId, kit: "req-doc", type: "review.verdict", actor: "doc-reviewer", level: "warn", detail: { pass: false } })
    const db = openReader(root)
    const rows = db.prepare("SELECT type, level FROM run_events WHERE run_id = ? ORDER BY id").all(runId)
    expect(rows.map((row) => String((row as { type: string }).type))).toEqual(["run.created", "review.verdict"])
    expect(String((rows[1] as { level: string }).level)).toBe("warn")
    db.close()
  })
})
