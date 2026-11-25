/** 测试夹具：只读本体数据集（不触网）。 */
import type { DomainInfo, OntologyDataset, OntologyEntityVO } from "../../shared/lib/dataset"

function entity(overrides: Partial<OntologyEntityVO> & { entityId: string; entityType: string }): OntologyEntityVO {
  return {
    scope: "project",
    status: "confirmed",
    revision: 1,
    instanceVersion: 7,
    payload: {},
    relations: {},
    ...overrides,
  }
}

export function analysisDataset(): OntologyDataset {
  const entities: OntologyEntityVO[] = [
    entity({
      entityId: "dom:sales",
      entityType: "SubjectDomain",
      domainCode: "sales",
      name: "销售",
      payload: { code: "sales", name: "销售", description: "销售主题域", db: "dw" },
      relations: { contains: ["t:orders"] },
    }),
    entity({
      entityId: "t:orders",
      entityType: "SourceEntity",
      domainCode: "sales",
      name: "orders",
      payload: { table: "orders", db: "dw", tableKind: "fact", comment: "订单事实" },
      relations: { hasField: ["f:order_id", "f:amount", "f:dt"] },
    }),
    entity({ entityId: "f:order_id", entityType: "SourceField", payload: { column: "order_id", type: "bigint" } }),
    entity({ entityId: "f:amount", entityType: "SourceField", payload: { column: "amount", type: "decimal(18,2)" } }),
    entity({ entityId: "f:dt", entityType: "SourceField", payload: { column: "dt", type: "date" } }),
    entity({
      entityId: "m:gmv",
      entityType: "Metric",
      domainCode: "sales",
      name: "成交总额",
      payload: {
        code: "GMV",
        name: "成交总额",
        caliber: "支付成功订单金额之和",
        unit: "元",
        refresh: "T+1",
        computation: { kind: "agg", agg: { fn: "sum" } },
      },
      relations: { fromField: ["f:amount"], timeField: ["f:dt"], hasDimension: ["dim:channel"], inDomain: ["dom:sales"], serves: ["scene:1"] },
    }),
    entity({
      entityId: "m:rate",
      entityType: "Metric",
      domainCode: "sales",
      name: "支付成功率",
      payload: {
        code: "PAY_RATE",
        name: "支付成功率",
        caliber: "成功支付订单数 / 下单数",
        unit: "%",
        refresh: "T+1",
        computation: {
          kind: "ratio",
          ratio: {
            joinPath: "orders o join payment p on o.order_id = p.order_id",
            numerator: "count(distinct p.order_id)",
            denominator: "count(distinct o.order_id)",
            nullHandling: "分母为 0 时置空",
            formula: "numerator / denominator",
          },
        },
      },
      relations: { fromField: ["f:order_id"], timeField: ["f:dt"], inDomain: ["dom:sales"], serves: ["scene:1"] },
    }),
    entity({
      entityId: "m:net",
      entityType: "Metric",
      domainCode: "sales",
      name: "净成交额",
      payload: { code: "NET_GMV", name: "净成交额", unit: "元", refresh: "T+1", computation: { kind: "derived", formula: "GMV - REFUND" } },
      relations: { fromField: ["f:amount"], timeField: ["f:dt"], inDomain: ["dom:sales"], derivedFrom: ["m:gmv"] },
    }),
    entity({
      entityId: "dim:channel",
      entityType: "Dimension",
      domainCode: "sales",
      payload: { code: "channel", name: "渠道", column: "channel", dimType: "enum" },
      relations: { resolvesTo: ["t:orders"] },
    }),
    entity({
      entityId: "obj:dm",
      entityType: "DeliveryObject",
      domainCode: "sales",
      payload: { code: "DM_SALES_DAILY", name: "销售日汇总", layer: "DM", table: "dm_sales_daily" },
      relations: { materializes: ["m:gmv", "m:rate"], inDomain: ["dom:sales"] },
    }),
    entity({
      entityId: "scene:1",
      entityType: "AnalyticScene",
      domainCode: "sales",
      payload: { code: "S1", name: "销售日报" },
      relations: { supports: ["goal:1"], usesDimension: ["dim:channel"] },
    }),
    entity({
      entityId: "goal:1",
      entityType: "BusinessGoal",
      domainCode: "sales",
      payload: { code: "G1", name: "提升渠道转化" },
      relations: {},
    }),
    entity({
      entityId: "qr:1",
      entityType: "QualityRule",
      domainCode: "sales",
      payload: { ruleType: "not_null", severity: "P1", description: "订单ID非空" },
      relations: { on: ["f:order_id"] },
    }),
    entity({
      entityId: "q:1",
      entityType: "OpenQuestion",
      domainCode: "sales",
      payload: { code: "Q1", question: "渠道口径是否包含自然流量？", category: "caliber", blocking: false },
      relations: { affects: ["m:gmv"] },
    }),
  ]
  const domains: DomainInfo[] = [
    {
      code: "sales",
      name: "销售",
      description: "销售主题域",
      db: "dw",
      weak: false,
      weakReasons: [],
      tableIds: ["t:orders"],
      hasDomainEntity: true,
    },
  ]
  return {
    projectKey: "proj",
    snapshotId: "snap-7",
    instanceVersion: 7,
    entityCount: entities.length,
    resolvedBy: "explicit",
    generationId: "gen-7",
    releaseVersion: "v1.2",
    generationStatus: "succeeded",
    entities,
    manifest: null,
    issues: [],
    integrity: "ok",
    gating: "unknown",
    status: "ok",
    usable: true,
    domains,
  }
}
