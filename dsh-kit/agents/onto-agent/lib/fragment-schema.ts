/**
 * onto-merge-model 的片段参数 schema。
 *
 * 结构契约只在这里维护，模型通过工具 JSON Schema 获取；提示词不再复述字段清单。
 * 所有对象允许额外字段，是为了兼容历史别名（如 fieldAssetId/fromEntityCode），
 * 实际归一化仍由 model-spec.ts 统一处理。
 */
import { z } from "zod"

const record = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough()

const domain = record({
  domainCode: z.string().min(1).describe("稳定的 snake_case 业务域编码；优先复用已有域"),
  name: z.string().min(1).describe("业务域展示名"),
  description: z.string().optional(),
  owner: z.string().optional(),
})

const attribute = record({
  attributeCode: z.string().min(1).describe("实体内稳定唯一的属性编码；物理列通常直接用列名"),
  name: z.string().optional().describe("业务展示名；缺省时使用 attributeCode"),
  sourceFieldId: z.string().optional().describe("字段资产 id，必须来自本 unit 的字段上下文；派生属性可为空"),
  fieldAssetId: z.string().optional().describe("sourceFieldId 的历史别名"),
  role: z.string().optional().describe("受控值见本阶段 contract.attributeRoles"),
  required: z.boolean().optional(),
})

const derivationSource = record({
  tableAssetId: z.string().optional(),
  fieldIds: z.array(z.string()).optional(),
  columns: z.array(z.string()).optional(),
  note: z.string().optional(),
})

const enumIndividual = record({
  code: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
  terminal: z.boolean().optional(),
})

const entity = record({
  entityCode: z.string().min(1).describe("稳定唯一的概念编码；一经交付不得随措辞变化重命名"),
  name: z.string().optional(),
  entityKind: z.string().optional().describe("受控值见 contract.entityKinds；按粒度与业务作用判断，不按表名后缀判断"),
  entityNature: z.string().optional().describe("受控值见 contract.entityNatures；有 representedBy 的物理实体应为 physical"),
  derivationKind: z.string().optional().describe("受控值见 contract.derivations"),
  derivationNote: z.string().optional().describe("派生口径；非外键推导关系也应说明依据"),
  derivationSources: z.array(derivationSource).optional(),
  description: z.string().optional(),
  grain: z.string().optional().describe("业务粒度：一行/一个个体代表什么"),
  domainCodes: z.array(z.string()).optional(),
  representedBy: z.array(z.string()).optional().describe("承载表资产 id；派生概念不复制物理表"),
  naturalKey: z.array(z.string()).optional(),
  attributes: z.array(attribute).optional().describe("属性嵌套在所属实体内；只提交本 unit 新增/修改项"),
  abstract: z.boolean().optional(),
  subClassOf: z.array(z.string()).optional().describe("父概念编码；不得指向不存在的概念或形成环"),
  enumIndividuals: z.array(enumIndividual).optional(),
})

const evidence = record({
  tableAssetId: z.string().min(1).describe("证据所在表资产 id，必须来自 DDL 上下文"),
  constraintName: z.string().optional(),
  fromColumns: z.array(z.string()).describe("起点实体对应表的真实列；不得写推导标记"),
  toColumns: z.array(z.string()).optional(),
})

const relation = record({
  relationCode: z.string().min(1).describe("稳定唯一的关系编码"),
  name: z.string().optional(),
  fromEntity: z.string().min(1).describe("起点实体编码，必须存在于当前模型"),
  toEntity: z.string().min(1).describe("终点实体编码，必须存在于当前模型"),
  cardinality: z.string().optional().describe("受控值见 contract.cardinalities"),
  fromRole: z.string().optional().describe("仅在起点端业务角色明确时填写"),
  toRole: z.string().optional().describe("仅在终点端业务角色明确时填写"),
  optional: z.boolean().optional(),
  domainCodes: z.array(z.string()).optional(),
  derivation: z.string().optional().describe("关系获取方式，受控值见 contract.derivations"),
  derivationNote: z.string().optional(),
  inverseOf: z.string().optional().describe("配对反向关系的 relationCode；代码会补全互反关系"),
  evidence: z.array(evidence).optional().describe("仅声明外键/真实列映射时填写；业务推导关系留空并写 derivationNote"),
})

const term = record({
  termCode: z.string().min(1),
  canonicalName: z.string().min(1),
  locale: z.string().optional(),
  owner: z.string().optional(),
})

const openQuestion = record({
  question: z.string().min(1),
  category: z.string().optional(),
  blocking: z.boolean().optional(),
  targetRef: z.string().optional(),
  status: z.enum(["open", "answered", "deferred"]).optional(),
})

/** 本 unit 的增量片段；未提交的数组保持已有模型不变。 */
export const modelSpecFragmentSchema = record({
  specVersion: z.string().optional(),
  domains: z.array(domain).optional(),
  entities: z.array(entity).optional(),
  relations: z.array(relation).optional(),
  terms: z.array(term).optional(),
  openQuestions: z.array(openQuestion).optional(),
  provenance: z.record(z.string(), z.unknown()).optional(),
})

export type ModelSpecFragmentInput = z.infer<typeof modelSpecFragmentSchema>
