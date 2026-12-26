import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  collectCorpusWorkspace,
  computeCorpusWorkspaceHash,
  isAllowedCorpusPath,
  summarizeCorpusPrecheck,
  type CorpusPrecheckReceipt,
  type CorpusPrecheckResponse,
} from "../../src/core/code/corpus-precheck"
import { evaluateCodeCommitGate } from "../../src/core/code/verification"
import { VdsStore } from "../../src/core/vds/store"
import { fingerprint } from "../../src/core/vds/fingerprint"
import { workspaceLayout } from "../../src/sdk/workspace"

let root: string

function write(rel: string, content: string): void {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, "utf8")
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-precheck-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function seedWorkspace(): void {
  write("docs/olist/notes.md", "# notes\n")
  write("docs/olist/olist_数仓设计.md", "# 设计\n")
  write("ddl/hive/olist_dwd/dwd_order.sql", "-- ddl\n")
  write("sql/hive/dwd/dwd_order.sql", "SELECT a FROM olist_dwd.dwd_order WHERE dt = '${dt}';")
  write("sql/hive/order_quality/q_order.sql", "-- @quality: q_order type=NOT_NULL target=olist_dwd.dwd_order fields=a\nSELECT COUNT(*) AS abnormal_cnt FROM olist_dwd.dwd_order WHERE dt = '${dt}' AND a IS NULL;")
  write("functions/hive/custom_fn.sql", "-- function\n")
  write("sql/not_engine/ignored.sql", "-- should be filtered\n")
  write("ddl/notes.txt", "ignored\n")
}

function baseGateInput(overrides?: Partial<Parameters<typeof evaluateCodeCommitGate>[0]>) {
  return {
    file: "sql/hive/dwd/dwd_order.sql",
    contentHash: "h1",
    filePublish: 12,
    pinnedPublishVersion: 12,
    records: [
      { file: "sql/hive/dwd/dwd_order.sql", kind: "dryrun" as const, ok: true, verified: true, contentHash: "h1", recordedAt: "t" },
      { file: "sql/hive/dwd/dwd_order.sql", kind: "test" as const, ok: true, verified: true, contentHash: "h1", rows: 1, recordedAt: "t" },
    ],
    staleEntities: [],
    isQuality: false,
    ...overrides,
  }
}

function validReceipt(overrides?: Partial<CorpusPrecheckReceipt>): CorpusPrecheckReceipt {
  return {
    schemaVersion: "corpus-precheck/v1",
    workspaceHash: "sha256:workspace",
    parserVersion: "sqlparse-v3.0.0",
    snapshotHash: "snap",
    status: "OK",
    errorCount: 0,
    warningCount: 0,
    recordedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  }
}

