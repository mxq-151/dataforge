import { describe, expect, it } from "vitest"
import { mergeModelItems } from "../../src/core/design-doc-model/mapping"
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocItemIdentity,
  verifyDesignDocModel,
  type DesignDocItem,
  type DesignDocModel,
} from "@dataforge/contracts"

/** 首轮写入：文档侧稳定编码 C01，实体身份是 ruleCode 别名。 */
const canonicalRule: DesignDocItem = {
  code: "C01",
  name: "邮编前缀补零与保留前导 0",
  fields: { ruleCode: "cln_zip_prefix_lpad", action: "normalize-format" },
}

/** 补写时同一个实体用别名当 code 再次提交。 */
const aliasedRule: DesignDocItem = {
  code: "cln_zip_prefix_lpad",
  name: "邮编前缀补零与保留前导 0",
  fields: { ruleCode: "cln_zip_prefix_lpad", action: "normalize-format" },
}

function modelWith(items: DesignDocItem[]): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    indicators: [],
    cleaningRules: items,
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
  }
}

describe("设计文档条目归并去重", () => {
  it("同一实体换用 code 别名重新提交时不新增条目，且保留原稳定编码", () => {
    const merged = mergeModelItems([canonicalRule], [aliasedRule])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.code).toBe("C01")
    expect(merged[0]!.fields.ruleCode).toBe("cln_zip_prefix_lpad")
  })

  it("仅靠 ruleCode 别名也能归并到既有条目", () => {
    const base: DesignDocItem = { code: "C01", fields: { ruleCode: "cln_zip_prefix_lpad" } }
    const incoming: DesignDocItem = { code: "cln_zip_prefix_lpad", fields: { ruleCode: "cln_zip_prefix_lpad", exception: "置空" } }
    const merged = mergeModelItems([base], [incoming])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.code).toBe("C01")
    expect(merged[0]!.fields.exception).toBe("置空")
  })

  it("身份不同的条目仍然各建一行", () => {
    const another: DesignDocItem = { code: "C02", fields: { ruleCode: "cln_city_normalize" } }
    const merged = mergeModelItems([canonicalRule], [another])
    expect(merged.map(item => item.code)).toEqual(["C01", "C02"])
  })

  it("designDocItemIdentity 以 code 为稳定身份", () => {
    expect(designDocItemIdentity(canonicalRule)).toBe("c01")
    expect(designDocItemIdentity({ code: "C09", fields: { ruleCode: "cln_review_dedup" } })).toBe("c09")
    expect(designDocItemIdentity({ code: "  ", fields: {} })).toBe("")
  })

  it("校验能拦住共享身份的两条重复条目（code 不同也算重复）", () => {
    const verified = verifyDesignDocModel({ model: modelWith([canonicalRule, aliasedRule]) })
    expect(verified.ok).toBe(false)
    const duplicates = verified.issues.filter(issue => issue.code === "E_DESIGN_DOC_DUPLICATE")
    expect(duplicates).toHaveLength(1)
    expect(duplicates[0]!.message).toContain("cln_zip_prefix_lpad")
    expect(duplicates[0]!.message).toContain("C01")
  })
})
