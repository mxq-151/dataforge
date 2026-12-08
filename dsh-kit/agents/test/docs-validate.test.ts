import { describe, expect, it } from "vitest"
import { DOC_CHAPTERS } from "../docs-agent/tools/build-outline"
import { sliceChapters, validateDocument } from "../docs-agent/tools/validate"

const CH5 = [
  "指标编码：M001",
  "指标名称：销售额",
  "业务含义：支付成功的订单金额",
  "所属业务域：sales",
  "计算口径：SUM(amount)",
  "统计粒度：天",
  "时间维度：order_date",
  "可下钻维度：order_date、sales",
  "过滤条件：status='paid'",
  "数据来源：sales.orders",
  "单位：元",
  "精度：两位小数",
  "负责人：张三",
].join("\n")

const CH6 = [
  "规则编码：C001",
  "阶段：ods",
  "动作：去重",
  "目标：sales.orders.order_id",
  "规则表达式：ROW_NUMBER()=1",
  "异常处理：保留最新",
  "优先级：1",
  "生效版本：v1",
].join("\n")

const CH7 = [
  "质检规则编码：Q001",
  "规则类型：非空",
  "目标：sales.orders.order_id",
  "严重级别：error",
  "规则表达式：order_id IS NOT NULL",
  "处理方式：阻断",
  "负责人：李四",
].join("\n")

const CH8 = [
  "分层：ODS/DWD/DWS/ADS",
  "表设计：dwd_orders",
  "字段来源映射：sales.orders → dwd_orders",
  "粒度：order_id",
  "分区：按天",
  "调度依赖：ods_orders → dwd_orders",
].join("\n")

const DEFAULT_BODIES: Record<number, string> = { 5: CH5, 6: CH6, 7: CH7, 8: CH8 }

/** 组装 9 章文档；override 按章节号替换该章正文。 */
function doc(overrides: Record<number, string> = {}, extraMetrics = 0): string {
  const metricBlock = extraMetrics > 0
    ? Array.from({ length: extraMetrics }, (_, i) => CH5.replace("M001", `M00${i + 2}`)).join("\n")
    : ""
  return DOC_CHAPTERS.map((chapter) => {
    let body = overrides[chapter.no] ?? DEFAULT_BODIES[chapter.no] ?? "（略）"
    if (chapter.no === 5 && metricBlock) body = `${body}\n${metricBlock}`
    return `## ${chapter.no}. ${chapter.title}\n${body}`
  }).join("\n")
}

