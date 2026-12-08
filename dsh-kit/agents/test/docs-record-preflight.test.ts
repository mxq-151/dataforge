import { describe, expect, it, vi } from "vitest"
import {
  checkRequirementSummaryCompleteness,
  preflightRequirementDocument,
} from "../docs-agent/lib/requirement-preflight"
import { submitRequirementRecordWorkflow } from "../../../theia-ext/src/common/requirement-submission/requirement-record-workflow"
import { buildRequirementModelFromLegacyMarkdown } from "../../../theia-ext/src/common/requirement-model/legacy-markdown-import"
import { sha256Text } from "../../shared/requirement-model/store"

const titles = [
  "文档信息", "业务背景与目标", "数据现状与数据探索", "业务域与主题划分",
  "指标定义", "数据清洗规则", "数据质检规则", "数据模型与数仓分层设计", "交付计划与验收标准",
]

const metric = [
  "指标编码：M001", "指标名称：销售额", "业务含义：支付金额", "所属业务域：sales",
  "计算口径：SUM(amount)", "统计粒度：天", "时间维度：dt", "可下钻维度：区域",
  "过滤条件：status='paid'", "数据来源：orders", "单位：元", "精度：两位", "负责人：张三",
  "proposedId：metric:dw/M001", "状态：拟新增",
]

const cleaning = [
  "规则编码：cln_orders_id_not_null", "阶段：ods", "动作：filter-rows", "来源表：orders",
  "目标表：orders", "目标字段：id", "目标层级：row", "规则表达式：id IS NOT NULL",
  "异常处理：告警", "优先级：P0", "生效版本：v1", "rulesetCode：RS_ORDERS",
  "cleaningVersion：v1", "参数：{\"predicate\":\"id IS NOT NULL\",\"keep\":\"reject\"}",
  "proposedId：cleaning:dw/cln_orders_id_not_null", "状态：拟新增",
]

const quality = [
  "质检规则编码：q_orders_id_not_null", "规则类型：NOT_NULL", "目标：orders.id", "严重级别：error",
  "规则表达式：id IS NOT NULL", "处理方式：阻断", "触发方式：on-load", "负责人：李四",
  "proposedId：quality:dw/q_orders_id_not_null", "状态：拟新增",
]

function document(overrides: { metric?: string[]; cleaning?: string[]; quality?: string[] } = {}): string {
  const bodies: Record<number, string> = {
    1: "文档信息", 2: "背景", 3: "现状", 4: "业务域 sales",
    5: (overrides.metric ?? metric).join("\n"),
    6: (overrides.cleaning ?? cleaning).join("\n"),
    7: (overrides.quality ?? quality).join("\n"),
    8: "ODS/DWD/DWS 来源 粒度 分区 调度 M001 cln_orders_id_not_null q_orders_id_not_null",
    9: "验收",
  }
  return titles.map((title, index) => `## ${index + 1}. ${title}\n${bodies[index + 1]}`).join("\n")
}

function gateway() {
  const record = {
    filePath: "docs/sales/sales_开发需求.md", reqVersion: 1, reqStatus: 0, reqContent: "",
    indicators: [], cleaningRules: [], qualityRules: [],
  }
  return {
    open: vi.fn(async () => ({ record, changed: false })),
    saveDraft: vi.fn(async () => ({ record: { ...record, reqVersion: 2 }, changed: true })),
    validate: vi.fn(async () => ({ filePath: record.filePath, reqVersion: 2, reqStatus: 0, passed: true, issues: [] })),
    removalImpact: vi.fn(async () => ({ removedCount: 0, assets: [], deletable: true, confirmationRequired: false })),
    publish: vi.fn(async () => ({ ...record, reqStatus: 1, reqVersion: 3 })),
    submitProposals: vi.fn(async () => []),
  }
}

