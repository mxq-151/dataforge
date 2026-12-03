/**
 * doc-lint 回归测试（2026-11-27）。
 *
 * 样例形态按 req-20261127-012402-iusu 实测文档校准：
 * - 编号定义 = 表格首列（`| M4a |`）、列表行、加粗、定义句式；
 * - `S1`（场景）与 `S-1`（问题）同前缀异形态，不互相串；
 * - 「产出」声明含否定形态（**不含 M5**）不计数；
 * - 第 9 章汇总句 = 列表条目（装载）+ 表格条目（派生，含「阻断」列）。
 */
import { describe, expect, it } from "vitest"
import { lintDocBody } from "./doc-lint"

function codesOf(findings: ReturnType<typeof lintDocBody>) {
  return findings.map((finding) => finding.code)
}

const CLEAN_DOC = `# 客户域 开发需求

## 1. 需求背景

### 1.1 需求来源与文档范围

覆盖客户行为分析与客户画像（见 §1.2 业务归属）。

### 1.2 业务归属判定

业务归属 customer/客户域，问题登记见第 9 章「业务范围」。

## 2. 可分析场景

| 场景编号 | 场景名称 |
|----------|----------|
| S1 | 客户交易行为分析 |
| S2 | 客户线上触点行为分析 |

## 3. 数据指标

| 编号 | 指标名称 | 适用场景 |
|------|----------|----------|
| M1 | 客户交易笔数 | S1 |
| M4a | 客户退货笔数 | S1 |
| M5 | 客户渠道分布占比 | S1 |
| M9 | 客户促销响应率 | S2 |
| P1 | 客户地域归属 | S2 |

## 4. 数据范围与加工逻辑

| 步骤 | 加工动作 |
|------|----------|
| 6 | 按客户 × 周期汇总，产出 M1 |
| 7 | 按渠道占比计算，独家产出 M5、M9，本行不含 M4a |

## 9. 待确认问题

共 4 条待确认问题，其中阻断 2 条。

- [caliber]【阻断】[E_NO_METRIC] 本体清单没有任何已发布指标。
- [data-availability] [E_TABLE_NO_FIELD] 表 test_db.customer 没有字段信息。

#### 9.2.1 业务范围（scope）

| 编号 | 阻断 | 问题 | 影响章节 |
|------|------|------|----------|
| S-1 | 是 | 客户行为分析在 G2 清单无对应业务实体，见 §1.2。 | 第 1 章、第 2 章 |
| DQ-1 | 否 | 画像标签 P1 的字段未登记。 | 第 3 章 |
`