describe("按章切片校验", () => {
  it("第 5 章出现 NEW_ 等临时标记时失败", () => {
    const result = validateDocument(doc({ 5: `${CH5}\n指标编码：NEW_ORDER_DAILY_GMV` }))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.code === "E_METRIC_CODE_TEMP")).toBe(true)
  })

  it("字段齐全且写在对应章节内时通过；条目计数按章内锚点统计", () => {
    const result = validateDocument(doc({}, 2))
    expect(result.ok).toBe(true)
    expect(result.chapterCount).toBe(9)
    expect(result.metricCount).toBe(3)
    expect(result.cleaningRuleCount).toBe(1)
    expect(result.qaRuleCount).toBe(1)
  })

  it("同章多张表出现相同指标编码时只计一次", () => {
    const table = [
      "| 指标编码 | 说明 |",
      "| --- | --- |",
      "| M001 | 定义表 |",
      "| M002 | 定义表 |",
    ].join("\n")
    const verify = ["| 指标编码 | 核验方式 |", "| --- | --- |", "| M001 | 血缘 |", "| M002 | 血缘 |"].join("\n")
    const result = validateDocument(doc({ 5: `${CH5}\n${table}\n${verify}` }))
    expect(result.metricCount).toBe(2)
    expect(result.metricCodes).toEqual(["M001", "M002"])
  })

  it("表格规则按数据行计数，不再把多行规则误报成 1 条", () => {
    const header = "| 规则编码 | 阶段 | 动作 | 目标 | 规则表达式 | 异常处理 | 优先级 | 生效版本 |"
    const separator = "| --- | --- | --- | --- | --- | --- | --- | --- |"
    const rows = Array.from(
      { length: 11 },
      (_, i) =>
        `| CLN-${String(i + 1).padStart(3, "0")} | ODS→DWD | 过滤 | ods_orders.order_id | 非空 | 告警 | P0 | v1.0 |`,
    )
    const result = validateDocument(doc({ 6: [header, separator, ...rows].join("\n") }))
    expect(result.cleaningRuleCount).toBe(11)
    expect(result.cleaningRuleCodes).toEqual(rows.map((_, i) => `CLN-${String(i + 1).padStart(3, "0")}`))
    expect(result.issues.some((issue) => issue.code === "E_CLEANING_EMPTY")).toBe(false)
  })

  it("字段写错章节会被拦截（全文 includes 的旧语义不再放行）", () => {
    // 指标内容被写到第 2 章；第 5 章只剩占位 → 第 5 章缺全部字段且指标为空。
    const misplaced = doc({ 2: CH5, 5: "（略）" })
    const result = validateDocument(misplaced)
    expect(result.ok).toBe(false)
    expect(result.metricCount).toBe(0)
    const fieldIssue = result.issues.find((issue) => issue.code === "E_METRIC_FIELD")
    expect(fieldIssue?.chapter).toBe(5)
    expect(fieldIssue?.message).toContain("缺少字段")
    expect(result.issues.some((issue) => issue.code === "E_METRIC_EMPTY" && issue.chapter === 5)).toBe(true)
  })

  it("清洗字段写错章节 → E_CLEANING_FIELD 定位第 6 章", () => {
    const result = validateDocument(doc({ 6: "（略）", 9: `交付内容：详见下\n${CH6}` }))
    expect(result.ok).toBe(false)
    expect(result.cleaningRuleCount).toBe(0)
    const fieldIssue = result.issues.find((issue) => issue.code === "E_CLEANING_FIELD")
    expect(fieldIssue?.chapter).toBe(6)
    expect(result.issues.some((issue) => issue.code === "E_CLEANING_EMPTY" && issue.chapter === 6)).toBe(true)
  })

  it("第 8 章缺 ODS/DWD/DWS 分层 → E_DESIGN_LAYER 判失败", () => {
    const result = validateDocument(doc({ 8: "表设计：dwd_orders，字段直接从明细表取。" }))
    expect(result.ok).toBe(false)
    const layer = result.issues.find((issue) => issue.code === "E_DESIGN_LAYER")
    expect(layer?.chapter).toBe(8)
    expect(layer?.severity).toBe("error")
  })

  it("第 8 章分层齐全但缺来源/分区/调度 → 仅 warning 不阻断", () => {
    const result = validateDocument(doc({ 8: "分层：ODS/DWD/DWS\n表设计：dwd_orders" }))
    expect(result.ok).toBe(true)
    const warnings = result.issues.filter((issue) => issue.code === "W_DESIGN_ELEMENT")
    expect(warnings.length).toBeGreaterThanOrEqual(3)
    expect(warnings.every((issue) => issue.chapter === 8 && issue.severity === "warning")).toBe(true)
  })

  it("质检核心字段和编码缺失为 error，处理方式/负责人缺失仅 warning", () => {
    const incomplete = validateDocument(doc({ 7: "规则类型：非空" }))
    expect(incomplete.ok).toBe(false)
    const core = incomplete.issues.filter(
      (issue) => issue.chapter === 7 && ["E_QA_FIELD", "E_QA_EMPTY"].includes(issue.code) &&
        !/处理方式|负责人/.test(issue.message),
    )
    expect(core.length).toBeGreaterThan(0)
    expect(core.every((issue) => issue.severity === "error")).toBe(true)
    expect(incomplete.issues.some((issue) => issue.code === "E_QA_FIELD" && /处理方式|负责人/.test(issue.message) && issue.severity === "warning")).toBe(true)

    const optional = validateDocument(doc({
      7: ["质检规则编码：Q001", "规则类型：非空", "目标：orders.id", "严重级别：error", "规则表达式：id IS NOT NULL"].join("\n"),
    }))
    expect(optional.ok).toBe(true)
    const warnings = optional.issues.filter((issue) => issue.code === "W_QA_ROW_FIELD")
    expect(warnings.length).toBe(1)
    expect(warnings[0].severity).toBe("warning")
  })

  it("sliceChapters：`## 8.1` 子编号不切新章，切片含标题行", () => {
    const slices = sliceChapters(doc({ 8: "## 8.1 分层设计\nODS/DWD/DWS\n## 8.2 表设计\n来源映射" }))
    expect([...slices.keys()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    const ch8 = slices.get(8) ?? ""
    expect(ch8).toContain("## 8. 数据模型与数仓分层设计")
    expect(ch8).toContain("## 8.2 表设计")
    // ch8 的设计要素检查在子编号小节内仍能命中。
    const result = validateDocument(doc({
      8: `## 8.1 分层设计\nODS/DWD/DWS/ADS，来源映射、粒度、分区与调度依赖齐备\n${resultCodes()}`,
    }))
    expect(result.ok).toBe(true)
  })
})

function resultCodes(): string {
  return ["M001", "C001", "Q001"].join("、")
}

