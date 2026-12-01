/** req-doc 测试夹具：本体模型清单（assets-load 装载结果的样本形态）。仅测试引用，不进入工具 bundle。 */
import type {
  CleaningRuleModel,
  MetricModel,
  ModelIssue,
  NarrativeAssetModel,
  NarrativeBucket,
  OntologyModel,
  TableModel,
  TaskModel,
} from "./assets-load"

export function salesTableOrders(): TableModel {
  return {
    assetId: "table:c1/dw/orders",
    cluster: "c1",
    db: "dw",
    name: "orders",
    display: "dw.orders",
    comment: "订单表",
    kind: "fact",
    layerCode: "dwd",
    keyFields: ["order_id"],
    foreignKeys: [
      { name: "fk_customer", fields: ["customer_id"], refTable: "customers", refFields: ["id"], source: "declared", confidence: "declared" },
    ],
    businessDomains: ["sales"],
    state: "published",
    assetVersion: 3,
    fields: [
      { id: "field:c1/dw/orders/order_id", column: "order_id", type: "bigint", nullable: false, isPrimaryKey: true, comment: "订单ID", ordinal: 1 },
      { id: "field:c1/dw/orders/amount", column: "amount", type: "decimal(18,2)", nullable: true, comment: "金额", ordinal: 2 },
      { id: "field:c1/dw/orders/dt", column: "dt", type: "date", nullable: false, isPartition: true, comment: "日期分区", ordinal: 3 },
    ],
  }
}

export function salesTableCustomers(): TableModel {
  return {
    assetId: "table:c1/dw/customers",
    cluster: "c1",
    db: "dw",
    name: "customers",
    display: "dw.customers",
    comment: "客户表",
    kind: "dim",
    layerCode: "dim",
    keyFields: ["id"],
    foreignKeys: [],
    businessDomains: ["sales"],
    state: "published",
    assetVersion: 2,
    fields: [
      { id: "field:c1/dw/customers/id", column: "id", type: "bigint", nullable: false, isPrimaryKey: true, comment: "客户ID", ordinal: 1 },
    ],
  }
}

export function gmvMetric(): MetricModel {
  return {
    assetId: "metric:dw/gmv",
    code: "GMV",
    name: "成交总额",
    caliber: "支付成功订单金额之和",
    unit: "元",
    refresh: "T+1",
    indicatorKind: "atomic",
    additivity: "additive",
    direction: "higher_better",
    sourceTable: "orders",
    sourceFields: ["amount"],
    sourceFieldIds: ["field:c1/dw/orders/amount"],
    dimensionIds: ["dimension:dw/customer"],
    cleaningVersionIds: [],
    computation: { kind: "agg", agg: "sum" },
    state: "published",
    assetVersion: 1,
    payload: { code: "GMV", name: "成交总额", caliber: "支付成功订单金额之和", unit: "元", refresh: "T+1", indicatorKind: "atomic", sourceTable: "orders", computation: { kind: "agg", fn: "sum" } },
    relations: { fromField: ["field:c1/dw/orders/amount"] },
  }
}

export function payRateMetric(): MetricModel {
  return {
    assetId: "metric:dw/pay_rate",
    code: "PAY_RATE",
    name: "支付成功率",
    caliber: "支付成功单数 / 总单数",
    unit: "%",
    refresh: "T+1",
    additivity: "non_additive",
    sourceTable: "orders",
    sourceFields: ["order_id"],
    sourceFieldIds: ["field:c1/dw/orders/order_id"],
    dimensionIds: [],
    cleaningVersionIds: [],
    timeField: "dt",
    computation: {
      kind: "expr",
      formula: "(A - B) / C",
      nullHandling: "分母为 0 时置空",
      operands: { A: {}, B: {}, C: {} },
    },
    state: "published",
    assetVersion: 1,
    payload: {},
    relations: {},
  }
}

export function cleaningRule(): CleaningRuleModel {
  return {
    assetId: "cleaning:dw/order-cleanup/v1/rule-1",
    entityType: "CleaningRule",
    state: "published",
    assetVersion: 1,
    ruleCode: "amount_not_null",
    action: "fill-missing",
    phase: "fill-missing-key",
    targetsFieldIds: ["field:c1/dw/orders/amount"],
    customActionIds: [],
    payload: { ruleCode: "amount_not_null", action: "fill-missing", phase: "fill-missing-key" },
    relations: {},
  }
}

export function etlTask(): TaskModel {
  return {
    assetId: "task:dolphinscheduler/payment_daily_etl",
    state: "published",
    assetVersion: 1,
    jobId: { namespace: "dolphinscheduler", jobName: "payment_daily_etl" },
    taskType: "ETL",
    reads: ["table:c1/dw/orders"],
    writes: ["table:c1/dw/payment_summary"],
    dependsOn: [],
  }
}

