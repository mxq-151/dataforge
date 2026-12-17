import { describe, expect, it } from "vitest"
import {
  applyDataProfileResults,
  applySemanticPatch,
  compileModel,
  computeModelStats,
  extractFactBase,
  parseCommentFacts,
  planDataProfileQueries,
  planUnits,
  validateBlueprint,
  validateModel,
  validateUnitOutput
} from "@dataforge/contracts/ontology"
import type {
  Blueprint,
  BusinessModel,
  DdlContext,
  ReconciliationPatch,
  UnitInput,
  UnitOutput
} from "@dataforge/contracts/ontology"

const TABLE_CUSTOMER = "table:hive/olist_ods/olist_customers"
const TABLE_ORDER = "table:hive/olist_ods/olist_orders"
const TABLE_ITEM = "table:hive/olist_ods/olist_order_items"

const CONTEXT: DdlContext = {
  digest: "sha256:fixture-olist",
  datasourceId: 2,
  databaseName: "olist_ods",
  existingDomains: [{ domainCode: "customer", name: "客户域" }],
  tables: [
    {
      tableAssetId: TABLE_CUSTOMER,
      databaseName: "olist_ods",
      tableName: "olist_customers",
      tableComment: "olist_customers 客户维度表",
      tableKind: "dim",
      businessDomains: ["customer"],
      columns: [
        {
          name: "customer_id",
          type: "string",
          comment: "客户订单ID。系统为每一笔订单分配的标识；同一真人每次下单都会生成新的 customer_id，因此不能用于统计自然人数量",
          nullable: false,
          primaryKey: true,
          fieldAssetId: `${TABLE_CUSTOMER}/customer_id`
        },
        {
          name: "customer_unique_id",
          type: "string",
          comment: "客户自然ID。真实客户（个人或家庭）的稳定唯一标识，是跨订单识别同一客户、计算复购率与客户生命周期价值（CLV）的正确口径",
          nullable: false,
          primaryKey: false,
          fieldAssetId: `${TABLE_CUSTOMER}/customer_unique_id`
        },
        {
          name: "customer_city",
          type: "string",
          comment: "客户所在城市。收货地址城市名",
          nullable: true,
          primaryKey: false,
          fieldAssetId: `${TABLE_CUSTOMER}/customer_city`
        }
      ],
      constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:customer_id", columns: ["customer_id"] }]
    },
    {
      tableAssetId: TABLE_ORDER,
      databaseName: "olist_ods",
      tableName: "olist_orders",
      tableComment: "olist_orders 订单主表",
      tableKind: "fact",
      businessDomains: ["trade"],
      columns: [
        {
          name: "order_id",
          type: "string",
          comment: "订单ID。订单唯一标识",
          nullable: false,
          primaryKey: true,
          fieldAssetId: `${TABLE_ORDER}/order_id`
        },
        {
          name: "customer_id",
          type: "string",
          comment: "下单客户标识；一单一号（非自然人）",
          nullable: false,
          primaryKey: false,
          fieldAssetId: `${TABLE_ORDER}/customer_id`
        },
        {
          name: "order_status",
          type: "string",
          comment: "订单状态。取值：delivered（已送达）、shipped（已发货）、canceled（已取消）、unavailable（不可售）、invoiced（已开票）、processing（处理中）、created（已创建）、approved（已批准）；未送达订单的配送时间字段常为 NULL",
          nullable: false,
          primaryKey: false,
          fieldAssetId: `${TABLE_ORDER}/order_status`
        },
        {
          name: "order_purchase_timestamp",
          type: "timestamp",
          comment: "下单时间。客户提交订单的时刻",
          nullable: true,
          primaryKey: false,
          fieldAssetId: `${TABLE_ORDER}/order_purchase_timestamp`
        }
      ],
      constraints: [
        { type: "PRIMARY_KEY", name: "PRIMARY_KEY:order_id", columns: ["order_id"] },
        { type: "FOREIGN_KEY", name: "FOREIGN_KEY:customer_id", columns: ["customer_id"], refTable: "olist_customers", refColumns: ["customer_id"], confidence: "declared" }
      ]
    },
    {
      tableAssetId: TABLE_ITEM,
      databaseName: "olist_ods",
      tableName: "olist_order_items",
      tableComment: "olist_order_items 订单明细事实表（事实表：销售明细，每单每商品一行；GMV 核心）",
      tableKind: "fact",
      businessDomains: ["trade"],
      columns: [
        {
          name: "order_id",
          type: "string",
          comment: "该明细行所属订单；一单可含多件商品，故本字段重复出现",
          nullable: false,
          primaryKey: true,
          fieldAssetId: `${TABLE_ITEM}/order_id`
        },
        {
          name: "order_item_id",
          type: "bigint",
          comment: "同一订单内商品行顺序号（1,2,3…），不是商品ID",
          nullable: false,
          primaryKey: true,
          fieldAssetId: `${TABLE_ITEM}/order_item_id`
        },
        {
          name: "price",
          type: "decimal(12,2)",
          comment: "商品价格（度量）。该商品行成交价，单位巴西雷亚尔 BRL，取值 0.85~6735（源为浮点，此处用 DECIMAL 保证精度）；不含运费，SUM(price) 为商品销售额净额",
          nullable: false,
          primaryKey: false,
          fieldAssetId: `${TABLE_ITEM}/price`
        },
        {
          name: "freight_value",
          type: "decimal(12,2)",
          comment: "运费（度量）。该商品行分摊的运费，单位 BRL，取值 0~409.68；一单多件时总运费拆分到各行，单行运费不代表整单；SUM(price + freight_value) 为含运费 GMV",
          nullable: false,
          primaryKey: false,
          fieldAssetId: `${TABLE_ITEM}/freight_value`
        }
      ],
      constraints: [
        { type: "PRIMARY_KEY", name: "PRIMARY_KEY:order_id_order_item_id", columns: ["order_id", "order_item_id"] },
        { type: "FOREIGN_KEY", name: "FOREIGN_KEY:order_id", columns: ["order_id"], refTable: "olist_orders", refColumns: ["order_id"], confidence: "declared" }
      ]
    }
  ]
}

const facts = extractFactBase(CONTEXT)

