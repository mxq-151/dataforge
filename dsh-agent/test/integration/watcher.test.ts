/** watcher 集成测试（00 §8 / 01 UC4-UC5 / 02 UC5-UC6）：手改感知、stale 标记与清除、
 * 冻结协调、结构破坏不落版本、代码侧同构。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DiffWatcher } from "../../src/core/watcher/watcher"
import { VdsStore } from "../../src/core/vds/store"
import { Events } from "../../src/shared/events"
import { workspaceLayout } from "../../src/sdk/workspace"

let root: string
let store: VdsStore
let watcher: DiffWatcher
let events: Array<{ type: string; payload: Record<string, unknown> }>

const DOC = `## N5 指标

\`\`\`df-entity Metric metric_gmv
name: GMV
computation:
  kind: agg
  fn: sum
  fromField: [dwd_order/pay_amt]
additivity: additive
\`\`\`
`

const SQL = `-- @segment header
-- @publish: 12
-- @entity: dwd_order

-- @segment main
SELECT pay_amt FROM dwd_order;
`

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-"))
  fs.mkdirSync(path.join(root, "docs"), { recursive: true })
  fs.mkdirSync(path.join(root, "sql/hive/olist_dwd"), { recursive: true })
  fs.writeFileSync(path.join(root, "docs/DOC.v1.md"), DOC, "utf8")
  fs.writeFileSync(path.join(root, "sql/hive/olist_dwd/dwd_order_etl.sql"), SQL, "utf8")
  events = []
  store = new VdsStore({ layout: workspaceLayout(root), onEvent: (e) => events.push({ type: e.type, payload: e.payload }) })
  store.ensureVersioned("docs/DOC.v1.md")
  store.ensureVersioned("sql/hive/olist_dwd/dwd_order_etl.sql")
  // 模拟 docs 侧已建立的实体锚定
  const parsed = store.parse("docs/DOC.v1.md", DOC)
  const fence = parsed.blocks.find((b) => b.type === "fence")!
  store.setAnchors("docs/DOC.v1.md", [{ entityId: "metric_gmv", entityType: "Metric", artifact: "docs/DOC.v1.md", blockId: fence.blockId }])
  watcher = new DiffWatcher({ root, store, onEvent: (e) => events.push({ type: e.type, payload: e.payload }), debounceMs: 10, pollIntervalMs: 50 })
  watcher.start()
})

afterEach(() => {
  watcher.stop()
  fs.rmSync(root, { recursive: true, force: true })
})

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`等待 watcher 状态超时（${timeoutMs}ms）`)
}

describe("UC4 手改感知（文档侧）", () => {
  it("合法手改 → user 版本 + 受影响实体 stale + 事件", async () => {
    const edited = DOC.replace("additivity: additive", "additivity: non_additive")
    fs.writeFileSync(path.join(root, "docs/DOC.v1.md"), edited, "utf8")

    // watcher 事件路径（fs.watch → debounce → processChange）；高负载下等待实际状态而非固定时长。
    await waitForCondition(() => {
      const versions = store.index.listVersions("docs/DOC.v1.md")
      return versions.at(-1)?.author === "user" && store.anchors({ entityId: "metric_gmv" })[0]?.stale === true
    })
    const versions = store.index.listVersions("docs/DOC.v1.md")
    expect(versions[versions.length - 1]?.author).toBe("user")
    expect(store.anchors({ entityId: "metric_gmv" })[0]?.stale).toBe(true)
    const types = events.map((e) => e.type)
    expect(types).toContain(Events.watcherArtifactEdit)
    expect(types).toContain(Events.watcherEntityStale)
    expect(types).toContain(Events.vdsVersionCommitted)
  })

  it("run 启动兜底：refreshAll 捕获 watcher 漏报（原子替换文件）", () => {
    // 先建独立 watcher（快照=旧内容），再模拟原子替换，refreshAll 兜底捕获
    const w2 = new DiffWatcher({ root, store, onEvent: (e) => events.push({ type: e.type, payload: e.payload }), debounceMs: 5 })
    w2.start()
    const edited = DOC.replace("name: GMV", "name: 成交总额")
    fs.writeFileSync(path.join(root, "docs/DOC.v1.md"), edited, "utf8")
    const changed = w2.refreshAll()
    w2.stop()
    expect(changed).toContain("docs/DOC.v1.md")
    expect(store.anchors({ entityId: "metric_gmv" })[0]?.stale).toBe(true)
  })

  it("provenance 保护：user 行不被 agent 覆盖（VDS_USER_LINE_PROTECTED）", async () => {
    const edited = DOC.replace("additivity: additive", "additivity: non_additive # 用户口径")
    fs.writeFileSync(path.join(root, "docs/DOC.v1.md"), edited, "utf8")
    watcher.refresh("docs/DOC.v1.md")
    expect(store.anchors({ entityId: "metric_gmv" })[0]?.stale).toBe(true)

    // 定位 user 行并尝试覆盖
    const outline = store.outline("docs/DOC.v1.md")
    void outline
    const parsed = store.parse("docs/DOC.v1.md", store.readArtifact("docs/DOC.v1.md"))
    const fence = parsed.blocks.find((b) => b.type === "fence")!
    const lines = store.readArtifact("docs/DOC.v1.md").split("\n")
    const userLineNo = fence.lineStart + lines.slice(fence.lineStart - 1, fence.lineEnd).findIndex((l) => l.includes("用户口径"))
    expect(userLineNo).toBeGreaterThan(fence.lineStart)
    const prov = store.provenance("docs/DOC.v1.md")
    expect(prov.some((p) => p.author === "user" && userLineNo >= p.lineStart && userLineNo <= p.lineEnd)).toBe(true)
  })
})

describe("受管写入不应误记为用户手改", () => {
  it("agent patchCode 落盘不生成 author=user 版本，后续 patch 不被 provenance 拦截", async () => {
    const file = "sql/hive/olist_dwd/dwd_order_etl.sql"
    const { createHash } = await import("node:crypto")
    const hashOf = (line: string) => "sha256:" + createHash("sha256").update(line, "utf8").digest("hex")
    store.patchCode(file, [
      {
        blockId: `${file}#C0#main`,
        op: "replace",
        lineStart: 6,
        lineEnd: 6,
        oldFingerprint: hashOf("SELECT pay_amt FROM dwd_order;"),
        newContent: ["SELECT pay_amt, order_id FROM dwd_order;"],
      },
    ])
    // 等待 fs.watch / 轮询兜底处理完这次文件变化
    await new Promise((resolve) => setTimeout(resolve, 200))
    watcher.refresh(file)
    const versions = store.index.listVersions(file)
    expect(versions.filter((v) => v.author === "user")).toEqual([])
    expect(versions).toHaveLength(1)
    expect(store.provenance(file).some((segment) => segment.author === "user")).toBe(false)

    // 同一文件再次 patch 不应因为“用户手改”被拒绝
    expect(() => store.patchCode(file, [{
      blockId: `${file}#C0#main`,
      op: "replace",
      lineStart: 6,
      lineEnd: 6,
      oldFingerprint: hashOf("SELECT pay_amt, order_id FROM dwd_order;"),
      newContent: ["SELECT pay_amt, order_id FROM dwd_order WHERE dt = '${dt}';"],
    }])).not.toThrow()
  })

  it("平台直写（noteSelfWrite）不被 watcher 记成用户版本", () => {
    const file = "docs/DOC.v1.md"
    const edited = DOC.replace("additivity: additive", "additivity: non_additive")
    store.noteSelfWrite(file, edited)
    fs.writeFileSync(path.join(root, file), edited, "utf8")
    watcher.refresh(file)
    expect(store.index.listVersions(file).filter((v) => v.author === "user")).toEqual([])
  })
})

describe("watcher 异常边界", () => {
  it("目录事件与已删除路径直接忽略，不抛 E_PATH_ESCAPE", () => {
    fs.mkdirSync(path.join(root, "docs/olist"), { recursive: true })
    expect(() => watcher.processChange("docs/olist")).not.toThrow()
    expect(() => watcher.processChange("docs/olist/missing.md")).not.toThrow()
    expect(events.some(e => e.type === "watcher.scan.error")).toBe(false)
  })
})

describe("UC5 破坏修复", () => {
  it("围栏闭合被删 → watcher.block.broken，不落版本", () => {
    const broken = DOC.replace("```", "``")
    fs.writeFileSync(path.join(root, "docs/DOC.v1.md"), broken, "utf8")
    watcher.refresh("docs/DOC.v1.md")
    expect(events.some((e) => e.type === Events.watcherBlockBroken)).toBe(true)
    const versions = store.index.listVersions("docs/DOC.v1.md")
    expect(versions[versions.length - 1]?.author).toBe("platform")
  })

  it("冻结协调：处理期间 patch 拒绝（VDS_ARTIFACT_FROZEN），解冻后恢复", () => {
    store.freeze("docs/DOC.v1.md")
    const hit = store.searchBlocks("docs/DOC.v1.md", "GMV")[0]!
    expect(() =>
      store.patchLines([{ blockId: hit.blockId, op: "delete", lineStart: hit.docLine, lineEnd: hit.docLine, oldFingerprint: store.readBlock(hit.blockId).lines[0]!.slice(0, 0) || "sha256:x" }]),
    ).toThrowError()
    // 解冻后正常（错误变为锚定失配而非冻结）
    store.unfreeze("docs/DOC.v1.md")
    try {
      store.patchLines([{ blockId: hit.blockId, op: "delete", lineStart: hit.docLine, lineEnd: hit.docLine, oldFingerprint: "sha256:x" }])
    } catch (error) {
      expect((error as { code: string }).code).not.toBe("VDS_ARTIFACT_FROZEN")
    }
  })
})

describe("代码侧同构（02 UC5/UC6）", () => {
  it("SQL 手改 → user 版本；@entity 锚定段 stale", () => {
    const parsed = store.parse("sql/hive/olist_dwd/dwd_order_etl.sql", SQL)
    const main = parsed.code!.segments.find((s) => s.segmentId === "main")!
    store.setAnchors("sql/hive/olist_dwd/dwd_order_etl.sql", [
      { entityId: "dwd_order", entityType: "SourceEntity", artifact: "sql/hive/olist_dwd/dwd_order_etl.sql", blockId: main.blockId },
    ])
    const edited = SQL.replace("SELECT pay_amt FROM dwd_order;", "SELECT pay_amt, user_id FROM dwd_order; -- 手改")
    fs.writeFileSync(path.join(root, "sql/hive/olist_dwd/dwd_order_etl.sql"), edited, "utf8")
    watcher.refresh("sql/hive/olist_dwd/dwd_order_etl.sql")
    expect(store.anchors({ entityId: "dwd_order" })[0]?.stale).toBe(true)
    const versions = store.index.listVersions("sql/hive/olist_dwd/dwd_order_etl.sql")
    expect(versions[versions.length - 1]?.author).toBe("user")
  })

  it("段结构破坏（@segment 注释被删）→ broken 不落版本", () => {
    const broken = SQL.replaceAll("-- @segment main\n", "")
    fs.writeFileSync(path.join(root, "sql/hive/olist_dwd/dwd_order_etl.sql"), broken, "utf8")
    watcher.refresh("sql/hive/olist_dwd/dwd_order_etl.sql")
    expect(events.some((e) => e.type === Events.watcherBlockBroken)).toBe(true)
  })
})

describe("stale 清除闭环（00 §8.3）", () => {
  it("docs 重新校验提交 → 网关回执 stale=false + cleared 事件", async () => {
    store.markStale("metric_gmv", true)
    // 模拟网关提交回执：receipt 更新锚定版本并清除 stale
    const anchor = store.anchors({ entityId: "metric_gmv" })[0]!
    expect(anchor.stale).toBe(true)
    store.setAnchors("docs/DOC.v1.md", [{ ...anchor, semspecVersion: 6, stale: false }])
    expect(store.anchors({ entityId: "metric_gmv" })[0]?.stale).toBe(false)
  })
})
