import { describe, expect, it } from "vitest"
import { preflightDesignDocModel, type PreflightReferenceContext } from "../../src/core/design-doc-model/preflight"
import type { DesignDocItem, DesignDocModel } from "@dataforge/contracts"

const TIME_BINDING = "字段=order_purchase_timestamp, grain=day, role=order, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit"

function metricItem(code = "m01", fields: Record<string, string> = {}): DesignDocItem {
  return {
    code,
    name: code,
    fields: {
      definition: "有效订单支付金额之和",
      sourceTable: "olist_ods.olist_orders",
      targetTable: "olist_ads.ads_olist_sales_overview_d",
      unit: "元",
      metricGrain: "订单",
      additivity: "additive",
      direction: "higher_better",
      remark: "指标备注",
      ...fields,
    },
  }
}

const context: PreflightReferenceContext = {
  publishedTables: ["olist_orders", "olist_order_items", "olist_customers", "dim_olist_customer"],
  publishedDimensions: ["dim_olist_geolocation", "dim_olist_product", "dim_olist_customer"],
  canonicalFields: {
    dimensions: {
      商品品类: ["product_category_en"],
      客户州: ["customer_state"],
      客户城市: ["customer_city"],
      地区州: ["geolocation_state"],
      订单状态: ["order_status"],
    },
  },
  tableDatabases: {
    ads_olist_sales_overview_d: "olist_ads",
    dim_olist_customer: "olist_dim",
    olist_orders: "olist_ods",
    olist_customers: "olist_ods",
  },
}

function closureModel(overrides: {
  sources?: string[]
  cleaningTarget?: string
  qualityTarget?: string
  layers?: Array<{ code: string }>
  indicators?: Array<{ code: string }>
  cleaningMappings?: boolean
  qualityMappings?: boolean
  metricDrills?: Array<{ metricCode: string; sliceableBy: string[] }>
  qualityFields?: Record<string, string>
  qualityMapping?: Record<string, string>
  cleaningFields?: Record<string, string>
} = {}): DesignDocModel {
  const qualityFields: Record<string, string> = {
    meaning: "客户唯一标识非空检查",
    type: "NOT_NULL",
    target: "dim_olist_customer.customer_unique_id",
    severity: "P0",
    handling: "reject",
    trigger: "on-load",
    acceptance: "abnormal_cnt <= 0",
    threshold: "0 行",
    remark: "质检规则备注",
    ...overrides.qualityFields,
  }
  const indicatorCodes = (overrides.indicators ?? [{ code: "m01" }]).map(item => item.code)
  return {
    schemaVersion: "design-doc/v1",
    indicators: indicatorCodes.map(code => metricItem(code)),
    cleaningRules: [{
      code: "cln_city",
      name: "城市标准化",
      fields: {
        meaning: "客户城市名称标准化",
        action: "normalize-format",
        sourceTable: "olist_customers",
        targetTable: "olist_dim.dim_olist_customer",
        targetFields: "customer_city",
        targetLevel: "field",
        remark: "清洗规则备注",
        ...overrides.cleaningFields,
      },
    }],
    qualityRules: [{
      code: "q01",
      name: "客户唯一",
      fields: qualityFields,
    }],
    acceptanceItems: [],
    deliveryObjects: [{
      code: "D01",
      name: "销售总览",
      fields: { grain: "下单日", materializes: indicatorCodes.join(",") },
    }],
    openQuestions: [],
    design: {
      layers: overrides.layers ?? [{ code: "ads" }, { code: "dim" }],
      tableMappings: [
        {
          code: "TM01",
          deliveryCode: "D01",
          layer: "ads",
          database: "olist_ads",
          table: "ads_olist_sales_overview_d",
          materializes: indicatorCodes,
          sources: overrides.sources ?? ["olist_dim.dim_olist_customer"],
        },
        {
          code: "TM02",
          deliveryCode: "D01",
          layer: "dim",
          database: "olist_dim",
          table: "dim_olist_customer",
          materializes: [],
        },
      ],
      ...(overrides.cleaningMappings === false ? {} : {
        cleaningMappings: [{
          ruleCode: "cln_city",
          sourceTable: "olist_ods.olist_customers",
          targetTable: overrides.cleaningTarget ?? "dim_olist_customer",
        }],
      }),
      ...(overrides.qualityMappings === false ? {} : {
        qualityMappings: [{
          ruleCode: "q01",
          ruleType: "NOT_NULL",
          targetTable: overrides.qualityTarget ?? "dim_olist_customer",
          targetField: "customer_unique_id",
          severity: "P0",
          handling: "reject",
          threshold: "0 行",
          ...overrides.qualityMapping,
        }],
      }),
      metricDrills: overrides.metricDrills ?? indicatorCodes.map(code => ({
        metricCode: code,
        sliceableBy: ["table:hive/olist_dim/dim_olist_customer/customer_state"],
      })),
      metricTimeBindings: indicatorCodes.map(code => ({
        metricCode: code,
        field: "order_purchase_timestamp",
        grain: "day",
        role: "order",
        timezone: "America/Sao_Paulo",
        alignment: "start_inclusive_end_exclusive",
        requiredFilter: false,
      })),
    },
  } as DesignDocModel
}

