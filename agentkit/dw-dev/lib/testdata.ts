/** 测试夹具：只读本体数据集（不触网）。仅测试引用，不进入工具 bundle。 */
import type { DomainInfo, OntologyDataset, OntologyEntityVO } from "../../shared/lib/dataset"

function entity(overrides: Partial<OntologyEntityVO> & { entityId: string; entityType: string }): OntologyEntityVO {
  return {
    scope: "project",
    status: "confirmed",
    revision: 1,
    instanceVersion: 5,
    payload: {},
    relations: {},
    ...overrides,
  }
}

export function salesDataset(): OntologyDataset {
  const entities: OntologyEntityVO[] = [
    entity({
      entityId: "dom:sales",
      entityType: "SubjectDomain",
      domainCode: "sales",
      name: "销售",
      payload: { db: "dw", domainCode: "sales", name: "销售", description: "销售主题域", weak: false, weakReasons: [] },
      relations: { contains: ["t:orders", "t:customers"], hasTimeRequirement: ["time:1"] },
    }),
    entity({
      entityId: "t:orders",
      entityType: "SourceEntity",
      domainCode: "sales",
      name: "orders",
      payload: { db: "dw", table: "orders", tableKind: "fact", comment: "订单事实" },
      relations: { hasField: ["f:order_id", "f:amount", "f:dt"] },
    }),
    entity({
      entityId: "t:customers",
      entityType: "SourceEntity",
      domainCode: "sales",
      name: "customers",
      payload: { db: "dw", table: "customers", tableKind: "dim", comment: "客户维表" },
      relations: { hasField: ["f:customer_id"] },
    }),
    entity({ entityId: "f:order_id", entityType: "SourceField", payload: { column: "order_id", type: "bigint", comment: "订单ID", ordinal: 1 } }),
    entity({ entityId: "f:amount", entityType: "SourceField", payload: { column: "amount", type: "decimal(18,2)", comment: "支付金额", ordinal: 2 } }),
    entity({ entityId: "f:dt", entityType: "SourceField", payload: { column: "dt", type: "date", comment: "业务日期", ordinal: 3 } }),
    entity({ entityId: "f:customer_id", entityType: "SourceField", payload: { column: "customer_id", type: "bigint", comment: "客户ID", ordinal: 1 } }),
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
        computation: { kind: "agg", fn: "sum", formula: "sum(amount)" },
      },
      relations: { fromField: ["f:amount"], timeField: ["f:dt"], hasDimension: ["dim:channel"], inDomain: ["dom:sales"] },
    }),
    entity({
      entityId: "m:rate",
      entityType: "Metric",
      domainCode: "sales",
      name: "支付成功率",
      payload: {
        code: "PAY_RATE",
        name: "支付成功率",
        unit: "%",
        refresh: "T+1",
        computation: {
          kind: "expr",
          formula: "A / B",
          operands: {
            A: { kind: "agg", fn: "count_distinct", fields: ["order_id"] },
            B: { kind: "agg", fn: "count_distinct", fields: ["order_id"] },
          },
          joinPath: "orders o join payment p on o.order_id = p.order_id",
          nullHandling: "分母为 0 时置空",
        },
      },
      relations: { fromField: ["f:order_id"], timeField: ["f:dt"], inDomain: ["dom:sales"] },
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
      payload: { code: "channel", name: "渠道", dimType: "enum" },
      relations: { resolvesTo: ["t:orders"] },
    }),
    entity({
      entityId: "obj:dm",
      entityType: "DeliveryObject",
      domainCode: "sales",
      payload: { code: "DM_SALES_DAILY", name: "销售日汇总", layer: "DM", table: "dm_sales_daily", description: "供日报使用" },
      relations: { materializes: ["m:gmv", "m:rate"], inDomain: ["dom:sales"] },
    }),
    entity({
      entityId: "obj:ads",
      entityType: "DeliveryObject",
      domainCode: "sales",
      payload: { code: "ADS_SALES", name: "销售应用层", layer: "ADS" },
      relations: { materializes: ["m:net"], inDomain: ["dom:sales"] },
    }),
    entity({
      entityId: "qr:1",
      entityType: "QualityRule",
      domainCode: "sales",
      payload: { ruleType: "not_null", severity: "P1", description: "订单ID非空", remediation: { action: "阻断并告警", scope: "orders.order_id" } },
      relations: { on: ["t:orders"] },
    }),
    entity({
      entityId: "acc:1",
      entityType: "AcceptanceItem",
      domainCode: "sales",
      payload: { code: "A1", name: "GMV 对账一致", threshold: "偏差 < 0.5%", priority: "P0" },
      relations: { covers: ["m:gmv"] },
    }),
    entity({
      entityId: "q:1",
      entityType: "OpenQuestion",
      domainCode: "sales",
      payload: { question: "渠道口径是否包含自然流量？", category: "caliber", blocking: true },
      relations: { affects: ["dim:channel"] },
    }),
    entity({
      entityId: "time:1",
      entityType: "TimeRequirement",
      domainCode: "sales",
      payload: { code: "T1", deadline: "每日 09:00", refresh: "T+1", latency: "1 小时", description: "日报产出时限" },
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
      tableIds: ["t:orders", "t:customers"],
      hasDomainEntity: true,
    },
  ]

  return {
    projectKey: "proj",
    snapshotId: "snap-1",
    instanceVersion: 5,
    entityCount: entities.length,
    resolvedBy: "explicit",
    generationId: "gen-1",
    releaseVersion: "v1.1",
    generationStatus: "succeeded",
    entities,
    manifest: {
      generationId: "gen-1",
      projectKey: "proj",
      releaseVersion: "v1.1",
      instanceVersion: 5,
      snapshotId: "snap-1",
      counts: { entities: entities.length },
      gate: { blocking: 0, warnings: 0, unverified: 0, quarantined: 0, committed: entities.length, skipped: 0, shapesUnknown: false },
      quarantined: [],
      warnings: [],
      notCovered: [],
      checked: [],
      unverifiedScope: [],
    },
    issues: [],
    integrity: "ok",
    gating: "ok",
    status: "ok",
    usable: true,
    domains,
  }
}

/** 去掉全部阻断与非阻断问题后的最小夹具（用于验证「干净的域能过 G3」）。 */
export function cleanSalesDataset(): OntologyDataset {
  const dataset = salesDataset()
  return {
    ...dataset,
    entities: dataset.entities
      .filter((entity) => entity.entityId !== "q:1")
      .map((entity) => (entity.entityId === "obj:ads" ? { ...entity, relations: { ...entity.relations, materializes: [] } } : entity)),
  }
}