describe("固定章节顺序与真实数据行", () => {
  it("重复第 5 章、额外第 10 章、改标题和乱序全部失败", () => {
    const valid = doc()
    const duplicated = `${valid}\n## 5. 指标定义\n${CH5}`
    const extra = `${valid}\n## 10. 附录\n不应存在`
    const renamed = valid.replace("## 5. 指标定义", "## 5. 指标口径")
    const reordered = valid
      .replace("## 4. 业务域与主题划分", "## 4x. 业务域与主题划分")
      .replace("## 5. 指标定义", "## 4. 业务域与主题划分")
      .replace("## 4x. 业务域与主题划分", "## 5. 指标定义")
    for (const [document, code] of [
      [duplicated, "E_CHAPTER_DUP"],
      [extra, "E_CHAPTER_EXTRA"],
      [renamed, "E_CHAPTER_5"],
      [reordered, "E_CHAPTER_ORDER"],
    ] as const) {
      const result = validateDocument(document)
      expect(result.ok).toBe(false)
      expect(result.issues.some((issue) => issue.code === code), code).toBe(true)
    }
  })

  it("只有表头/说明文字时不产生条目，空编码行和占位必填值失败", () => {
    const headerOnly = [
      "| 指标编码 | 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 统计粒度 | 时间维度 | 可下钻维度 | 过滤条件 | 数据来源 | 单位 | 精度 | 负责人 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ].join("\n")
    const empty = validateDocument(doc({ 5: headerOnly }))
    expect(empty.ok).toBe(false)
    expect(empty.metricCount).toBe(0)
    expect(empty.metricCodes).toEqual([])
    expect(empty.issues.some((issue) => issue.code === "E_METRIC_EMPTY")).toBe(true)

    const blankCode = validateDocument(doc({ 6: [
      "| 规则编码 | 阶段 | 动作 | 目标 | 规则表达式 | 异常处理 | 优先级 | 生效版本 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "|  | ODS | 去重 | orders.id | id IS NOT NULL | 告警 | P0 | v1 |",
    ].join("\n") }))
    expect(blankCode.ok).toBe(false)
    expect(blankCode.cleaningRuleCount).toBe(0)
    expect(blankCode.issues.some((issue) => issue.code === "E_ROW_CODE_MISSING")).toBe(true)

    const placeholder = validateDocument(doc({ 5: CH5.replace("SUM(amount)", "待确认") }))
    expect(placeholder.ok).toBe(false)
    expect(placeholder.issues.some((issue) => issue.code === "E_ROW_FIELD_MISSING" && issue.message.includes("计算口径"))).toBe(true)
  })
})

describe("交付单一事实源 lint", () => {
  it("版本字段为 error，工具过程与重复问题索引为 warning", () => {
    const document = doc({
      1: "问题索引：\n| 问题编号 | 问题 |\n| --- | --- |\n| Q01 | 字段缺失 |",
      3: "重复索引：\n| 问题编号 | 问题 |\n| --- | --- |\n| Q01 | 字段缺失 |",
      9: "docs-validate() returned truncated=true；publishVersion=123",
    })
    const result = validateDocument(document)
    expect(result.issues.some((issue) => issue.code === "E_PROCESS_VERSION" && issue.severity === "error")).toBe(true)
    expect(result.issues.some((issue) => issue.code === "W_PROCESS_INFO")).toBe(true)
    expect(result.issues.some((issue) => issue.code === "W_DUP_QUESTION_INDEX")).toBe(true)
  })

  it("同一编码后追加只有编码的空定义行不能借前一行通过", () => {
    const header = "| 指标编码 | 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 统计粒度 | 时间维度 | 可下钻维度 | 过滤条件 | 数据来源 | 单位 | 精度 | 负责人 |"
    const separator = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
    const complete = "| M001 | 销售额 | 支付金额 | sales | SUM(amount) | 天 | dt | 区域 | 1=1 | orders | 元 | 2位 | 张三 |"
    const empty = "| M001 |  |  |  |  |  |  |  |  |  |  |  |  |"
    const result = validateDocument(doc({ 5: [header, separator, complete, empty].join("\n") }))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.code === "E_ROW_FIELD_MISSING" && issue.message.includes("M001"))).toBe(true)

    const reference = [
      "| 指标编码 | 核验方式 |",
      "| --- | --- |",
      "| M001 | 血缘核验 |",
    ].join("\n")
    const referenced = validateDocument(doc({ 5: `${CH5}\n${reference}` }))
    expect(referenced.ok).toBe(true)
  })

  it("自然语言发布版本号按 error 处理，生效版本 v1 不误报", () => {
    for (const text of ["发布版本 71 已固定", "publish version 71 not found"]) {
      const result = validateDocument(doc({ 9: text }))
      expect(result.issues.some((issue) => issue.code === "E_PROCESS_VERSION"), text).toBe(true)
    }
    expect(validateDocument(doc({ 6: CH6 })).issues.some((issue) => issue.code === "E_PROCESS_VERSION")).toBe(false)
  })

  it("同一含版本信息文档重复校验结果稳定，不因全局正则 lastIndex 漏报", () => {
    const document = doc({ 9: "publishVersion=12345" })
    for (let index = 0; index < 3; index += 1) {
      const result = validateDocument(document)
      expect(result.issues.some((issue) => issue.code === "E_PROCESS_VERSION"), `run ${index}`).toBe(true)
    }
  })

  it("指标/规则未在第 8 章落位时 warning，引用编码后消除", () => {
    const missing = validateDocument(doc({ 8: "分层 ODS/DWD/DWS，来源、粒度、分区、调度见设计。" }))
    expect(missing.issues.some((issue) => issue.code === "W_DESIGN_REQUIREMENT_LANDING")).toBe(true)
    const landed = validateDocument(doc({ 8: `分层 ODS/DWD/DWS，来源、粒度、分区、调度见设计。\n${resultCodes()}` }))
    expect(landed.issues.some((issue) => issue.code === "W_DESIGN_REQUIREMENT_LANDING")).toBe(false)
  })
})
