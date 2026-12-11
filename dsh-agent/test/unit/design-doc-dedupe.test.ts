import { describe, expect, it } from "vitest"
import { mergeModelItems } from "../../src/core/design-doc-model/mapping"
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocItemIdentity,
  verifyDesignDocModel,
  type DesignDocItem,
  type DesignDocModel,
} from "../../../theia-ext/src/common/design-doc-model"

/** 首轮写入：文档侧稳定编码 C01，实体身份是 proposedId + ruleCode 别名。 */
const canonicalRule: DesignDocItem = {
  code: "C01",
  name: "邮编前缀补零与保留前导 0",
  proposedId: "cleaning:cln_zip_prefix_lpad",
  fields: { ruleCode: "cln_zip_prefix_lpad", action: "normalize-format", expression: "LPAD(zip, 5, '0')", cleaningVersion: "v1" },
}

/** 补写时同一个实体用别名当 code 再次提交（本次缺陷的真实触发形态）。 */
const aliasedRule: DesignDocItem = {
  code: "cln_zip_prefix_lpad",
  name: "邮编前缀补零与保留前导 0",
  proposedId: "cleaning:cln_zip_prefix_lpad",
  fields: { ruleCode: "cln_zip_prefix_lpad", action: "normalize-format", expression: "LPAD(zip, 5, '0')", cleaningVersion: "v1" },
}

function modelWith(items: DesignDocItem[]): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: "a".repeat(64),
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
    expect(merged[0].code).toBe("C01")
    expect(merged[0].proposedId).toBe("cleaning:cln_zip_prefix_lpad")
    expect(merged[0].fields.ruleCode).toBe("cln_zip_prefix_lpad")
  })

  it("仅靠 ruleCode 别名（无 proposedId）也能归并到既有条目", () => {
    const noProposedId: DesignDocItem = { code: "C01", fields: { ruleCode: "cln_zip_prefix_lpad", cleaningVersion: "v1" } }
    const incoming: DesignDocItem = { code: "cln_zip_prefix_lpad", fields: { ruleCode: "cln_zip_prefix_lpad", exception: "置空", cleaningVersion: "v1" } }
    const merged = mergeModelItems([noProposedId], [incoming])
    expect(merged).toHaveLength(1)
    expect(merged[0].code).toBe("C01")
    expect(merged[0].fields.exception).toBe("置空")
  })

  it("身份不同的条目仍然各建一行", () => {
    const another: DesignDocItem = { code: "C02", proposedId: "cleaning:cln_city_normalize", fields: { ruleCode: "cln_city_normalize", cleaningVersion: "v1" } }
    const merged = mergeModelItems([canonicalRule], [another])
    expect(merged.map(item => item.code)).toEqual(["C01", "C02"])
  })

  it("身份键优先取 proposedId/assetId，其次 ruleCode 别名", () => {
    expect(designDocItemIdentity(canonicalRule)).toBe("id:cleaning:cln_zip_prefix_lpad")
    expect(designDocItemIdentity({ code: "C09", fields: { ruleCode: "cln_review_dedup" } })).toBe("alias:cln_review_dedup")
    expect(designDocItemIdentity({ code: "C10", fields: {} })).toBe("")
  })

  it("校验能拦住共享身份的两条重复条目（code 不同也算重复）", () => {
    const verified = verifyDesignDocModel({ model: modelWith([canonicalRule, aliasedRule]) })
    expect(verified.ok).toBe(false)
    const duplicates = verified.issues.filter(issue => issue.code === "E_DESIGN_DOC_DUPLICATE")
    expect(duplicates).toHaveLength(1)
    expect(duplicates[0].message).toContain("cln_zip_prefix_lpad")
    expect(duplicates[0].message).toContain("C01")
  })

  it("已标记 removed 的墓碑条目不再参与身份去重", () => {
    const tombstone: DesignDocItem = { ...aliasedRule, changeStatus: "removed" }
    const verified = verifyDesignDocModel({ model: modelWith([canonicalRule, tombstone]) })
    expect(verified.ok).toBe(true)
  })
})