function buildBlueprint(): Blueprint {
  const candidate = (fromTable: string, column: string) =>
    facts.relationCandidates.find(item => item.fromTableAssetId === fromTable && item.fromColumns.includes(column))!
  return {
    schemaVersion: "blueprint/v2",
    revision: 1,
    status: "confirmed",
    domains: [
      { code: "customer", name: "客户域" },
      { code: "trade", name: "交易域" }
    ],
    entities: [
      {
        code: "customer",
        name: "客户",
        kind: "subject",
        domainCode: "customer",
        definition: "真实客户主体",
        grain: "每个真实客户一行",
        aliases: ["顾客"],
        identityHints: [{ tableAssetId: TABLE_CUSTOMER, column: "customer_unique_id", note: "稳定唯一标识" }],
        evidence: [{ type: "ddl_comment", tableAssetId: TABLE_CUSTOMER, quote: "olist_customers 客户维度表" }]
      },
      {
        code: "order",
        name: "订单",
        kind: "event",
        domainCode: "trade",
        definition: "客户下单形成的交易单据",
        grain: "每行一笔订单",
        evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ORDER, quote: "olist_orders 订单主表" }]
      },
      {
        code: "order_item",
        name: "订单明细",
        kind: "detail",
        domainCode: "trade",
        definition: "订单中每个商品行明细",
        grain: "每单每商品一行",
        evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ITEM, quote: "olist_order_items 订单明细事实表（事实表：销售明细，每单每商品一行；GMV 核心）" }]
      }
    ],
    tableDispositions: [
      {
        tableAssetId: TABLE_CUSTOMER,
        tableName: "olist_customers",
        role: "carrier",
        entityCodes: ["customer"],
        rowGrain: "每单客户一行",
        evidence: [{ type: "ddl_comment", tableAssetId: TABLE_CUSTOMER, quote: "olist_customers 客户维度表" }]
      },
      {
        tableAssetId: TABLE_ORDER,
        tableName: "olist_orders",
        role: "carrier",
        entityCodes: ["order"],
        rowGrain: "每行一笔订单",
        evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ORDER, quote: "olist_orders 订单主表" }]
      },
      {
        tableAssetId: TABLE_ITEM,
        tableName: "olist_order_items",
        role: "carrier",
        entityCodes: ["order_item"],
        rowGrain: "每单每商品一行",
        evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ITEM, quote: "olist_order_items 订单明细事实表（事实表：销售明细，每单每商品一行；GMV 核心）" }]
      }
    ],
    relations: [
      {
        code: "order_belongs_to_customer",
        name: "下单客户",
        fromEntity: "order",
        toEntity: "customer",
        fromRole: "订单",
        toRole: "下单客户",
        kind: "reference",
        cardinalityHint: "many_to_one",
        optionalHint: false,
        definition: "每笔订单归属一个下单客户",
        candidateIds: [candidate(TABLE_ORDER, "customer_id").candidateId]
      },
      {
        code: "order_contains_item",
        name: "订单明细",
        fromEntity: "order",
        toEntity: "order_item",
        fromRole: "订单",
        toRole: "明细",
        kind: "composition",
        cardinalityHint: "one_to_many",
        optionalHint: true,
        definition: "一笔订单包含多条商品明细",
        candidateIds: [candidate(TABLE_ITEM, "order_id").candidateId]
      }
    ],
    ignoredRelationCandidates: [],
    glossary: [{ term: "客户", canonical: "customer", aliases: ["顾客"] }],
    openQuestions: []
  }
}

function columnAttribute(entityCode: string, tableId: string, table: DdlContext["tables"][number], column: DdlContext["tables"][number]["columns"][number], isPk: boolean) {
  const parsed = parseCommentFacts(column.comment)
  const numeric = /decimal|numeric|double|float|bigint/i.test(column.type ?? "") && !/(^|_)(id|code|key|no)$/i.test(column.name)
  const measure = numeric && entityCode === "order_item" && ["price", "freight_value"].includes(column.name)
  const role = isPk ? "key" : measure ? "measure" : "dimension"
  const semanticType = column.name === "order_status" ? "status"
    : measure ? "amount"
      : column.name.endsWith("_timestamp") ? "time"
        : column.name.includes("city") ? "geo"
          : isPk || column.name.endsWith("_id") ? "identifier"
            : "text"
  const evidence = column.comment
    ? [{ type: "ddl_comment" as const, tableAssetId: tableId, column: column.name, quote: column.comment }]
    : [{ type: "ddl_type" as const, tableAssetId: tableId, column: column.name }]
  const attribute: Record<string, unknown> = {
    entityCode,
    code: column.name,
    name: parsed?.title?.replace(/（度量）$/, "").slice(0, 30) || column.name,
    role,
    semanticType,
    required: isPk || column.nullable === false,
    derived: false,
    evidence
  }
  if (parsed?.definition) attribute.definition = parsed.definition
  if (measure) {
    attribute.aggregation = "sum"
    attribute.additivity = "additive"
    if (parsed?.unit) attribute.unit = parsed.unit
  }
  if (column.name === "order_status" && parsed?.values?.length) {
    attribute.valueDomain = {
      source: "ddl_comment",
      values: parsed.values.map(value => ({
        code: value.code,
        ...(value.label ? { label: value.label } : {}),
        ...(value.terminal ? { terminal: true } : {})
      }))
    }
    attribute.caveats = parsed.caveats
  } else if (measure && parsed?.range) {
    attribute.valueDomain = { source: "ddl_comment", range: parsed.range }
  }
  if (column.name === "customer_unique_id") {
    attribute.name = "客户自然ID"
    attribute.definition = parsed?.definition
    attribute.caveats = parsed?.caveats
  }
  if (column.name === "customer_id" && entityCode === "customer") {
    attribute.caveats = parsed?.caveats
  }
  return attribute
}