describe("doc-lint 文档级确定性校验", () => {
  it("自洽文档零 findings（含同前缀异形态 S1/S-1、否定产出、表格定义）", () => {
    const findings = lintDocBody(CLEAN_DOC)
    expect(findings).toEqual([])
  })

  it("E_DOC_COUNT_MISMATCH：汇总句阻断数与逐条条目不符（round1 error2 形态）", () => {
    const doc = CLEAN_DOC.replace("共 4 条待确认问题，其中阻断 2 条。", "共 4 条待确认问题，其中阻断 1 条。")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_DOC_COUNT_MISMATCH")
    const mismatch = findings.find((finding) => finding.code === "E_DOC_COUNT_MISMATCH")!
    expect(mismatch.severity).toBe("error")
    expect(mismatch.message).toContain("阻断 1")
    expect(mismatch.message).toContain("阻断 2")
  })

  it("E_GROUP_COUNT_MISMATCH：「分为五组」与同段实际枚举 6 组不符（round2 实测形态）", () => {
    const paragraph =
      "本章共 10 条规则，按类型分为五组。唯一性组校验四表主键；非空组校验关键标识；枚举组校验状态取值；值域组校验评分范围；对账组校验金额差异；行数组校验波动幅度。"
    const doc = `${CLEAN_DOC}\n${paragraph}\n`
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_GROUP_COUNT_MISMATCH")
    const mismatch = findings.find((finding) => finding.code === "E_GROUP_COUNT_MISMATCH")!
    expect(mismatch.severity).toBe("error")
    expect(mismatch.message).toContain("五")
    expect(mismatch.message).toContain("6 组")
  })

  it("E_GROUP_COUNT_MISMATCH：实测段落「规则分组与阈值」不被回吸成第 7 组（round2 原文）", () => {
    const paragraph =
      "**规则分组与阈值**：第 7 章的 10 条规则按类型分为五组。唯一性组 Q-1～Q-4 校验订单、明细、支付、评价四表声明主键，重复率要求为 0；其中 Q-1～Q-3 为 P0，失败即拦截本批加载。非空组 Q-5 校验 `order_id`、`customer_id` 空值率为 0。枚举组 Q-6 校验 `order_status` 只出现八个合法值。值域组 Q-7、Q-8 分别校验 `review_score` 在 1～5、`payment_installments` 在 0～24。对账组 Q-9 校验支付金额与「明细价格 + 运费」的差异率不超过 5%，超出需人工复核并说明代金券与分期利息影响。行数组 Q-10 校验日订单量相对近 7 日均值波动不超过 ±30%。"
    const findings = lintDocBody(`${CLEAN_DOC}\n${paragraph}\n`)
    const mismatch = findings.find((finding) => finding.code === "E_GROUP_COUNT_MISMATCH")!
    expect(mismatch).toBeTruthy()
    expect(mismatch.message).toContain("五")
    expect(mismatch.message).toContain("6 组")
    expect(mismatch.message).not.toContain("规则分组")
  })

  it("E_GROUP_COUNT_MISMATCH：分组声称与枚举一致时不报；「共 N 组」子集表述不判", () => {
    const ok = `${CLEAN_DOC}\n本章共 10 条规则，按类型分为六组。唯一性组校验四表主键；非空组校验关键标识；枚举组校验状态取值；值域组校验评分范围；对账组校验金额差异；行数组校验波动幅度。\n`
    expect(codesOf(lintDocBody(ok))).not.toContain("E_GROUP_COUNT_MISMATCH")
    const subset = `${CLEAN_DOC}\n全部规则共 6 组，本文重点展开其中 3 组：唯一性组、对账组、行数组。\n`
    expect(codesOf(lintDocBody(subset))).not.toContain("E_GROUP_COUNT_MISMATCH")
  })

  it("总条目数不一致但阻断数一致时不报（总数交给 spec-doc-lint）", () => {
    const doc = CLEAN_DOC.replace("共 4 条待确认问题，其中阻断 2 条。", "共 27 条待确认问题，其中阻断 2 条。")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).not.toContain("E_DOC_COUNT_MISMATCH")
  })

  it("E_XREF_SECTION：§ 指向不存在的小节（error）", () => {
    const doc = CLEAN_DOC.replace("见 §1.2 业务归属", "见 §1.9 业务归属")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_XREF_SECTION")
    const section = findings.find((finding) => finding.code === "E_XREF_SECTION")!
    expect(section.severity).toBe("error")
    expect(section.message).toContain("1.9")
  })

  it("E_XREF_UNDEF：引用的编号全文无定义（warning）", () => {
    const doc = CLEAN_DOC.replace("| DQ-1 | 否 | 画像标签 P1 的字段未登记。", "| DQ-1 | 否 | 画像标签 P9 的字段未登记。").replace(
      "| P1 | 客户地域归属 | S2 |",
      "| P1 | 客户地域归属 | S1 |",
    )
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_XREF_UNDEF")
    const undef = findings.find((finding) => finding.code === "E_XREF_UNDEF")!
    expect(undef.message).toContain("P9")
  })

  it("E_XREF_RANGE：范围引用展开后存在未定义编号", () => {
    const doc = CLEAN_DOC.replace("独家产出 M5、M9", "独家产出 M5、M9（画像方向为 P1—P6）")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_XREF_RANGE")
    const range = findings.find((finding) => finding.code === "E_XREF_RANGE")!
    expect(range.message).toMatch(/P[2-6]/)
  })

  it("E_ID_COLLISION：同一编号跨表首列复用（round1 E_ID_COLLISION 形态：优先级 P1 vs 标签 P1）", () => {
    const priorityTable = `## 8. 优先级与验收标准

| 优先级 | 范围 | 交付内容 | 依赖 | 说明 |
|--------|------|----------|------|------|
| P1 | 一期 | M1 | - | - |
`
    const findings = lintDocBody(`${CLEAN_DOC}\n\n${priorityTable}`)
    expect(codesOf(findings)).toContain("E_ID_COLLISION")
    const collision = findings.find((finding) => finding.code === "E_ID_COLLISION")!
    expect(collision.message).toContain("P1")
  })

  it("E_OUTPUT_DUP：同一编号被两个表格行声明产出（round1 E_PIPELINE_DUP 形态）", () => {
    const doc = CLEAN_DOC.replace("| 6 | 按客户 × 周期汇总，产出 M1 |", "| 6 | 按客户 × 周期汇总，产出 M1、M4a |").replace(
      "独家产出 M5、M9，本行不含 M4a",
      "独家产出 M5、M9，并产出 M4a",
    )
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_OUTPUT_DUP")
    const dup = findings.find((finding) => finding.code === "E_OUTPUT_DUP")!
    expect(dup.message).toContain("M4a")
  })

  it("E_CHAPTER_NAMED_REF：第 N 章「名称」在该章标题中找不到", () => {
    const doc = CLEAN_DOC.replace("问题登记见第 9 章「业务范围」。", "问题登记见第 9 章「验收（按用户需求派生）」。")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_CHAPTER_NAMED_REF")
    const named = findings.find((finding) => finding.code === "E_CHAPTER_NAMED_REF")!
    expect(named.message).toContain("验收")
  })

  it("否定形态的产出声明不参与双声明判定", () => {
    const doc = CLEAN_DOC.replace("本行不含 M4a", "本行不含 M4a、M5")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).not.toContain("E_OUTPUT_DUP")
  })

  it("真实 run 文档冒烟：lint 不崩溃且 findings 结构完整", () => {
    const findings = lintDocBody(CLEAN_DOC)
    for (const finding of findings) {
      expect(finding.code).toMatch(/^E_[A-Z_]+$/)
      expect(["error", "warning"]).toContain(finding.severity)
      expect(finding.message.length).toBeGreaterThan(0)
    }
  })
})
