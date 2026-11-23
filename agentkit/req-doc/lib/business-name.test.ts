/**
 * 业务名称闸单测：用户在任务里问「你是谁」不能被当成业务名称开跑。
 *
 * 判定精度比召回重要——真实业务名误伤会让整条流水线用不了，所以正例覆盖常见命名，
 * 反例只覆盖「明显是一句话」的输入。
 */
import { describe, expect, it } from "vitest"
import { BUSINESS_NAME_CODE, checkBusinessName } from "./business-name"

describe("业务名称闸：真实业务名放行", () => {
  it("常见业务专名与组合词都放行", () => {
    for (const name of ["订单域", "会员", "支付金额", "复购提升", "供应链-采购", "会员运营", "售后工单", "跨境履约"]) {
      const verdict = checkBusinessName(name)
      expect(verdict.ok).toBe(true)
    }
  })

  it("去掉包裹符号与首尾空白", () => {
    expect(checkBusinessName("  `订单域`  ")).toEqual({ ok: true, name: "订单域" })
    expect(checkBusinessName("「会员」")).toEqual({ ok: true, name: "会员" })
  })

  it("接近上限的短名放行", () => {
    expect(checkBusinessName("跨境订单履约时效分析").ok).toBe(true)
  })
})

describe("业务名称闸：对话与元问题拦截", () => {
  it("问「你是谁」这类身份/能力问题被拦下", () => {
    for (const text of [
      "你是谁",
      "你是谁？",
      "你能做什么",
      "介绍一下你自己",
      "怎么用这个工具",
      "你好",
      "你好！",
      "谢谢",
    ]) {
      const verdict = checkBusinessName(text)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) {
        expect(verdict.code).toBe(BUSINESS_NAME_CODE)
        expect(verdict.reason.length).toBeGreaterThan(0)
      }
    }
  })

  it("求助口吻或疑问句被拦下", () => {
    for (const text of ["帮我写个需求文档", "请问这个怎么弄", "如何提升复购率", "订单域？", "会员吗", "我想看履约时效和退款率"]) {
      expect(checkBusinessName(text).ok).toBe(false)
    }
  })

  it("整句写作指令被拦下（不是业务名称）", () => {
    for (const text of [
      "根据 test_db 中的 25 张表编写数据开发需求文档",
      "给订单域写份需求文档",
      "生成会员域的开发需求",
    ]) {
      const verdict = checkBusinessName(text)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) expect(verdict.reason).toContain("写作指令")
    }
  })

  it("数据探索指令被拦下，且不误伤真实业务名", () => {
    for (const text of [
      "先看一眼 test_db 里这 25 张表的业务主题",
      "看下 test_db 的表",
      "test_db 里有哪些表",
      "test_db 表主题",
      "看看这几张表",
      "查一下订单相关表结构",
      "盘点一下 test_db 的数据",
    ]) {
      const verdict = checkBusinessName(text)
      expect(verdict.ok, text).toBe(false)
      if (!verdict.ok) expect(verdict.kind, text).toBe("exploration")
    }
    const verdict = checkBusinessName("先看一眼 test_db 里这 25 张表的业务主题")
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain("数据探索指令")
    for (const name of ["跨境订单履约时效分析", "订单域", "复购提升", "供应链-采购", "会员运营"]) {
      expect(checkBusinessName(name).ok, name).toBe(true)
    }
  })

  it("只给数据库名的输入被判为探索，不当作业务名称", () => {
    for (const text of ["test_db", "prod_db", "dw_test_db"]) {
      const verdict = checkBusinessName(text)
      expect(verdict.ok, text).toBe(false)
      if (!verdict.ok) {
        expect(verdict.kind, text).toBe("exploration")
        expect(verdict.reason, text).toContain("数据库名")
      }
    }
    // 真实业务名即使带下划线也不受影响。
    expect(checkBusinessName("跨境订单履约时效分析").ok).toBe(true)
    expect(checkBusinessName("订单_db_分析").ok).toBe(true)
  })

  it("confirmed 不能绕过探索规则，但仍允许坚持非常规业务名", () => {
    const exploration = checkBusinessName("先看一眼 test_db 里这 25 张表的业务主题", { confirmed: true })
    expect(exploration.ok).toBe(false)
    if (!exploration.ok) expect(exploration.kind).toBe("exploration")

    const database = checkBusinessName("test_db", { confirmed: true })
    expect(database.ok).toBe(false)
    if (!database.ok) expect(database.kind).toBe("exploration")

    // 结构性风险始终拦截：路径、问句、超长。
    expect(checkBusinessName("../订单域", { confirmed: true }).ok).toBe(false)
    expect(checkBusinessName("订单域？", { confirmed: true }).ok).toBe(false)
    expect(checkBusinessName("订单域".repeat(20), { confirmed: true }).ok).toBe(false)

    expect(checkBusinessName("你是谁", { confirmed: true }).ok).toBe(true)
  })

  it("整段描述、路径、纯标点被拦下", () => {
    expect(checkBusinessName("订单域和会员域的指标口径统一一下").ok).toBe(true) // 26 字，仍是短语
    expect(checkBusinessName("请把订单域和会员域两个业务的指标口径统一起来并对齐已有口径说明").ok).toBe(false)
    expect(checkBusinessName("docs/订单域").ok).toBe(false)
    expect(checkBusinessName("..").ok).toBe(false)
    expect(checkBusinessName("？？？").ok).toBe(false)
    expect(checkBusinessName("   ").ok).toBe(false)
    expect(checkBusinessName("订单域\n会员域").ok).toBe(false)
  })
})

describe("业务名称闸：失败信息给模型可执行指引", () => {
  it("明确说明不是流水线失败，并给出三条出路", () => {
    const verdict = checkBusinessName("你是谁")
    expect(verdict.ok).toBe(false)
    if (verdict.ok) return
    expect(verdict.received).toBe("你是谁")
    expect(verdict.hint).toContain("不是流水线失败")
    expect(verdict.hint).toContain("直接用自然语言回答")
    expect(verdict.hint).toContain("confirmed=true")
  })

  it("confirmed=true 时用户坚持的非常规名字放行", () => {
    expect(checkBusinessName("你是谁", { confirmed: true })).toEqual({ ok: true, name: "你是谁" })
  })
})
