import { describe, expect, it } from "vitest"
import { preflightDesignDocModel, type PreflightReferenceContext } from "../../src/core/design-doc-model/preflight"
import type { DesignDocModel } from "../../../theia-ext/src/common/design-doc-model"

function modelWith(overrides: Partial<DesignDocModel>): DesignDocModel {
  return {
    schemaVersion: "design-doc/v1",
    documentHash: "0".repeat(64),
    indicators: [{
      code: "M_ORD",
      name: "订单量",
      proposedId: "metric:M_ORD",
      fields: {
        caliber: "COUNT(DISTINCT order_id)",
        sourceTable: "olist_orders",
        sourceFields: "olist_orders.order_id, olist_orders.order_purchase_timestamp",
        time: "TD_A",
        drill: "DIM_B",
      },
    }],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
    ...overrides,
  }
}

const context: PreflightReferenceContext = {
  publishedTables: ["olist_orders", "olist_order_items"],
  publishedDimensions: ["dim_olist_geolocation", "dim_olist_product"],
}

describe("preflight 业务引用真实性校验", () => {
  it("占位维度/时间值（DIM_B/TD_A）报 error", () => {
    const result = preflightDesignDocModel(modelWith({}), context)
    const codes = result.issues.map(issue => issue.code)
    expect(codes).toContain("unresolved-drill-reference")
    expect(codes).toContain("unresolved-time-reference")
    expect(result.ok).toBe(false)
  })

  it("解析到设计映射 dim 层与来源字段后通过", () => {
    const result = preflightDesignDocModel(modelWith({
      design: {
        layers: [{ code: "dim" }, { code: "ods" }],
        tableMappings: [{
          code: "TM_01", deliveryCode: "DLV_X", layer: "dim", table: "dim_olist_product", materializes: ["M_ORD"],
          expression: "INSERT OVERWRITE TABLE dim_olist_product SELECT ...",
        }],
      },
      indicators: [{
        code: "M_ORD",
        name: "订单量",
        proposedId: "metric:M_ORD",
        fields: {
          caliber: "COUNT(DISTINCT order_id)",
          sourceTable: "olist_orders",
          sourceFields: "olist_orders.order_purchase_timestamp",
          time: "order_purchase_timestamp（日/月）",
          drill: "dim.dim_olist_geolocation, dim_olist_product",
        },
      }],
    }), context)
    expect(result.issues.filter(issue => issue.severity !== "warning")).toEqual([])
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("无 ground truth 时：模型内可校验的 time 仍检查，drill/来源表检查跳过", () => {
    const result = preflightDesignDocModel(modelWith({ design: undefined }))
    const codes = result.issues.map(issue => issue.code)
    expect(codes).toContain("unresolved-time-reference")
    expect(codes).not.toContain("unresolved-drill-reference")
    expect(codes).not.toContain("unresolved-source-table")
  })
})

/** 1.7 业务交付对象（fields.materializes）↔ 2.5 物理物化范围（tableMappings.materializes）。 */
function scopeModel(input: {
  declared: string
  own: string[]
  other?: string[]
  fieldKey?: "materializes" | "metrics"
  extraIndicators?: string[]
}): DesignDocModel {
  // 只声明被引用的指标：避免“指标无物化”校验把夹具里的陪跑指标当成缺陷。
  const referenced = new Set([
    ...input.own,
    ...input.other ?? [],
    ...input.declared.split(/[,，]/).map(code => code.trim()).filter(Boolean),
    ...input.extraIndicators ?? [],
  ])
  const indicators = [...referenced].map(code => ({
    code,
    name: code,
    proposedId: `metric:${code}`,
    fields: { dependsOnCleaning: "-", caliber: "SUM(x)", sourceTable: "olist_orders", sourceFields: "olist_orders.order_id", time: "日", drill: "dim.dim_olist_product" },
  }))
  const deliveryFields: Record<string, string> = { grain: "下单日" }
  deliveryFields[input.fieldKey ?? "materializes"] = input.declared
  return {
    schemaVersion: "design-doc/v1",
    documentHash: "0".repeat(64),
    indicators,
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [
      { code: "D01", name: "销售总览", proposedId: "delivery:olist/D01", fields: deliveryFields },
      ...(input.other?.length
        ? [{ code: "D02", name: "品类月报", proposedId: "delivery:olist/D02", fields: { grain: "下单月", materializes: input.other.join(",") } }]
        : []),
    ],
    openQuestions: [],
    design: {
      layers: [{ code: "ads" }, { code: "dim" }],
      tableMappings: [
        {
          code: "TM01", deliveryCode: "D01", layer: "ads", table: "ads_olist_sales_overview_d",
          materializes: input.own, expression: "INSERT OVERWRITE TABLE ads_olist_sales_overview_d SELECT ...",
        },
        ...(input.other?.length
          ? [{
              code: "TM02", deliveryCode: "D02", layer: "ads", table: "ads_olist_category_m",
              materializes: input.other, expression: "INSERT OVERWRITE TABLE ads_olist_category_m SELECT ...",
            }]
          : []),
        { code: "TM03", deliveryCode: "D01", layer: "dim", table: "dim_olist_product", materializes: [], expression: "INSERT OVERWRITE TABLE dim_olist_product SELECT ..." },
      ],
    },
  }
}

describe("preflight 1.7 ↔ 2.5 承载指标范围校验", () => {
  it("业务声明的指标没有任何物理表物化 → 阻断级 error", () => {
    const result = preflightDesignDocModel(scopeModel({ declared: "M01,M03", own: ["M01"] }), context)
    const issue = result.issues.find(item => item.code === "unmaterialized-declared-metric")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("M03")
    expect(result.ok).toBe(false)
  })

  it("声明指标在别的交付对象表里物化 → 仅警告，不阻断", () => {
    const result = preflightDesignDocModel(scopeModel({ declared: "M01,M02", own: ["M01"], other: ["M02"] }), context)
    const codes = result.issues.filter(item => item.code === "declared-metric-materialized-elsewhere")
    expect(codes).toHaveLength(1)
    expect(codes[0].message).toContain("M02")
    expect(codes[0].severity).toBe("warning")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("物理表多算（未在 1.7 声明）→ 警告，逐指标列出", () => {
    const result = preflightDesignDocModel(scopeModel({ declared: "M01", own: ["M01", "M02", "M03"] }), context)
    const warnings = result.issues.filter(item => item.code === "undeclared-materialized-metric")
    expect(warnings.map(item => item.message.includes("M02") || item.message.includes("M03"))).toEqual([true, true])
    expect(warnings.every(item => item.severity === "warning")).toBe(true)
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("业务范围与物理实现完全对齐时无范围类问题", () => {
    const result = preflightDesignDocModel(scopeModel({ declared: "M01,M02", own: ["M01", "M02"] }), context)
    const codes = result.issues.map(item => item.code)
    expect(codes).not.toContain("unmaterialized-declared-metric")
    expect(codes).not.toContain("declared-metric-materialized-elsewhere")
    expect(codes).not.toContain("undeclared-materialized-metric")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("交付对象只有 metrics 旧字段（未落 materializes）时同样参与范围校验", () => {
    const result = preflightDesignDocModel(scopeModel({ declared: "M01,M04", own: ["M01"], fieldKey: "metrics" }), context)
    const issue = result.issues.find(item => item.code === "unmaterialized-declared-metric")
    expect(issue?.message).toContain("M04")
    expect(result.ok).toBe(false)
  })
})

/** P0：设计段闭合 + 需求不得降低。基线全部闭合，各用例只破坏一处。 */
function closureModel(overrides: {
  sources?: string[]
  cleaningTarget?: string
  qualityTarget?: string
  layers?: Array<{ code: string }>
  indicators?: Array<{ code: string }>
  /** 真正被物理表物化的指标；缺省=全部指标（用于刻意制造“指标无物化”）。 */
  materialized?: string[]
  qualityFields?: Record<string, string>
  qualityMapping?: Record<string, string>
} = {}): DesignDocModel {
  const qualityFields: Record<string, string> = {
    type: "NOT_NULL",
    target: "dim_olist_customer.customer_unique_id",
    severity: "P0",
    handling: "reject",
    trigger: "on-load",
    threshold: "0 行",
    ...overrides.qualityFields,
  }
  return {
    schemaVersion: "design-doc/v1",
    documentHash: "0".repeat(64),
    indicators: (overrides.indicators ?? [{ code: "M01" }]).map(item => ({
      code: item.code,
      name: item.code,
      proposedId: `metric:${item.code}`,
      fields: {
        caliber: "SUM(order_payment_value)", dependsOnCleaning: "-",
        sourceTable: "olist_orders",
        sourceFields: "olist_orders.order_id",
        time: "日",
        drill: "dim.dim_olist_customer",
      },
    })),
    cleaningRules: [{
      code: "cln_city", name: "城市标准化", proposedId: "cleaning:dw/cln_city",
      fields: { action: "normalize-format", sourceTable: "olist_customers", targetTable: "客户维" },
    }],
    qualityRules: [{
      code: "q01", name: "客户唯一", proposedId: "quality:q01",
      fields: qualityFields,
    }],
    acceptanceItems: [],
    deliveryObjects: [{
      code: "D01", name: "销售总览", proposedId: "delivery:olist/D01",
      fields: { grain: "下单日", materializes: (overrides.materialized ?? (overrides.indicators ?? [{ code: "M01" }]).map(item => item.code)).join(",") },
    }],
    openQuestions: [],
    design: {
      layers: overrides.layers ?? [{ code: "ads" }, { code: "dim" }],
      tableMappings: [
        {
          code: "TM01", deliveryCode: "D01", layer: "ads", table: "ads_olist_sales_overview_d",
          materializes: overrides.materialized ?? (overrides.indicators ?? [{ code: "M01" }]).map(item => item.code),
          expression: "INSERT OVERWRITE TABLE ads_olist_sales_overview_d SELECT ...",
          sources: overrides.sources ?? ["dim.dim_olist_customer"],
        },
        {
          code: "TM02", deliveryCode: "D01", layer: "dim", table: "dim_olist_customer",
          materializes: [], expression: "INSERT OVERWRITE TABLE dim_olist_customer SELECT ...",
        },
      ],
      cleaningMappings: [{
        code: "CM01", ruleCode: "cln_city", sourceTable: "olist_customers",
        targetLayer: "dim", targetTable: overrides.cleaningTarget ?? "dim_olist_customer",
      }],
      qualityMappings: [{
        code: "QM01", ruleCode: "q01", targetTable: overrides.qualityTarget ?? "dim_olist_customer",
        targetField: "customer_unique_id", severity: "P0", handling: "reject", threshold: "0 行",
        ...overrides.qualityMapping,
      }],
    },
  }
}

describe("preflight P0 设计段闭合", () => {
  it("基线（上游/清洗目标/质检目标均闭合）无阻断", () => {
    const result = preflightDesignDocModel(closureModel(), context)
    expect(result.issues.filter(item => item.severity !== "warning")).toEqual([])
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("表映射上游来源不在 tableMappings 也不是已发布资产 → error", () => {
    const result = preflightDesignDocModel(closureModel({ sources: ["hive/olist_dws/dws_olist_trade_d"] }), context)
    const issue = result.issues.find(item => item.code === "unresolved-mapping-source")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("dws_olist_trade_d")
    expect(result.ok).toBe(false)
  })

  it("上游来源命中已发布资产时放行", () => {
    const result = preflightDesignDocModel(closureModel({ sources: ["hive/olist_dws/olist_order_items"] }), context)
    expect(result.issues.map(item => item.code)).not.toContain("unresolved-mapping-source")
  })

  it("清洗目标表 / 质检目标表不在映射 → 分别 error", () => {
    const cleaning = preflightDesignDocModel(closureModel({ cleaningTarget: "hive/olist_dwd/dwd_olist_order_item_fact_d" }), context)
    expect(cleaning.issues.find(item => item.code === "unresolved-cleaning-target")?.itemRef).toBe("cln_city")
    expect(cleaning.ok, JSON.stringify(cleaning.issues)).toBe(false)

    const quality = preflightDesignDocModel(closureModel({ qualityTarget: "hive/olist_dws/dws_olist_trade_d" }), context)
    expect(quality.issues.find(item => item.code === "unresolved-quality-target")?.itemRef).toBe("q01")
    expect(quality.ok).toBe(false)
  })

  it("后端不可达（无 ground truth）时闭合检查降级为 warning，不阻断", () => {
    const result = preflightDesignDocModel(closureModel({ sources: ["hive/olist_dws/dws_olist_trade_d"] }))
    const issue = result.issues.find(item => item.code === "unresolved-mapping-source")
    expect(issue?.severity).toBe("warning")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("声明了分层却没有任何表映射 → warning（ods 除外）", () => {
    const result = preflightDesignDocModel(closureModel({ layers: [{ code: "ads" }, { code: "dim" }, { code: "dws" }, { code: "ods" }] }), context)
    const warnings = result.issues.filter(item => item.code === "empty-layer")
    expect(warnings).toHaveLength(1)
    expect(warnings[0].itemRef).toBe("dws")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("指标没有被任何表物化 → error", () => {
    const result = preflightDesignDocModel(
      closureModel({ indicators: [{ code: "M01" }, { code: "M02" }], materialized: ["M01"] }),
      context,
    )
    const issue = result.issues.find(item => item.code === "unmaterialized-indicator")
    // M02 未在任何 materializes 中：翻译为“未物化指标”阻断
    expect(issue?.itemRef === "M02" || issue?.message.includes("M02")).toBe(true)
    expect(result.ok).toBe(false)
  })

  it("质检严重级别被放宽 → error；持平或收紧不报", () => {
    const downgraded = preflightDesignDocModel(
      closureModel({ qualityFields: { severity: "P0" }, qualityMapping: { severity: "P2" } }),
      context,
    )
    const issue = downgraded.issues.find(item => item.code === "severity-downgraded")
    expect(issue?.message).toContain("P0")
    expect(issue?.message).toContain("P2")
    expect(downgraded.ok).toBe(false)

    const tightened = preflightDesignDocModel(
      closureModel({ qualityFields: { severity: "P2" }, qualityMapping: { severity: "P0" } }),
      context,
    )
    expect(tightened.issues.map(item => item.code)).not.toContain("severity-downgraded")
  })

  it("阈值/处置与需求不一致 → warning 漂移提示", () => {
    const result = preflightDesignDocModel(
      closureModel({ qualityFields: { threshold: "0 行", handling: "reject" }, qualityMapping: { threshold: "≤5 行", handling: "mark-and-keep" } }),
      context,
    )
    const codes = result.issues.map(item => item.code)
    expect(codes).toContain("threshold-drift")
    expect(codes).toContain("handling-drift")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })
})

describe("preflight 维度解析粒度", () => {
  it("业务维度名（禁写物理表名的 1.4）解析不到维度表时降级为 warning", () => {
    const model = closureModel()
    model.indicators[0].fields.drill = "客户州/城市、品类"
    const result = preflightDesignDocModel(model, context)
    const drills = result.issues.filter(item => item.code === "unresolved-drill-reference")
    expect(drills).toHaveLength(2)
    expect(drills.every(item => item.severity === "warning")).toBe(true)
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("占位值形态（DIM_B/TD_A）仍阻断", () => {
    const model = closureModel()
    model.indicators[0].fields.drill = "DIM_B, TD_A"
    const result = preflightDesignDocModel(model, context)
    const drills = result.issues.filter(item => item.code === "unresolved-drill-reference")
    expect(drills).toHaveLength(2)
    expect(drills.every(item => item.severity === "error")).toBe(true)
    expect(result.ok).toBe(false)
  })

  it("命中 dim 层物理表名时通过", () => {
    const model = closureModel()
    model.indicators[0].fields.drill = "dim.dim_olist_customer"
    const result = preflightDesignDocModel(model, context)
    expect(result.issues.map(item => item.code)).not.toContain("unresolved-drill-reference")
  })
})

describe("preflight Tier 1 映射质量", () => {
  it("清洗声明的目标层与表实际所在层不一致 → error", () => {
    const model = closureModel()
    model.design!.cleaningMappings![0].targetLayer = "dwd"
    const result = preflightDesignDocModel(model, context)
    const issue = result.issues.find(item => item.code === "cleaning-target-layer-mismatch")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("dim_olist_customer")
    expect(result.ok).toBe(false)
  })

  it("非 ods 层缺物化表达式 → error；ods 层豁免", () => {
    const model = closureModel()
    model.design!.tableMappings[1].expression = ""
    model.design!.tableMappings.push({
      code: "TM09", layer: "ods", table: "olist_orders", materializes: [],
    })
    const result = preflightDesignDocModel(model, context)
    const issues = result.issues.filter(item => item.code === "mapping-missing-expression")
    expect(issues).toHaveLength(1)
    expect(issues[0].itemRef).toBe("TM02")
    expect(result.ok).toBe(false)
  })

  it("清洗/质检规则没有物理映射 → error", () => {
    const model = closureModel()
    model.design!.cleaningMappings = []
    model.design!.qualityMappings = []
    const codes = preflightDesignDocModel(model, context).issues.map(item => item.code)
    expect(codes).toContain("unmapped-cleaning-rule")
    expect(codes).toContain("unmapped-quality-rule")
  })

  it("materializes 引用不存在的指标 → error", () => {
    const model = closureModel()
    model.design!.tableMappings[0].materializes.push("M99")
    const issue = preflightDesignDocModel(model, context).issues
      .find(item => item.code === "unknown-materialized-indicator")
    expect(issue?.message).toContain("M99")
  })

  it("ads 表不物化指标 / 未绑定交付对象 → error", () => {
    const noMetric = closureModel()
    noMetric.design!.tableMappings[0].materializes = []
    expect(preflightDesignDocModel(noMetric, context).issues.some(item => item.code === "ads-table-without-metric")).toBe(true)

    const noDelivery = closureModel()
    delete noDelivery.design!.tableMappings[0].deliveryCode
    expect(preflightDesignDocModel(noDelivery, context).issues.some(item => item.code === "ads-table-without-delivery")).toBe(true)
  })

  it("同一交付对象绑定多张 ads 表 → 仅 warning", () => {
    const model = closureModel()
    model.design!.tableMappings.push({
      code: "TM10", deliveryCode: "D01", layer: "ads", table: "ads_olist_sales_detail_d",
      materializes: ["M01"], expression: "INSERT OVERWRITE TABLE ads_olist_sales_detail_d SELECT ...",
    })
    const result = preflightDesignDocModel(model, context)
    const issue = result.issues.find(item => item.code === "shared-ads-delivery")
    expect(issue?.severity).toBe("warning")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })
})

describe("preflight Tier 2 静默风险", () => {
  it("没有维度 ground truth 时显式提示 drill 未校验（不再静默）", () => {
    const result = preflightDesignDocModel(modelWith({ design: undefined }))
    const issue = result.issues.find(item => item.code === "missing-dimension-ground-truth")
    expect(issue?.severity).toBe("warning")
    expect(issue?.message).toContain("未校验")
    // time 校验不受影响，仍按 error 报
    expect(result.issues.map(item => item.code)).toContain("unresolved-time-reference")
  })

  it("阻断级待确认问题未解决 → error；已解决则放行", () => {
    const open = closureModel()
    open.openQuestions = [{ code: "OQ1", question: "GMV 是否含运费待确认", blocking: true, status: "open" }]
    const blocked = preflightDesignDocModel(open, context)
    const issue = blocked.issues.find(item => item.code === "blocking-open-question")
    expect(issue?.severity).toBe("error")
    expect(blocked.ok).toBe(false)

    const resolved = closureModel()
    resolved.openQuestions = [{ code: "OQ1", question: "已确认", blocking: true, status: "resolved" }]
    expect(preflightDesignDocModel(resolved, context).issues.some(item => item.code === "blocking-open-question")).toBe(false)
  })

  it("声明的物理表缺 DDL 产物 → warning；ods 豁免", () => {
    const model = closureModel()
    model.design!.tableMappings.push({ code: "TM09", layer: "dwd", table: "dwd_olist_order_fact_d", materializes: [], expression: "INSERT ..." })
    const result = preflightDesignDocModel(model, { ...context, artifactTables: ["dim_olist_customer", "ads_olist_sales_overview_d"] })
    const issues = result.issues.filter(item => item.code === "mapping-table-without-artifact")
    expect(issues.map(item => item.itemRef)).toEqual(["TM09"])
    expect(issues[0].severity).toBe("warning")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("未提供产物清单时跳过产物校验", () => {
    const result = preflightDesignDocModel(closureModel(), context)
    expect(result.issues.map(item => item.code)).not.toContain("mapping-table-without-artifact")
  })
})

describe("preflight 命名契约（双编码统一 + 表名规范）", () => {
  it("code 与本体 ID 末段不一致 → error", () => {
    const model = closureModel()
    model.indicators[0].proposedId = "metric:olist_m01_gmv"
    const issue = preflightDesignDocModel(model, context).issues.find(item => item.code === "code-asset-id-mismatch")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("olist_m01_gmv")
  })

  it("条目缺 assetId/proposedId → error（编码契约要求 code = 本体 ID 末段）", () => {
    const model = closureModel()
    delete model.deliveryObjects[0].proposedId
    expect(preflightDesignDocModel(model, context).issues.some(item => item.code === "missing-identity-id")).toBe(true)
  })

  it("本体 ID 缺类型前缀 → error", () => {
    const model = closureModel()
    model.qualityRules[0].proposedId = "q01"
    expect(preflightDesignDocModel(model, context).issues.some(item => item.code === "identity-prefix-mismatch")).toBe(true)
  })

  it("表名缺周期（dwd/dws/ads）→ error；dim 允许无周期", () => {
    const model = closureModel()
    model.design!.tableMappings[0].table = "ads_olist_sales_overview" // 少了 _d
    const codes = preflightDesignDocModel(model, context).issues.map(item => item.code)
    expect(codes).toContain("table-name-missing-cycle")

    const dimOnly = closureModel()
    expect(preflightDesignDocModel(dimOnly, context).issues.map(item => item.code)).not.toContain("table-name-missing-cycle")
  })

  it("层前缀与映射层不符 / 段数不足 → error", () => {
    const wrongPrefix = closureModel()
    wrongPrefix.design!.tableMappings[1].table = "dim2_olist_customer"
    expect(preflightDesignDocModel(wrongPrefix, context).issues.some(item => item.code === "table-name-layer-mismatch")).toBe(true)

    const tooShort = closureModel()
    tooShort.design!.tableMappings[1].table = "dim_customer"
    expect(preflightDesignDocModel(tooShort, context).issues.some(item => item.code === "table-name-shape")).toBe(true)
  })

  it("ods 层保留源表名，不参与表名规范校验", () => {
    const model = closureModel()
    model.design!.tableMappings.push({ code: "TM09", layer: "ods", table: "olist_orders", materializes: [] })
    const codes = preflightDesignDocModel(model, context).issues.map(item => item.code)
    expect(codes.filter(code => code.startsWith("table-name-"))).toEqual([])
  })
})

describe("preflight 字段级存在性", () => {
  it("质检检测字段不在目标表列清单 → error", () => {
    const model = closureModel()
    model.design!.qualityMappings![0].targetField = "customer_unique_id, customer_phone"
    const result = preflightDesignDocModel(model, {
      ...context,
      tableFields: { dim_olist_customer: ["customer_id", "customer_unique_id", "customer_city"] },
    })
    const issue = result.issues.find(item => item.code === "unknown-target-field")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("customer_phone")
    expect(result.ok).toBe(false)
  })

  it("多字段（逗号分隔）逐个校验，存在即放行", () => {
    const model = closureModel()
    model.design!.qualityMappings![0].targetField = "customer_unique_id, dim_olist_customer.customer_city"
    const result = preflightDesignDocModel(model, {
      ...context,
      tableFields: { dim_olist_customer: ["customer_unique_id", "customer_city"] },
    })
    expect(result.issues.map(item => item.code)).not.toContain("unknown-target-field")
    expect(result.ok).toBe(true)
  })

  it("目标表列未知时跳过字段校验（不凭空报错）", () => {
    const model = closureModel()
    model.design!.qualityMappings![0].targetField = "whatever_column"
    const result = preflightDesignDocModel(model, { ...context, tableFields: { other_table: ["x"] } })
    expect(result.issues.map(item => item.code)).not.toContain("unknown-target-field")
  })

  it("未提供 tableFields 时整项跳过", () => {
    const result = preflightDesignDocModel(closureModel(), context)
    expect(result.issues.map(item => item.code)).not.toContain("unknown-target-field")
  })
})

describe("preflight DDL 约束声明", () => {
  const ddlOk = {
    ads_olist_sales_overview_d: { primaryKey: "order_date,customer_state", tableType: "other", businessDomains: ["olist"] },
    dim_olist_customer: { primaryKey: "customer_id", tableType: "dim", businessDomains: ["olist"] },
  }

  it("主键/表类型/业务域齐备且域已注册 → 无 issue", () => {
    const result = preflightDesignDocModel(closureModel(), {
      ...context,
      tableDdlProperties: ddlOk,
      registeredDomains: ["olist"],
    })
    expect(result.issues.map(issue => issue.code).filter(code => code.startsWith("ddl-"))).toEqual([])
  })

  it("缺 primary_key / table_type / business_domains → 各自报错", () => {
    const result = preflightDesignDocModel(closureModel(), {
      ...context,
      tableDdlProperties: {
        ads_olist_sales_overview_d: {},
        dim_olist_customer: { primaryKey: "customer_id", tableType: "dim" },
      },
    })
    const codes = result.issues.map(issue => issue.code)
    expect(codes).toContain("ddl-primary-key-missing")
    expect(codes).toContain("ddl-table-type-missing")
    expect(codes).toContain("ddl-business-domain-missing")
    expect(result.ok).toBe(false)
  })

  it("table_type 与分层不符 → ddl-table-type-mismatch", () => {
    const result = preflightDesignDocModel(closureModel(), {
      ...context,
      tableDdlProperties: {
        ...ddlOk,
        dim_olist_customer: { primaryKey: "customer_id", tableType: "fact", businessDomains: ["olist"] },
      },
    })
    const issue = result.issues.find(item => item.code === "ddl-table-type-mismatch")
    expect(issue?.message).toContain("dim")
    expect(issue?.message).toContain("fact")
  })

  it("业务域未注册 → ddl-business-domain-unregistered；无域清单时只校验非空", () => {
    const unregistered = preflightDesignDocModel(closureModel(), {
      ...context,
      tableDdlProperties: { ...ddlOk, dim_olist_customer: { primaryKey: "customer_id", tableType: "dim", businessDomains: ["sales"] } },
      registeredDomains: ["olist"],
    })
    expect(unregistered.issues.some(item => item.code === "ddl-business-domain-unregistered")).toBe(true)

    const noRegistry = preflightDesignDocModel(closureModel(), {
      ...context,
      tableDdlProperties: { ...ddlOk, dim_olist_customer: { primaryKey: "customer_id", tableType: "dim", businessDomains: ["sales"] } },
    })
    expect(noRegistry.issues.some(item => item.code === "ddl-business-domain-unregistered")).toBe(false)
  })

  it("表没有 DDL 产物时跳过属性校验（由 artifact 告警负责）", () => {
    const result = preflightDesignDocModel(closureModel(), { ...context, tableDdlProperties: {} })
    expect(result.issues.map(issue => issue.code).filter(code => code.startsWith("ddl-"))).toEqual([])
  })
})
