/** req-doc 测试夹具：本体模型清单（assets-load 装载结果的样本形态）。仅测试引用，不进入工具 bundle。 */
import type { OntologyModel, TableModel, MetricModel, CleaningRuleModel, TaskModel, ModelIssue } from "./assets-load"

export function salesTableOrders(): TableModel {
  return {
    assetId: "table:c1/dw/orders",
    cluster: "c1",
    db: "dw",
    name: "orders",
    display: "dw.orders",
    comment: "订单表",
    kind: "fact",
    state: "published",
    versionNo: 3,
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
    state: "published",
    versionNo: 2,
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
    additivity: "additive",
    sourceTable: "orders",
    sourceFields: ["amount"],
    computation: { kind: "agg", agg: "sum" },
    state: "published",
    versionNo: 1,
    payload: { code: "GMV", name: "成交总额", caliber: "支付成功订单金额之和", unit: "元", refresh: "T+1", sourceTable: "orders", fields: ["amount"], computation: { kind: "agg", fn: "sum" } },
    relations: {},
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
    timeField: "dt",
    computation: {
      kind: "expr",
      formula: "(A - B) / C",
      nullHandling: "分母为 0 时置空",
      operands: { A: {}, B: {}, C: {} },
    },
    state: "published",
    versionNo: 1,
    payload: {},
    relations: {},
  }
}

export function cleaningRule(): CleaningRuleModel {
  return {
    assetId: "cleaningrule:dw/order-cleanup",
    state: "published",
    versionNo: 1,
    payload: { sourceTable: "orders", rulesetCode: "order-cleanup", cleaningVersion: "v1.0" },
  }
}

export function etlTask(): TaskModel {
  return {
    assetId: "task:dolphinscheduler/payment_daily_etl",
    state: "published",
    versionNo: 1,
    jobId: { namespace: "dolphinscheduler", jobName: "payment_daily_etl" },
    reads: ["table:c1/dw/orders"],
    writes: ["table:c1/dw/payment_summary"],
    dependsOn: [],
  }
}

export function salesModel(overrides: Partial<OntologyModel> = {}): OntologyModel {
  const issues: ModelIssue[] = []
  return {
    modelVersion: 7,
    manifestHash: "sha256:abc",
    publishedAt: "2026-11-26T10:00:00",
    entryCount: 9,
    filters: { keyword: undefined, cluster: undefined, database: undefined },
    tables: [salesTableCustomers(), salesTableOrders()],
    tableTotal: 2,
    metrics: [gmvMetric(), payRateMetric()],
    metricTotal: 2,
    cleaningRules: [cleaningRule()],
    cleaningRuleTotal: 1,
    cleaningVersionTotal: 1,
    tasks: [etlTask()],
    taskTotal: 1,
    domains: [
      { domainCode: "sales", name: "销售", description: "成交与支付" },
      { domainCode: "payment", name: "支付", description: "支付对账" },
    ],
    processes: [
      {
        id: "proc-1",
        processCode: "order-pay",
        name: "订单支付过程",
        description: "从下单到支付完成",
        domainCodes: ["sales", "payment"],
        producesMetrics: ["GMV"],
        termAnchors: [],
        state: "published",
        versionNo: 1,
      },
    ],
    terms: [{ id: 1, termCode: "gmv", canonicalName: "成交总额", domainCode: "sales", state: "published", versionNo: 1 }],
    issues,
    truncated: false,
    loadedAt: "2026-11-26T10:00:00.000Z",
    ...overrides,
  }
}
