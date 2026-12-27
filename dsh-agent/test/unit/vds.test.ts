/** VDS 单测：patch 协议 / 版本链 / provenance / 用户行保护 / insert 落位 / 代码侧。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { VdsStore } from "../../src/core/vds/store"
import { fingerprint } from "../../src/core/vds/fingerprint"
import { apply } from "../../src/plugins/df-vds"
import { ErrCodes } from "../../src/shared/errors"
import { Events } from "../../src/shared/events"
import { createHost, type TestHost } from "../support/host"
import { workspaceLayout } from "../../src/sdk/workspace"
import type { Patch } from "../../src/shared/model"

let root: string

const DOC = `# 设计文档

## M1 背景

业务背景段落。

## M2 指标

| entityId | name | desc |
|---|---|---|
| metric_gmv | 成交总额 | 订单成交 |

\`\`\`df-entity CleaningVersion cleanver_v1
rules:
  - trim
\`\`\`

尾段。
`

function newStore(): VdsStore {
  return new VdsStore({ layout: workspaceLayout(root) })
}

function writeDoc(content = DOC): string {
  const artifact = "docs/DOC.v1.md"
  fs.mkdirSync(path.join(root, "docs"), { recursive: true })
  fs.writeFileSync(path.join(root, artifact), content, "utf8")
  return artifact
}

function patchOf(partial: Partial<Patch> & Pick<Patch, "blockId" | "op" | "lineStart" | "lineEnd">): Patch {
  return partial
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vds-test-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("块解析与 outline", () => {
  it("解析模块/围栏/表格行/prose 块并生成 outline", () => {
    const store = newStore()
    const artifact = writeDoc()
    const outline = store.outline(artifact)
    expect(outline.modules.map((m) => m.moduleId)).toEqual(["M1", "M2"])
    const m2 = outline.modules[1]!
    expect(m2.blocks.some((b) => b.type === "table-row" && b.entityId === "metric_gmv")).toBe(true)
    const fence = outline.modules[1]!.blocks.find((b) => b.type === "fence")
    expect(fence?.entityType).toBe("CleaningVersion")
    expect(fence?.entityId).toBe("cleanver_v1")
    expect(outline.version).toBe(1)
  })
})

describe("行锚定 patch 协议", () => {
  it("replace：指纹+上下文校验通过后应用", () => {
    const store = newStore()
    const artifact = writeDoc()
    const fence = store.searchBlocks(artifact, "df-entity CleaningVersion")[0]!
    expect(fence).toBeTruthy()
    const block = store.readBlock(fence.blockId)
    const patch = patchOf({
      blockId: fence.blockId,
      op: "replace",
      lineStart: block.lineStart + 1,
      lineEnd: block.lineStart + 2,
      oldFingerprint: fingerprint(block.lines[1]!),
      contextBefore: block.lines[0],
      contextAfter: block.lines[3],
      newContent: ["rules:", "  - lower", "  - trim"],
    })
    const outcomes = store.patchLines([patch], { runId: "run-1" })
    expect(outcomes[0]?.applied).toBe(true)
    const after = store.readBlock(fence.blockId)
    expect(after.lines.join("\n")).toContain("lower")
  })

  it("指纹失配 → VDS_ANCHOR_MISMATCH 并回传当前内容", () => {
    const store = newStore()
    const artifact = writeDoc()
    const hit = store.searchBlocks(artifact, "df-entity")[0]!
    const block = store.readBlock(hit.blockId)
    try {
      store.patchLines([
        patchOf({
          blockId: hit.blockId,
          op: "replace",
          lineStart: block.lineStart + 1,
          lineEnd: block.lineStart + 1,
          oldFingerprint: "sha256:deadbeef",
        }),
      ])
      expect.unreachable()
    } catch (error) {
      const err = error as { code: string; details?: { currentContent?: string[]; currentRange?: [number, number] } }
      expect(err.code).toBe(ErrCodes.VDS_ANCHOR_MISMATCH)
      expect(err.details?.currentContent?.length).toBe(block.lines.length)
      expect(err.details?.currentRange).toEqual([block.lineStart, block.lineEnd])
    }
  })

  it("批量 patch：坐标以应用前状态为基准，降序应用互不干扰", () => {
    const store = newStore()
    const artifact = writeDoc()
    const hits = store.searchBlocks(artifact, "metric_gmv|cleanver_v1")
    expect(hits.length).toBe(2)
    const patches = hits.map((hit) =>
      patchOf({
        blockId: hit.blockId,
        op: "delete",
        lineStart: hit.docLine,
        lineEnd: hit.docLine,
        oldFingerprint: fingerprint(store.readBlock(hit.blockId).lines[0]!),
      }),
    )
    const outcomes = store.patchLines(patches, { runId: "run-1" })
    expect(outcomes.every((o) => o.applied)).toBe(true)
    const text = store.readArtifact(artifact)
    expect(text).not.toContain("metric_gmv")
    expect(text).not.toContain("cleanver_v1")
  })

  it("上下文失配拒绝", () => {
    const store = newStore()
    const artifact = writeDoc()
    const hit = store.searchBlocks(artifact, "metric_gmv")[0]!
    expect(() =>
      store.patchLines([
        patchOf({
          blockId: hit.blockId,
          op: "delete",
          lineStart: hit.docLine,
          lineEnd: hit.docLine,
          oldFingerprint: fingerprint(store.readBlock(hit.blockId).lines[0]!),
          contextAfter: "不存在的下一行",
        }),
      ]),
    ).toThrowError(/contextAfter/)
  })
})

describe("provenance 与用户行保护", () => {
  it("commitVersion 原子化暂存 patch；provenance 重放正确", () => {
    const store = newStore()
    const artifact = writeDoc()
    const hit = store.searchBlocks(artifact, "尾段")[0]!
    store.patchLines(
      [
        patchOf({
          blockId: hit.blockId,
          op: "replace",
          lineStart: hit.docLine,
          lineEnd: hit.docLine,
          oldFingerprint: fingerprint(store.readBlock(hit.blockId).lines[0]!),
          newContent: ["尾段修订。", "新增一行。"],
        }),
      ],
      { runId: "run-1" },
    )
    const node = store.commitVersion(artifact, { author: "agent", runId: "run-1", designDocId: "REQ-1" })
    expect(node.version).toBe(2)
    expect(node.parent).toBe(1)
    expect(node.patches.length).toBe(1)
    expect(node.entitiesCommitted).toEqual([])

    const prov = store.provenance(artifact)
    const agentSegs = prov.filter((p) => p.author === "agent" && p.version === 2)
    expect(agentSegs.map((p) => [p.lineStart, p.lineEnd])).toContainEqual([hit.docLine, hit.docLine + 1])
    // v2 之后暂存区清空
    expect(store.stagingOf(artifact)).toBeUndefined()
    expect(store.commitVersion.bind(store, artifact, {})).toThrowError(/无暂存/)
  })

  it("user 行：无理由 → OVERRIDE_NEEDS_REASON；有理由仍拒绝 USER_LINE_PROTECTED", () => {
    const store = newStore()
    const artifact = writeDoc()
    const hit = store.searchBlocks(artifact, "业务背景段落")[0]!
    const lines = store.readArtifact(artifact).split("\n")
    const lineStart = hit.docLine
    // 模拟 watcher 提交 user 版本
    const edited = [...lines.slice(0, lineStart - 1), "业务背景（用户改过）。", ...lines.slice(lineStart)].join("\n")
    fs.writeFileSync(path.join(root, artifact), edited, "utf8")
    const result = store.commitUserEdit(artifact, lines.join("\n"))
    expect(result.changed).toBe(true)
    expect(result.version?.author).toBe("user")

    const readBack = store.readBlock(hit.blockId)
    const userLine = readBack.lineStart + (lineStart - readBack.lineStart)
    const fingerprintOf = (n: number) => fingerprint(store.readArtifact(artifact).split("\n")[n - 1]!)

    // 无理由
    try {
      store.patchLines([patchOf({ blockId: hit.blockId, op: "delete", lineStart: userLine, lineEnd: userLine, oldFingerprint: fingerprintOf(userLine) })])
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe(ErrCodes.VDS_OVERRIDE_NEEDS_REASON)
    }
    // 有理由仍拒绝
    try {
      store.patchLines([
        patchOf({ blockId: hit.blockId, op: "delete", lineStart: userLine, lineEnd: userLine, oldFingerprint: fingerprintOf(userLine), overrideReason: "口径调整" }),
      ])
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe(ErrCodes.VDS_USER_LINE_PROTECTED)
    }
    // getUserEdits 可见
    const edits = store.getUserEdits(artifact, 1)
    expect(edits.length).toBe(1)
    expect(edits[0]!.patches.length).toBeGreaterThan(0)
  })

  it("用户放行后可覆盖 user 行，并在版本元数据记录 overrideApprovedBy", () => {
    const store = newStore()
    const artifact = writeDoc()
    const hit = store.searchBlocks(artifact, "业务背景段落")[0]!
    const lines = store.readArtifact(artifact).split("\n")
    const lineStart = hit.docLine
    const edited = [...lines.slice(0, lineStart - 1), "业务背景（用户改过）。", ...lines.slice(lineStart)].join("\n")
    fs.writeFileSync(path.join(root, artifact), edited, "utf8")
    store.commitUserEdit(artifact, lines.join("\n"))
    const userLine = store.readBlock(hit.blockId).lineStart
    const fingerprintOf = (n: number) => fingerprint(store.readArtifact(artifact).split("\n")[n - 1]!)
    // 未放行仍拒绝
    expect(() => store.patchLines([
      patchOf({ blockId: hit.blockId, op: "replace", lineStart: userLine, lineEnd: userLine, oldFingerprint: fingerprintOf(userLine), newContent: ["已修订。"], overrideReason: "口径调整" }),
    ])).toThrowError(/VDS_USER_LINE_PROTECTED/)
    // 记录用户放行后允许覆盖，并在提交版本中落 overrideApprovedBy
    const approval = store.approveUserLineOverride(artifact, { approvedBy: "user", reason: "用户确认放行" })
    expect(approval.approvedBy).toBe("user")
    store.patchLines([
      patchOf({ blockId: hit.blockId, op: "replace", lineStart: userLine, lineEnd: userLine, oldFingerprint: fingerprintOf(userLine), newContent: ["已修订。"], overrideReason: "口径调整" }),
    ])
    const node = store.commitVersion(artifact, { author: "agent" })
    expect(node.overrideApprovedBy).toBe("user")
    expect(store.provenance(artifact).some((segment) => segment.author === "agent" && segment.lineStart <= userLine && userLine <= segment.lineEnd)).toBe(true)
  })

  it("commitVersion 拒绝 author=user", () => {
    const store = newStore()
    const artifact = writeDoc()
    expect(() => store.commitVersion(artifact, { author: "user" })).toThrowError(/watcher/)
  })
})

describe("insertModule / insertFence", () => {
  it("插入模块与围栏，块 ID 稳定可寻址", () => {
    const store = newStore()
    const artifact = writeDoc()
    store.insertModule(artifact, { moduleId: "M3", title: "质检", contentLines: ["内容行。"] }, { runId: "run-1" })
    const { blockId } = store.insertFence(
      artifact,
      { module: "M3", entityType: "QualityRule", entityId: "qr_amt_not_null", yamlLines: ["rule: not_null"] },
      { runId: "run-1" },
    )
    expect(blockId).toContain("#M3#fence-")
    const fence = store.readBlock(blockId)
    expect(fence.lines.join("\n")).toContain("not_null")
    const outline = store.outline(artifact)
    expect(outline.modules.map((m) => m.moduleId)).toEqual(["M1", "M2", "M3"])
    const node = store.commitVersion(artifact, { author: "agent" })
    expect(node.blocksChanged.length).toBeGreaterThan(0)
  })
})

describe("merged-v2 章节模块与受管写入版本", () => {
  const MERGED_DOC = [
    "# ORDER 需求与数仓设计文档",
    "",
    "<!-- DATAFORGE_DOC_FORMAT: merged-v2 -->",
    "",
    "## 1. 分析需求",
    "",
    "### 1.1 业务背景与目标",
    "",
    "请描述业务背景、目标和范围边界。",
    "",
    "### 1.4 使用方式",
    "",
    "#### 业务交付对象",
    "",
    "- 暂无",
    "",
    "## 2. 数仓设计",
    "",
    "### 2.1 数仓分层",
    "",
    "（待设计轮定义：调用 docs_designDoc operation=design 提交 layers 与 tableMappings。）",
    "",
    "### 2.2 指标定义",
    "",
    "| 指标编码 | 指标名称 |",
    "| --- | --- |",
    "| m01 | 交易额 |",
    "",
  ].join("\n")

  it("merged-v2 按 ### n.m 章节解析为模块，blockId 基于章节号", () => {
    const store = newStore()
    const artifact = "docs/ORDER/ORDER_数仓设计.md"
    fs.mkdirSync(path.dirname(path.join(root, artifact)), { recursive: true })
    fs.writeFileSync(path.join(root, artifact), MERGED_DOC, "utf8")
    const outline = store.outline(artifact)
    expect(outline.modules.map(module => module.moduleId)).toEqual(["1.1", "1.4", "2.1", "2.2"])
    const section22 = outline.modules.find(module => module.moduleId === "2.2")!
    const row = section22.blocks.find(block => block.type === "table-row" && block.entityId === "m01")!
    expect(row.blockId.startsWith(`${artifact}#2.2#row-`)).toBe(true)
    // 行级 patch 可作用于 merged-v2 托管章节
    const read = store.readBlock(row.blockId)
    const patched = store.patchLines([patchOf({
      blockId: row.blockId,
      op: "replace",
      lineStart: read.lineStart,
      lineEnd: read.lineEnd,
      oldFingerprint: fingerprint(read.lines[0]!),
      newContent: ["| m01 | 交易额（修订） |"],
    })], { runId: "run-doc" })
    expect(patched[0]?.applied).toBe(true)
    expect(store.commitVersion(artifact, { author: "agent" }).version).toBe(2)
  })

  it("appendManagedDocVersion 追加 diff 版本（非 patches=[]）、相同文本不追加，user 行保护与 provenance 正确", () => {
    const store = newStore()
    const artifact = "docs/ORDER/ORDER_数仓设计.md"
    fs.mkdirSync(path.dirname(path.join(root, artifact)), { recursive: true })
    fs.writeFileSync(path.join(root, artifact), MERGED_DOC, "utf8")
    store.ensureVersioned(artifact)
    expect(store.latestVersion(artifact)?.author).toBe("platform")

    // 模拟用户手改 1.1 正文（author=user 版本）
    const userEdited = MERGED_DOC.replace("请描述业务背景、目标和范围边界。", "用户手写的业务背景。")
    fs.writeFileSync(path.join(root, artifact), userEdited, "utf8")
    const committed = store.commitUserEdit(artifact, MERGED_DOC)
    expect(committed.changed).toBe(true)
    expect(committed.version?.author).toBe("user")

    // 受管写入只改 2.2 章节，保留用户行
    const next = userEdited.replace("| m01 | 交易额 |", "| m01 | 成交总额 |")
    // 模拟旧结构残留锚定：受管写入后应清理失效 blockId，由 ensureAnchors 按新结构重建。
    store.setAnchors(artifact, [{ entityId: "m01", entityType: "Metric", artifact, blockId: `${artifact}#M0#row-1` }])
    fs.writeFileSync(path.join(root, artifact), next, "utf8")
    const node = store.appendManagedDocVersion(artifact, userEdited, next, { author: "agent" })
    expect(store.anchors({ artifact })).toEqual([])
    expect(store.ensureAnchors("m01").some(anchor => anchor.artifact === artifact && anchor.blockId.startsWith(`${artifact}#2.2#row-`))).toBe(true)
    expect(node?.version).toBe(3)
    expect(node?.author).toBe("agent")
    expect(node?.patches.length).toBeGreaterThan(0)
    expect(node?.patches.every(patch => (patch.newContent ?? []).length > 0 || patch.op === "delete")).toBe(true)

    // 两文本相同 / 无差异不追加版本
    expect(store.appendManagedDocVersion(artifact, next, next)).toBeUndefined()
    expect(store.latestVersion(artifact)?.version).toBe(3)

    // provenance：用户行仍标记为 user，且行坐标正确
    const lines = store.readArtifact(artifact).split("\n")
    const userLine = lines.findIndex(line => line === "用户手写的业务背景。") + 1
    expect(userLine).toBeGreaterThan(0)
    const prov = store.provenance(artifact)
    expect(prov.some(segment => segment.author === "user" && segment.lineStart <= userLine && userLine <= segment.lineEnd)).toBe(true)
    expect(prov.some(segment => segment.author === "agent" && segment.version === 3 && segment.lineStart <= userLine && userLine <= segment.lineEnd)).toBe(false)

    // user 行保护仍生效
    const hit = store.searchBlocks(artifact, "用户手写的业务背景")[0]!
    const fingerprintOf = fingerprint(lines[userLine - 1]!)
    try {
      store.patchLines([patchOf({ blockId: hit.blockId, op: "replace", lineStart: userLine, lineEnd: userLine, oldFingerprint: fingerprintOf, newContent: ["改掉用户行"] })])
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe(ErrCodes.VDS_OVERRIDE_NEEDS_REASON)
    }
    try {
      store.patchLines([patchOf({ blockId: hit.blockId, op: "replace", lineStart: userLine, lineEnd: userLine, oldFingerprint: fingerprintOf, newContent: ["改掉用户行"], overrideReason: "口径调整" })])
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe(ErrCodes.VDS_USER_LINE_PROTECTED)
    }
  })

  it("hasStagedPatches 反映 staging 状态", () => {
    const store = newStore()
    const artifact = writeDoc()
    expect(store.hasStagedPatches(artifact)).toBe(false)
    const hit = store.searchBlocks(artifact, "尾段")[0]!
    store.patchLines([patchOf({
      blockId: hit.blockId,
      op: "replace",
      lineStart: hit.docLine,
      lineEnd: hit.docLine,
      oldFingerprint: fingerprint(store.readBlock(hit.blockId).lines[0]!),
      newContent: ["尾段修订。"],
    })], { runId: "run-1" })
    expect(store.hasStagedPatches(artifact)).toBe(true)
    store.commitVersion(artifact, { author: "agent" })
    expect(store.hasStagedPatches(artifact)).toBe(false)
  })
})

describe("watcher 路径", () => {
  it("结构破坏检测：围栏未闭合 → broken 不落版本", () => {
    const store = newStore()
    const artifact = writeDoc()
    const prev = store.readArtifact(artifact)
    const broken = prev.replace("```", "``")
    fs.writeFileSync(path.join(root, artifact), broken, "utf8")
    const result = store.commitUserEdit(artifact, prev)
    expect(result.broken?.docLine).toBeGreaterThan(0)
    expect(result.version).toBeUndefined()
    expect(store.latestVersion(artifact)?.version).toBe(1)
  })

  it("冻结期 patch 拒绝 VDS_ARTIFACT_FROZEN", () => {
    const store = newStore()
    const artifact = writeDoc()
    store.freeze(artifact)
    const hit = store.searchBlocks(artifact, "尾段")[0]!
    try {
      store.patchLines([
        patchOf({
          blockId: hit.blockId,
          op: "delete",
          lineStart: hit.docLine,
          lineEnd: hit.docLine,
          oldFingerprint: fingerprint(store.readBlock(hit.blockId).lines[0]!),
        }),
      ])
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe(ErrCodes.VDS_ARTIFACT_FROZEN)
    }
  })
})

describe("代码侧", () => {
  const SQL = `/*
 * @备注: 目标表 dwd_olist_prod.dwd_order：测试
 * @引擎: hive
 * @依赖: 无
 * @程序参数: --dt \${dt}
 * @数据源: olist_hive_prod
 */
