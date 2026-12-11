/**
 * 建模受控契约。
 *
 * ModelSpec 的结构由工具 input schema 描述；本模块负责给三个阶段下发受控词表
 * （实体类别/本质、推导方式、属性角色、关系基数）与关系抽取清单。
 *
 * 服务端 schema release 的 vocabulary 组在 dataforge-server 上并非稳定契约，
 * 因此这里以本地 schema 为权威兜底，并明确标注 source=local，不伪装成服务端已校验。
 */
import {
  ATTRIBUTE_ROLES,
  CARDINALITIES,
  DERIVATION_KINDS,
  ENTITY_KINDS,
  ENTITY_NATURES,
} from "./model-spec"
import type { SemanticSignalLexicon } from "./semantic-signals"

export type ModelingStageName = "entities" | "attributes" | "relations"

export interface ModelingVocabulary {
  source: "server" | "local" | "mixed"
  entityKinds: string[]
  entityNatures: string[]
  derivations: string[]
  attributeRoles: string[]
  cardinalities: string[]
  /** 业务专用语义词根；仅代码内部使用，不注入提示词。 */
  semanticSignals?: SemanticSignalLexicon
  warnings: string[]
}

export interface RelationTypeGuide {
  code: string
  guide: string
}

export interface StageModelingContract {
  stage: ModelingStageName
  source: ModelingVocabulary["source"]
  warnings: string[]
  entityKinds?: string[]
  entityNatures?: string[]
  derivations?: string[]
  attributeRoles?: string[]
  cardinalities?: string[]
  /** 关系阶段可选的推导/关系类型及通用抽取口径。 */
  relationTypes?: RelationTypeGuide[]
  /** 与具体行业无关的关系抽取清单；用于指导“找什么关系”，不是输出字段契约。 */
  relationExtraction?: string[]
  /** ModelSpec 中用于表达概念层级、互反关系和证据的结构字段。 */
  relationRepresentation?: {
    subClassOf: string
    inverseOf: string
    evidence: string
    derivationSources: string
  }
}

/** 推导方式的通用抽取语义；不含任何具体业务对象。 */
const DERIVATION_EXTRACTION: Record<string, string> = {
  declared_fk: "由 DDL 外键/引用约束证实的实体间引用；证据写真实表、约束与列对。",
  identity_merge: "跨记录或跨表按稳定业务标识归并同一主体；来源写标识列，不伪造外键证据。",
  aggregation: "由明细/低层记录聚合出上层概念或汇总关系；说明聚合粒度与来源。",
  time_split: "从同一记录的多个业务时间节点拆出过程/阶段概念；说明每个时间节点的业务含义。",
  value_enum: "把有明确取值证据的分类/状态列提升为枚举概念；个体只能来自注释、码表或数据事实。",
  geo_rollup: "由地址/区域编码或层级字段形成地理归属与上卷关系；层级必须有来源依据。",
  business_inference: "由表注释、字段语义或已有本体支持的业务关联；写清推导口径，不能编造物理证据。",
}

/** 读取本次建模契约；当前以本地 schema 词表为准，显式标注供 Agent 感知。 */
export async function loadModelingVocabulary(_publishVersion?: number): Promise<ModelingVocabulary> {
  return {
    source: "local",
    entityKinds: [...ENTITY_KINDS],
    entityNatures: [...ENTITY_NATURES],
    derivations: [...DERIVATION_KINDS],
    attributeRoles: [...ATTRIBUTE_ROLES],
    cardinalities: [...CARDINALITIES],
    semanticSignals: {},
    warnings: ["当前使用本地 schema 兜底词表；服务端建模词表未参与本轮校验。"],
  }
}

export function stageModelingContract(
  stage: ModelingStageName,
  vocabulary: ModelingVocabulary,
): StageModelingContract {
  const base: StageModelingContract = {
    stage,
    source: vocabulary.source,
    warnings: vocabulary.warnings,
  }
  if (stage === "entities") {
    return {
      ...base,
      entityKinds: vocabulary.entityKinds,
      entityNatures: vocabulary.entityNatures,
      derivations: vocabulary.derivations,
    }
  }
  if (stage === "attributes") {
    return { ...base, attributeRoles: vocabulary.attributeRoles }
  }
  return {
    ...base,
    cardinalities: vocabulary.cardinalities,
    derivations: vocabulary.derivations,
    relationTypes: vocabulary.derivations.map(code => ({
      code,
      guide: DERIVATION_EXTRACTION[code] ?? "按服务端词表、字段证据与业务注释判断该推导关系；证据不足时写入 openQuestions。",
    })),
    relationExtraction: [
      "声明引用：优先处理真实外键，保留每条约束的列对、基数和可空性。",
      "共享键候选：无外键时，只有跨表稳定标识/编码列及主唯一键证据支持才考虑业务引用；候选不等于事实。",
      "组成/参与关系：表注释、字段语义或已有本体能明确支持整体与部分、过程与参与者时才提交。",
      "分类/层级/过程/派生关系：仅在已存在相应独立概念且有明确业务口径时提交，不为丰富模型而创造概念。",
      "无可靠关系的孤立表返回空片段，并把重要疑问写入 openQuestions。",
    ],
    relationRepresentation: {
      subClassOf: "概念层级：子概念 → 父概念编码；只能引用已存在概念，不能成环，也不要把有承载表的物理实体改成角色。",
      inverseOf: "互反关系：inverseOf 指向配对的反向 relationCode；declared_fk 正反关系都必须保留同一真实约束证据，代码会补全。",
      evidence: "物理/列对应证据：{tableAssetId,constraintName?,fromColumns,toColumns}，只写真实表与列；business_inference 不得伪造 constraintName。",
      derivationSources: "派生概念来源：{tableAssetId?,fieldIds?,columns?,note?}，用于追溯枚举、标识、地理、时间等来源。",
    },
  }
}