function buildUnitOutput(unit: UnitInput): UnitOutput {
  const blueprint = buildBlueprint()
  const candidateMap = new Map(facts.relationCandidates.map(item => [item.candidateId, item]))
  const tableByAsset = new Map(CONTEXT.tables.map(table => [table.tableAssetId, table]))
  const attributes: UnitOutput["attributes"] = []
  const columnBindings: UnitOutput["columnBindings"] = []
  const ignoredColumns: UnitOutput["ignoredColumns"] = []
  for (const tableInput of unit.tables) {
    const disposition = blueprint.tableDispositions.find(item => item.tableAssetId === tableInput.tableAssetId)!
    const contextTable = tableByAsset.get(tableInput.tableAssetId)!
    const pkColumns = new Set(
      (contextTable.constraints ?? [])
        .filter(c => /PRIMARY[_\s-]*KEY/i.test(`${c.type} ${c.name}`))
        .flatMap(c => c.columns ?? [])
    )
    const scopeColumns = new Set(unit.columnScope.find(item => item.tableAssetId === tableInput.tableAssetId)?.columns ?? [])
    for (const column of contextTable.columns ?? []) {
      if (!scopeColumns.has(column.name)) continue
      if (/^(etl_|dw_)/i.test(column.name)) {
        ignoredColumns.push({ tableAssetId: tableInput.tableAssetId, column: column.name, reason: "audit", note: "审计字段" })
        continue
      }
      const entityCode = disposition.entityCodes![0]
      attributes.push(columnAttribute(entityCode, tableInput.tableAssetId, contextTable, column, pkColumns.has(column.name)) as unknown as UnitOutput["attributes"][number])
      columnBindings.push({
        tableAssetId: tableInput.tableAssetId,
        column: column.name,
        fieldAssetId: column.fieldAssetId,
        entityCode,
        attributeCode: column.name
      })
    }
  }
  const relations = unit.blueprintSlice.relations.map(relation => {
    const candidate = (relation.candidateIds ?? []).map(id => candidateMap.get(id)).find(Boolean)!
    const entityOfTableId = (tableId: string) => blueprint.tableDispositions.find(item => item.tableAssetId === tableId)?.entityCodes?.[0]
    const forward = entityOfTableId(candidate.fromTableAssetId) === relation.fromEntity
    if (forward) {
      return {
        code: relation.code,
        name: relation.name,
        fromEntity: relation.fromEntity,
        toEntity: relation.toEntity,
        ...(relation.fromRole ? { fromRole: relation.fromRole } : {}),
        ...(relation.toRole ? { toRole: relation.toRole } : {}),
        kind: relation.kind,
        cardinality: candidate.derivedCardinality === "one_to_one" ? "one_to_one" as const : "many_to_one" as const,
        optional: candidate.derivedOptional,
        ...(relation.definition ? { definition: relation.definition } : {}),
        bindings: [{
          bindingId: "b1",
          fromTableAssetId: candidate.fromTableAssetId,
          fromColumns: [...candidate.fromColumns],
          fromFieldAssetIds: [...candidate.fromFieldAssetIds],
          toTableAssetId: candidate.toTableAssetId!,
          toColumns: [...candidate.toColumns],
          toFieldAssetIds: [...candidate.toFieldAssetIds],
          type: "declared_fk" as const,
          ...(candidate.constraintName ? { constraintName: candidate.constraintName } : {})
        }],
        evidence: [{
          type: "ddl_constraint" as const,
          tableAssetId: candidate.fromTableAssetId,
          constraintName: candidate.constraintName ?? ""
        }]
      }
    }
    // 反向：关系方向父→子，外键声明在子表（toTable）
    return {
      code: relation.code,
      name: relation.name,
      fromEntity: relation.fromEntity,
      toEntity: relation.toEntity,
      ...(relation.fromRole ? { fromRole: relation.fromRole } : {}),
      ...(relation.toRole ? { toRole: relation.toRole } : {}),
      kind: relation.kind,
      cardinality: candidate.derivedCardinality === "one_to_one" ? "one_to_one" as const : "one_to_many" as const,
      optional: true,
      ...(relation.definition ? { definition: relation.definition } : {}),
      bindings: [{
        bindingId: "b1",
        fromTableAssetId: candidate.toTableAssetId!,
        fromColumns: [...candidate.toColumns],
        fromFieldAssetIds: [...candidate.toFieldAssetIds],
        toTableAssetId: candidate.fromTableAssetId,
        toColumns: [...candidate.fromColumns],
        toFieldAssetIds: [...candidate.fromFieldAssetIds],
        type: "declared_fk" as const,
        ...(candidate.constraintName ? { constraintName: candidate.constraintName } : {})
      }],
      evidence: [{
        type: "ddl_constraint" as const,
        tableAssetId: candidate.fromTableAssetId,
        constraintName: candidate.constraintName ?? ""
      }]
    }
  })
  return {
    runId: unit.runId,
    blueprintRevision: unit.blueprintRevision,
    unitId: unit.unitId,
    entities: unit.entities.map(entity => ({
      code: entity.code,
      identityAttributes: attributes
        .filter(attribute => attribute.entityCode === entity.code && attribute.role === "key")
        .map(attribute => attribute.code)
    })),
    attributes,
    columnBindings,
    ignoredColumns,
    relations,
    tableEvidence: [],
    blueprintAmendments: [],
    openQuestions: []
  }
}

function buildValidPipeline(): { blueprint: Blueprint; outputs: UnitOutput[] } {
  const blueprint = buildBlueprint()
  const plan = planUnits(blueprint, CONTEXT, facts, { runId: "run_test" })
  const outputs = plan.units.map(unit => buildUnitOutput(unit.input))
  return { blueprint, outputs }
}

describe("业务本体 v2 事实抽取", () => {
  it("注释结构化：枚举、范围、单位、身份与粒度", () => {
    const status = parseCommentFacts(CONTEXT.tables[1].columns[2].comment)
    expect(status?.values?.map(item => item.code)).toContain("delivered")
    expect(status?.values?.find(item => item.code === "canceled")?.terminal).toBe(true)
    expect(status?.caveats?.join("")).toContain("NULL")
    const price = parseCommentFacts(CONTEXT.tables[2].columns[2].comment)
    expect(price?.unit).toBe("BRL")
    expect(price?.range).toMatchObject({ min: "0.85", max: "6735", kind: "comment_mentioned" })
    const uniqueId = parseCommentFacts(CONTEXT.tables[0].columns[1].comment)
    expect(uniqueId?.identityHints?.join("")).toContain("稳定唯一标识")
  })

  it("表族、声明外键候选与 candidateId 稳定", () => {
    expect(facts.relationCandidates).toHaveLength(2)
    const customerFk = facts.relationCandidates.find(item => item.fromTableAssetId === TABLE_ORDER)!
    expect(customerFk.toTableAssetId).toBe(TABLE_CUSTOMER)
    expect(customerFk.derivedCardinality).toBe("many_to_one")
    expect(customerFk.derivedOptional).toBe(false)
    expect(customerFk.candidateId).toMatch(/^fk:/)
    const itemDocs = facts.tables.find(table => table.tableAssetId === TABLE_ITEM)!
    expect(itemDocs.rowGrainHint).toContain("每单每商品一行")
    expect(itemDocs.isAggregateCandidate).toBe(false)
  })
})

describe("蓝图校验 B1–B10", () => {
  it("合法蓝图通过校验", () => {
    const result = validateBlueprint(buildBlueprint(), CONTEXT, { facts })
    expect(result.ok, JSON.stringify(result.issues)).toBe(true)
  })

  it("漏表、汇总候选被忽略、外部候选缺 openQuestion 被拒绝", () => {
    const blueprint = buildBlueprint()
    const missingTable: Blueprint = { ...blueprint, tableDispositions: blueprint.tableDispositions.slice(0, 2) }
    expect(validateBlueprint(missingTable, CONTEXT, { facts }).ok).toBe(false)

    const aggregateContext: DdlContext = {
      ...CONTEXT,
      tables: [
        {
          ...CONTEXT.tables[1],
          tableAssetId: "table:hive/olist_ods/dws_order_daily",
          tableName: "dws_order_daily",
          tableComment: "订单日汇总"
        }
      ]
    }
    const aggregateFacts = extractFactBase(aggregateContext)
    const aggregateBlueprint: Blueprint = {
      ...buildBlueprint(),
      entities: [blueprint.entities[1]],
      tableDispositions: [{
        tableAssetId: "table:hive/olist_ods/dws_order_daily",
        tableName: "dws_order_daily",
        role: "ignored",
        entityCodes: [],
        ignoredReason: "other",
        ignoredNote: "测试忽略",
        evidence: [{ type: "naming", note: "测试" }]
      }],
      relations: [],
      ignoredRelationCandidates: []
    }
    const result = validateBlueprint(aggregateBlueprint, aggregateContext, { facts: aggregateFacts })
    expect(result.ok).toBe(false)
    expect(result.issues.some(issue => issue.code === "V2_AGGREGATE_INVALID")).toBe(true)
  })

  it("证据伪造（quote 不在原文）被拒绝", () => {
    const blueprint = buildBlueprint()
    blueprint.entities[0].evidence = [{ type: "ddl_comment", tableAssetId: TABLE_CUSTOMER, quote: "这段注释不存在" }]
    const result = validateBlueprint(blueprint, CONTEXT, { facts })
    expect(result.ok).toBe(false)
    expect(result.issues.some(issue => issue.code === "V2_EVIDENCE_INVALID")).toBe(true)
  })
})

