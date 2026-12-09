/**
 * 服务端输出契约：与 DSH reqdoc 的 `df_ontology_snapshot` 同思路。
 *
 * 工作流/阶段在代码里硬编码；但「输出里允许出现哪些枚举、实体类、关系」不在
 * 客户端写死，而是从服务端读取：
 *   GET /ontology/v2/releases/schema/latest   → vocabulary / entityClasses / relations
 *
 * 一次 run 只读一次并缓存；服务端不可用时返回空契约并告警，不阻断流程。
 */
import {
  getLatestSchemaRelease,
  type JsonObject,
} from "./backend"
import { getRequestBackendScope } from "./http"

export type ContractValidationStatus = "available" | "partial" | "unavailable"

export interface ContractValidationState {
  status: ContractValidationStatus
  /** 只描述词表覆盖；阶段输入构造时尚未执行任何输出值校验。 */
  outputValidation: "not_run"
  requiredGroups: string[]
  presentGroups: string[]
  missingGroups: string[]
  warnings: string[]
}

export interface ServerContract {
  vocabulary: Record<string, string[]>
  entityClasses: string[]
  relations: string[]
  warnings: string[]
}

const cache = new Map<string, ServerContract>()

/** 契约读取失败的显式值；不抛异常，也不携带任何发布版信息。 */
export function unavailableServerContract(warnings: string[] = ["服务端契约读取失败"]): ServerContract {
  return { vocabulary: {}, entityClasses: [], relations: [], warnings: [...warnings] }
}

export async function loadServerContract(publishVersion?: number): Promise<ServerContract> {
  const scope = getRequestBackendScope()
  const identity = scope
    ? `${scope.hostKey ?? scope.apiHost}|${scope.userKey ?? ""}|${scope.projectRoot ?? ""}`
    : "env"
  const key = `${identity}:${publishVersion === undefined ? "current" : String(publishVersion)}`
  const cached = cache.get(key)
  if (cached) return cached

  const warnings: string[] = []

  const release = await getLatestSchemaRelease().catch(() => null)
  if (!release || release.status !== "ok" || !release.data) {
    warnings.push("未能读取 releases/schema/latest")
  }
  const vocabulary: Record<string, string[]> = {}
  const rawVocab = (release?.data?.vocabulary?.vocabularies ?? {}) as JsonObject
  for (const [name, value] of Object.entries(rawVocab)) {
    if (Array.isArray(value)) {
      vocabulary[name] = value
        .map((item) => {
          if (typeof item === "string") return item
          if (item && typeof item === "object") {
            const record = item as Record<string, unknown>
            return String(record.name ?? record.code ?? record.id ?? "")
          }
          return String(item)
        })
        .filter(Boolean)
    }
  }
  const entityClasses = (release?.data?.vocabulary?.entityClasses ?? [])
    .map((item) => item?.name)
    .filter((name): name is string => typeof name === "string" && name.length > 0)
  const relations = (release?.data?.vocabulary?.relations ?? [])
    .map((item) => item?.name)
    .filter((name): name is string => typeof name === "string" && name.length > 0)

  const contract: ServerContract = { vocabulary, entityClasses, relations, warnings }
  // 空契约不缓存：服务端恢复后下一次 run 应重新读取。
  if (Object.keys(vocabulary).length > 0 || entityClasses.length > 0) {
    cache.set(key, contract)
  }
  return contract
}