function narrative(entityType: string, assetId: string, payload: Record<string, unknown>, relations: Record<string, string[]> = {}): NarrativeAssetModel {
  return {
    assetId,
    entityType,
    name: typeof payload.name === "string" ? payload.name : undefined,
    state: "published",
    assetVersion: 1,
    payload,
    relations,
  }
}

function bucket(items: NarrativeAssetModel[], total = items.length): NarrativeBucket {
  return { items, total }
}

function emptyBucket(): NarrativeBucket {
  return { items: [], total: 0 }
}

export function salesModel(overrides: Partial<OntologyModel> = {}): OntologyModel {
  const issues: ModelIssue[] = []
  return {
    publishVersion: 7,
    contentHash: "sha256:abc",
    publishedAt: "2026-11-26T10:00:00",
    assetCount: 9,
    filters: { keyword: undefined, cluster: undefined, database: undefined },
    tables: [salesTableCustomers(), salesTableOrders()],
    tableTotal: 2,
    metrics: [gmvMetric(), payRateMetric()],
    metricTotal: 2,
    cleaningRules: [cleaningRule()],
    cleaningRuleTotal: 1,
    cleaningVersionTotal: 1,
    tasks: [etlTask()],
    tasksTotal: 1,
    businessGoals: bucket([narrative("BusinessGoal", "bgoal:dw/gmv-up", { code: "gmv-up", name: "提升成交", description: "提高成交总额" })]),
    analyticScenes: bucket([
      narrative("AnalyticScene", "scene:dw/sales-trend", { name: "销售趋势", description: "按日观察成交趋势" }, {
        supports: ["bgoal:dw/gmv-up"],
        usesDimension: ["dimension:dw/customer"],
      }),
    ]),
    dimensions: bucket([narrative("Dimension", "dimension:dw/customer", { name: "客户", dimType: "customer" }, { hasLevel: ["dimlevel:dw/customer/city"] })]),
    qualityRules: bucket([
      narrative("QualityRule", "qualityrule:dw/amount-not-null", { ruleType: "NOT_NULL", remediation: "回填默认值并告警" }, {
        on: ["field:c1/dw/orders/amount"],
      }),
    ]),
    acceptanceItems: bucket([
      narrative("AcceptanceItem", "acceptance:dw/gmv", { criterion: "GMV 与源表日汇总一致", target: "误差 < 0.1%", priority: "P0", verification: "对账" }, {
        covers: ["metric:dw/gmv"],
        accepts: ["delivery:dw/sales-dashboard"],
      }),
    ]),
    deliveryObjects: bucket([
      narrative("DeliveryObject", "delivery:dw/sales-dashboard", { name: "销售看板", layerCode: "ads" }, {
        materializes: ["metric:dw/gmv"],
        deliveredTable: ["table:c1/dw/orders"],
      }),
    ]),
    openQuestions: emptyBucket(),
    businessEntities: bucket([
      narrative(
        "BusinessEntity",
        "bentity:dw/order",
        { entityCode: "order", name: "订单", description: "客户下单形成的事件实体", entityKind: "event", domainCodes: ["sales"] },
        { representedBy: ["table:c1/dw/orders"], inBusinessDomain: ["bdomain:sales"] },
      ),
      narrative(
        "BusinessEntity",
        "bentity:dw/customer",
        { entityCode: "customer", name: "客户", description: "购买主体", entityKind: "master", domainCodes: ["sales"] },
        { representedBy: ["table:c1/dw/customers"], inBusinessDomain: ["bdomain:sales"] },
      ),
    ]),
    businessRelations: bucket([
      narrative(
        "BusinessRelation",
        "brelation:dw/order-customer",
        { relationCode: "order-customer", name: "订单-客户", description: "订单由客户发起", cardinality: "many_to_one", domainCodes: ["sales"], confidence: "high" },
        {
          fromEntity: ["bentity:dw/order"],
          toEntity: ["bentity:dw/customer"],
          inBusinessDomain: ["bdomain:sales"],
        },
      ),
    ]),
    lineageEdges: bucket([
      narrative(
        "LineageEdge",
        "lineage:dw/orders-to-payment-summary",
        { lineageCode: "orders-to-payment-summary", lineageType: "aggregation", lineageSource: "auto_parsed", lineageConfidence: "high" },
        {
          upstreamTable: ["table:c1/dw/orders"],
          downstreamTable: ["table:c1/dw/payment_summary"],
          producedBy: ["task:dolphinscheduler/payment_daily_etl"],
        },
      ),
    ]),
    domains: [
      { domainCode: "sales", name: "销售", description: "成交与支付" },
      { domainCode: "payment", name: "支付", description: "支付对账" },
    ],
    terms: [{ id: 1, termCode: "gmv", canonicalName: "成交总额", domainCode: "sales", state: "published", versionNo: 1 }],
    issues,
    truncated: false,
    loadedAt: "2026-11-26T10:00:00.000Z",
    ...overrides,
  }
}
