/**
 * 建模受控契约。
 *
 * ModelSpec 的结构由工具 input schema 描述；本模块只负责从服务端 schema release
 * 读取易变的受控词表（实体类别/本质、推导方式、属性角色、关系基数）。
 * 服务端缺少某一组时才使用本地 schema 兜底值，并在 warnings 中明确标注。
 */
import {
  ATTRIBUTE_ROLES,
  CARDINALITIES,
  DERIVATION_KINDS,
  ENTITY_KINDS,
  ENTITY_NATURES,
} from "./model-spec"
import type { SemanticSignalLexicon } from "./semantic-signals"
import { loadServerContract } from "../../../shared/lib/server-contract"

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

const LOCAL: Omit<ModelingVocabulary, "source" | "warnings" | "semanticSignals"> = {
  entityKinds: [...ENTITY_KINDS],
  entityNatures: [...ENTITY_NATURES],
  derivations: [...DERIVATION_KINDS],
  attributeRoles: [...ATTRIBUTE_ROLES],
  cardinalities: [...CARDINALITIES],
}

function nonEmptyStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
    : []
}

function pickVocabulary(
  vocabulary: Record<string, string[]>,
  keys: string[],
): string[] {
  for (const key of keys) {
    const values = nonEmptyStrings(vocabulary[key])
    if (values.length > 0) return values
  }
  return []
}

/** 推导方式的通用抽取语义；key 与服务端 businessDerivations 对齐，不含任何具体业务对象。 */
const DERIVATION_EXTRACTION: Record<string, string> = {
  declared_fk: "由 DDL 外键/引用约束证实的实体间引用；证据写真实表、约束与列对。",
  identity_merge: "跨记录或跨表按稳定业务标识归并同一主体；来源写标识列，不伪造外键证据。",
  aggregation: "由明细/低层记录聚合出上层概念或汇总关系；说明聚合粒度与来源。",
  time_split: "从同一记录的多个业务时间节点拆出过程/阶段概念；说明每个时间节点的业务含义。",
  value_enum: "把有明确取值证据的分类/状态列提升为枚举概念；个体只能来自注释、码表或数据事实。",
  geo_rollup: "由地址/区域编码或层级字段形成地理归属与上卷关系；层级必须有来源依据。",
  business_inference: "由表注释、字段语义或已有本体支持的业务关联；写清推导口径，不能编造物理证据。",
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

/** 读取本次建模契约；任何失败都降级为本地 schema 词表，不阻断 DDL 建模。 */
export async function loadModelingVocabulary(publishVersion?: number): Promise<ModelingVocabulary> {
  let server: Record<string, string[]> = {}
  let serverWarnings: string[] = []
  try {
    // schema/latest 是平台模式契约，不随业务发布版本变化；publishVersion 仅用于
    // 保持调用签名与运行上下文一致，不能据此猜测或暴露业务发布版号。
    const contract = await loadServerContract(publishVersion)
    server = contract.vocabulary
    serverWarnings = contract.warnings
  } catch (error) {
    serverWarnings = [`读取服务端建模词表失败：${error instanceof Error ? error.message : String(error)}`]
  }

  const groups: Array<{ key: keyof typeof LOCAL; keys: string[]; label: string }> = [
    { key: "entityKinds", keys: ["businessEntityKinds"], label: "businessEntityKinds" },
    { key: "entityNatures", keys: ["businessEntityNatures"], label: "businessEntityNatures" },
    { key: "derivations", keys: ["businessDerivations"], label: "businessDerivations" },
    {
      key: "attributeRoles",
      keys: ["businessEntityAttributeRoles", "attributeRoles"],
      label: "businessEntityAttributeRoles",
    },
    {
      key: "cardinalities",
      keys: ["businessRelationCardinalities", "relationCardinalities"],
      label: "businessRelationCardinalities",
    },
  ]

  const warnings = [...serverWarnings]
  const resolved = {} as Omit<ModelingVocabulary, "source" | "warnings" | "semanticSignals">
  let serverGroups = 0
  for (const group of groups) {
    const values = pickVocabulary(server, group.keys)
    if (values.length > 0) {
      resolved[group.key] = values
      serverGroups += 1
    } else {
      resolved[group.key] = [...LOCAL[group.key]]
      warnings.push(`服务端未提供 ${group.label}，本阶段使用本地 schema 兜底词表；不要视为服务端已校验。`)
    }
  }
  return {
    ...resolved,
    semanticSignals: {},
    source: serverGroups === groups.length ? "server" : serverGroups === 0 ? "local" : "mixed",
    warnings: [...new Set(warnings)],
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
      "引用关系：外键、唯一键引用、编码/ID 对应关系，以及表注释明确的从属关系。",
      "组成关系：整体与部分、明细与上层单据/汇总对象、成员与集合。",
      "参与关系：主体在过程/事件中承担的角色；角色有独立语义时用 subClassOf/role 表达。",
      "分类关系：实体与状态、类型、枚举个体或码表概念之间的归类。",
      "层级关系：主体/分类/地理/组织等概念的父子、上卷与归属。",
      "过程关系：同一业务过程的上下游阶段、时间节点拆分与状态迁移。",
      "派生关系：稳定标识归并、聚合、时间拆分、取值提升、地理推演等来源到概念的关系。",
    ],
    relationRepresentation: {
      subClassOf: "概念层级：子概念 → 父概念编码；只能引用已存在概念，不能成环，也不要把有承载表的物理实体改成角色。",
      inverseOf: "互反关系：inverseOf 指向配对的反向 relationCode；反向关系不需要复制外键证据，代码会补全。",
      evidence: "物理证据：{tableAssetId,constraintName?,fromColumns,toColumns}，只写真实表与列；业务推导不要伪造外键证据。",
      derivationSources: "派生概念来源：{tableAssetId?,fieldIds?,columns?,note?}，用于追溯枚举、标识、地理、时间等来源。",
    },
  }
}