describe("语料收集与工作区哈希", () => {
  it("只收集允许目录/规范引擎；自动选择设计文档；哈希随语料变化", () => {
    seedWorkspace()
    const collection = collectCorpusWorkspace(root)
    expect(collection.files.map((file) => file.path)).toEqual([
      "ddl/hive/olist_dwd/dwd_order.sql",
      "docs/olist/notes.md",
      "docs/olist/olist_数仓设计.md",
      "functions/hive/custom_fn.sql",
      "sql/hive/dwd/dwd_order.sql",
      "sql/hive/order_quality/q_order.sql",
    ])
    expect(collection.designDocPath).toBe("docs/olist/olist_数仓设计.md")
    expect(collection.workspaceHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(collection.workspaceHash).toBe(computeCorpusWorkspaceHash(root))

    const before = collection.workspaceHash
    write("sql/hive/dwd/dwd_order.sql", "SELECT b FROM olist_dwd.dwd_order WHERE dt = '${dt}';")
    expect(computeCorpusWorkspaceHash(root)).not.toBe(before)
  })

  it("显式 paths 仅纳入指定语料但自动补设计文档；非法语料路径拒绝", () => {
    seedWorkspace()
    const subset = collectCorpusWorkspace(root, { paths: ["sql/hive/dwd/dwd_order.sql"] })
    expect(subset.files.map((file) => file.path)).toEqual([
      "docs/olist/olist_数仓设计.md",
      "sql/hive/dwd/dwd_order.sql",
    ])
    expect(subset.designDocPath).toBe("docs/olist/olist_数仓设计.md")
    expect(isAllowedCorpusPath("sql/not_engine/ignored.sql")).toBe(false)
    expect(isAllowedCorpusPath("docs/olist/notes.md")).toBe(true)
    expect(isAllowedCorpusPath("sql/hive/dwd/dwd_order.sql")).toBe(true)

    let thrown: { code?: string } | undefined
    try {
      collectCorpusWorkspace(root, { paths: ["sql/not_engine/ignored.sql"] })
    } catch (error) {
      thrown = error as { code?: string }
    }
    expect(thrown?.code).toBe("E_ARGS")
  })
})

describe("预检诊断摘要", () => {
  it("按错误码/文件聚合、错误优先排序、截断明细并生成回执", () => {
    seedWorkspace()
    const collection = collectCorpusWorkspace(root)
    const response: CorpusPrecheckResponse = {
      parserVersion: "sqlparse-v3.0.0",
      snapshotHash: "snap-1",
      status: "REJECTED",
      resolvedEngine: "hive",
      stats: { metrics: 1 },
      diagnostics: [
        { code: "SQL_UNSUPPORTED_CONSTRUCT", severity: "ERROR", message: "bad union", location: { filePath: "sql/hive/dwd/dwd_order.sql", line: 3, column: 1 } },
        { code: "CLEANING_ON_AGGREGATE_COLUMN", severity: "ERROR", message: "cleaning on aggregate", location: { filePath: "sql/hive/dwd/dwd_order.sql", line: 5, column: 1 } },
        { code: "METRIC_EXPR_UNSUPPORTED", severity: "WARNING", message: "window ref", location: { filePath: "sql/hive/order_quality/q_order.sql", line: 2, column: 1 } },
        { code: "SQL_UNSUPPORTED_CONSTRUCT", severity: "ERROR", message: "bad set op", location: { filePath: "sql/hive/order_quality/q_order.sql", line: 1, column: 1 } },
      ],
    }
    const summary = summarizeCorpusPrecheck(response, collection, { maxDetails: 2 })
    expect(summary.precheckOk).toBe(false)
    expect(summary.errorCount).toBe(3)
    expect(summary.warningCount).toBe(1)
    expect(summary.totalDiagnostics).toBe(4)
    expect(summary.truncated).toBe(true)
    expect(summary.detailsReturned).toBe(2)
    expect(summary.details.every((detail) => detail.severity === "ERROR")).toBe(true)
    expect(summary.byCode.find((entry) => entry.code === "SQL_UNSUPPORTED_CONSTRUCT")).toMatchObject({ errorCount: 2 })
    expect(summary.byCode.find((entry) => entry.code === "CLEANING_ON_AGGREGATE_COLUMN")?.fixHint).toContain("COALESCE")
    expect(summary.byFile.find((entry) => entry.filePath === "sql/hive/dwd/dwd_order.sql")).toMatchObject({ errorCount: 2 })
    expect(summary.receipt).toMatchObject({
      schemaVersion: "corpus-precheck/v1",
      workspaceHash: collection.workspaceHash,
      parserVersion: "sqlparse-v3.0.0",
      status: "REJECTED",
      errorCount: 3,
      warningCount: 1,
    })

    const onlyFile = summarizeCorpusPrecheck(response, collection, {
      filePath: "sql/hive/order_quality/q_order.sql",
      maxDetails: 500,
    })
    expect(onlyFile.details).toHaveLength(2)
    expect(onlyFile.details.every((detail) => detail.filePath === "sql/hive/order_quality/q_order.sql")).toBe(true)
    expect(onlyFile.truncated).toBe(false)
  })
})

describe("提交门禁：语料预检回执", () => {
  it("缺失 / 哈希不匹配 / 预检失败 / parserVersion 不匹配 / 通过", () => {
    expect(evaluateCodeCommitGate(baseGateInput()).ok).toBe(true)

    const missing = evaluateCodeCommitGate(baseGateInput({
      corpusPrecheck: { required: true, workspaceHash: "sha256:workspace", receipt: null },
    }))
    expect(missing.ok).toBe(false)
    expect(missing.issues.map((issue) => issue.code)).toContain("VDS_GATE_CORPUS_PRECHECK_MISSING")

    const stale = evaluateCodeCommitGate(baseGateInput({
      corpusPrecheck: { required: true, workspaceHash: "sha256:changed", receipt: validReceipt() },
    }))
    expect(stale.issues.map((issue) => issue.code)).toContain("VDS_GATE_CORPUS_PRECHECK_FAILED")

    const rejected = evaluateCodeCommitGate(baseGateInput({
      corpusPrecheck: {
        required: true,
        workspaceHash: "sha256:workspace",
        receipt: validReceipt({ status: "REJECTED", errorCount: 1 }),
      },
    }))
    expect(rejected.issues.map((issue) => issue.code)).toContain("VDS_GATE_CORPUS_PRECHECK_FAILED")

    const versionMismatch = evaluateCodeCommitGate(baseGateInput({
      corpusPrecheck: {
        required: true,
        workspaceHash: "sha256:workspace",
        receipt: validReceipt(),
        expectedParserVersion: "sqlparse-v4.0.0",
      },
    }))
    expect(versionMismatch.issues.map((issue) => issue.code)).toContain("VDS_GATE_CORPUS_PRECHECK_FAILED")

    const passed = evaluateCodeCommitGate(baseGateInput({
      corpusPrecheck: { required: true, workspaceHash: "sha256:workspace", receipt: validReceipt() },
    }))
    expect(passed.ok).toBe(true)
    expect(passed.issues).toEqual([])
  })

  it("VdsStore 灰度开启后：SQL 提交缺/错回执被拒，正确回执放行；JVM 代码不要求语料回执", () => {
    const store = new VdsStore({
      layout: workspaceLayout(root),
      corpusPrecheckRequired: () => true,
    })
    const file = "sql/hive/dwd_db/dwd_gate.sql"
    const content = [
      "/*",
      " * @备注: 目标表 dwd_db.dwd_gate：测试",
      " * @引擎: hive",
      " * @依赖: 无",
      " * @程序参数: 无",
      " * @数据源: olist_hive_prod",
      " */",
      "-- @segment header",
      "-- @publish: 12",
      "-- @entity: dwd_db.dwd_gate",
      "-- @layer: dwd",
      "",
      "-- @segment main",
      "SELECT 1;",
    ].join("\n")
    store.newCodeFile(file, content)
    const outline = store.codeOutline(file)
    const main = outline.segments.find((segment) => segment.blockId.endsWith("#main"))!
    const block = store.readBlock(main.blockId)
    const lineIndex = block.lines.findIndex((line) => line.trim() === "SELECT 1;")
    const lineStart = block.lineStart + lineIndex
    store.patchCode(file, [{
      blockId: main.blockId,
      op: "replace",
      lineStart,
      lineEnd: lineStart,
      oldFingerprint: fingerprint(block.lines[lineIndex]!),
      newContent: ["SELECT 2;"],
    }])
    const contentHash = fingerprint(store.readArtifact(file))
    store.recordVerification({ file, kind: "dryrun", ok: true, verified: true, contentHash, recordedAt: "t" })
    store.recordVerification({ file, kind: "test", ok: true, verified: true, contentHash, rows: 1, recordedAt: "t" })

    const reject = (): string[] => {
      try {
        store.commitVersion(file, { author: "agent", publishVersion: 12 })
        return []
      } catch (error) {
        const failure = error as { code?: string; details?: { issues?: Array<{ code: string }> } }
        expect(failure.code).toBe("VDS_COMMIT_GATE_FAILED")
        return (failure.details?.issues ?? []).map((issue) => issue.code)
      }
    }

    expect(reject()).toContain("VDS_GATE_CORPUS_PRECHECK_MISSING")

    store.recordCorpusPrecheckReceipt(validReceipt({ workspaceHash: "sha256:stale" }))
    expect(reject()).toContain("VDS_GATE_CORPUS_PRECHECK_FAILED")

    store.recordCorpusPrecheckReceipt(validReceipt({ workspaceHash: "sha256:workspace", status: "REJECTED", errorCount: 2 }))
    expect(reject()).toContain("VDS_GATE_CORPUS_PRECHECK_FAILED")

    store.recordCorpusPrecheckReceipt(validReceipt({ workspaceHash: computeCorpusWorkspaceHash(root) }))
    const node = store.commitVersion(file, { author: "agent", publishVersion: 12 })
    expect(node.version).toBe(2)
  })
})