describe("preflight 新协议基线", () => {
  it("新协议完整模型无阻断", () => {
    const result = preflightDesignDocModel(closureModel(), context)
    expect(result.issues.filter(item => item.severity !== "warning")).toEqual([])
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("不再要求 2.2/2.3/2.4 承载实现表达式、物理映射或指标物化", () => {
    const model = closureModel({ cleaningMappings: false, qualityMappings: false })
    const result = preflightDesignDocModel(model, context)
    expect(result.issues.map(item => item.code)).not.toContain("mapping-missing-expression")
    expect(result.issues.map(item => item.code)).not.toContain("unmapped-cleaning-rule")
    expect(result.issues.map(item => item.code)).not.toContain("unmapped-quality-rule")
    expect(result.issues.map(item => item.code)).not.toContain("unmaterialized-indicator")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })
})

describe("preflight 设计段闭合", () => {
  it("表映射上游来源不在 tableMappings 也不是已发布资产 → error", () => {
    const result = preflightDesignDocModel(closureModel({ sources: ["hive/olist_dws/dws_olist_trade_d"] }), context)
    const issue = result.issues.find(item => item.code === "unresolved-mapping-source")
    expect(issue?.severity).toBe("error")
    expect(result.ok).toBe(false)
  })

  it("清洗/质检目标表不在映射 → 分别 error", () => {
    const cleaning = preflightDesignDocModel(closureModel({ cleaningTarget: "hive/olist_dwd/dwd_olist_order_item_fact_d" }), context)
    expect(cleaning.issues.find(item => item.code === "unresolved-cleaning-target")?.itemRef).toBe("cln_city")
    const quality = preflightDesignDocModel(closureModel({ qualityTarget: "hive/olist_dws/dws_olist_trade_d" }), context)
    expect(quality.issues.find(item => item.code === "unresolved-quality-target")?.itemRef).toBe("q01")
  })

  it("后端不可达时闭合检查与 canonicalFields 缺失均降级为 warning，不阻断本地定稿", () => {
    const result = preflightDesignDocModel(closureModel({ sources: ["hive/olist_dws/dws_olist_trade_d"] }))
    expect(result.issues.find(item => item.code === "unresolved-mapping-source")?.severity).toBe("warning")
    expect(result.issues.find(item => item.code === "canonical-fields-unavailable")?.severity).toBe("warning")
    expect(result.ok).toBe(true)
  })

  it("声明了分层却没有任何表映射 → warning（ods 除外）", () => {
    const result = preflightDesignDocModel(closureModel({ layers: [{ code: "ads" }, { code: "dim" }, { code: "dws" }, { code: "ods" }] }), context)
    const warnings = result.issues.filter(item => item.code === "empty-layer")
    expect(warnings).toHaveLength(1)
    expect(warnings[0].itemRef).toBe("dws")
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("已删除的 severity-downgraded / threshold-drift / handling-drift 不再产生（2.4 为业务字段唯一权威）", () => {
    const model = closureModel({ qualityFields: { severity: "P0", threshold: "0 行", handling: "reject" }, qualityMapping: { severity: "P2", threshold: "≤5 行", handling: "mark-and-keep" } })
    const codes = preflightDesignDocModel(model, context).issues.map(item => item.code)
    expect(codes).not.toContain("severity-downgraded")
    expect(codes).not.toContain("threshold-drift")
    expect(codes).not.toContain("handling-drift")
  })

  it("已删除 cleaning-target-layer-mismatch（targetLayer 由解析器反推，不再手写冲突）", () => {
    const model = closureModel()
    model.design!.cleaningMappings = [{
      ruleCode: "cln_city",
      sourceTable: "olist_ods.olist_customers",
      targetTable: "dim_olist_customer",
      targetLayer: "ads",
    }]
    expect(preflightDesignDocModel(model, context).issues.map(item => item.code)).not.toContain("cleaning-target-layer-mismatch")
  })

  it("ads 表不物化指标/未绑定交付对象 → error；materializes 引用不存在指标 → error", () => {
    const noMetric = closureModel()
    noMetric.design!.tableMappings[0]!.materializes = []
    expect(preflightDesignDocModel(noMetric, context).issues.some(item => item.code === "ads-table-without-metric")).toBe(true)

    const noDelivery = closureModel()
    delete noDelivery.design!.tableMappings[0]!.deliveryCode
    expect(preflightDesignDocModel(noDelivery, context).issues.some(item => item.code === "ads-table-without-delivery")).toBe(true)

    const unknown = closureModel()
    unknown.design!.tableMappings[0]!.materializes.push("m99")
    expect(preflightDesignDocModel(unknown, context).issues.some(item => item.code === "unknown-materialized-indicator")).toBe(true)
  })

  it("1.7 交付对象承载指标范围校验保持", () => {
    const model = closureModel({ indicators: [{ code: "m01" }, { code: "m02" }] })
    model.design!.tableMappings[0]!.materializes = ["m01"]
    model.deliveryObjects[0]!.fields.materializes = "m01,m02"
    const result = preflightDesignDocModel(model, context)
    expect(result.issues.map(item => item.code)).toContain("unmaterialized-declared-metric")
  })

  it("阻断级待确认问题未解决 → error；已解决放行", () => {
    const open = closureModel()
    open.openQuestions = [{ code: "OQ1", question: "GMV 是否含运费待确认", blocking: true, status: "open" }]
    expect(preflightDesignDocModel(open, context).issues.some(item => item.code === "blocking-open-question")).toBe(true)
    const resolved = closureModel()
    resolved.openQuestions = [{ code: "OQ1", question: "已确认", blocking: true, status: "resolved" }]
    expect(preflightDesignDocModel(resolved, context).issues.some(item => item.code === "blocking-open-question")).toBe(false)
  })
})

describe("preflight 命名/表/库/DDL 契约", () => {
  it("身份三项校验已删除，保留 code-format-invalid 与表名规范校验", () => {
    const model = closureModel()
    const codes = preflightDesignDocModel(model, context).issues.map(item => item.code)
    expect(codes).not.toContain("missing-identity-id")
    expect(codes).not.toContain("identity-prefix-mismatch")
    expect(codes).not.toContain("code-asset-id-mismatch")

    const badCode = closureModel()
    badCode.indicators[0]!.code = "M01"
    expect(preflightDesignDocModel(badCode, context).issues.some(item => item.code === "code-format-invalid")).toBe(true)

    const noCycle = closureModel()
    noCycle.design!.tableMappings[0]!.table = "ads_olist_sales_overview"
    expect(preflightDesignDocModel(noCycle, context).issues.some(item => item.code === "table-name-missing-cycle")).toBe(true)
  })

  it("dwd/dws/ads 表名须同时包含维度段与指标主题段（至少 5 段）", () => {
    const missingParts = closureModel()
    missingParts.design!.tableMappings[0]!.table = "ads_olist_sales_d"
    expect(preflightDesignDocModel(missingParts, context).issues.some(item => item.code === "table-name-missing-dimension-or-metric")).toBe(true)

    const valid = closureModel()
    valid.design!.tableMappings[0]!.table = "ads_olist_cust_region_order_delivery_review_d"
    const codes = preflightDesignDocModel(valid, context).issues.map(item => item.code)
    expect(codes).not.toContain("table-name-missing-dimension-or-metric")
    expect(codes).not.toContain("table-name-shape")
  })

  it("物理表 database 缺失/写错与来源表库名不规范阻断", () => {
    const missingDb = closureModel()
    delete missingDb.design!.tableMappings[0]!.database
    expect(preflightDesignDocModel(missingDb, context).issues.some(item => item.code === "mapping-database-missing")).toBe(true)

    const wrongDb = closureModel()
    wrongDb.design!.tableMappings[0]!.database = "dws"
    expect(preflightDesignDocModel(wrongDb, context).issues.some(item => item.code === "table-database-mismatch")).toBe(true)
  })

  it("DDL 主键/表类型/业务域缺失或表类型不匹配 → error", () => {
    const result = preflightDesignDocModel(closureModel(), {
      ...context,
      tableDdlProperties: {
        ads_olist_sales_overview_d: {},
        dim_olist_customer: { primaryKey: "customer_id", tableType: "fact", businessDomains: ["olist"] },
      },
      registeredDomains: ["olist"],
    })
    const codes = result.issues.map(item => item.code)
    expect(codes).toContain("ddl-primary-key-missing")
    expect(codes).toContain("ddl-table-type-missing")
    expect(codes).toContain("ddl-table-type-mismatch")
    expect(codes).toContain("ddl-business-domain-missing")
  })

  it("质检检测字段不在目标表列清单 → error", () => {
    const model = closureModel({ qualityMapping: { targetField: "customer_unique_id, customer_phone" } })
    const result = preflightDesignDocModel(model, {
      ...context,
      tableFields: { dim_olist_customer: ["customer_id", "customer_unique_id", "customer_city"] },
    })
    expect(result.issues.find(item => item.code === "unknown-target-field")?.severity).toBe("error")
  })

  it("2.2/2.3/2.4 备注必填", () => {
    const missing = closureModel()
    delete missing.indicators[0]!.fields.remark
    delete missing.cleaningRules[0]!.fields.remark
    missing.qualityRules[0]!.fields.remark = "—"
    const issues = preflightDesignDocModel(missing, context).issues.filter(item => item.code === "missing-remark")
    expect(issues.map(item => item.itemType).sort()).toEqual(["cleaningRules", "indicators", "qualityRules"])
  })
})

describe("preflight 2.2 指标定义与可下钻维度", () => {
  it("2.2 新规范字段缺失/非法由 design-spec 阻断（业务定义/来源表/目标表）", () => {
    const noDefinition = closureModel()
    noDefinition.indicators[0]!.fields.definition = ""
    expect(preflightDesignDocModel(noDefinition, context).issues.map(item => item.code)).toContain("metric-definition-missing")

    const bareSource = closureModel()
    bareSource.indicators[0]!.fields.sourceTable = "olist_orders"
    expect(preflightDesignDocModel(bareSource, context).issues.map(item => item.code)).toContain("metric-source-table-invalid")

    const noTarget = closureModel()
    noTarget.indicators[0]!.fields.targetTable = ""
    expect(preflightDesignDocModel(noTarget, context).issues.map(item => item.code)).toContain("METRIC_TARGET_TABLE_REQUIRED")
  })

  it("旧协议字段/@metric 锚点被拒绝", () => {
    for (const legacyKey of ["usesCleaning", "logicalExpression", "timeBinding", "joinPath", "querySemantics"]) {
      const legacy = closureModel()
      legacy.indicators[0]!.fields[legacyKey] = "x"
      expect(preflightDesignDocModel(legacy, context).issues.map(item => item.code), legacyKey).toContain("legacy-metric-field")
    }

    const anchor = closureModel()
    anchor.indicators[0]!.fields.validationSql = "-- @metric: m01 target=value\nSELECT SUM(x) AS value FROM t"
    expect(preflightDesignDocModel(anchor, context).issues.map(item => item.code)).toContain("legacy-metric-anchor")
  })

  it("discoverable sliceableBy 支持 3 段式与 canonical 字段；缺失/不在 canonical_fields 阻断", () => {
    const threePart = closureModel({
      metricDrills: [{ metricCode: "m01", sliceableBy: ["olist_dim.dim_olist_customer.customer_state"] }],
    })
    expect(preflightDesignDocModel(threePart, context).issues.filter(item => item.severity !== "warning")).toEqual([])

    const missing = closureModel({ metricDrills: [] })
    missing.indicators[0]!.fields.drill = "客户州"
    expect(preflightDesignDocModel(missing, context).issues.map(item => item.code)).toContain("metric-drill-missing")

    const auxiliary = closureModel({
      metricDrills: [{ metricCode: "m01", sliceableBy: ["table:hive/dim/dim_olist_product/product_category_name"] }],
    })
    expect(preflightDesignDocModel(auxiliary, context).issues.map(item => item.code)).toContain("non-canonical-sliceable-by")

    const noConfig = preflightDesignDocModel(closureModel({ metricDrills: [{ metricCode: "m01", sliceableBy: ["table:hive/olist_dim/dim_olist_customer/customer_state"] }] }), {
      ...context,
      canonicalFields: undefined,
    })
    expect(noConfig.issues.find(item => item.code === "canonical-fields-unavailable")?.severity).toBe("warning")
    expect(noConfig.ok, JSON.stringify(noConfig.issues)).toBe(true)
  })
})

describe("preflight 2.5/2.6/2.7 引用真实性", () => {
  const FIELD_STATE = "table:hive/olist_dim/dim_olist_customer/customer_state"
  const FIELD_CITY = "table:hive/olist_dim/dim_olist_customer/customer_city"
  const FIELD_STATUS = "table:hive/olist_dwd/dwd_olist_order_fact_d/order_status"
  const FIELD_STATE_3P = "olist_dim.dim_olist_customer.customer_state"
  const FIELD_CITY_3P = "olist_dim.dim_olist_customer.customer_city"
  const FIELD_STATUS_3P = "olist_dwd.dwd_olist_order_fact_d.order_status"

  it("值域/字段层级/字段别名引用已发布字段且无冲突", () => {
    const model = closureModel({
      metricDrills: [{ metricCode: "m01", sliceableBy: [FIELD_STATE] }],
    })
    model.design!.valueDomains = [{
      name: "order_status",
      label: "订单状态",
      valueType: "string",
      source: "内嵌枚举",
      values: [
        { code: "INIT", label: "待支付", ordinal: 10 },
        { code: "PAID", label: "已支付", ordinal: 20 },
      ],
      usedBy: [FIELD_STATUS],
      remark: "订单状态码表",
    }]
    model.design!.fieldHierarchies = [{ child: FIELD_CITY, parent: FIELD_STATE }]
    model.design!.fieldAliases = [{ field: FIELD_STATE, aliases: ["客户州", "收货州"] }]
    const result = preflightDesignDocModel(model, {
      ...context,
      sourceFields: {
        [FIELD_STATE]: { type: "varchar(32)", name: "客户州" },
        [FIELD_CITY]: { type: "varchar(32)", name: "客户城市" },
        [FIELD_STATUS]: { type: "varchar(32)", constraints: { declared: { maxLength: 16 } } },
      },
      publishedValueDomains: {},
    })
    expect(result.issues.filter(item => item.severity !== "warning"), JSON.stringify(result.issues)).toEqual([])
  })

  it("2.5/2.6/2.7 使用 库.表.列 三段式引用同样可解析到已发布字段", () => {
    const model = closureModel({
      metricDrills: [{ metricCode: "m01", sliceableBy: [FIELD_STATE_3P] }],
    })
    model.design!.valueDomains = [{
      name: "order_status",
      label: "订单状态",
      valueType: "string",
      source: "内嵌枚举",
      values: [{ code: "INIT", label: "待支付" }],
      usedBy: [FIELD_STATUS_3P],
      remark: "订单状态码表",
    }]
    model.design!.fieldHierarchies = [{ child: FIELD_CITY_3P, parent: FIELD_STATE_3P }]
    model.design!.fieldAliases = [{ field: FIELD_STATE_3P, aliases: ["客户州"] }]
    const result = preflightDesignDocModel(model, {
      ...context,
      sourceFields: {
        [FIELD_STATE]: { type: "varchar(32)", name: "客户州" },
        [FIELD_CITY]: { type: "varchar(32)", name: "客户城市" },
        [FIELD_STATUS]: { type: "varchar(32)", constraints: { declared: { maxLength: 16 } } },
      },
      publishedValueDomains: {},
    })
    expect(result.issues.filter(item => item.severity !== "warning"), JSON.stringify(result.issues)).toEqual([])
  })

  it("2.5 引用表 DDL 列存在性校验（本地有列清单时）", () => {
    const model = closureModel()
    model.design!.valueDomains = [{
      name: "city_code",
      label: "城市编码",
      valueType: "string",
      source: "引用表",
      sourceTable: "olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code)",
      values: [],
      usedBy: [FIELD_STATE_3P],
      remark: "维表",
    }]
    const result = preflightDesignDocModel(model, {
      ...context,
      sourceFields: { [FIELD_STATE]: { type: "varchar(32)" } },
      tableFields: { dim_city: ["city_code", "city_name"] },
    })
    expect(result.issues.map(item => item.code)).toContain("value-domain-reference-column-missing")
  })

  it("字段别名与同表已发布字段别名冲突阻断", () => {
    const model = closureModel()
    model.design!.fieldAliases = [{ field: FIELD_CITY, aliases: ["客户州"] }]
    const result = preflightDesignDocModel(model, {
      ...context,
      sourceFields: {
        [FIELD_STATE]: { type: "varchar(32)", name: "客户州", aliases: ["客户所在州"] },
        [FIELD_CITY]: { type: "varchar(32)" },
      },
    })
    expect(result.issues.map(item => item.code)).toContain("field-alias-conflict")
  })

  it("未发布字段/值域类型不兼容阻断", () => {
    const model = closureModel()
    model.design!.valueDomains = [{
      name: "order_status", valueType: "string", source: "内嵌枚举", values: [{ code: "INIT" }], usedBy: [FIELD_STATUS],
    }]
    const result = preflightDesignDocModel(model, {
      ...context,
      sourceFields: { [FIELD_STATUS]: { type: "decimal(18,2)" } },
    })
    expect(result.issues.map(item => item.code)).toContain("value-domain-type-incompatible")
  })
})

describe("preflight P2：多来源来源表展开与窗口字段关联", () => {
  function withSource(fields: Record<string, string>) {
    const model = closureModel()
    const indicator = model.indicators[0]!
    indicator.fields = { ...indicator.fields, ...fields }
    return model
  }

  it("多来源 sourceTable 每个 db.table 都解析到设计映射/已发布资产时无 unresolved-source-table", () => {
    const model = withSource({
      sourceTable: "UNION_ALL(olist_ods.olist_orders, olist_ods.olist_order_items)",
      sourceSpec: JSON.stringify({
        combine: "UNION_ALL",
        sources: [{ table: "olist_ods.olist_orders" }, { table: "olist_ods.olist_order_items" }],
      }),
    })
    const result = preflightDesignDocModel(model, context)
    expect(result.issues.filter(item => item.code === "unresolved-source-table")).toEqual([])
  })

  it("多来源来源表中任一未解析表只对该表报 unresolved-source-table", () => {
    const model = withSource({
      sourceTable: "UNION_ALL(olist_ods.olist_orders, olist_ods.olist_missing)",
      sourceSpec: JSON.stringify({
        combine: "UNION_ALL",
        sources: [{ table: "olist_ods.olist_orders" }, { table: "olist_ods.olist_missing" }],
      }),
    })
    const result = preflightDesignDocModel(model, context)
    const unresolved = result.issues.filter(item => item.code === "unresolved-source-table")
    expect(unresolved).toHaveLength(1)
    expect(unresolved[0]!.message).toContain('来源表 "olist_ods.olist_missing"')
    expect(unresolved[0]!.message).toContain("UNION_ALL")
  })

  it("窗口派生校验窗口字段与来源表列清单关联：合法字段通过，缺失列阻断", () => {
    const model = withSource({
      sourceTable: "olist_ods.olist_orders",
      derivation: "WINDOW",
      windowSpec: JSON.stringify({
        partitionBy: ["customer_id"],
        orderBy: ["order_date DESC"],
        frame: "ROWS BETWEEN 6 PRECEDING AND CURRENT ROW",
      }),
    })
    const ctx: PreflightReferenceContext = {
      ...context,
      tableFields: { olist_orders: ["order_id", "customer_id", "order_date", "pay_amt"] },
    }
    const valid = preflightDesignDocModel(model, ctx)
    expect(valid.issues.filter(item => item.code === "unresolved-window-field")).toEqual([])

    model.indicators[0]!.fields.windowSpec = JSON.stringify({
      partitionBy: ["customer_id"],
      orderBy: ["missing_date DESC"],
    })
    const invalid = preflightDesignDocModel(model, ctx)
    const issue = invalid.issues.find(item => item.code === "unresolved-window-field")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("missing_date")
    expect(invalid.ok).toBe(false)
  })

  it("窗口规格结构非法经 design-spec 在 preflight 中阻断", () => {
    const model = withSource({
      sourceTable: "olist_ods.olist_orders",
      derivation: "WINDOW",
      windowSpec: JSON.stringify({ frame: "BETWEEN 6 PRECEDING AND CURRENT ROW" }),
    })
    const result = preflightDesignDocModel(model, context)
    expect(result.issues.map(item => item.code)).toContain("metric-window-spec-invalid")
    expect(result.ok).toBe(false)
  })
})

describe("preflight P2：来源表元数据子语法、sourceSpec 一致性与 backendCode", () => {
  function withSource(fields: Record<string, string>) {
    const model = closureModel()
    const indicator = model.indicators[0]!
    indicator.fields = { ...indicator.fields, ...fields }
    return model
  }

  it("多来源条目带 branchFilter/timeField/drillableFields 时解析成功；timeField 与 drillableFields 经列清单校验", () => {
    const model = withSource({
      sourceTable: "UNION_ALL(olist_ods.olist_orders{timeField=order_date;branchFilter=status='paid,refunded';drillableFields=olist_dim.dim_olist_customer.customer_state}, olist_ods.olist_order_items{timeField=order_date})",
      sourceSpec: JSON.stringify({
        combine: "UNION_ALL",
        sources: [
          {
            table: "olist_ods.olist_orders",
            branchFilter: "status='paid,refunded'",
            timeField: "order_date",
            drillableFields: ["olist_dim.dim_olist_customer.customer_state"],
          },
          { table: "olist_ods.olist_order_items", timeField: "order_date" },
        ],
      }),
    })
    const ctx: PreflightReferenceContext = {
      ...context,
      tableFields: {
        olist_orders: ["order_id", "order_date", "status"],
        olist_order_items: ["order_id", "order_date"],
      },
    }
    const valid = preflightDesignDocModel(model, ctx)
    expect(valid.issues.filter(item => [
      "unresolved-source-table", "unresolved-time-event-field", "unresolved-drill-field",
      "metric-source-table-invalid", "metric-source-spec-invalid",
    ].includes(item.code))).toEqual([])

    model.indicators[0]!.fields.sourceTable = "UNION_ALL(olist_ods.olist_orders{timeField=missing_time;drillableFields=olist_ods.olist_orders.missing_col}, olist_ods.olist_order_items)"
    model.indicators[0]!.fields.sourceSpec = JSON.stringify({
      combine: "UNION_ALL",
      sources: [
        {
          table: "olist_ods.olist_orders",
          timeField: "missing_time",
          drillableFields: ["olist_ods.olist_orders.missing_col"],
        },
        { table: "olist_ods.olist_order_items" },
      ],
    })
    const invalid = preflightDesignDocModel(model, ctx)
    const timeIssue = invalid.issues.find(item => item.code === "unresolved-time-event-field" && item.message.includes("missing_time"))
    expect(timeIssue?.severity).toBe("error")
    expect(timeIssue?.backendCode).toBe("METRIC_TIME_FIELD_NOT_FOUND")
    const drillIssue = invalid.issues.find(item => item.code === "unresolved-drill-field" && item.message.includes("missing_col"))
    expect(drillIssue?.severity).toBe("error")
    expect(drillIssue?.backendCode).toBe("DESIGN_FIELD_NOT_FOUND")
    expect(invalid.ok).toBe(false)
  })

  it("来源表单元格与 sourceSpec 元数据不一致时阻断（含 branchFilter/timeField/drillableFields）", () => {
    const model = withSource({
      sourceTable: "UNION_ALL(olist_ods.olist_orders{timeField=order_date}, olist_ods.olist_order_items)",
      sourceSpec: JSON.stringify({
        combine: "UNION_ALL",
        sources: [{ table: "olist_ods.olist_orders" }, { table: "olist_ods.olist_order_items" }],
      }),
    })
    const result = preflightDesignDocModel(model, context)
    const issue = result.issues.find(item => item.code === "metric-source-table-invalid")
    expect(issue?.severity).toBe("error")
    expect(issue?.message).toContain("sourceSpec")
    expect(issue?.backendCode).toBe("DESIGN_METRIC_MISSING")
    expect(result.ok).toBe(false)
  })

  it("来源表元数据非法（未知键/空值/重复键/空列表）报 metric-source-table-invalid 并附示例", () => {
    for (const sourceTable of [
      "olist_ods.olist_orders{unknownKey=1}",
      "olist_ods.olist_orders{timeField=}",
      "olist_ods.olist_orders{timeField=order_date;timeField=pay_date}",
      "olist_ods.olist_orders{drillableFields=}",
      "UNION_ALL(olist_ods.olist_orders{, olist_ods.olist_order_items)",
    ]) {
      const result = preflightDesignDocModel(withSource({ sourceTable }), context)
      const issue = result.issues.find(item => item.code === "metric-source-table-invalid")
      expect(issue, sourceTable).toBeTruthy()
      expect(issue?.backendCode).toBe("DESIGN_METRIC_MISSING")
      expect(issue?.message).toContain("UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid';drillableFields=dim.city|dim.state}, db.t2)")
      expect(result.ok).toBe(false)
    }
  })

  it("preflight 产生的 issue 携带 backendCode（design-spec 与 preflight 自身均覆盖）", () => {
    const windowModel = withSource({
      sourceTable: "olist_ods.olist_orders",
      derivation: "WINDOW",
      windowSpec: JSON.stringify({ frame: "BETWEEN 6 PRECEDING AND CURRENT ROW" }),
    })
    const windowResult = preflightDesignDocModel(windowModel, context)
    expect(windowResult.issues.find(item => item.code === "metric-window-spec-invalid")?.backendCode).toBe("DESIGN_WINDOW_SPEC_INVALID")

    const unresolvedModel = withSource({
      sourceTable: "UNION_ALL(olist_ods.olist_orders, olist_ods.olist_missing)",
      sourceSpec: JSON.stringify({
        combine: "UNION_ALL",
        sources: [{ table: "olist_ods.olist_orders" }, { table: "olist_ods.olist_missing" }],
      }),
    })
    const unresolvedResult = preflightDesignDocModel(unresolvedModel, context)
    const sourceIssue = unresolvedResult.issues.find(item => item.code === "unresolved-source-table")
    expect(sourceIssue?.backendCode).toBe("DEPENDENCY_MISSING_DDL")
  })
})

describe("preflight v4：表间关联 / 指标时间绑定 / 目标表 DDL 门禁", () => {
  const baseContext: PreflightReferenceContext = {
    ...context,
    artifactTables: ["ads_olist_sales_overview_d", "dim_olist_customer"],
    tableFields: {
      ads_olist_sales_overview_d: ["customer_id"],
      dim_olist_customer: ["customer_id", "customer_unique_id", "customer_state"],
    },
  }

  it("表间关联引用已声明表与真实列 → 通过；未知表/未知列 → error", () => {
    const okModel = closureModel()
    okModel.design!.tableRelations = [{
      code: "REL_1",
      leftTable: "olist_ads.ads_olist_sales_overview_d",
      leftFields: ["customer_id"],
      rightTable: "olist_dim.dim_olist_customer",
      rightFields: ["customer_id"],
      cardinality: "N:1",
    }]
    const okResult = preflightDesignDocModel(okModel, baseContext)
    expect(okResult.issues.filter(item => item.code.startsWith("unresolved-relation") || item.code === "unknown-relation-field")).toEqual([])
    expect(okResult.ok, JSON.stringify(okResult.issues)).toBe(true)

    const unknownTable = closureModel()
    unknownTable.design!.tableRelations = [{
      code: "REL_2",
      leftTable: "olist_ads.ads_olist_sales_overview_d",
      leftFields: ["customer_id"],
      rightTable: "olist_dim.dim_missing",
      rightFields: ["customer_id"],
      cardinality: "1:1",
    }]
    const tableResult = preflightDesignDocModel(unknownTable, baseContext)
    expect(tableResult.issues.find(item => item.code === "unresolved-relation-table")?.severity).toBe("error")
    expect(tableResult.ok).toBe(false)

    const unknownField = closureModel()
    unknownField.design!.tableRelations = [{
      code: "REL_3",
      leftTable: "olist_ads.ads_olist_sales_overview_d",
      leftFields: ["customer_id"],
      rightTable: "olist_dim.dim_olist_customer",
      rightFields: ["missing_col"],
      cardinality: "N:1",
    }]
    const fieldResult = preflightDesignDocModel(unknownField, baseContext)
    expect(fieldResult.issues.find(item => item.code === "unknown-relation-field")?.severity).toBe("error")
    expect(fieldResult.ok).toBe(false)
  })

  it("2.8.3 时间字段不在来源表列清单 → unresolved-metric-time-field", () => {
    const model = closureModel()
    const result = preflightDesignDocModel(model, {
      ...baseContext,
      tableFields: {
        ...baseContext.tableFields,
        olist_orders: ["order_id"],
      },
    })
    const issue = result.issues.find(item => item.code === "unresolved-metric-time-field")
    expect(issue?.severity).toBe("error")
    expect(issue?.itemRef).toBe("m01")
    expect(result.ok).toBe(false)
  })

  it("非 ODS 表映射缺少目标表 DDL 产物 → error（不再是 warning）", () => {
    const result = preflightDesignDocModel(closureModel(), {
      ...baseContext,
      artifactTables: ["dim_olist_customer"],
    })
    const issue = result.issues.find(item => item.code === "mapping-table-without-artifact")
    expect(issue?.severity).toBe("error")
    expect(issue?.itemRef).toBe("TM01")
    expect(result.ok).toBe(false)
  })
})
