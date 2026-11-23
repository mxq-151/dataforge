import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { writeTextAtomic } from "../lib/constants"
import { readExistingDoc, mergeChapters, writeDocFiles } from "./doc-files"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-files-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const bodies = {
  1: "**需求编号**：REQ-001",
  2: "### 场景 1：日常经营\n- 分析目的：看趋势",
  3: ["| 指标名称 | 主题域 | 业务定义 | 计算口径 | 过滤条件 | 下钻维度 | 应用场景 |", "|----------|--------|----------|----------|----------|----------|----------|", "| 支付金额 | 交易域 | 定义 | 口径 |  | 时间 | 日报 |"].join("\n"),
  4: "**数据时间范围**：近 3 年",
  5: "**更新频率**：日",
  6: "- 输出方式：看板",
  7: "- 规则类型：非空",
  8: "**优先级**：P0",
  9: "- 暂无",
}

describe("requirement-docs 按域按章文件", () => {
  it("写入域目录下的 9 个章节文件，业务名只写元数据行", () => {
    const result = writeDocFiles(root, "交易域", "订单域", bodies, writeTextAtomic)
    expect(result.files).toHaveLength(9)
    const dir = path.join(root, "requirement-docs/交易域")
    const files = fs.readdirSync(dir).sort()
    expect(files).toEqual([
      "01_需求背景.md",
      "02_可分析场景梳理.md",
      "03_数据指标.md",
      "04_数据范围与加工逻辑.md",
      "05_数据时效要求.md",
      "06_数据输出方式.md",
      "07_质量检查要求.md",
      "08_优先级与验收标准.md",
      "09_待确认问题.md",
    ])
    const chapter1 = fs.readFileSync(path.join(dir, "01_需求背景.md"), "utf8")
    expect(chapter1).toContain("# 交易域 开发需求")
    expect(chapter1).toContain("> 业务名称：订单域")
    const doc = readExistingDoc(root, "订单域", "交易域")
    expect(doc.source).toBe("chapters")
    expect(doc.domain).toBe("交易域")
    expect(doc.businessNameFromDoc).toBe("订单域")
    expect(doc.chaptersPresent).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(doc.metricNames).toEqual(["支付金额"])
  })

  it("按章合并：同名指标不覆盖，不产生重复章节", () => {
    const existing = { 3: bodies[3] }
    const incoming = {
      3: ["| 指标名称 | 主题域 | 业务定义 | 计算口径 | 过滤条件 | 下钻维度 | 应用场景 |", "|----------|--------|----------|----------|----------|----------|----------|", "| 支付金额 | 交易域 | 另一版定义 | 口径 |  | 时间 | 日报 |", "| 退款率 | 交易域 | 定义 | 口径 |  | 时间 | 日报 |"].join("\n"),
    }
    const merged = mergeChapters(incoming, existing)
    expect(merged.mode).toBe("merged")
    expect(merged.conflicts).toHaveLength(1)
    expect(merged.bodies[3]).toContain("| 支付金额 | 交易域 | 定义 |")
    expect(merged.bodies[3]).not.toContain("另一版定义")
    expect(merged.bodies[3]?.match(/支付金额/g)).toHaveLength(1)
    expect(merged.bodies[3]).toContain("退款率")
  })

  it("旧单文件只读迁移为章节正文", () => {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    const titles = [
      "需求背景",
      "可分析场景梳理",
      "数据指标",
      "数据范围与加工逻辑",
      "数据时效要求",
      "数据输出方式",
      "质量检查要求",
      "优先级与验收标准",
      "待确认问题",
    ]
    const legacy = [
      "# 订单域 开发需求",
      "",
      ...Object.entries(bodies).flatMap(([id, body], index) => [`## ${id}. ${titles[index]}`, "", body, ""]),
    ].join("\n")
    fs.writeFileSync(path.join(root, "docs/订单域_开发需求.md"), legacy)

    const doc = readExistingDoc(root, "订单域")
    expect(doc.source).toBe("legacy")
    expect(doc.businessNameFromDoc).toBe("订单域")
    expect(doc.chaptersPresent).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(doc.metricNames).toEqual(["支付金额"])
  })
})