-- @segment header
-- @publish: 12
-- @entity: dwd_order
-- @layer: dwd

-- @segment main
SELECT pay_amt FROM dwd_order;
`

  it("codeOutline / patchCode / commitCodeVersion", () => {
    const store = newStore()
    const file = "sql/hive/olist_dwd/dwd_order_etl.sql"
    fs.mkdirSync(path.join(root, "sql/hive/olist_dwd"), { recursive: true })
    fs.writeFileSync(path.join(root, file), SQL, "utf8")
    const outline = store.codeOutline(file)
    expect(outline.broken).toBeUndefined()
    expect(outline.filePublish).toBe(12)
    expect(outline.segments.map((s) => s.blockId.split("#")[2])).toEqual(["header", "main"])

    const main = outline.segments[1]!
    store.patchCode(
      file,
      [
        patchOf({
          blockId: main.blockId,
          op: "replace",
          lineStart: main.lineStart + 1,
          lineEnd: main.lineEnd,
          oldFingerprint: fingerprint(store.readBlock(main.blockId).lines[1]!),
          newContent: ["SELECT pay_amt, order_id FROM dwd_order WHERE dt = '${dt}';"],
        }),
      ],
      { runId: "run-code" },
    )
    // 未提供验证证据时提交门禁拒绝（三绿门）
    try {
      store.commitVersion(file, { author: "agent", runId: "run-code" })
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe(ErrCodes.VDS_COMMIT_GATE_FAILED)
    }
    // @publish 失配同样拒绝
    const contentHash = fingerprint(store.readArtifact(file))
    store.recordVerification({ file, kind: "dryrun", ok: true, verified: true, contentHash, recordedAt: "t" })
    store.recordVerification({ file, kind: "test", ok: true, verified: true, contentHash, rows: 1, recordedAt: "t" })
    try {
      store.commitVersion(file, { author: "agent", runId: "run-code", publishVersion: 13 })
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe(ErrCodes.VDS_COMMIT_GATE_FAILED)
    }
    const node = store.commitVersion(file, { author: "agent", runId: "run-code", publishVersion: 12 })
    expect(node.version).toBe(2)
    expect(node.verification?.filePublish).toBe(12)
    expect(node.verification?.checks.map((check) => check.kind).sort()).toEqual(["dryrun", "test"])
    expect(store.readArtifact(file)).toContain("'${dt}'")
  })

  it("newCodeFile 直接入链", () => {
    const store = newStore()
    const file = "sql/doris/olist_dwd/dwd_x_agg.sql"
    const node = store.newCodeFile(file, SQL, { runId: "r" })
    expect(node.version).toBe(1)
    expect(store.codeOutline(file).segments.length).toBe(2)
  })

  it("代码通道拒绝 markdown / 非代码目录，文档通道拒绝代码工件", () => {
    const store = newStore()
    const doc = writeDoc()
    expect(() => store.readCodeRange(doc, [1, 1])).toThrowError(/E_TOOL_FORBIDDEN/)
    expect(() => store.searchCode(doc, "设计")).toThrowError(/E_TOOL_FORBIDDEN/)
    expect(() => store.codeOutline(doc)).toThrowError(/E_TOOL_FORBIDDEN/)
    expect(() => store.newCodeFile("docs/ORDER/ORDER_数仓设计.md", "# x")).toThrowError(/E_TOOL_FORBIDDEN/)
    expect(() => store.newCodeFile(".vds/evil.sql", SQL)).toThrowError(/E_TOOL_FORBIDDEN/)
    expect(() => store.newCodeFile("sandbox/fixtures/fake.csv", "a\n1")).toThrowError(/E_TOOL_FORBIDDEN/)
    expect(fs.existsSync(path.join(root, "docs/ORDER/ORDER_数仓设计.md"))).toBe(false)
  })
})

describe("索引后端", () => {
  it("node:sqlite 可用时构造 SqliteIndexStore 且版本读写正常", async () => {
    const builtin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite") as
      | { DatabaseSync?: unknown }
      | undefined
    if (typeof builtin?.DatabaseSync !== "function") return // 环境无 node:sqlite 则跳过
    const { SqliteIndexStore } = await import("../../src/core/vds/index-store")
    const file = path.join(root, "index.db")
    const store = new SqliteIndexStore(file, (f) => new (builtin.DatabaseSync as new (file: string) => never)(f) as never)
    store.appendVersion({ artifact: "a.md", version: 1, parent: 0, author: "platform", patches: [], blocksChanged: [], entitiesCommitted: [], contentHash: "x", timestamp: "t" })
    expect(store.latestVersion("a.md")?.version).toBe(1)
    store.freeze("a.md")
    expect(store.isFrozen("a.md")).toBe(true)
    store.replaceAnchors("a.md", [{ entityId: "e1", entityType: "Metric", artifact: "a.md", blockId: "b1", stale: false }])
    expect(store.listAnchors({ entityId: "e1" })[0]?.blockId).toBe("b1")
    store.markStale("e1", true)
    expect(store.listAnchors({ entityId: "e1" })[0]?.stale).toBe(true)
  })
})

describe("df-vds 插件壳", () => {
  it("注册全部 vds.* 工具且事件经 ctx.emit 广播", async () => {
    const host: TestHost = createHost()
    apply(host, { workspaceRoot: root })
    const expected = [
      "vds_readOutline",
      "vds_readBlock",
      "vds_searchBlocks",
      "vds_patchLines",
      "vds_insertModule",
      "vds_insertFence",
      "vds_commitVersion",
      "vds_getUserEdits",
      "vds_codeOutline",
      "vds_readCodeRange",
      "vds_searchCode",
      "vds_patchCode",
      "vds_newCodeFile",
      "vds_commitCodeVersion",
    ]
    for (const tool of expected) expect(host.toolsByName.has(tool)).toBe(true)

    const artifact = writeDoc()
    const outline = (await host.call("vds_readOutline", { artifact })) as { ok: boolean; data?: { version: number } }
    expect(outline.ok).toBe(true)
    expect(outline.data?.version).toBe(1)

    // patch → commit → 事件流
    const hit = store0(host).searchBlocks(artifact, "尾段")[0]!
    await host.call("vds_patchLines", {
      patches: [
        patchOf({
          blockId: hit.blockId,
          op: "delete",
          lineStart: hit.docLine,
          lineEnd: hit.docLine,
          oldFingerprint: fingerprint(store0(host).readBlock(hit.blockId).lines[0]!),
        }),
      ],
    })
    await host.call("vds_commitVersion", { artifact })
    const types = host.events.map((e) => e.type)
    expect(types).toContain(Events.vdsBlockPatched)
    expect(types).toContain(Events.vdsVersionCommitted)
    // events.jsonl 落盘
    const log = fs.readFileSync(path.join(root, ".vds/events.jsonl"), "utf8")
    expect(log).toContain(Events.vdsVersionCommitted)
  })
})

function store0(ctx: unknown): VdsStore {
  return (ctx as Record<string, unknown>).vds as VdsStore
}