describe("单元细化与最终编译校验", () => {
  it("单元输出局部校验通过；遗漏列/manual 证据/伪造值域被拒绝", () => {
    const blueprint = buildBlueprint()
    const plan = planUnits(blueprint, CONTEXT, facts, { runId: "run_test" })
    const unit = plan.units.find(item => item.entityCodes.includes("order_item"))!
    const output = buildUnitOutput(unit.input)
    const ok = validateUnitOutput({ context: CONTEXT, blueprint, unitInput: unit.input, output })
    expect(ok.ok, JSON.stringify(ok.issues)).toBe(true)

    const missing = { ...output, columnBindings: output.columnBindings.slice(0, -1) }
    expect(validateUnitOutput({ context: CONTEXT, blueprint, unitInput: unit.input, output: missing }).ok).toBe(false)

    const manual = JSON.parse(JSON.stringify(output)) as UnitOutput
    manual.attributes[0].evidence = [{ type: "manual_confirmed", note: "人工确认", confirmedBy: "admin", confirmedAt: new Date().toISOString() }]
    expect(validateUnitOutput({ context: CONTEXT, blueprint, unitInput: unit.input, output: manual }).issues.some(issue => issue.code === "E_MANUAL_EVIDENCE_FORBIDDEN")).toBe(true)

    const badDomain = JSON.parse(JSON.stringify(output)) as UnitOutput
    const statusAttr = badDomain.attributes.find(item => item.code === "order_status")
    if (statusAttr?.valueDomain?.values) statusAttr.valueDomain.values[0].label = "编造标签"
    // order_status 可能在 order 单元而非 order_item
    if (!statusAttr) {
      const orderUnit = plan.units.find(item => item.entityCodes.includes("order"))!
      const orderOutput = buildUnitOutput(orderUnit.input)
      const attr = orderOutput.attributes.find(item => item.code === "order_status")!
      attr.valueDomain!.values![0].label = "编造标签"
      const result = validateUnitOutput({ context: CONTEXT, blueprint, unitInput: orderUnit.input, output: orderOutput })
      expect(result.ok).toBe(false)
      expect(result.issues.some(issue => issue.code === "V2_VALUE_DOMAIN_INVALID")).toBe(true)
    }
  })

  it("声明外键关系 cardinality/optional 必须与机械推导一致", () => {
    const blueprint = buildBlueprint()
    const plan = planUnits(blueprint, CONTEXT, facts, { runId: "run_test" })
    const unit = plan.units.find(item => item.entityCodes.includes("order"))!
    const output = buildUnitOutput(unit.input)
    const relation = output.relations.find(item => item.code === "order_belongs_to_customer")!
    relation.optional = true
    const result = validateUnitOutput({ context: CONTEXT, blueprint, unitInput: unit.input, output })
    expect(result.ok).toBe(false)
    expect(result.issues.some(issue => issue.code === "V2_RELATION_INVALID")).toBe(true)
  })

  it("完整编译产出合法 BusinessModel v2，统计与台账一致", () => {
    const { blueprint, outputs } = buildValidPipeline()
    const compiled = compileModel({ runId: "run_test", modelKey: "mk_test", context: CONTEXT, blueprint, facts, units: outputs })
    expect(compiled.issues.filter(issue => issue.severity === "error"), JSON.stringify(compiled.issues)).toEqual([])
    const model = compiled.model
    expect(model.schemaVersion).toBe("business-model/v2")
    expect(model.meta.stats).toMatchObject({ tables: 3, entities: 3, columns: 11, relations: 2 })
    expect(model.entities.find(entity => entity.code === "order_item")?.attributes.find(attribute => attribute.code === "price")).toMatchObject({
      role: "measure",
      unit: "BRL",
      aggregation: "sum",
      additivity: "additive"
    })
    expect(model.tableMappings).toHaveLength(3)
    expect(validateModel(model, CONTEXT, { facts }).ok, JSON.stringify(validateModel(model, CONTEXT, { facts }).issues)).toBe(true)
  })

  it("证据/值域/主键规则负例被最终校验拒绝", () => {
    const { blueprint, outputs } = buildValidPipeline()
    const compiled = compileModel({ runId: "run_test", modelKey: "mk_test", context: CONTEXT, blueprint, facts, units: outputs })
    const base = compiled.model

    const badEvidence = JSON.parse(JSON.stringify(base)) as BusinessModel
    badEvidence.entities[0].evidence[0].quote = "不存在的注释"
    expect(validateModel(badEvidence, CONTEXT, { facts }).issues.some(issue => issue.code === "V2_EVIDENCE_INVALID")).toBe(true)

    const wrongPk = JSON.parse(JSON.stringify(base)) as BusinessModel
    const order = wrongPk.entities.find(entity => entity.code === "order")!
    order.attributes.find(attribute => attribute.code === "order_id")!.role = "dimension"
    expect(validateModel(wrongPk, CONTEXT, { facts }).issues.some(issue => issue.code === "V2_ATTRIBUTE_BINDING")).toBe(true)

    const missingColumn = JSON.parse(JSON.stringify(base)) as BusinessModel
    const mapping = missingColumn.tableMappings.find(item => item.tableAssetId === TABLE_ORDER)!
    mapping.columnBindings = mapping.columnBindings.slice(0, -1)
    expect(validateModel(missingColumn, CONTEXT, { facts }).issues.some(issue => issue.code === "V2_COLUMN_LEDGER")).toBe(true)
  })

  it("语义补丁白名单：set_aliases 与 openQuestion 处理可生效，结构性修改被拒绝", () => {
    const { blueprint, outputs } = buildValidPipeline()
    const compiled = compileModel({ runId: "run_test", modelKey: "mk_test", context: CONTEXT, blueprint, facts, units: outputs })
    const model = compiled.model
    const patch: ReconciliationPatch = {
      runId: "run_test",
      blueprintRevision: 1,
      patchVersion: 1,
      operations: [
        {
          op: "set_aliases",
          target: { kind: "entity", entityCode: "order" },
          value: ["交易订单"],
          evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ORDER, quote: "olist_orders 订单主表" }]
        },
        {
          op: "add_open_question",
          question: "订单状态是否需要与业务系统字典核对？",
          category: "semantics",
          blocking: false,
          target: { kind: "entity", entityCode: "order" }
        }
      ]
    }
    const applied = applySemanticPatch(model, patch, CONTEXT, { facts })
    expect(applied.applied).toBe(2)
    expect(applied.validation.ok, JSON.stringify(applied.validation.issues)).toBe(true)
    expect(applied.model.entities.find(entity => entity.code === "order")?.aliases).toContain("交易订单")
    expect(applied.model.openQuestions.some(question => question.question.includes("字典"))).toBe(true)

    const structuralPatch: ReconciliationPatch = {
      runId: "run_test",
      blueprintRevision: 1,
      patchVersion: 1,
      operations: [{
        op: "update_relation_metadata",
        relationCode: "order_belongs_to_customer",
        optional: true,
        evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ORDER, quote: "olist_orders 订单主表" }]
      }]
    }
    const rejected = applySemanticPatch(model, structuralPatch, CONTEXT, { facts })
    expect(rejected.validation.ok).toBe(false)
  })
})

