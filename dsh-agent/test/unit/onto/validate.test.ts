import { describe, expect, it } from "vitest"
import { checkModelSpec } from "../../../src/core/onto/validate"
import type { DdlContext, ModelSpec } from "../../../src/core/onto/model-spec"

const context: DdlContext = {
  tables: [
    {
      tableAssetId: "table:dim_customer",
      tableName: "dim_customer",
      tableKind: "dim",
      columns: [
        { name: "customer_id", fieldAssetId: "field:customer_id" },
        { name: "customer_name", fieldAssetId: "field:customer_name" },
      ],
      constraints: [],
    },
    {
      tableAssetId: "table:fact_order",
      tableName: "fact_order",
      tableKind: "fact",
      columns: [
        { name: "order_id", fieldAssetId: "field:order_id" },
        { name: "customer_id", fieldAssetId: "field:order_customer_id" },
      ],
      constraints: [
        { type: "FOREIGN KEY", name: "fk_orders_customer", columns: ["customer_id"], refTable: "dim_customer", refColumns: ["customer_id"] },
      ],
    },
  ],
  referencedTables: [],
  existingDomains: [],
}

const validModel: ModelSpec = {
  specVersion: "model-spec/v1",
  domains: [],
  entities: [
    {
      entityCode: "dim_customer",
      name: "客户",
      entityKind: "master",
      domainCodes: [],
      representedBy: ["table:dim_customer"],
      naturalKey: ["customer_id"],
      attributes: [
        { attributeCode: "customer_id", name: "客户ID", sourceFieldId: "field:customer_id", role: "natural_key", required: true },
      ],
    },
    {
      entityCode: "fact_order",
      name: "订单",
      entityKind: "event",
      domainCodes: [],
      representedBy: ["table:fact_order"],
      naturalKey: ["order_id"],
      attributes: [
        { attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", role: "natural_key", required: true },
      ],
    },
  ],
  relations: [
    {
      relationCode: "fact_order_customer",
      name: "订单归属客户",
      fromEntity: "fact_order",
      toEntity: "dim_customer",
      cardinality: "many_to_one",
      evidence: [{ tableAssetId: "table:fact_order", fromColumns: ["customer_id"], toColumns: ["customer_id"] }],
    },
  ],
  concepts: [],
  openQuestions: [],
}

describe("checkModelSpec", () => {
  it("合法模型通过", () => {
    const result = checkModelSpec(context, validModel)
    expect(result.ok).toBe(true)
    expect(result.summary.errors).toBe(0)
  })

  it("编造字段 id 与未知承载表报 error", () => {
    const broken: ModelSpec = {
      ...validModel,
      entities: [
        {
          ...validModel.entities[0],
          attributes: [
            { attributeCode: "x", name: "X", sourceFieldId: "field:not_exists", required: true },
          ],
          representedBy: ["table:not_exists"],
        },
      ],
      relations: [],
    }
    const result = checkModelSpec(context, broken)
    const codes = result.issues.map((issue) => issue.code)
    expect(result.ok).toBe(false)
    expect(codes).toContain("E_TABLE_UNKNOWN")
    expect(codes).toContain("E_FIELD_UNKNOWN")
  })

  it("承载表重复与语义重复关系报 error", () => {
    const duplicated: ModelSpec = {
      ...validModel,
      entities: [...validModel.entities, { ...validModel.entities[0], entityCode: "dim_customer_copy", name: "客户副本" }],
      relations: [...validModel.relations, { ...validModel.relations[0], relationCode: "dup_relation" }],
    }
    const result = checkModelSpec(context, duplicated)
    const codes = result.issues.map((issue) => issue.code)
    expect(codes).toContain("E_DUPLICATE_REPRESENTED_BY")
    expect(codes).toContain("E_DUPLICATE_RELATION")
  })

  it("关系端点缺失报 error", () => {
    const dangling: ModelSpec = {
      ...validModel,
      relations: [{ ...validModel.relations[0], toEntity: "missing_entity" }],
    }
    const result = checkModelSpec(context, dangling)
    expect(result.issues.some((issue) => issue.code === "E_RELATION_ENDPOINT_MISSING")).toBe(true)
  })

  it("派生概念不需要承载表，枚举个体与子类层级合法", () => {
    const derived: ModelSpec = {
      ...validModel,
      entities: [
        ...validModel.entities,
        {
          entityCode: "order_status",
          name: "订单状态",
          entityKind: "reference",
          entityNature: "enumerated",
          derivationKind: "value_enum",
          derivationNote: "由 status 枚举提升",
          enumIndividuals: [
            { code: "created", label: "已创建" },
            { code: "delivered", label: "已送达" },
          ],
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [],
        },
        {
          entityCode: "agent",
          name: "交易参与者",
          entityKind: "master",
          entityNature: "abstract",
          derivationKind: "business_inference",
          derivationNote: "主体抽象父类",
          abstract: true,
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [],
        },
        {
          entityCode: "customer",
          name: "顾客",
          entityKind: "master",
          entityNature: "role",
          derivationKind: "business_inference",
          derivationNote: "顾客是交易参与者的子类",
          subClassOf: ["agent"],
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [],
        },
      ],
      relations: [
        ...validModel.relations,
        {
          relationCode: "holds_role",
          name: "承担角色",
          fromEntity: "customer",
          toEntity: "agent",
          cardinality: "many_to_one",
          derivation: "business_inference",
          derivationNote: "主体承担角色",
          evidence: [],
        },
        {
          relationCode: "agent_roles",
          name: "角色的主体",
          fromEntity: "agent",
          toEntity: "customer",
          cardinality: "one_to_many",
          derivation: "business_inference",
          derivationNote: "反向关系",
          inverseOf: "holds_role",
          evidence: [],
        },
      ],
    }
    const result = checkModelSpec(context, derived)
    expect(result.ok).toBe(true)
  })

  it("派生概念的计算属性没有单一源字段时不报警，物理实体仍提示", () => {
    const derived: ModelSpec = {
      ...validModel,
      entities: [
        ...validModel.entities,
        {
          entityCode: "process_duration",
          name: "过程时长",
          entityKind: "event",
          entityNature: "derived",
          derivationKind: "time_split",
          derivationNote: "由多个时间节点计算时长",
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [
            { attributeCode: "duration_hours", name: "时长（小时）", role: "measure", required: false },
          ],
        },
      ],
    }
    const result = checkModelSpec(context, derived)
    const warnings = result.issues.filter(issue => issue.code === "W_ATTRIBUTE_NO_FIELD")
    expect(warnings.some(issue => issue.entityCode === "process_duration")).toBe(false)

    const physical = checkModelSpec(context, {
      ...validModel,
      entities: validModel.entities.map(entity => entity.entityCode === "dim_customer"
        ? { ...entity, attributes: [{ attributeCode: "computed", name: "未绑定字段", required: false }] }
        : entity),
    })
    expect(physical.issues.some(issue => issue.code === "W_ATTRIBUTE_NO_FIELD" && issue.entityCode === "dim_customer")).toBe(true)
  })

  it("派生概念的属性由 derivationSources 支撑，且不触发承载表重复", () => {
    const derived: ModelSpec = {
      ...validModel,
      entities: [
        ...validModel.entities,
        {
          entityCode: "order_fulfillment",
          name: "履约过程",
          entityKind: "event",
          entityNature: "derived",
          derivationKind: "time_split",
          derivationNote: "由订单时间列拆出履约",
          domainCodes: [],
          representedBy: ["table:fact_order"],
          naturalKey: [],
          attributes: [
            { attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", required: true },
          ],
          derivationSources: [
            { tableAssetId: "table:fact_order", fieldIds: ["field:order_id"], columns: ["order_id"] },
          ],
        },
      ],
    }
    const result = checkModelSpec(context, derived)
    const codes = result.issues.map((issue) => issue.code)
    expect(codes).not.toContain("E_DUPLICATE_REPRESENTED_BY")
    expect(codes).not.toContain("E_DERIVED_ATTRIBUTE_UNSOURCED")
    expect(result.ok).toBe(true)
  })

  it("派生概念复制基础实体列但未写 derivationSources 报 error", () => {
    const derived: ModelSpec = {
      ...validModel,
      entities: [
        ...validModel.entities,
        {
          entityCode: "order_fulfillment",
          name: "履约过程",
          entityKind: "event",
          entityNature: "derived",
          derivationKind: "time_split",
          derivationNote: "由订单时间列拆出履约",
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [
            { attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", required: true },
          ],
        },
      ],
    }
    const result = checkModelSpec(context, derived)
    expect(result.issues.some((issue) => issue.code === "E_DERIVED_ATTRIBUTE_UNSOURCED")).toBe(true)
  })

  it("外键证据写入推导标记给出 warning", () => {
    const marked: ModelSpec = {
      ...validModel,
      relations: [
        {
          ...validModel.relations[0],
          derivation: "identity_merge",
          evidence: [
            {
              tableAssetId: "table:fact_order",
              constraintName: "IDENTITY:customer_id",
              fromColumns: ["customer_id"],
              toColumns: ["customer_id"],
            },
          ],
        },
      ],
    }
    const result = checkModelSpec(context, marked)
    expect(result.issues.some((issue) => issue.code === "W_EVIDENCE_MARKER")).toBe(true)
  })

  it("派生概念缺少推导依据报 error", () => {
    const broken: ModelSpec = {
      ...validModel,
      entities: [
        ...validModel.entities,
        {
          entityCode: "fulfillment",
          name: "履约过程",
          entityKind: "event",
          entityNature: "derived",
          derivationKind: "time_split",
          domainCodes: [],
          representedBy: [],
          naturalKey: [],
          attributes: [],
        },
      ],
    }
    const result = checkModelSpec(context, broken)
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.code === "E_DERIVED_ENTITY_NO_BASIS")).toBe(true)
  })

  it("父概念成环报 error", () => {
    const cyclic: ModelSpec = {
      ...validModel,
      entities: [
        {
          ...validModel.entities[0],
          entityCode: "a",
          subClassOf: ["b"],
          entityNature: "abstract",
          abstract: true,
        },
        {
          ...validModel.entities[0],
          entityCode: "b",
          representedBy: ["table:dim_customer"],
          subClassOf: ["a"],
          entityNature: "abstract",
          abstract: true,
        },
      ],
      relations: [],
    }
    const result = checkModelSpec(context, cyclic)
    expect(result.issues.some((issue) => issue.code === "E_SUBCLASS_CYCLE")).toBe(true)
  })

  it("普通状态/时间/地理/身份列不再强迫创建派生概念", () => {
    const coverageContext: DdlContext = {
      tables: [
        {
          tableAssetId: "table:orders",
          tableName: "orders",
          tableComment: "订单 participant 角色",
          tableKind: "fact",
          columns: [
            { name: "order_id", fieldAssetId: "field:order_id" },
            { name: "order_status", fieldAssetId: "field:order_status", comment: "订单状态" },
            { name: "order_approved_at", fieldAssetId: "field:approved_at", type: "timestamp" },
            { name: "order_delivered_at", fieldAssetId: "field:delivered_at", type: "timestamp" },
            { name: "customer_id", fieldAssetId: "field:customer_id" },
            { name: "customer_unique_id", fieldAssetId: "field:customer_unique_id" },
            { name: "customer_zip_code_prefix", fieldAssetId: "field:zip" },
            { name: "customer_city", fieldAssetId: "field:city" },
          ],
          constraints: [],
        },
      ],
      referencedTables: [],
      existingDomains: [],
    }
    const physicalOnly: ModelSpec = {
      specVersion: "model-spec/v1",
      domains: [],
      entities: [
        {
          entityCode: "orders",
          name: "订单",
          entityKind: "event",
          domainCodes: [],
          representedBy: ["table:orders"],
          naturalKey: ["order_id"],
          attributes: [
            { attributeCode: "order_id", name: "订单ID", sourceFieldId: "field:order_id", required: true },
          ],
        },
      ],
      relations: [],
      concepts: [],
      openQuestions: [],
    }
    const codes = checkModelSpec(coverageContext, physicalOnly).issues.map((issue) => issue.code)
    expect(codes.some(code => code.startsWith("COVERAGE_"))).toBe(false)
  })

  it("只有声明外键且没有反向边也属于正常的最小充分模型", () => {
    const codes = checkModelSpec(context, validModel).issues.map((issue) => issue.code)
    expect(codes).not.toContain("COVERAGE_DERIVATION_MISSING")
    expect(codes).not.toContain("COVERAGE_INVERSE_MISSING")
  })

  it("tableAssetIds 不再触发派生概念覆盖诊断", () => {
    const scopedContext: DdlContext = {
      tables: [
        {
          tableAssetId: "table:status_demo",
          tableName: "status_demo",
          columns: [{ name: "order_status", fieldAssetId: "field:status" }],
          constraints: [],
        },
      ],
      referencedTables: [],
      existingDomains: [],
    }
    const empty: ModelSpec = {
      specVersion: "model-spec/v1",
      domains: [],
      entities: [],
      relations: [],
      concepts: [],
      openQuestions: [],
    }
    const unscoped = checkModelSpec(scopedContext, empty).issues.map((issue) => issue.code)
    const scoped = checkModelSpec(scopedContext, empty, { tableAssetIds: [] }).issues.map((issue) => issue.code)
    expect(unscoped.some(code => code.startsWith("COVERAGE_"))).toBe(false)
    expect(scoped.some((code) => code.startsWith("COVERAGE_"))).toBe(false)
  })

  it("明确主键被替换或主键角色错误时报 error", () => {
    const withPrimary: DdlContext = {
      ...context,
      tables: context.tables.map(table => table.tableAssetId === "table:dim_customer"
        ? { ...table, constraints: [{ type: "PRIMARY_KEY", name: "pk_customer", columns: ["customer_id"] }] }
        : table),
    }
    const wrong: ModelSpec = {
      ...validModel,
      entities: validModel.entities.map(entity => entity.entityCode === "dim_customer"
        ? { ...entity, naturalKey: ["customer_unique_id"] }
        : entity),
    }
    const result = checkModelSpec(withPrimary, wrong)
    expect(result.issues.some(issue => issue.code === "E_NATURAL_KEY_MISMATCH")).toBe(true)
  })

  it("declared_fk 没有证据时即使存在 inverseOf 也阻断", () => {
    const broken: ModelSpec = {
      ...validModel,
      relations: [{ ...validModel.relations[0], derivation: "declared_fk", evidence: [], inverseOf: "rev" }],
    }
    const result = checkModelSpec(context, broken)
    expect(result.issues.some(issue => issue.code === "E_RELATION_NO_EVIDENCE")).toBe(true)
  })
})
