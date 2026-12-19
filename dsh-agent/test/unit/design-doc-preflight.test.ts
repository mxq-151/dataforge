import { describe, expect, it } from "vitest"
import { preflightDesignDocModel, type PreflightReferenceContext } from "../../src/core/design-doc-model/preflight"
import type { DesignDocModel } from "@dataforge/contracts"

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
        metricGrain: "订单",
        sourceTable: "olist_orders",
        sourceFields: "olist_orders.order_id, olist_orders.order_purchase_timestamp",
        eventTimeField: "table:hive/olist_ods/olist_orders/order_purchase_timestamp",
        timeGrain: "day",
        timeFieldSource: "explicit",
        usesCleaning: "—",
        time: "TD_A",
        drill: "DIM_B",
        remark: "订单量口径备注",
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
  publishedTables: ["olist_orders", "olist_order_items", "olist_customers"],
  publishedDimensions: ["dim_olist_geolocation", "dim_olist_product"],
  // 后端 canonical_fields 配置快照（维度概念 → 标准字段清单）；缺省时 preflight 必须报错阻断。
  canonicalFields: {
    dimensions: {
      商品品类: ["product_category_en"],
      客户州: ["customer_state"],
      客户城市: ["customer_city"],
      地区州: ["geolocation_state"],
      订单状态: ["order_status"],
    },
  },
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
          expression: "-- @metric: M_ORD target=value name=订单量 additivity=additive\nSELECT COUNT(DISTINCT order_id) AS value FROM olist_orders WHERE order_purchase_timestamp IS NOT NULL",
        }],
        metricDrills: [{
          metricCode: "M_ORD",
          sliceableBy: ["table:hive/dim/dim_olist_geolocation/geolocation_state"],
        }],
      },
      indicators: [{
        code: "M_ORD",
        name: "订单量",
        proposedId: "metric:M_ORD",
        fields: {
          caliber: "COUNT(DISTINCT order_id)",
          metricGrain: "订单",
          sourceTable: "olist_orders",
          sourceFields: "olist_orders.order_purchase_timestamp",
          eventTimeField: "table:hive/olist_ods/olist_orders/order_purchase_timestamp",
          timeGrain: "day",
          timeFieldSource: "explicit",
          usesCleaning: "—",
          time: "order_purchase_timestamp（日/月）",
          drill: "dim.dim_olist_geolocation, dim_olist_product",
          remark: "订单量口径备注",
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
    fields: {
      usesCleaning: "—", caliber: "SUM(x)", metricGrain: "订单",
      sourceTable: "olist_orders", sourceFields: "olist_orders.order_id", time: "日", drill: "dim.dim_olist_product", remark: "口径说明",
      eventTimeField: "table:hive/olist_ods/olist_orders/order_purchase_timestamp",
      timeGrain: "day", timeFieldSource: "explicit",
    },
  }))
  const metricSql = (codes: string[]) => codes
    .map(code => `-- @metric: ${code} target=value name=${code} additivity=additive\nSELECT SUM(x) AS value FROM olist_orders WHERE order_purchase_timestamp IS NOT NULL`)
    .join("\n")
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
          materializes: input.own, expression: metricSql(input.own),
        },
        ...(input.other?.length
          ? [{
              code: "TM02", deliveryCode: "D02", layer: "ads", table: "ads_olist_category_m",
              materializes: input.other, expression: metricSql(input.other),
            }]
          : []),
        { code: "TM03", deliveryCode: "D01", layer: "dim", table: "dim_olist_product", materializes: [], expression: "INSERT OVERWRITE TABLE dim_olist_product SELECT ..." },
      ],
      metricDrills: [...referenced].map(code => ({
        metricCode: code,
        sliceableBy: ["table:hive/dim/dim_olist_product/product_category_en"],
      })),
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
    remark: "质检规则备注",
    ...overrides.qualityFields,
  }
  const metricDefaultCodes = (overrides.indicators ?? [{ code: "M01" }]).map(item => item.code)
  const materialized = overrides.materialized ?? metricDefaultCodes
  const metricSql = (codes: string[]) => codes
    .map(code => `-- @metric: ${code} target=value name=${code} additivity=additive\nSELECT SUM(order_payment_value) AS value FROM olist_orders WHERE order_purchase_timestamp IS NOT NULL`)
    .join("\n")
  return {
    schemaVersion: "design-doc/v1",
    documentHash: "0".repeat(64),
    indicators: (overrides.indicators ?? [{ code: "M01" }]).map(item => ({
      code: item.code,
      name: item.code,
      proposedId: `metric:${item.code}`,
      fields: {
        caliber: "SUM(order_payment_value)", usesCleaning: "—", metricGrain: "订单",
        sourceTable: "olist_orders",
        sourceFields: "olist_orders.order_id",
        eventTimeField: "table:hive/olist_ods/olist_orders/order_purchase_timestamp",
        timeGrain: "day",
        timeFieldSource: "explicit",
        time: "日",
        drill: "dim.dim_olist_customer",
        remark: "指标备注",
      },
    })),
    cleaningRules: [{
      code: "cln_city", name: "城市标准化", proposedId: "cleaning:dw/cln_city",
      fields: { action: "normalize-format", sourceTable: "olist_customers", targetTable: "客户维", remark: "清洗规则备注" },
    }],
    qualityRules: [{
      code: "q01", name: "客户唯一", proposedId: "quality:q01",
      fields: qualityFields,
    }],
    acceptanceItems: [],
    deliveryObjects: [{
      code: "D01", name: "销售总览", proposedId: "delivery:olist/D01",
      fields: { grain: "下单日", materializes: materialized.join(",") },
    }],
    openQuestions: [],
    design: {
      layers: overrides.layers ?? [{ code: "ads" }, { code: "dim" }],
      tableMappings: [
        {
          code: "TM01", deliveryCode: "D01", layer: "ads", table: "ads_olist_sales_overview_d",
          materializes: materialized,
          expression: metricSql(materialized),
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
        expression: "-- @cleaning: cln_city action=normalize-format target=customer_city\nSELECT LOWER(TRIM(customer_city)) AS customer_city FROM olist_customers",
      }],
      qualityMappings: [{
        code: "QM01", ruleCode: "q01", targetTable: overrides.qualityTarget ?? "dim_olist_customer",
        targetField: "customer_unique_id", severity: "P0", handling: "reject", threshold: "0 行",
        expression: "-- @quality: q01 type=NOT_NULL\nSELECT COUNT(*) AS abnormal_cnt FROM dim_olist_customer c WHERE c.customer_unique_id IS NULL",
        ...overrides.qualityMapping,
      }],
      metricDrills: metricDefaultCodes.map(code => ({
        metricCode: code,
        sliceableBy: ["table:hive/dim/dim_olist_customer/customer_state"],
      })),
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

  it("后端不可达时闭合检查降级为 warning，但 canonicalFields 接口缺失直接报错阻断", () => {
    const result = preflightDesignDocModel(closureModel({ sources: ["hive/olist_dws/dws_olist_trade_d"] }))
    const issue = result.issues.find(item => item.code === "unresolved-mapping-source")
    expect(issue?.severity).toBe("warning")
    expect(result.issues.map(item => item.code)).toContain("canonical-fields-unavailable")
    expect(result.ok).toBe(false)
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
      materializes: ["M01"], expression: "-- @metric: M01 target=value name=M01 additivity=additive\nSELECT SUM(order_payment_value) AS value FROM olist_orders WHERE order_purchase_timestamp IS NOT NULL",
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
    model.design!.layers.push({ code: "dwd" })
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
    model.qualityRules[0]!.fields.type = "PRIMARY_KEY_UNIQUE"
    model.design!.qualityMappings![0].ruleType = "PRIMARY_KEY_UNIQUE"
    model.design!.qualityMappings![0].expression = "-- @quality: q01 type=PRIMARY_KEY_UNIQUE\nSELECT COUNT(*) AS abnormal_cnt FROM dim_olist_customer c GROUP BY c.customer_unique_id HAVING COUNT(*) > 1"
    model.design!.qualityMappings![0].targetField = "customer_unique_id, dim_olist_customer.customer_city"
    const result = preflightDesignDocModel(model, {
      ...context,
      tableFields: { dim_olist_customer: ["customer_unique_id", "customer_city"] },
    })
    expect(result.issues.map(item => item.code)).not.toContain("unknown-target-field")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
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

describe("preflight 数仓设计表格规范校验", () => {
  it("2.4 质检映射 ruleType/severity/handling/trigger 非法 → 各自阻断", () => {
    const model = closureModel({
      qualityMapping: {
        ruleType: "ENUM_MEMBERSHIP",
        severity: "urgent",
        handling: "whatever",
        trigger: "whenever",
      },
    })
    const result = preflightDesignDocModel(model, context)
    const codes = result.issues.map(issue => issue.code)
    expect(codes).toContain("invalid-quality-rule-type")
    expect(codes).toContain("invalid-quality-severity")
    expect(codes).toContain("invalid-quality-handling")
    expect(codes).toContain("invalid-quality-trigger")
    expect(result.ok).toBe(false)
  })

  it("2.3/2.4 缺少必填目标或出现重复 ruleCode 映射 → 阻断", () => {
    const missing = closureModel()
    delete missing.design!.cleaningMappings![0].targetLayer
    delete missing.design!.qualityMappings![0].targetTable
    const missingCodes = preflightDesignDocModel(missing, context).issues.map(issue => issue.code)
    expect(missingCodes).toContain("cleaning-target-layer-missing")
    expect(missingCodes).toContain("quality-target-missing")

    const duplicated = closureModel()
    duplicated.design!.cleaningMappings!.push({ ...duplicated.design!.cleaningMappings![0], code: "CM02" })
    duplicated.design!.qualityMappings!.push({ ...duplicated.design!.qualityMappings![0], code: "QM02" })
    const duplicatedCodes = preflightDesignDocModel(duplicated, context).issues.map(issue => issue.code)
    expect(duplicatedCodes).toContain("duplicate-cleaning-mapping")
    expect(duplicatedCodes).toContain("duplicate-quality-mapping")

    const ghost = closureModel()
    ghost.design!.qualityMappings![0].ruleCode = "q_ghost"
    expect(preflightDesignDocModel(ghost, context).issues.map(issue => issue.code)).toContain("unknown-quality-rule")
  })

  it("库.表 引用格式校验：缺失/非法库前缀或非法表名/来源表阻断，非规范可归一写法仅 warning", () => {
    const missingLayer = closureModel()
    missingLayer.design!.tableMappings[0]!.layer = ""
    expect(preflightDesignDocModel(missingLayer, context).issues.map(issue => issue.code)).toContain("mapping-layer-missing")

    const invalidLayer = closureModel()
    invalidLayer.design!.tableMappings.push({ code: "TM09", layer: "mid", table: "mid_order_d", materializes: [], expression: "INSERT ..." })
    expect(preflightDesignDocModel(invalidLayer, context).issues.map(issue => issue.code)).toContain("invalid-mapping-layer")

    const prefixedTable = closureModel()
    prefixedTable.design!.tableMappings[0]!.table = "dws.ads_olist_sales_overview_d"
    const prefixedResult = preflightDesignDocModel(prefixedTable, context)
    expect(prefixedResult.issues.map(issue => issue.code)).toContain("noncanonical-table-ref")
    expect(prefixedResult.issues.filter(issue => issue.severity !== "warning" && issue.code === "noncanonical-table-ref")).toEqual([])

    const badTable = closureModel()
    badTable.design!.tableMappings[0]!.table = "ads bad-name"
    expect(preflightDesignDocModel(badTable, context).issues.map(issue => issue.code)).toContain("invalid-table-ref-format")

    const badSource = closureModel()
    badSource.design!.cleaningMappings![0].sourceTable = "???"
    expect(preflightDesignDocModel(badSource, context).issues.map(issue => issue.code)).toContain("invalid-table-ref-format")

    const badCleaningTarget = closureModel()
    badCleaningTarget.design!.cleaningMappings![0].targetTable = "bad target"
    expect(preflightDesignDocModel(badCleaningTarget, context).issues.map(issue => issue.code)).toContain("invalid-table-ref-format")
  })

  it("模型内残留 hive 路径/裸来源表 → 仅 warning，不阻断（投影会归一）", () => {
    const model = closureModel()
    model.design!.tableMappings[0]!.sources = ["hive/olist_ods/olist_order_items"]
    model.design!.cleaningMappings![0].sourceTable = "olist_customers"
    model.design!.qualityMappings![0].targetField = "dim_olist_customer.customer_unique_id"
    const result = preflightDesignDocModel(model, context)
    const warnings = result.issues.filter(issue => issue.code === "noncanonical-table-ref" || issue.code === "noncanonical-column-ref")
    expect(warnings.length).toBeGreaterThanOrEqual(3)
    expect(warnings.every(issue => issue.severity === "warning")).toBe(true)
    expect(result.issues.filter(issue => issue.severity !== "warning")).toEqual([])
    expect(result.ok).toBe(true)
  })

  it("清洗来源表既不在 tableMappings 也不是已发布资产 → 阻断", () => {
    const model = closureModel()
    model.design!.cleaningMappings![0].sourceTable = "olist_unknown_source"
    const issue = preflightDesignDocModel(model, context).issues.find(item => item.code === "unresolved-cleaning-source")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("olist_unknown_source")
  })

  it("映射层未在 layers 声明 / 未知分层 → 阻断", () => {
    const undeclared = closureModel()
    undeclared.design!.tableMappings.push({ code: "TM09", layer: "dwd", table: "dwd_olist_order_fact_d", materializes: [], expression: "INSERT ..." })
    expect(preflightDesignDocModel(undeclared, context).issues.map(issue => issue.code)).toContain("mapping-layer-undeclared")

    const unknownLayer = closureModel()
    unknownLayer.design!.layers.push({ code: "mid" })
    expect(preflightDesignDocModel(unknownLayer, context).issues.map(issue => issue.code)).toContain("unknown-design-layer")
  })

  it("2.2 指标物化 SQL 必须带 @metric 锚点、为 SELECT 且禁止 COUNT(*)", () => {
    const writeSql = closureModel()
    writeSql.design!.tableMappings[0]!.expression = "INSERT OVERWRITE TABLE ads_olist_sales_overview_d SELECT ..."
    const writeCodes = preflightDesignDocModel(writeSql, context).issues.map(issue => issue.code)
    expect(writeCodes).toContain("metric-expression-not-query")
    expect(writeCodes).toContain("metric-expression-anchor-missing")

    const countStar = closureModel()
    countStar.design!.tableMappings[0]!.expression = "-- @metric: M01 target=value name=M01 additivity=additive\nSELECT COUNT(*) AS value FROM olist_orders"
    expect(preflightDesignDocModel(countStar, context).issues.map(issue => issue.code)).toContain("metric-sql-count-star")
  })

  it("2.2 物化表达式不得把目标表自身当作来源表", () => {
    const sameTable = closureModel()
    sameTable.design!.tableMappings[0]!.expression = "-- @metric: M01 target=value name=M01 additivity=additive\nSELECT SUM(order_payment_value) AS value FROM olist_ads.ads_olist_sales_overview_d"
    const issues = preflightDesignDocModel(sameTable, context).issues
    expect(issues.map(issue => issue.code)).toContain("metric-target-table-used-as-source")
    expect(issues.find(issue => issue.code === "metric-target-table-used-as-source")?.message).toContain("ads_olist_sales_overview_d")

    const otherTable = closureModel()
    otherTable.design!.tableMappings[0]!.expression = "-- @metric: M01 target=value name=M01 additivity=additive\nSELECT SUM(order_payment_value) AS value FROM olist_orders"
    expect(preflightDesignDocModel(otherTable, context).issues.map(issue => issue.code)).not.toContain("metric-target-table-used-as-source")
  })

  it("2.3 清洗 SQL 锚点 action 必须与 1.5 一致，filter-rows 禁止 target，字段动作必须写 target", () => {
    const mismatched = closureModel()
    mismatched.cleaningRules[0]!.fields.action = "filter-rows"
    const codes = preflightDesignDocModel(mismatched, context).issues.map(issue => issue.code)
    expect(codes).toContain("cleaning-anchor-action-mismatch")

    const filterRows = closureModel()
    filterRows.cleaningRules[0]!.fields.action = "filter-rows"
    filterRows.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=filter-rows target=customer_city\nSELECT customer_city FROM olist_customers WHERE customer_city IS NOT NULL"
    expect(preflightDesignDocModel(filterRows, context).issues.map(issue => issue.code)).toContain("cleaning-filter-rows-target-forbidden")

    const noTarget = closureModel()
    noTarget.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=normalize-format\nSELECT LOWER(TRIM(customer_city)) FROM olist_customers"
    expect(preflightDesignDocModel(noTarget, context).issues.map(issue => issue.code)).toContain("cleaning-anchor-target-missing")

    const noAnchor = closureModel()
    noAnchor.design!.cleaningMappings![0].expression = "SELECT LOWER(TRIM(customer_city)) FROM olist_customers"
    expect(preflightDesignDocModel(noAnchor, context).issues.map(issue => issue.code)).toContain("cleaning-expression-anchor-missing")
  })

  it("2.4 质检 SQL 锚点 type 必须与规则类型一致，禁止注释/businessInputs 写 sourceTable/column/fromFields", () => {
    const mismatch = closureModel({
      qualityMapping: {
        expression: "-- @quality: q01 type=VALUE_RANGE column=customer_unique_id sourceTable=dim_olist_customer\nSELECT COUNT(*) FROM dim_olist_customer c WHERE c.customer_unique_id IS NULL",
      },
    })
    const mismatchCodes = preflightDesignDocModel(mismatch, context).issues.map(issue => issue.code)
    expect(mismatchCodes).toContain("quality-anchor-type-mismatch")
    expect(mismatchCodes.filter(code => code === "quality-anchor-forbidden-field").length).toBe(2)

    const forbiddenInput = closureModel()
    forbiddenInput.qualityRules[0]!.fields.businessInputs = JSON.stringify({ sourceTable: "dim_olist_customer", column: "customer_unique_id" })
    expect(preflightDesignDocModel(forbiddenInput, context).issues.map(issue => issue.code)).toContain("quality-business-input-forbidden")
  })

  it("2.4 NOT_NULL/VALUE_RANGE 只允许单个检测字段，多字段阻断", () => {
    const model = closureModel()
    model.design!.qualityMappings![0].targetField = "customer_unique_id, customer_city"
    const codes = preflightDesignDocModel(model, context).issues.map(issue => issue.code)
    expect(codes).toContain("quality-multi-field-not-allowed")
    expect(preflightDesignDocModel(model, context).ok).toBe(false)
  })

  it("2.2 指标表达式校验 @metric 必填属性与词表（name/additivity/direction/indicatorKind）", () => {
    const model = closureModel()
    model.design!.tableMappings[0]!.expression = "-- @metric: M01 target=value direction=sideways indicatorKind=guess fromFields=order_id\nSELECT SUM(order_payment_value) AS value FROM olist_orders"
    const codes = preflightDesignDocModel(model, context).issues.map(issue => issue.code)
    expect(codes).toContain("metric-anchor-name-missing")
    expect(codes).toContain("metric-anchor-additivity-missing")
    expect(codes).toContain("metric-anchor-direction-invalid")
    expect(codes).toContain("metric-anchor-indicator-kind-invalid")
    expect(codes).toContain("metric-anchor-forbidden-field")

    const badAdditivity = closureModel()
    badAdditivity.design!.tableMappings[0]!.expression = "-- @metric: M01 target=value name=M01 additivity=maybe\nSELECT SUM(order_payment_value) AS value FROM olist_orders"
    expect(preflightDesignDocModel(badAdditivity, context).issues.map(issue => issue.code)).toContain("metric-anchor-additivity-invalid")
  })

  it("2.2 指标 indicatorKind 必须与计算形态一致：单一聚合=atomic，多聚合复合=derived/composite", () => {
    const wrongDerived = closureModel()
    wrongDerived.design!.tableMappings[0]!.expression =
      "-- @metric: M01 target=value name=M01 additivity=additive indicatorKind=derived\nSELECT SUM(order_payment_value) AS value FROM olist_orders"
    expect(preflightDesignDocModel(wrongDerived, context).issues.map(issue => issue.code)).toContain("metric-indicator-kind-mismatch")

    const wrongAtomic = closureModel()
    wrongAtomic.design!.tableMappings[0]!.expression =
      "-- @metric: M01 target=value name=M01 additivity=additive indicatorKind=atomic\nSELECT SUM(order_payment_value) / NULLIF(COUNT(DISTINCT order_id), 0) AS value FROM olist_orders"
    expect(preflightDesignDocModel(wrongAtomic, context).issues.map(issue => issue.code)).toContain("metric-indicator-kind-mismatch")

    const correctDerived = closureModel()
    correctDerived.design!.tableMappings[0]!.expression =
      "-- @metric: M01 target=value name=M01 additivity=additive indicatorKind=derived\nSELECT SUM(order_payment_value) / NULLIF(COUNT(DISTINCT order_id), 0) AS value FROM olist_orders"
    expect(preflightDesignDocModel(correctDerived, context).issues.map(issue => issue.code)).not.toContain("metric-indicator-kind-mismatch")

    const correctAtomic = closureModel()
    correctAtomic.design!.tableMappings[0]!.expression =
      "-- @metric: M01 target=value name=M01 additivity=additive indicatorKind=atomic\nSELECT SUM(order_payment_value) AS value FROM olist_orders"
    expect(preflightDesignDocModel(correctAtomic, context).issues.map(issue => issue.code)).not.toContain("metric-indicator-kind-mismatch")

    const fieldMismatch = closureModel()
    fieldMismatch.indicators[0]!.fields.indicatorKind = "derived"
    fieldMismatch.design!.tableMappings[0]!.expression =
      "-- @metric: M01 target=value name=M01 additivity=additive indicatorKind=atomic\nSELECT SUM(order_payment_value) AS value FROM olist_orders"
    expect(preflightDesignDocModel(fieldMismatch, context).issues.map(issue => issue.code)).toContain("metric-indicator-kind-mismatch")
  })

  it("2.2 同一指标编码可物化到多个目标表，但物化表达式必须完全相同", () => {
    const same = closureModel()
    same.design!.tableMappings.push({
      code: "TM03", deliveryCode: "D01", layer: "ads", table: "ads_olist_sales_detail_d",
      materializes: ["M01"],
      expression: same.design!.tableMappings[0]!.expression!,
      sources: ["dim.dim_olist_customer"],
    })
    expect(preflightDesignDocModel(same, context).issues.map(issue => issue.code)).not.toContain("metric-expression-mismatch")

    const different = closureModel()
    different.design!.tableMappings.push({
      code: "TM03", deliveryCode: "D01", layer: "ads", table: "ads_olist_sales_detail_d",
      materializes: ["M01"],
      expression: "-- @metric: M01 target=value name=M01 additivity=additive\nSELECT SUM(order_payment_value) AS value FROM olist_customers",
      sources: ["dim.dim_olist_customer"],
    })
    const issue = preflightDesignDocModel(different, context).issues.find(item => item.code === "metric-expression-mismatch")
    expect(issue).toBeDefined()
    expect(issue?.itemRef).toBe("TM03")
    expect(issue?.message).toContain("M01")
  })

  it("2.3 清洗表达式校验 action 必填/词表与动作结构（filter-rows/dedupe/fill-missing/normalize-type）", () => {
    const missingAction = closureModel()
    missingAction.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city target=customer_city\nSELECT LOWER(TRIM(customer_city)) AS customer_city FROM olist_customers"
    expect(preflightDesignDocModel(missingAction, context).issues.map(issue => issue.code)).toContain("cleaning-anchor-action-missing")

    const invalidAction = closureModel()
    invalidAction.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=magic target=customer_city\nSELECT 1"
    expect(preflightDesignDocModel(invalidAction, context).issues.map(issue => issue.code)).toContain("cleaning-anchor-action-invalid")

    const dedupe = closureModel()
    dedupe.cleaningRules[0]!.fields.action = "dedupe"
    dedupe.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=dedupe\nSELECT customer_id FROM olist_customers GROUP BY customer_id"
    expect(preflightDesignDocModel(dedupe, context).issues.map(issue => issue.code)).toContain("cleaning-sql-dedupe-partition-missing")

    const fillMissing = closureModel()
    fillMissing.cleaningRules[0]!.fields.action = "fill-missing"
    fillMissing.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=fill-missing target=customer_city\nSELECT customer_city FROM olist_customers"
    expect(preflightDesignDocModel(fillMissing, context).issues.map(issue => issue.code)).toContain("cleaning-sql-fill-missing-expression-missing")

    const normalizeType = closureModel()
    normalizeType.cleaningRules[0]!.fields.action = "normalize-type"
    normalizeType.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=normalize-type target=customer_city\nSELECT customer_city FROM olist_customers"
    expect(preflightDesignDocModel(normalizeType, context).issues.map(issue => issue.code)).toContain("cleaning-sql-cast-missing")

    const filterRowsNoWhere = closureModel()
    filterRowsNoWhere.cleaningRules[0]!.fields.action = "filter-rows"
    filterRowsNoWhere.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=filter-rows\nSELECT customer_city FROM olist_customers"
    expect(preflightDesignDocModel(filterRowsNoWhere, context).issues.map(issue => issue.code)).toContain("cleaning-sql-predicate-missing")
  })

  it("分析需求与数仓设计名称保持一致：条目/字段/规则锚点名称不一致阻断", () => {
    const itemMismatch = closureModel()
    itemMismatch.indicators[0]!.name = "订单总额"
    itemMismatch.indicators[0]!.fields.name = "GMV"
    expect(preflightDesignDocModel(itemMismatch, context).issues.map(issue => issue.code)).toContain("item-name-mismatch")

    const metricMismatch = closureModel()
    metricMismatch.indicators[0]!.name = "订单总额"
    metricMismatch.indicators[0]!.fields.name = "订单总额"
    metricMismatch.design!.tableMappings[0]!.expression = "-- @metric: M01 target=value name=GMV additivity=additive\nSELECT SUM(order_payment_value) AS value FROM olist_orders"
    expect(preflightDesignDocModel(metricMismatch, context).issues.map(issue => issue.code)).toContain("metric-anchor-name-mismatch")

    const cleaningMismatch = closureModel()
    cleaningMismatch.design!.cleaningMappings![0].expression = "-- @cleaning: cln_city action=normalize-format target=customer_city name=城市名标准化\nSELECT LOWER(TRIM(customer_city)) AS customer_city FROM olist_customers"
    expect(preflightDesignDocModel(cleaningMismatch, context).issues.map(issue => issue.code)).toContain("cleaning-anchor-name-mismatch")

    const qualityMismatch = closureModel()
    qualityMismatch.design!.qualityMappings![0].expression = "-- @quality: q01 type=NOT_NULL name=客户主键唯一\nSELECT COUNT(*) AS abnormal_cnt FROM dim_olist_customer c WHERE c.customer_unique_id IS NULL"
    expect(preflightDesignDocModel(qualityMismatch, context).issues.map(issue => issue.code)).toContain("quality-anchor-name-mismatch")
  })

  it("指标数据时效按 实时/分钟/小时/天/周/月/年 归一，非法值阻断", () => {
    const valid = closureModel()
    valid.indicators[0]!.fields.refresh = "每日"
    expect(preflightDesignDocModel(valid, context).issues.map(issue => issue.code)).not.toContain("invalid-metric-freshness")

    const invalid = closureModel()
    invalid.indicators[0]!.fields.refresh = "随时"
    expect(preflightDesignDocModel(invalid, context).issues.map(issue => issue.code)).toContain("invalid-metric-freshness")
  })

  it("2.4 质检表达式校验 type 必填、治理属性禁止写入注释、必须为 SELECT", () => {
    const missingType = closureModel({
      qualityMapping: {
        expression: "-- @quality: q01\nSELECT COUNT(*) AS abnormal_cnt FROM dim_olist_customer c WHERE c.customer_unique_id IS NULL",
      },
    })
    expect(preflightDesignDocModel(missingType, context).issues.map(issue => issue.code)).toContain("quality-anchor-type-missing")

    const forbidden = closureModel({
      qualityMapping: {
        expression: "-- @quality: q01 type=NOT_NULL remediation=reject threshold=0 metricRef=metric:x\nSELECT COUNT(*) AS abnormal_cnt FROM dim_olist_customer c WHERE c.customer_unique_id IS NULL",
      },
    })
    expect(preflightDesignDocModel(forbidden, context).issues.filter(issue => issue.code === "quality-anchor-forbidden-field").length).toBe(3)

    const notQuery = closureModel({
      qualityMapping: {
        expression: "-- @quality: q01 type=NOT_NULL\n客户标识不能为空",
      },
    })
    expect(preflightDesignDocModel(notQuery, context).issues.map(issue => issue.code)).toContain("quality-expression-not-query")
  })
})

const FIELD_STATE = "table:hive/dim/dim_olist_customer/customer_state"
const FIELD_CITY = "table:hive/dim/dim_olist_customer/customer_city"
const FIELD_ZIP = "table:hive/dim/dim_olist_customer/customer_zip"
const FIELD_STATUS = "table:hive/dwd/dwd_olist_order_fact_d/order_status"

const EVENT_TIME_FIELD = "table:hive/olist_ods/olist_orders/order_purchase_timestamp"

function advancedContext(sourceFields: NonNullable<PreflightReferenceContext["sourceFields"]>): PreflightReferenceContext {
  return {
    ...context,
    sourceFields: {
      [EVENT_TIME_FIELD]: { type: "timestamp" },
      ...sourceFields,
    },
  }
}

describe("preflight v1.29 指标下钻维度约束（无序 sliceableBy）", () => {
  it("sliceableBy 字段均已发布时通过（不要求顺序）", () => {
    const model = closureModel()
    model.design!.metricDrills = [{
      metricCode: "M01",
      sliceableBy: [FIELD_CITY, FIELD_STATE],
    }]
    const result = preflightDesignDocModel(model, advancedContext({
      [FIELD_STATE]: { type: "varchar(32)" },
      [FIELD_CITY]: { type: "varchar(32)" },
    }))
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("1.4 有分析维度但缺 sliceableBy 严格阻断", () => {
    const model = closureModel()
    delete model.design!.metricDrills
    const result = preflightDesignDocModel(model, context)
    expect(result.issues.map(issue => issue.code)).toContain("metric-drill-missing")
    expect(result.ok).toBe(false)
  })

  it("sliceableBy 引用未发布 confirmed 字段 → error", () => {
    const model = closureModel()
    model.design!.metricDrills = [{
      metricCode: "M01",
      sliceableBy: [FIELD_STATE],
    }]
    const result = preflightDesignDocModel(model, advancedContext({}))
    const codes = result.issues.map(issue => issue.code)
    expect(codes).toContain("unresolved-drill-field")
    expect(result.ok).toBe(false)
  })

  it("sliceableBy 非 canonical/重复/空数组校验", () => {
    const badRef = closureModel()
    badRef.design!.metricDrills = [{
      metricCode: "M01",
      sliceableBy: ["dim.dim_olist_region.region_code"],
    }]
    expect(preflightDesignDocModel(badRef, context).issues.map(issue => issue.code)).toContain("invalid-source-field-ref")

    const duplicate = closureModel()
    duplicate.design!.metricDrills = [{
      metricCode: "M01",
      sliceableBy: [FIELD_STATE, FIELD_STATE],
    }]
    expect(preflightDesignDocModel(duplicate, advancedContext({ [FIELD_STATE]: { type: "varchar(32)" } })).issues.map(issue => issue.code)).toContain("duplicate-sliceable-by")

    const empty = closureModel()
    empty.design!.metricDrills = [{ metricCode: "M01", sliceableBy: [] }]
    const emptyCodes = preflightDesignDocModel(empty, context).issues.map(issue => issue.code)
    expect(emptyCodes).toContain("invalid-sliceable-by")
    expect(emptyCodes).toContain("metric-drill-missing")
  })

  it("canonicalFields 接口未提供或配置为空 → error 阻断定稿", () => {
    const model = closureModel()
    model.design!.metricDrills = [{ metricCode: "M01", sliceableBy: [FIELD_STATE] }]

    const noConfig = preflightDesignDocModel(model, {
      ...context,
      canonicalFields: undefined,
    })
    expect(noConfig.issues.map(issue => issue.code)).toContain("canonical-fields-unavailable")
    expect(noConfig.issues.find(issue => issue.code === "canonical-fields-unavailable")?.severity).toBe("error")
    expect(noConfig.ok).toBe(false)

    const emptyDims = preflightDesignDocModel(model, {
      ...context,
      canonicalFields: { dimensions: {} },
    })
    expect(emptyDims.issues.map(issue => issue.code)).toContain("canonical-fields-unavailable")
    expect(emptyDims.ok).toBe(false)
  })

  it("sliceableBy 字段不在 canonical_fields 标准字段清单 → non-canonical-sliceable-by 阻断", () => {
    const auxiliary = "table:hive/dim/dim_olist_product/product_category_name"
    const model = closureModel()
    model.design!.metricDrills = [{ metricCode: "M01", sliceableBy: [auxiliary] }]
    const result = preflightDesignDocModel(model, advancedContext({
      [auxiliary]: { type: "varchar(64)" },
    }))
    expect(result.issues.map(issue => issue.code)).toContain("non-canonical-sliceable-by")
    expect(result.ok).toBe(false)
  })

  it("时间字段允许进 sliceableBy 白名单，不参与标准维度字段 membership 判定", () => {
    const timeField = "table:hive/dim/dim_olist_customer/created_at"
    const model = closureModel()
    model.design!.metricDrills = [{ metricCode: "M01", sliceableBy: [timeField] }]
    const result = preflightDesignDocModel(model, advancedContext({
      [timeField]: { type: "timestamp" },
    }))
    expect(result.issues.map(issue => issue.code)).not.toContain("non-canonical-sliceable-by")
  })
})

describe("preflight v1.29 ValueDomain 与字段层级", () => {
  const baseFields = (): NonNullable<PreflightReferenceContext["sourceFields"]> => ({
    [FIELD_STATE]: { type: "varchar(32)" },
    [FIELD_CITY]: { type: "varchar(32)" },
    [FIELD_STATUS]: { type: "varchar(32)", constraints: { declared: { maxLength: 16 } } },
  })

  it("共享值域结构合法且引用字段类型/约束兼容时通过", () => {
    const model = closureModel()
    model.design!.valueDomains = [{
      name: "order_status",
      label: "订单状态",
      valueType: "string",
      values: [
        { code: "INIT", label: "待支付", aliases: ["未支付"], ordinal: 10 },
        { code: "PAID", label: "已支付", aliases: ["已付款"], ordinal: 20 },
      ],
      usedBy: [FIELD_STATUS],
      remark: "订单状态码表",
    }]
    const result = preflightDesignDocModel(model, advancedContext(baseFields()))
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("值域 code/别名归一冲突、parentCode 缺失/成环、类型与约束不兼容均阻断", () => {
    const conflict = closureModel()
    conflict.design!.valueDomains = [{
      name: "order_status", valueType: "string",
      values: [{ code: "INIT", label: "未支付" }, { code: "PAID", aliases: ["未支付"] }],
    }]
    expect(preflightDesignDocModel(conflict, context).issues.map(issue => issue.code)).toContain("value-domain-term-conflict")

    const dupNumeric = closureModel()
    dupNumeric.design!.valueDomains = [{
      name: "amount_level", valueType: "decimal",
      values: [{ code: "1.0" }, { code: "1" }],
    }]
    expect(preflightDesignDocModel(dupNumeric, context).issues.map(issue => issue.code)).toContain("duplicate-value-domain-code")

    const parent = closureModel()
    parent.design!.valueDomains = [{
      name: "category", valueType: "string",
      values: [
        { code: "A", parentCode: "B" },
        { code: "B", parentCode: "A" },
        { code: "C", parentCode: "MISSING" },
      ],
    }]
    const parentCodes = preflightDesignDocModel(parent, context).issues.map(issue => issue.code)
    expect(parentCodes).toContain("value-domain-parent-cycle")
    expect(parentCodes).toContain("value-domain-parent-missing")

    const incompatible = closureModel()
    incompatible.design!.valueDomains = [{
      name: "order_status", valueType: "string",
      values: [{ code: "INIT" }],
      usedBy: [FIELD_STATUS],
    }]
    const incompatibleIssue = preflightDesignDocModel(incompatible, advancedContext({
      ...baseFields(),
      [FIELD_STATUS]: { type: "decimal(18,2)" },
    })).issues.find(issue => issue.code === "value-domain-type-incompatible")
    expect(incompatibleIssue?.severity).toBe("error")

    const tooLong = closureModel()
    tooLong.design!.valueDomains = [{
      name: "long_status", valueType: "string",
      values: [{ code: "THIS_CODE_IS_TOO_LONG" }],
      usedBy: [FIELD_STATUS],
    }]
    const constraintIssue = preflightDesignDocModel(tooLong, advancedContext(baseFields())).issues
      .find(issue => issue.code === "value-domain-constraint-incompatible")
    expect(constraintIssue?.message).toContain("maxLength=16")
  })

  it("引用字段未发布、内嵌值域互斥、同字段多值域均阻断", () => {
    const unknownField = closureModel()
    unknownField.design!.valueDomains = [{
      name: "order_status", valueType: "string", values: [{ code: "INIT" }],
      usedBy: ["table:hive/dwd/dwd_missing/order_status"],
    }]
    expect(preflightDesignDocModel(unknownField, advancedContext(baseFields())).issues.map(issue => issue.code)).toContain("unresolved-value-domain-field")

    const inlineConflict = closureModel()
    inlineConflict.design!.valueDomains = [{
      name: "order_status", valueType: "string", values: [{ code: "INIT" }], usedBy: [FIELD_STATUS],
    }]
    expect(preflightDesignDocModel(inlineConflict, advancedContext({
      ...baseFields(),
      [FIELD_STATUS]: { type: "varchar(32)", inlineValueDomain: true },
    })).issues.map(issue => issue.code)).toContain("field-value-domain-conflict")

    const duplicate = closureModel()
    duplicate.design!.valueDomains = [
      { name: "domain_a", valueType: "string", values: [{ code: "INIT" }], usedBy: [FIELD_STATUS] },
      { name: "domain_b", valueType: "string", values: [{ code: "PAID" }], usedBy: [FIELD_STATUS] },
    ]
    expect(preflightDesignDocModel(duplicate, advancedContext(baseFields())).issues.map(issue => issue.code)).toContain("duplicate-field-value-domain")
  })

  it("数据库名真实性校验：表映射 database 缺失/写错、来源表与字段库名写错均阻断", () => {
    const baseCtx: PreflightReferenceContext = {
      ...context,
      tableDatabases: {
        ads_olist_sales_overview_d: "olist_ads",
        dim_olist_customer: "olist_dim",
        olist_customers: "olist_ods",
        dws_olist_order_d: "olist_dws",
      },
    }
    const good = closureModel()
    good.design!.tableMappings[0]!.database = "olist_ads"
    good.design!.tableMappings[1]!.database = "olist_dim"
    good.design!.tableMappings[0]!.sources = ["olist_dim.dim_olist_customer"]
    good.design!.cleaningMappings![0]!.sourceTable = "olist_ods.olist_customers"
    good.design!.metricDrills = [{
      metricCode: "M01",
      sliceableBy: ["table:hive/olist_dim/dim_olist_customer/customer_state"],
    }]
    expect(preflightDesignDocModel(good, baseCtx).ok, JSON.stringify(preflightDesignDocModel(good, baseCtx).issues)).toBe(true)

    const missingDb = closureModel()
    missingDb.design!.tableMappings[0]!.sources = ["olist_dim.dim_olist_customer"]
    missingDb.design!.cleaningMappings![0]!.sourceTable = "olist_ods.olist_customers"
    delete missingDb.design!.tableMappings[0]!.database
    const missingCodes = preflightDesignDocModel(missingDb, baseCtx).issues.map(issue => issue.code)
    expect(missingCodes).toContain("mapping-database-missing")

    const wrongDb = closureModel()
    wrongDb.design!.tableMappings[0]!.database = "dws"
    wrongDb.design!.tableMappings[1]!.database = "dim"
    wrongDb.design!.tableMappings[0]!.sources = ["dws.dws_olist_order_d"]
    wrongDb.design!.cleaningMappings![0]!.sourceTable = "dim.dim_olist_customer"
    wrongDb.design!.metricDrills = [{
      metricCode: "M01",
      sliceableBy: ["table:hive/dim/dim_olist_customer/customer_state"],
    }]
    const wrongIssues = preflightDesignDocModel(wrongDb, baseCtx).issues
    expect(wrongIssues.filter(issue => issue.code === "table-database-mismatch").length).toBeGreaterThanOrEqual(3)
    expect(wrongIssues.map(issue => issue.code)).toContain("field-database-mismatch")
    expect(wrongIssues.find(issue => issue.code === "table-database-mismatch")?.message).toContain("olist_")
  })

  it("2.2/2.3/2.4 备注必填：缺失或「—」阻断", () => {
    const baseline = closureModel()
    expect(preflightDesignDocModel(baseline, context).issues.map(issue => issue.code)).not.toContain("missing-remark")

    const missing = closureModel()
    delete missing.indicators[0]!.fields.remark
    delete missing.cleaningRules[0]!.fields.remark
    missing.qualityRules[0]!.fields.remark = "—"
    const issues = preflightDesignDocModel(missing, context).issues.filter(issue => issue.code === "missing-remark")
    expect(issues.map(issue => issue.itemType).sort()).toEqual(["cleaningRules", "indicators", "qualityRules"])
    expect(issues.every(issue => issue.severity === "error")).toBe(true)
  })

  it("字段层级自环/成环/多父/与已发布 parentField 冲突均阻断", () => {
    const cycle = closureModel()
    cycle.design!.fieldHierarchies = [
      { child: FIELD_CITY, parent: FIELD_STATE },
      { child: FIELD_STATE, parent: FIELD_CITY },
    ]
    const codes = preflightDesignDocModel(cycle, advancedContext(baseFields())).issues.map(issue => issue.code)
    expect(codes).toContain("field-hierarchy-cycle")

    const multiple = closureModel()
    multiple.design!.fieldHierarchies = [
      { child: FIELD_CITY, parent: FIELD_STATE },
      { child: FIELD_CITY, parent: FIELD_ZIP },
    ]
    expect(preflightDesignDocModel(multiple, advancedContext(baseFields())).issues.map(issue => issue.code)).toContain("field-hierarchy-multiple-parent")

    const conflict = closureModel()
    conflict.design!.fieldHierarchies = [{ child: FIELD_CITY, parent: FIELD_ZIP }]
    const conflictCode = preflightDesignDocModel(conflict, advancedContext({
      ...baseFields(),
      [FIELD_CITY]: { type: "varchar(32)", parentField: FIELD_STATE },
    })).issues.find(issue => issue.code === "field-hierarchy-conflict")
    expect(conflictCode?.severity).toBe("error")
  })
})

describe("preflight v1.30 字段别名与时间绑定引用", () => {
  const NEW_TABLE = "dwd_olist_order_d"
  const TIME_FIELD = "table:hive/olist_dwd/dwd_olist_order_d/order_time"
  const ALIAS_FIELD = "table:hive/dim/dim_olist_product/product_category_en"
  const PEER_FIELD = "table:hive/dim/dim_olist_product/product_category_name"

  function v130Model(overrides: {
    sourceFields?: NonNullable<PreflightReferenceContext["sourceFields"]>
    fieldAliases?: Array<{ field: string; aliases: string[]; remark?: string }>
    eventTimeField?: string
  } = {}): DesignDocModel {
    return {
      schemaVersion: "design-doc/v1",
      documentHash: "0".repeat(64),
      indicators: [{
        code: "M01",
        name: "GMV",
        proposedId: "metric:olist_m01_gmv",
        fields: {
          remark: "GMV 备注",
          caliber: "SUM(amount)",
          grain: "订单",
          metricGrain: "订单",
          sourceTable: NEW_TABLE,
          eventTimeField: overrides.eventTimeField ?? TIME_FIELD,
          timeGrain: "day",
          timeFieldSource: "explicit",
          usesCleaning: "—",
          caliberVersion: "v1",
        },
      }],
      cleaningRules: [],
      qualityRules: [],
      acceptanceItems: [],
      deliveryObjects: [],
      openQuestions: [],
      design: {
        layers: [{ code: "dwd" }],
        tableMappings: [{
          code: "TM01",
          layer: "dwd",
          table: NEW_TABLE,
          materializes: ["M01"],
          expression: `-- @metric: M01 target=value name=GMV additivity=additive indicatorKind=atomic\nSELECT SUM(amount) AS value FROM ${NEW_TABLE} WHERE order_time IS NOT NULL`,
        }],
        ...(overrides.fieldAliases ? { fieldAliases: overrides.fieldAliases } : {}),
      },
    } as DesignDocModel
  }

  it("sourceTable 允许引用 tableMappings 新建表（未发布）；eventTimeField 须为已发布 SourceField", () => {
    const okCtx: PreflightReferenceContext = {
      ...context,
      sourceFields: { [TIME_FIELD]: { type: "timestamp" } },
    }
    const ok = preflightDesignDocModel(v130Model(), okCtx)
    expect(ok.issues.map(issue => issue.code)).not.toContain("unresolved-source-table")
    expect(ok.issues.map(issue => issue.code)).not.toContain("unresolved-time-event-field")

    const missingTime = preflightDesignDocModel(v130Model(), { ...context, sourceFields: {} })
    expect(missingTime.issues.map(issue => issue.code)).toContain("unresolved-time-event-field")
  })

  it("字段别名引用不存在字段或与同表已发布字段别名冲突均阻断", () => {
    const ctx: PreflightReferenceContext = {
      ...context,
      sourceFields: {
        [TIME_FIELD]: { type: "timestamp" },
        [ALIAS_FIELD]: { type: "varchar(64)" },
        [PEER_FIELD]: { type: "varchar(64)", name: "商品品类", aliases: ["品类"] },
      },
    }
    const unknown = preflightDesignDocModel(v130Model({
      fieldAliases: [{ field: "table:hive/dim/dim_olist_product/missing_col", aliases: ["商品品类"] }],
    }), ctx)
    expect(unknown.issues.map(issue => issue.code)).toContain("unresolved-field-alias")

    const conflict = preflightDesignDocModel(v130Model({
      fieldAliases: [{ field: ALIAS_FIELD, aliases: ["品类"] }],
    }), ctx)
    expect(conflict.issues.map(issue => issue.code)).toContain("field-alias-conflict")
  })
})