describe("业务本体抽象收敛（派生属性/非外键业务关系/业务身份）", () => {
  const C = "table:hive/olist_ods/olist_customers"
  const O = "table:hive/olist_ods/olist_orders"
  const I = "table:hive/olist_ods/olist_order_items"
  const G = "table:hive/olist_ods/olist_geolocation"
  const ctx: DdlContext = {
    digest: "sha256:abstraction",
    databaseName: "olist_ods",
    tables: [
      {
        tableAssetId: C, databaseName: "olist_ods", tableName: "olist_customers", tableComment: "olist_customers 客户维度表",
        columns: [
          { name: "customer_id", type: "string", comment: "客户订单ID。一单一号（非自然人），不能用于统计自然人数", nullable: false, primaryKey: true, fieldAssetId: `${C}/customer_id` },
          { name: "customer_unique_id", type: "string", comment: "客户自然ID。真实客户（个人或家庭）的稳定唯一标识，正确口径", nullable: false, fieldAssetId: `${C}/customer_unique_id` },
          { name: "customer_zip_code_prefix", type: "string", comment: "客户邮编前缀", nullable: true, fieldAssetId: `${C}/customer_zip_code_prefix` }
        ],
        constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:customer_id", columns: ["customer_id"] }]
      },
      {
        tableAssetId: O, databaseName: "olist_ods", tableName: "olist_orders", tableComment: "olist_orders 订单主表",
        columns: [
          { name: "order_id", type: "string", comment: "订单ID。订单唯一标识", nullable: false, primaryKey: true, fieldAssetId: `${O}/order_id` },
          { name: "order_purchase_timestamp", type: "timestamp", comment: "下单时间", nullable: true, fieldAssetId: `${O}/order_purchase_timestamp` },
          { name: "order_delivered_customer_date", type: "timestamp", comment: "客户签收时间", nullable: true, fieldAssetId: `${O}/order_delivered_customer_date` },
          { name: "order_estimated_delivery_date", type: "timestamp", comment: "预计送达时间", nullable: true, fieldAssetId: `${O}/order_estimated_delivery_date` }
        ],
        constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:order_id", columns: ["order_id"] }]
      },
      {
        tableAssetId: I, databaseName: "olist_ods", tableName: "olist_order_items", tableComment: "olist_order_items 订单明细事实表",
        columns: [
          { name: "order_id", type: "string", comment: "所属订单", nullable: false, primaryKey: true, fieldAssetId: `${I}/order_id` },
          { name: "order_item_id", type: "bigint", comment: "行号", nullable: false, primaryKey: true, fieldAssetId: `${I}/order_item_id` },
          { name: "price", type: "decimal(12,2)", comment: "商品价格（度量）。单位 BRL，SUM(price) 为净额", nullable: false, fieldAssetId: `${I}/price` },
          { name: "freight_value", type: "decimal(12,2)", comment: "运费（度量）。单位 BRL；SUM(price + freight_value) 为含运费 GMV", nullable: false, fieldAssetId: `${I}/freight_value` }
        ],
        constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:order_id_order_item_id", columns: ["order_id", "order_item_id"] }]
      },
      {
        tableAssetId: G, databaseName: "olist_ods", tableName: "olist_geolocation", tableComment: "olist_geolocation 邮编地理坐标参考表",
        columns: [
          { name: "geolocation_zip_code_prefix", type: "string", comment: "邮编前缀", nullable: true, fieldAssetId: `${G}/geolocation_zip_code_prefix` },
          { name: "geolocation_lat", type: "decimal(10,6)", comment: "纬度", nullable: true, fieldAssetId: `${G}/geolocation_lat` }
        ],
        constraints: []
      }
    ]
  }
  const cFacts = extractFactBase(ctx)
  const blueprint: Blueprint = {
    schemaVersion: "blueprint/v2", revision: 1, status: "confirmed",
    domains: [{ code: "trade", name: "交易域" }],
    entities: [
      { code: "customer", name: "客户", kind: "subject", domainCode: "trade", grain: "每客户一行", identityHints: [
        { tableAssetId: C, column: "customer_id", note: "一单一号（非自然人），不能用于统计自然人数" },
        { tableAssetId: C, column: "customer_unique_id", note: "真实客户的稳定唯一标识，正确口径" }
      ], evidence: [{ type: "ddl_comment", tableAssetId: C, quote: "olist_customers 客户维度表" }] },
      { code: "order", name: "订单", kind: "event", domainCode: "trade", grain: "每单一行", evidence: [{ type: "ddl_comment", tableAssetId: O, quote: "olist_orders 订单主表" }] },
      { code: "order_item", name: "订单明细", kind: "detail", domainCode: "trade", grain: "每单每商品一行", evidence: [{ type: "ddl_comment", tableAssetId: I, quote: "olist_order_items 订单明细事实表" }] },
      { code: "geolocation", name: "邮编地理", kind: "reference", domainCode: "trade", grain: "每邮编坐标点一行", evidence: [{ type: "ddl_comment", tableAssetId: G, quote: "olist_geolocation 邮编地理坐标参考表" }] }
    ],
    tableDispositions: [
      { tableAssetId: C, tableName: "olist_customers", role: "carrier", entityCodes: ["customer"], evidence: [{ type: "ddl_comment", tableAssetId: C, quote: "olist_customers 客户维度表" }] },
      { tableAssetId: O, tableName: "olist_orders", role: "carrier", entityCodes: ["order"], evidence: [{ type: "ddl_comment", tableAssetId: O, quote: "olist_orders 订单主表" }] },
      { tableAssetId: I, tableName: "olist_order_items", role: "carrier", entityCodes: ["order_item"], evidence: [{ type: "ddl_comment", tableAssetId: I, quote: "olist_order_items 订单明细事实表" }] },
      { tableAssetId: G, tableName: "olist_geolocation", role: "carrier", entityCodes: ["geolocation"], evidence: [{ type: "ddl_comment", tableAssetId: G, quote: "olist_geolocation 邮编地理坐标参考表" }] }
    ],
    relations: [], ignoredRelationCandidates: [], glossary: [], openQuestions: []
  }

  function unitOutputFor(input: UnitInput): UnitOutput {
    const attributes: UnitOutput["attributes"] = []
    const columnBindings: UnitOutput["columnBindings"] = []
    const tables = new Map(ctx.tables.map(table => [table.tableAssetId, table]))
    const dispositions = new Map(blueprint.tableDispositions.map(item => [item.tableAssetId, item]))
    for (const tableIn of input.tables) {
      const table = tables.get(tableIn.tableAssetId)!
      const entityCode = dispositions.get(tableIn.tableAssetId)!.entityCodes![0]
      for (const column of table.columns) {
        const isPk = (table.constraints ?? []).some(c => /PRIMARY[_\s-]*KEY/i.test(`${c.type} ${c.name}`) && (c.columns ?? []).includes(column.name))
        const measure = ["price", "freight_value"].includes(column.name)
        const role = isPk || column.name === "customer_unique_id" ? "key" : measure ? "measure" : "dimension"
        const semanticType = measure ? "amount" : column.name.endsWith("_id") || column.name.includes("zip") ? "identifier" : column.name.endsWith("_timestamp") || column.name.endsWith("_date") ? "time" : "other"
        attributes.push({
          entityCode, code: column.name, name: column.name.replace(/_/g, " "), role, semanticType,
          required: isPk, derived: false,
          ...(measure ? { aggregation: "sum" as const, additivity: "additive" as const, unit: "BRL" } : {}),
          evidence: column.comment
            ? [{ type: "ddl_comment" as const, tableAssetId: table.tableAssetId, column: column.name, quote: column.comment }]
            : [{ type: "ddl_type" as const, tableAssetId: table.tableAssetId, column: column.name }]
        })
        columnBindings.push({ tableAssetId: table.tableAssetId, column: column.name, fieldAssetId: column.fieldAssetId, entityCode, attributeCode: column.name })
      }
    }
    return {
      runId: input.runId, blueprintRevision: input.blueprintRevision, unitId: input.unitId,
      entities: input.entities.map(entity => ({ code: entity.code, identityAttributes: attributes.filter(a => a.entityCode === entity.code && (a.role === "key")).map(a => a.code) })),
      attributes, columnBindings, ignoredColumns: [], relations: [], tableEvidence: [], blueprintAmendments: [], openQuestions: []
    }
  }

  it("自动补登派生业务属性、过滤非业务身份、补登非外键邮编关联关系", () => {
    const plan = planUnits(blueprint, ctx, cFacts, { runId: "run_abs" })
    expect(plan.units[0].input.derivedAttributeHints?.length).toBeGreaterThanOrEqual(3)
    const compiled = compileModel({ runId: "run_abs", modelKey: "mk_abs", context: ctx, blueprint, facts: cFacts, units: [unitOutputFor(plan.units[0].input)] })
    expect(compiled.issues.filter(issue => issue.severity === "error"), JSON.stringify(compiled.issues)).toEqual([])
    const model = compiled.model
    expect(validateModel(model, ctx, { facts: cFacts }).ok).toBe(true)
    const customer = model.entities.find(entity => entity.code === "customer")!
    expect(customer.identityAttributes).toEqual(["customer_unique_id"])
    const order = model.entities.find(entity => entity.code === "order")!
    expect(order.attributes.filter(attribute => attribute.derived).map(attribute => attribute.code)).toEqual(
      expect.arrayContaining(["order_delivery_days", "order_is_delivered_on_time"])
    )
    const item = model.entities.find(entity => entity.code === "order_item")!
    expect(item.attributes.find(attribute => attribute.code === "price_plus_freight" || attribute.code === "freight_value_plus_price")).toMatchObject({
      derived: true, role: "measure", unit: "BRL", aggregation: "sum", additivity: "additive"
    })
    const geoRelation = model.relations.find(relation => relation.fromEntity === "customer" && relation.toEntity === "geolocation")
    expect(geoRelation).toBeTruthy()
    expect(geoRelation?.bindings[0]?.type).toBe("comment_inferred")
    expect(geoRelation?.cardinality).toBe("many_to_many")
  })
})