describe("docs requirement record preflight", () => {
  it("合法指标/清洗/质检可映射；三类缺失稳定 ID 分别阻断", () => {
    expect(preflightRequirementDocument(document()).ok).toBe(true)

    const missingMetricId = preflightRequirementDocument(document({
      metric: metric.filter((line) => !line.startsWith("proposedId")),
    }))
    expect(missingMetricId.ok).toBe(false)
    expect(missingMetricId.issues.some((issue) => issue.itemType === "indicators" && issue.code === "missing-stable-id")).toBe(true)

    const missingCleaningId = preflightRequirementDocument(document({
      cleaning: cleaning.filter((line) => !line.startsWith("proposedId")),
    }))
    expect(missingCleaningId.ok).toBe(false)
    expect(missingCleaningId.issues.some((issue) => issue.itemType === "cleaningRules" && issue.code === "missing-stable-id")).toBe(true)

    const missingQualityId = preflightRequirementDocument(document({
      quality: quality.filter((line) => !line.startsWith("proposedId")),
    }))
    expect(missingQualityId.ok).toBe(false)
    expect(missingQualityId.issues.some((issue) => issue.itemType === "qualityRules" && issue.code === "missing-stable-id")).toBe(true)
  })

  it("清洗参数/动作和质检 remediation 与 targetLevel 使用同一映射语义", () => {
    const missingParams = preflightRequirementDocument(document({
      cleaning: cleaning.filter((line) => !line.startsWith("参数")),
    }))
    expect(missingParams.ok).toBe(false)
    expect(missingParams.issues.some((issue) => /缺少必填参数/.test(issue.message))).toBe(true)

    const invalidAction = preflightRequirementDocument(document({
      cleaning: cleaning.map((line) => line.startsWith("动作：") ? "动作：not-an-action" : line),
    }))
    expect(invalidAction.ok).toBe(false)
    expect(invalidAction.issues.some((issue) => issue.code === "invalid-semantics" && /action=/.test(issue.message))).toBe(true)

    const invalidRemediation = preflightRequirementDocument(document({
      quality: quality.map((line) => line.startsWith("处理方式：") ? "处理方式：unknown-action" : line),
    }))
    expect(invalidRemediation.ok).toBe(false)
    expect(invalidRemediation.issues.some((issue) => /remediation.action/.test(issue.message))).toBe(true)

    // 精确别名“目标层级=row”不能被“目标”抢走，也不能因存在目标字段而改判 field。
    expect(preflightRequirementDocument(document()).ok).toBe(true)
  })

  it("submit 预检失败时 gateway 零调用", async () => {
    const api = gateway()
    const markdown = document({ quality: quality.filter((line) => !line.startsWith("proposedId")) })
    const result = await submitRequirementRecordWorkflow({
      filePath: "docs/sales/sales_开发需求.md",
      document: markdown,
      requirementModel: buildRequirementModelFromLegacyMarkdown(markdown, sha256Text(markdown)),
      gateway: api,
    })
    expect(result.ok).toBe(false)
    for (const fn of Object.values(api)) expect(fn).not.toHaveBeenCalled()
  })

  it("摘要必须覆盖当前文档全部编码并拒绝空/部分/额外/重复声明", () => {
    const preflight = preflightRequirementDocument(document())
    const documentCodes = {
      metricCodes: ["M001"],
      cleaningRuleCodes: ["cln_orders_id_not_null"],
      qaRuleCodes: ["q_orders_id_not_null"],
    }
    const full = preflight.summary
    expect(checkRequirementSummaryCompleteness({ declared: full, actual: full, documentCodes })).toEqual([])
    expect(checkRequirementSummaryCompleteness({ declared: {}, actual: full, documentCodes }).join("\n")).toContain("metrics:missing")
    expect(checkRequirementSummaryCompleteness({
      declared: { ...full, metrics: [] }, actual: full, documentCodes,
    }).join("\n")).toContain("count-mismatch")
    expect(checkRequirementSummaryCompleteness({
      declared: { ...full, qaRules: [] }, actual: full, documentCodes,
    }).join("\n")).toMatch(/missing-codes:q_orders_id_not_null/i)
    expect(checkRequirementSummaryCompleteness({
      declared: { ...full, metrics: [...full.metrics, { code: "M999" }] }, actual: full, documentCodes,
    }).join("\n")).toContain("unknown-codes:M999")
  })
})
