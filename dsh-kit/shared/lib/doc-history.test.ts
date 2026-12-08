import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  diffDocuments,
  latestDistinctVersion,
  recordDocVersion,
  summarizeAgainstHistory,
} from "./doc-history"

describe("文档历史与差异", () => {
  it("diffDocuments 汇总章节、标识与行级变化", () => {
    const before = [
      "## 1. 文档信息",
      "来源表 table:t/orders",
      "",
      "## 5. 指标定义",
      "| 指标编码 | 指标名称 |",
      "| --- | --- |",
      "| ORDER_GMV | 销售额 |",
      "",
    ].join("\n")
    const after = [
      "## 1. 文档信息",
      "来源表 table:t/orders",
      "",
      "## 5. 指标定义",
      "| 指标编码 | 指标名称 |",
      "| --- | --- |",
      "| ORDER_GMV | 销售额 |",
      "| ORDER_AOV | 客单价 |",
      "",
      "## 6. 数据清洗规则",
      "规则编码：CLN_1",
      "",
    ].join("\n")

    const changes = diffDocuments(before, after)
    expect(changes.sections.map((section) => [section.no, section.status])).toEqual([
      [5, "changed"],
      [6, "added"],
    ])
    expect(changes.ids.added).toContain("ORDER_AOV")
    expect(changes.ids.added).toContain("CLN_1")
    expect(changes.summary).toContain("第 5 章")
    expect(changes.stats.addedLines).toBeGreaterThan(0)
  })

  it("版本快照可回溯上一版并生成变更摘要", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "doc-history-"))
    const docPath = "docs/sales/sales_开发需求.md"
    const v1 = recordDocVersion({ workspace, docPath, content: "## 1. 文档信息\nA\n" })
    const v2 = recordDocVersion({ workspace, docPath, content: "## 1. 文档信息\nB\n" })
    expect(v2.version).toBe(v1.version + 1)

    const previous = latestDistinctVersion({ workspace, docPath, hash: v2.hash })
    expect(previous?.version).toBe(v1.version)
    expect(previous?.content).toContain("A")

    const summary = summarizeAgainstHistory({
      workspace,
      docPath,
      content: "## 1. 文档信息\nC\n",
      recordCurrent: true,
    })
    expect(summary.baseVersion).toBe(v2.version)
    expect(summary.changes.sections[0]).toMatchObject({ no: 1, status: "changed" })
  })

  it("正式交付后多个 checkpoint 不改变 changes 的 delivered baseline", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "doc-history-delivered-"))
    const docPath = "docs/sales/sales_开发需求.md"
    const delivered = recordDocVersion({
      workspace, docPath, content: "## 1. 文档信息\ndelivered\n", kind: "delivered",
    })
    recordDocVersion({ workspace, docPath, content: "## 1. 文档信息\ncheckpoint 1\n" })
    recordDocVersion({ workspace, docPath, content: "## 1. 文档信息\ncheckpoint 2\n" })
    const current = "## 1. 文档信息\nfinal candidate\n"
    const summary = summarizeAgainstHistory({
      workspace, docPath, content: current, recordCurrent: true, delivered: true,
    })
    expect(summary.baseVersion).toBe(delivered.version)
    expect(summary.changes.stats.beforeHash).toBe(delivered.hash)

    const nextDelivered = latestDistinctVersion({
      workspace,
      docPath,
      hash: recordDocVersion({ workspace, docPath, content: current, kind: "delivered" }).hash,
      baseline: "delivered",
    })
    expect(nextDelivered?.version).toBe(delivered.version)
  })

  it("旧 meta 没有 kind 时不把最近中间稿当正式交付基线", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "doc-history-legacy-"))
    const docPath = "docs/sales/legacy.md"
    const v1 = recordDocVersion({ workspace, docPath, content: "old" })
    const previous = latestDistinctVersion({ workspace, docPath, hash: v1.hash, baseline: "delivered" })
    expect(previous).toBeNull()
  })
})
