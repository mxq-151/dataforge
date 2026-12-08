import { describe, expect, it } from "vitest"
import fs from "node:fs"
import {
  parseRequirementDocument,
  parseDocument,
  parseMarkdownTables,
  splitMarkdownRow,
} from "../../../theia-ext/src/common/requirement-document"

const METRIC_HEADER = "| 指标编码 | 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 统计粒度 | 时间维度 | 可下钻维度 | 过滤条件 | 数据来源 | 单位 | 精度 | 负责人 |"
const METRIC_ROW = "| M001 | 销售额 | 支付金额 | sales | SUM(amount) | 天 | dt | 区域 | 1=1 | orders | 元 | 2位 | 张三 |"

describe("shared requirement document model", () => {
  it("保留重复章/子章节边界和原始行号", () => {
    const text = [
      "## 5. 指标定义",
      METRIC_HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      METRIC_ROW,
      "## 8. 设计",
      "### 8.1 子节",
      "内容",
      "## 5. 指标定义（重复）",
    ].join("\n")
    const parsed = parseDocument(text)
    expect(parsed.chapters.map(chapter => chapter.no)).toEqual([5, 8, 5])
    expect(parsed.chaptersByNo.get(5)?.line).toBe(1)
    expect(parsed.chapters[1].text).toContain("### 8.1 子节")
    const table = parsed.chapters[0].tables[0]
    expect(table.headerLine).toBe(2)
    expect(table.rows[0].line).toBe(4)
    expect(table.rows[0].cells[0]).toMatchObject({ value: "M001", index: 0, line: 4 })
  })

  it("定义表与只有编码/核验列的引用表分类不同", () => {
    const text = [
      "## 5. 指标定义",
      METRIC_HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      METRIC_ROW,
      "",
      "| 指标编码 | 核验方式 |",
      "| --- | --- |",
      "| M001 | 血缘核验 |",
    ].join("\n")
    const model = parseRequirementDocument(text)
    expect(model.classifications.map(item => item.classification.role)).toEqual(["definition", "reference"])
    expect(model.entries).toHaveLength(2)
    const reference = model.entries.find(entry => entry.classification.role === "reference")!
    expect(reference.code).toBe("M001")
    expect(reference.fields.caliber).toBeUndefined()
    expect(reference.extraFields["核验方式"]).toBe("血缘核验")
  })

  it("清洗来源表与目标表分别保留，第 8 章来源表不会成为目标表", () => {
    const cleaning = parseRequirementDocument([
      "## 6. 数据清洗规则",
      "| 规则编码 | 阶段 | 动作 | 来源 | 目标表 | 目标字段 | 规则表达式 | 异常处理 | 优先级 | 生效版本 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| C001 | dwd | filter | ods.orders | dwd.orders | order_id | id IS NOT NULL | 告警 | P0 | v1 |",
    ].join("\n"))
    const rule = cleaning.entries[0]
    expect(rule.fields).toMatchObject({
      code: "C001",
      sourceTable: "ods.orders",
      targetTable: "dwd.orders",
      targetFields: "order_id",
    })

    const design = parseRequirementDocument([
      "## 8. 数据模型与数仓分层设计",
      "| 设计编码 | 来源表 | 来源字段 | 目标字段 |",
      "| --- | --- | --- | --- |",
      "| D003 | ods.orders | id | order_id |",
    ].join("\n")).entries[0]
    expect(design.fields.sourceTable).toBe("ods.orders")
    expect(design.fields.table).toBeUndefined()
    expect(design.fields.sourceField).toBe("id")
    expect(design.fields.targetField).toBe("order_id")
  })

  it("旧列表式字段仍进入 labeledEntries，并保留章节行号", () => {
    const model = parseRequirementDocument([
      "## 5. 指标定义",
      "指标编码：M001",
      "指标名称：销售额",
      "计算口径：SUM(amount)",
    ].join("\n"))
    expect(model.entries).toHaveLength(0)
    expect(model.labeledEntries[0]).toMatchObject({
      code: "M001",
      fields: { name: "销售额", caliber: "SUM(amount)" },
      source: { chapter: 5, line: 2 },
    })
  })

  it("表格保留单元格位置、行号和行解析原语", () => {
    const text = [
      "## 5. 指标定义",
      METRIC_HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      METRIC_ROW,
    ].join("\n")
    const tables = parseMarkdownTables(text)
    expect(tables[0].headerLine).toBe(2)
    expect(tables[0].rows[0].line).toBe(4)
    expect(tables[0].rows[0].cells[0]).toMatchObject({ value: "M001", index: 0, line: 4 })
    expect(splitMarkdownRow("| M001 | 销售额 |")).toEqual(["M001", "销售额"])
  })

  it("common 模块不依赖 Node、DSH 或 Theia 浏览器服务", () => {
    const directory = new URL("../../../theia-ext/src/common/requirement-document/", import.meta.url)
    for (const name of fs.readdirSync(directory)) {
      if (!name.endsWith(".ts")) continue
      const source = fs.readFileSync(new URL(name, directory), "utf8")
      expect(source, name).not.toMatch(/from\s+['"](?:node:|@theia|.*dsh-kit)/)
    }
  })
})