/** 注入提示词的服务端契约（不包含发布版号）。 */
export function contractPrompt(contract: ServerContract): string {
  if (Object.keys(contract.vocabulary).length === 0 && contract.entityClasses.length === 0) {
    return "（服务端契约未读取到；只使用工具返回的上下文，不要编造枚举值。）"
  }
  return [
    "## 服务端输出契约（来自 releases/schema/latest，禁止使用契约外的枚举）",
    JSON.stringify(contract.vocabulary, null, 2),
    contract.entityClasses.length > 0 ? `实体类：${contract.entityClasses.join(", ")}` : "",
    contract.relations.length > 0 ? `关系：${contract.relations.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n")
}

/** 与文档枚举相关的词表子集：注入写作/校验上下文时只带这一部分，避免整包契约膨胀。 */
const DOC_VOCABULARY_KEYS = [
  "cleaningPhases",
  "cleaningActions",
  "cleaningTargetLevels",
  "metricUnits",
  "refreshFrequencies",
  "timeGrains",
  "qualityRuleTypes",
] as const

export function contractVocabularyOf(contract: ServerContract): Record<string, string[]> {
  return contractVocabularyForGroups(contract, DOC_VOCABULARY_KEYS)
}

/** docs 四个阶段只看自己会写/会审的枚举，避免把整包词表放进每次派发。 */
export const DOC_CONTRACT_GROUPS = {
  "req-writer": ["metricUnits", "refreshFrequencies", "timeGrains", "cleaningPhases", "cleaningActions", "cleaningTargetLevels", "qualityRuleTypes"],
  "data-designer": ["cleaningPhases", "cleaningActions", "cleaningTargetLevels", "qualityRuleTypes"],
  "req-reviewer": ["metricUnits", "refreshFrequencies", "timeGrains", "cleaningPhases", "cleaningActions", "cleaningTargetLevels", "qualityRuleTypes"],
  "design-reviewer": ["cleaningPhases", "cleaningActions", "cleaningTargetLevels", "qualityRuleTypes"],
} as const

export type DocsContractStage = keyof typeof DOC_CONTRACT_GROUPS

export function contractVocabularyForGroups(
  contract: ServerContract,
  groups: readonly string[],
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const key of groups) {
    const values = contract.vocabulary[key]
    if (Array.isArray(values) && values.length > 0) out[key] = [...new Set(values)]
  }
  return out
}

/**
 * 计算阶段契约状态。
 *
 * unavailable=读取失败或没有任何词表；partial=只拿到部分关键枚举组；
 * available=该阶段所有关键枚举组均非空。它只描述契约覆盖，不表示输出校验通过。
 */
export function contractValidationState(
  contract: ServerContract,
  groups: readonly string[],
  options: { readFailed?: boolean; stage?: string } = {},
): ContractValidationState {
  const requiredGroups = [...new Set(groups)]
  const presentGroups = requiredGroups.filter((key) => (contract.vocabulary[key]?.length ?? 0) > 0)
  const missingGroups = requiredGroups.filter((key) => !presentGroups.includes(key))
  const readFailed = options.readFailed === true || contract.warnings.some((warning) => /未能读取|读取失败|unavailable|E_CONTRACT/i.test(warning))
  const status: ContractValidationStatus =
    readFailed || presentGroups.length === 0 ? "unavailable" : missingGroups.length > 0 ? "partial" : "available"
  const stagePrefix = options.stage ? `${options.stage}：` : ""
  const warnings = [...new Set(contract.warnings.map((warning) => `${stagePrefix}${warning}`))]
  if (status === "unavailable") {
    warnings.push(`${stagePrefix}contractValidation=unavailable；服务端契约不可用，未执行契约枚举预检，不得声称契约校验通过；不要编造枚举。`)
  } else if (status === "partial") {
    warnings.push(`${stagePrefix}contractValidation=partial；缺少枚举组：${missingGroups.join(", ")}；这些组不能声称已通过契约校验，不要编造枚举。`)
  }
  return { status, outputValidation: "not_run", requiredGroups, presentGroups, missingGroups, warnings: [...new Set(warnings)] }
}

export interface DocsStageContract {
  stage: DocsContractStage
  vocabulary: Record<string, string[]>
  contractValidation: ContractValidationState
  warnings: string[]
  prompt: string
}

/** 首次 child input 使用的稳定、按阶段裁剪结果；不包含版本号。 */
export function docsStageContract(
  stage: string,
  contract: ServerContract,
  options: { readFailed?: boolean } = {},
): DocsStageContract {
  const resolvedStage = (stage in DOC_CONTRACT_GROUPS ? stage : "req-writer") as DocsContractStage
  const groups = DOC_CONTRACT_GROUPS[resolvedStage]
  const vocabulary = contractVocabularyForGroups(contract, groups)
  const validation = contractValidationState(contract, groups, { ...options, stage: resolvedStage })
  return {
    stage: resolvedStage,
    vocabulary,
    contractValidation: validation,
    warnings: validation.warnings,
    prompt: [
      `## ${resolvedStage} 服务端契约（仅本阶段相关枚举；contractValidation=${validation.status}）`,
      Object.keys(vocabulary).length > 0 ? JSON.stringify(vocabulary, null, 2) : "（本阶段未获得可用枚举词表）",
      ...validation.warnings,
    ].join("\n"),
  }
}

