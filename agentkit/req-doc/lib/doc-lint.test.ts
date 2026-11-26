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
| S-1 | 是 | 客户行为分析在 G2 清单无对应业务过程，见 §1.2。 | 第 1 章、第 2 章 |
| DQ-1 | 否 | 画像标签 P1 的字段未登记。 | 第 3 章 |
`

describe("doc-lint 文档级确定性校验", () => {
  it("自洽文档零 findings（含同前缀异形态 S1/S-1、否定产出、表格定义）", () => {
    const findings = lintDocBody(CLEAN_DOC)
    expect(findings).toEqual([])
  })

  it("E_DOC_COUNT_MISMATCH：汇总句计数与逐条条目不符（round1 error2 形态）", () => {
    const doc = CLEAN_DOC.replace("共 4 条待确认问题，其中阻断 2 条。", "共 27 条待确认问题，其中阻断 1 条。")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).toContain("E_DOC_COUNT_MISMATCH")
    const mismatch = findings.find((finding) => finding.code === "E_DOC_COUNT_MISMATCH")!
    expect(mismatch.severity).toBe("error")
    expect(mismatch.message).toContain("27")
    expect(mismatch.message).toContain("4")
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

/**
 * R8/R9 用例形态按 req-20261127-060540-agub 实测定稿校准：
 * - §3 指标表带「可落地性」列（「可落地（promo_sk 级…）」算可落地，「不可落地（依赖 date_dim）」不算）；
 * - §6 交付对象表「支撑指标」列用 ～ 范围（M-1～M-5、M-7～M-10）；
 * - 除零语义句为引用块「比例类指标（M-3…）分母为 0 时输出 NULL」。
 */
const RATIO_DOC = `# 客户域 开发需求

## 1. 需求背景

需求来源见 §1.1。

### 1.1 业务归属

业务归属 customer/客户域，问题登记见第 9 章「交付范围」。

## 2. 可分析场景

| 编号 | 分析场景 | 可否出数 |
|------|----------|----------|
| SC-1 | 消费频次分层 | 可落地 |
| SC-2 | 时间序列 | 待补依赖不可出数 |

## 3. 数据指标

> 口径前置：比例类指标（M-3）分母为 0 时输出 NULL，不参与分组均值计算。

### 3.1 指标清单

| 编号 | 指标名称 | 分子 | 分母 | 可落地性 |
|------|----------|------|------|----------|
| M-1 | 客户购买频次 | 无（计数） | — | 可落地 |
| M-2 | 客户消费金额 | Σ 净支付 | — | 可落地 |
| M-3 | 客单价 | M-2 金额 | M-1 频次 | 可落地 |
| M-11 | 促销参与率 | 有 promo_sk 的订单 | 全部订单 | 可落地（promo_sk 级；促销类型见 S-6） |
| M-6 | 购买间隔 | 需日历差 | — | 不可落地（依赖 date_dim） |
| M-12 | 退货率 | 退货金额 | 销售金额 | 不可落地（无退货事实表） |

### 3.2 指标解读

- **M-1 客户购买频次**：客户甲窗口内 5 笔。

## 4. 数据范围与加工逻辑

| 步骤 | 加工动作 |
|------|----------|
| 5 | 行为指标（M-1～M-3）按客户主键关联 |

## 6. 数据输出方式

| 编号 | 交付对象 | 内容 | 支撑场景 | 支撑指标 | 可否交付 |
|---|---|---|---|---|---|
| D-1 | 行为+画像宽表 | 客户粒度标签 | SC-1 | M-1～M-2 | 可交付 |

## 8. 优先级与验收标准

- P0：SC-1 主线。

## 9. 待确认问题

共 1 条待确认问题，其中阻断 0 条。

- [scope] S-1 促销维度缺失，见第 2 章。
`

describe("doc-lint R8/R9：指标交付归属与除零覆盖", () => {
  it("E_METRIC_UNDELIVERED：可落地指标未出现在任何支撑指标列（M-11 形态）", () => {
    const findings = lintDocBody(RATIO_DOC)
    expect(codesOf(findings)).toContain("E_METRIC_UNDELIVERED")
    const undelivered = findings.find((finding) => finding.code === "E_METRIC_UNDELIVERED")!
    expect(undelivered.severity).toBe("warning")
    expect(undelivered.message).toContain("M-11")
    expect(undelivered.message).toContain("M-3")
    // 不可落地指标（M-6/M-12）不要求交付归属
    expect(undelivered.anchors).not.toContain("M-6")
    expect(undelivered.anchors).not.toContain("M-12")
  })

  it("E_RATIO_ZERO_DENOM：除零语义句漏掉带分母的可落地指标", () => {
    const findings = lintDocBody(RATIO_DOC)
    expect(codesOf(findings)).toContain("E_RATIO_ZERO_DENOM")
    const zeroDenom = findings.find((finding) => finding.code === "E_RATIO_ZERO_DENOM")!
    expect(zeroDenom.severity).toBe("warning")
    expect(zeroDenom.message).toContain("M-11")
    // M-12 有分母但不可落地，不在覆盖要求内
    expect(zeroDenom.anchors).not.toContain("M-12")
  })

  it("交付与除零全覆盖时不报 R8/R9（「可落地（…）」列值形态）", () => {
    const doc = RATIO_DOC.replace("| D-1 | 行为+画像宽表 | 客户粒度标签 | SC-1 | M-1～M-2 | 可交付 |", "| D-1 | 行为+画像宽表 | 客户粒度标签 | SC-1 | M-1～M-3、M-11 | 可交付 |").replace(
      "比例类指标（M-3）分母为 0 时输出 NULL",
      "比例类指标（M-3、M-11）分母为 0 时输出 NULL",
    )
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).not.toContain("E_METRIC_UNDELIVERED")
    expect(codesOf(findings)).not.toContain("E_RATIO_ZERO_DENOM")
  })

  it("无 §6 交付对象表时 R8 不报（避免结构差异误伤）", () => {
    const doc = RATIO_DOC.replace(
      `| 编号 | 交付对象 | 内容 | 支撑场景 | 支撑指标 | 可否交付 |
|---|---|---|---|---|---|
| D-1 | 行为+画像宽表 | 客户粒度标签 | SC-1 | M-1～M-2 | 可交付 |`,
      "交付对象按用户需求拟写。",
    )
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).not.toContain("E_METRIC_UNDELIVERED")
  })

  it("无除零语义句时 R9 不报（写手逐条说明的形态）", () => {
    const doc = RATIO_DOC.replace("比例类指标（M-3）分母为 0 时输出 NULL，不参与分组均值计算。", "口径前置：渠道由事实表区分。")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).not.toContain("E_RATIO_ZERO_DENOM")
  })

  it("范围引用中的可落地指标不算未交付（～ 与 — 两种分隔符）", () => {
    const doc = RATIO_DOC.replace("| SC-1 | M-1～M-2 |", "| SC-1 | M-1—M-3、M-11 |")
    const findings = lintDocBody(doc)
    expect(codesOf(findings)).not.toContain("E_METRIC_UNDELIVERED")
  })
})
