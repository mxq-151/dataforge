import { describe, expect, it } from "vitest"
import type { DdlContextTable } from "../../../src/core/onto/model-spec"
import {
  DEFAULT_SEMANTIC_SIGNAL_LEXICON,
  detectTableSemanticSignals,
  semanticSignalRules,
} from "../../../src/core/onto/semantic-signals"

const table = (
  columns: Array<{ name: string; type?: string; comment?: string }>,
): DdlContextTable => ({
  tableAssetId: "table:t",
  tableName: "t",
  columns: columns.map((column, index) => ({
    name: column.name,
    type: column.type ?? "string",
    comment: column.comment ?? null,
    nullable: true,
    primaryKey: false,
    fieldAssetId: `field:${column.name}:${index}`,
  })),
  constraints: [],
})

describe("semantic signal lexicon", () => {
  it("默认词表不再内置 olist 专用词根", () => {
    const signals = detectTableSemanticSignals(table([
      { name: "cep" },
      { name: "payment_installments", type: "int", comment: "分期类型" },
      { name: "lenght", type: "decimal", comment: "长度类型" },
      { name: "freight_value", type: "decimal", comment: "运费类型" },
    ]))

    expect(signals.geoColumns.map((item) => item.name)).not.toContain("cep")
    expect(signals.enumColumns.map((item) => item.name)).not.toContain("payment_installments")
    expect(signals.enumColumns.map((item) => item.name)).not.toContain("lenght")
    expect(signals.enumColumns.map((item) => item.name)).not.toContain("freight_value")
  })

  it("业务词根可以通过 lexicon 注入", () => {
    const rules = semanticSignalRules({ geoColumnTokens: ["cep"] })
    const signals = detectTableSemanticSignals(table([{ name: "cep" }]), rules)

    expect(signals.geoColumns.map((item) => item.name)).toContain("cep")
  })

  it("通用结构词根与显式枚举名仍然生效", () => {
    const signals = detectTableSemanticSignals(table([
      { name: "zip_code" },
      { name: "order_status", type: "int" },
      { name: "customer_unique_id" },
      { name: "order_no", comment: "订单类型" },
    ]))

    expect(signals.geoColumns.map((item) => item.name)).toContain("zip_code")
    expect(signals.enumColumns.map((item) => item.name)).toContain("order_status")
    expect(signals.enumColumns.map((item) => item.name)).not.toContain("order_no")
    expect(signals.identityColumns.map((item) => item.name)).toContain("customer_unique_id")
  })

  it("默认词表不包含业务词根，且默认规则可复用", () => {
    expect(DEFAULT_SEMANTIC_SIGNAL_LEXICON.geoColumnTokens).not.toContain("cep")
    expect(DEFAULT_SEMANTIC_SIGNAL_LEXICON.measureColumnTokens).not.toContain("freight")
    expect(semanticSignalRules()).toBe(semanticSignalRules())
  })
})