/** 用服务端词表校验 finalize 输出；没有定义某组枚举时跳过该项。 */
export function validateOutput(agentId: string, output: unknown, contract: ServerContract): string[] {
  const issues: string[] = []
  const vocab = contract.vocabulary
  const allow = (key: string, value: unknown, path: string): void => {
    const values = vocab[key]
    if (!values || values.length === 0 || value === undefined || value === null) return
    if (!values.includes(String(value))) {
      issues.push(`${path}=${String(value)} 不在服务端词表 ${key} 中`)
    }
  }

  if (agentId === "onto-agent") {
    const model = (output as { model?: unknown })?.model ?? output
    const entities = (model as { entities?: unknown })?.entities
    const relations = (model as { relations?: unknown })?.relations
    if (Array.isArray(entities)) {
      entities.forEach((entity, index) => {
        const item = entity as Record<string, unknown>
        allow("businessEntityKinds", item.entityKind, `entities[${index}].entityKind`)
        allow("businessEntityNatures", item.entityNature, `entities[${index}].entityNature`)
        allow("businessDerivations", item.derivationKind, `entities[${index}].derivationKind`)
        const attributes = Array.isArray(item.attributes) ? item.attributes : []
        attributes.forEach((attribute, attrIndex) => {
          allow(
            "attributeRoles",
            (attribute as Record<string, unknown>).role,
            `entities[${index}].attributes[${attrIndex}].role`,
          )
        })
      })
    }
    if (Array.isArray(relations)) {
      relations.forEach((relation, index) => {
        const item = relation as Record<string, unknown>
        allow("relationCardinalities", item.cardinality, `relations[${index}].cardinality`)
        allow("businessDerivations", item.derivation, `relations[${index}].derivation`)
      })
    }
  }

  if (agentId === "docs-agent") {
    const metrics = Array.isArray((output as { metrics?: unknown })?.metrics)
      ? ((output as { metrics: unknown[] }).metrics as Record<string, unknown>[])
      : []
    metrics.forEach((metric, index) => {
      allow("metricUnits", metric.unit, `metrics[${index}].unit`)
      allow("refreshFrequencies", metric.refresh, `metrics[${index}].refresh`)
      allow("timeGrains", metric.grain, `metrics[${index}].grain`)
    })
    const cleaning = Array.isArray((output as { cleaningRules?: unknown })?.cleaningRules)
      ? ((output as { cleaningRules: unknown[] }).cleaningRules as Record<string, unknown>[])
      : []
    cleaning.forEach((rule, index) => {
      allow("cleaningActions", rule.action, `cleaningRules[${index}].action`)
      allow("cleaningTargetLevels", rule.targetLevel, `cleaningRules[${index}].targetLevel`)
    })
    const qa = Array.isArray((output as { qaRules?: unknown })?.qaRules)
      ? ((output as { qaRules: unknown[] }).qaRules as Record<string, unknown>[])
      : []
    qa.forEach((rule, index) => {
      allow("qualityRuleTypes", rule.type, `qaRules[${index}].type`)
    })
  }

  if (agentId === "task-agent") {
    const verdict = (output as { verdict?: Record<string, unknown> })?.verdict
    if (verdict) {
      allow("verdictCategories", verdict.category, "verdict.category")
      allow("verdictLevels", verdict.level, "verdict.level")
    }
  }

  return issues
}