describe("数据画像：OpenQuestion 数据优先解决", () => {
  const C = "table:hive/olist_ods/olist_customers"
  const G = "table:hive/olist_ods/olist_geolocation"
  const R = "table:hive/olist_ods/olist_order_reviews"
  const profileContext: DdlContext = {
    digest: "sha256:profile-fixture",
    datasourceId: 2,
    databaseName: "olist_ods",
    tables: [
      {
        tableAssetId: C, databaseName: "olist_ods", tableName: "olist_customers", tableComment: "olist_customers 客户维度表",
        columns: [
          { name: "customer_id", type: "string", comment: "客户ID", nullable: false, primaryKey: true, fieldAssetId: `${C}/customer_id` },
          { name: "customer_zip_code_prefix", type: "string", comment: "客户邮编前缀", nullable: true, fieldAssetId: `${C}/customer_zip_code_prefix` }
        ],
        constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:customer_id", columns: ["customer_id"] }]
      },
      {
        tableAssetId: G, databaseName: "olist_ods", tableName: "olist_geolocation", tableComment: "olist_geolocation 邮编地理坐标参考表",
        columns: [
          { name: "geolocation_zip_code_prefix", type: "string", comment: "邮编前缀", nullable: true, fieldAssetId: `${G}/geolocation_zip_code_prefix` },
          { name: "geolocation_lat", type: "decimal(10,6)", comment: "纬度", nullable: true, fieldAssetId: `${G}/geolocation_lat` },
          { name: "geolocation_lng", type: "decimal(10,6)", comment: "经度", nullable: true, fieldAssetId: `${G}/geolocation_lng` }
        ],
        constraints: []
      },
      {
        tableAssetId: R, databaseName: "olist_ods", tableName: "olist_order_reviews", tableComment: "olist_order_reviews 订单评价表",
        columns: [
          { name: "review_id", type: "string", comment: "评价ID", nullable: false, primaryKey: true, fieldAssetId: `${R}/review_id` },
          { name: "order_id", type: "string", comment: "订单ID", nullable: false, fieldAssetId: `${R}/order_id` },
          { name: "review_score", type: "tinyint", comment: "评价评分 1-5", nullable: true, fieldAssetId: `${R}/review_score` }
        ],
        constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:review_id", columns: ["review_id"] }]
      }
    ]
  }
  const profileFacts = extractFactBase(profileContext)

  const ddlType = (tableId: string, column: string) => [{ type: "ddl_type" as const, tableAssetId: tableId, column }]
  const tableEvidence = (tableId: string, quote: string) => [{ type: "ddl_comment" as const, tableAssetId: tableId, quote }]

  function buildProfileModel(): BusinessModel {
    const model: BusinessModel = {
      schemaVersion: "business-model/v2",
      meta: {
        modelKey: "mk_profile",
        sourceDigest: "sha256:profile-fixture",
        databaseName: "olist_ods",
        blueprintRevision: 1,
        stats: { tables: 0, columns: 0, ignoredTables: 0, ignoredColumns: 0, entities: 0, attributes: 0, relations: 0, openQuestions: 0 },
        relationLedger: { ignoredCandidates: [], openQuestionCandidates: [] },
        tableLedger: { carrierOverrides: [] }
      },
      domains: [{ code: "trade", name: "交易域" }],
      entities: [
        {
          code: "customer", name: "客户", kind: "subject", domainCode: "trade", grain: "每客户一行",
          identityAttributes: ["customer_id"],
          attributes: [
            { code: "customer_id", name: "客户ID", role: "key", semanticType: "identifier", evidence: ddlType(C, "customer_id") },
            { code: "customer_zip_code_prefix", name: "客户邮编前缀", role: "dimension", semanticType: "code", evidence: ddlType(C, "customer_zip_code_prefix") }
          ],
          evidence: tableEvidence(C, "olist_customers 客户维度表")
        },
        {
          code: "geolocation", name: "邮编地理", kind: "reference", domainCode: "trade", grain: "每邮编坐标点一行",
          attributes: [
            { code: "geolocation_zip_code_prefix", name: "邮编前缀", role: "dimension", semanticType: "code", evidence: ddlType(G, "geolocation_zip_code_prefix") },
            { code: "geolocation_lat", name: "纬度", role: "dimension", semanticType: "geo", evidence: ddlType(G, "geolocation_lat") },
            { code: "geolocation_lng", name: "经度", role: "dimension", semanticType: "geo", evidence: ddlType(G, "geolocation_lng") }
          ],
          evidence: tableEvidence(G, "olist_geolocation 邮编地理坐标参考表")
        },
        {
          code: "order_review", name: "订单评价", kind: "detail", domainCode: "trade", grain: "每条评价一行",
          identityAttributes: ["review_id"],
          attributes: [
            { code: "review_id", name: "评价ID", role: "key", semanticType: "identifier", evidence: ddlType(R, "review_id") },
            { code: "order_id", name: "订单ID", role: "dimension", semanticType: "identifier", evidence: ddlType(R, "order_id") },
            {
              code: "review_score", name: "评价评分", role: "measure", semanticType: "amount",
              aggregation: "unknown", additivity: "unknown", definition: "评价评分（1-5）",
              evidence: ddlType(R, "review_score")
            }
          ],
          evidence: tableEvidence(R, "olist_order_reviews 订单评价表")
        }
      ],
      relations: [{
        code: "customer_zip_to_geo",
        name: "客户邮编关联地理参考",
        fromEntity: "customer",
        toEntity: "geolocation",
        kind: "association",
        cardinality: "many_to_many",
        optional: true,
        definition: "客户邮编前缀关联地理参考（非唯一）",
        bindings: [{
          bindingId: "b1",
          fromTableAssetId: C,
          fromColumns: ["customer_zip_code_prefix"],
          fromFieldAssetIds: [`${C}/customer_zip_code_prefix`],
          toTableAssetId: G,
          toColumns: ["geolocation_zip_code_prefix"],
          toFieldAssetIds: [`${G}/geolocation_zip_code_prefix`],
          type: "comment_inferred",
          note: "邮编前缀业务关联"
        }],
        evidence: [{ type: "business_inference", note: "邮编前缀业务关联地理参考" }]
      }],
      tableMappings: [
        {
          tableAssetId: C, tableName: "olist_customers", role: "carrier", entityCodes: ["customer"],
          columnBindings: [
            { column: "customer_id", fieldAssetId: `${C}/customer_id`, entityCode: "customer", attributeCode: "customer_id" },
            { column: "customer_zip_code_prefix", fieldAssetId: `${C}/customer_zip_code_prefix`, entityCode: "customer", attributeCode: "customer_zip_code_prefix" }
          ],
          ignoredColumns: [], evidence: [{ type: "naming", note: "fixture" }]
        },
        {
          tableAssetId: G, tableName: "olist_geolocation", role: "carrier", entityCodes: ["geolocation"],
          columnBindings: [
            { column: "geolocation_zip_code_prefix", fieldAssetId: `${G}/geolocation_zip_code_prefix`, entityCode: "geolocation", attributeCode: "geolocation_zip_code_prefix" },
            { column: "geolocation_lat", fieldAssetId: `${G}/geolocation_lat`, entityCode: "geolocation", attributeCode: "geolocation_lat" },
            { column: "geolocation_lng", fieldAssetId: `${G}/geolocation_lng`, entityCode: "geolocation", attributeCode: "geolocation_lng" }
          ],
          ignoredColumns: [], evidence: [{ type: "naming", note: "fixture" }]
        },
        {
          tableAssetId: R, tableName: "olist_order_reviews", role: "carrier", entityCodes: ["order_review"],
          columnBindings: [
            { column: "review_id", fieldAssetId: `${R}/review_id`, entityCode: "order_review", attributeCode: "review_id" },
            { column: "order_id", fieldAssetId: `${R}/order_id`, entityCode: "order_review", attributeCode: "order_id" },
            { column: "review_score", fieldAssetId: `${R}/review_score`, entityCode: "order_review", attributeCode: "review_score" }
          ],
          ignoredColumns: [], evidence: [{ type: "naming", note: "fixture" }]
        }
      ],
      openQuestions: [
        {
          id: "oq_1", category: "semantics", blocking: false, status: "open",
          question: "度量属性 order_review.review_score 缺少单位/量纲，需业务确认",
          target: { kind: "attribute", entityCode: "order_review", attributeCode: "review_score" }
        },
        {
          id: "oq_2", category: "semantics", blocking: false, status: "open",
          question: "度量属性 order_review.review_score 的聚合方式与是否按订单去重口径需确认",
          target: { kind: "attribute", entityCode: "order_review", attributeCode: "review_score" }
        },
        {
          id: "oq_3", category: "grain", blocking: false, status: "open",
          question: "geolocation 邮编是否唯一，重复时如何处理",
          target: { kind: "entity", entityCode: "geolocation" }
        },
        {
          id: "oq_4", category: "grain", blocking: false, status: "open",
          question: "geolocation 邮编重复时是否去重，关联粒度如何确定",
          target: { kind: "entity", entityCode: "geolocation" }
        },
        {
          id: "oq_5", category: "relation", blocking: false, status: "open",
          question: "客户邮编与地理参考的关联覆盖是否完整",
          target: { kind: "relation", relationCode: "customer_zip_to_geo" }
        }
      ]
    }
    model.meta.stats = computeModelStats(profileContext, model)
    return model
  }

  function buildResults(queries: ReturnType<typeof planDataProfileQueries>["queries"]) {
    return queries.map(query => {
      if (query.template === "numeric_profile") {
        return {
          profileId: query.profileId, ok: true, executionId: "exec_numeric", rowCount: 1,
          metrics: { row_count: 500, non_null_count: 500, distinct_count: 5, min_value: 1, max_value: 5, avg_value: 4.1, negative_count: 0, zero_count: 0 }
        }
      }
      if (query.template === "relation_profile") {
        return {
          profileId: query.profileId, ok: true, executionId: "exec_relation", rowCount: 1,
          metrics: { child_distinct_key_count: 950, unmatched_key_count: 0 }
        }
      }
      if (query.template === "key_profile") {
        if (!query.sql.includes("olist_geolocation")) {
          const field = query.column ?? ""
          return {
            profileId: query.profileId, ok: true, executionId: "exec_key", rowCount: 1,
            metrics: { row_count: 500, distinct_key_count: 480, duplicate_group_count: 15, duplicate_row_count: 20, max_duplicate_count: 3 }
          }
        }
        return {
          profileId: query.profileId, ok: true, executionId: "exec_key", rowCount: 1,
          metrics: { row_count: 1000, distinct_key_count: 900, duplicate_group_count: 80, duplicate_row_count: 100, max_duplicate_count: 4 }
        }
      }
      return { profileId: query.profileId, ok: true, metrics: {} }
    })
  }

  it("规划只读聚合查询：按问题意图共享查询、限制条数、禁止写语句", () => {
    const model = buildProfileModel()
    expect(validateModel(model, profileContext, { facts: profileFacts }).ok, JSON.stringify(validateModel(model, profileContext, { facts: profileFacts }).issues)).toBe(true)
    const plan = planDataProfileQueries({ model, context: profileContext, facts: profileFacts, maxQueries: 8 })
    expect(plan.queries.map(query => query.template)).toEqual(expect.arrayContaining(["numeric_profile", "key_profile", "relation_profile"]))
    const scoreNumeric = plan.queries.find(query => query.template === "numeric_profile" && query.sql.includes("review_score"))
    expect(scoreNumeric?.questionIds).toEqual(expect.arrayContaining(["oq_1", "oq_2"]))
    const geoKey = plan.queries.find(query => query.template === "key_profile" && query.sql.includes("olist_geolocation"))
    expect(geoKey?.questionIds).toEqual(expect.arrayContaining(["oq_3", "oq_4"]))
    for (const query of plan.queries) {
      expect(query.sql).toMatch(/^SELECT\b/i)
      expect(query.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i)
      expect(query.profileId).toMatch(/^dp_\d+$/)
    }
    const limited = planDataProfileQueries({ model, context: profileContext, facts: profileFacts, maxQueries: 2 })
    expect(limited.queries.length).toBeLessThanOrEqual(2)
    const noQuestions = buildProfileModel()
    noQuestions.openQuestions = []
    noQuestions.meta.stats = computeModelStats(profileContext, noQuestions)
    expect(planDataProfileQueries({ model: noQuestions, context: profileContext, facts: profileFacts }).queries).toEqual([])
  })

  it("事实型问题自动解决并更新模型，口径型问题保留开放+建议+数据画像证据", () => {
    const model = buildProfileModel()
    const plan = planDataProfileQueries({ model, context: profileContext, facts: profileFacts, maxQueries: 8 })
    const results = buildResults(plan.queries)
    const applied = applyDataProfileResults({
      model,
      context: profileContext,
      facts: profileFacts,
      queries: plan.queries,
      results,
      meta: { datasourceId: 2, datasourceName: "kyuubi-local", databaseName: "olist_ods", executedAt: "2026-12-17T00:00:00.000Z" }
    })
    const profiled = applied.model
    expect(applied.summary.queryCount).toBe(plan.queries.length)
    expect(applied.summary.succeeded).toBe(plan.queries.length)
    expect(applied.summary.resolvedQuestionIds).toEqual(expect.arrayContaining(["oq_1", "oq_3", "oq_5"]))
    expect(applied.summary.remainingQuestionIds).toContain("oq_2")
    expect(applied.summary.resolvedQuestionIds).not.toContain("oq_2")
    // oq_4 与 oq_3 重复合并
    expect(profiled.openQuestions.some(question => question.id === "oq_4")).toBe(false)
    expect(profiled.openQuestions.map(question => question.id)).toEqual(["oq_1", "oq_2", "oq_3", "oq_5"])
    // review_score 由数据判定为无量纲评分
    const review = profiled.entities.find(entity => entity.code === "order_review")!
    const score = review.attributes.find(attribute => attribute.code === "review_score")!
    expect(score.semanticType).toBe("score")
    expect(score.unit ?? null).toBeNull()
    expect(score.evidence.some(item => item.type === "data_profile")).toBe(true)
    // 聚合口径问题保持 open，附建议与数据证据
    const aggregationQuestion = profiled.openQuestions.find(question => question.id === "oq_2")!
    expect(aggregationQuestion.status).toBe("open")
    expect(aggregationQuestion.resolution).toBeUndefined()
    expect(aggregationQuestion.recommendation).toContain("聚合")
    expect(aggregationQuestion.evidence?.some(item => item.type === "data_profile")).toBe(true)
    // geolocation 重复事实与去重默认口径
    const geoQuestion = profiled.openQuestions.find(question => question.id === "oq_3")!
    expect(geoQuestion.status).toBe("resolved")
    expect(geoQuestion.resolution).toContain("非唯一")
    expect(geoQuestion.resolution).toContain("DISTINCT")
    expect(profiled.entities.find(entity => entity.code === "geolocation")?.caveats?.join("")).toContain("数据画像")
    // 关系覆盖事实
    const relationQuestion = profiled.openQuestions.find(question => question.id === "oq_5")!
    expect(relationQuestion.status).toBe("resolved")
    expect(relationQuestion.resolution).toContain("未匹配 0")
    expect(profiled.relations[0].definition).toContain("数据画像")
    expect(profiled.meta.stats.openQuestions).toBe(4)
    const validation = validateModel(profiled, profileContext, { facts: profileFacts })
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true)
    const strictValidation = validateModel(profiled, profileContext, { facts: profileFacts, allowDataProfileEvidence: false })
    expect(strictValidation.issues.some(issue => issue.code === "E_DATA_PROFILE_FORBIDDEN")).toBe(true)
  })

  it("数据画像查询失败降级：模型保持不变且原校验通过", () => {
    const model = buildProfileModel()
    const plan = planDataProfileQueries({ model, context: profileContext, facts: profileFacts, maxQueries: 8 })
    const failedResults = plan.queries.map(query => ({ profileId: query.profileId, ok: false, error: "查询失败" }))
    const applied = applyDataProfileResults({
      model, context: profileContext, facts: profileFacts, queries: plan.queries, results: failedResults
    })
    expect(applied.summary.succeeded).toBe(0)
    expect(applied.summary.failed).toBe(plan.queries.length)
    expect(applied.summary.resolvedQuestionIds).toEqual([])
    expect(applied.model.openQuestions.map(question => question.id)).toEqual(["oq_1", "oq_2", "oq_3", "oq_4", "oq_5"])
    expect(applied.changed).toBe(false)
    expect(validateModel(applied.model, profileContext, { facts: profileFacts }).ok).toBe(true)
  })
})
