/**
 * 服务端输出契约：与 DSH reqdoc 的 `df_ontology_snapshot` 同思路。
 *
 * 工作流/阶段在代码里硬编码；但「输出里允许出现哪些枚举、实体类、关系」不在
 * 客户端写死，而是从服务端读取：
 *   GET /ontology/v2/schema-releases/latest   → vocabulary / entityClasses / relations
 *   GET /ontology/v2/business-schema/releases/{publishVersion} → 业务 schema 头
 *
 * 一次 run 只读一次并缓存；服务端不可用时返回空契约并告警，不阻断流程。
 */
import {
  getBusinessSchemaRelease,
  getLatestSchemaRelease,
  getPublishCurrent,
  type JsonObject,
} from "./lib/backend"

export interface ServerContract {
  vocabulary: Record<string, string[]>
  entityClasses: string[]
  relations: string[]
  businessSchema?: unknown
  warnings: string[]
}

const cache = new Map<string, ServerContract>()

export async function loadServerContract(publishVersion?: number): Promise<ServerContract> {
  const key = publishVersion === undefined ? "current" : String(publishVersion)
  const cached = cache.get(key)
  if (cached) return cached

  const warnings: string[] = []
  let version = publishVersion
  if (version === undefined) {
    const current = await getPublishCurrent().catch(() => null)
    if (current?.status === "ok" && current.data) {
      version = Number(current.data.publishVersion) || undefined
    } else {
      warnings.push("未能读取当前发布版，输出契约可能不完整")
    }
  }

  const release = await getLatestSchemaRelease().catch(() => null)
  if (!release || release.status !== "ok" || !release.data) {
    warnings.push("未能读取 schema-releases/latest")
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

  let businessSchema: unknown
  if (version !== undefined) {
    const business = await getBusinessSchemaRelease(version).catch(() => null)
    if (business?.status === "ok" && business.data) {
      businessSchema = business.data.schema ?? undefined
    } else {
      warnings.push("未能读取 business-schema")
    }
  }

  const contract: ServerContract = { vocabulary, entityClasses, relations, businessSchema, warnings }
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
    "## 服务端输出契约（来自 schema-releases/latest，禁止使用契约外的枚举）",
    JSON.stringify(contract.vocabulary, null, 2),
    contract.entityClasses.length > 0 ? `实体类：${contract.entityClasses.join(", ")}` : "",
    contract.relations.length > 0 ? `关系：${contract.relations.join(", ")}` : "",
    contract.businessSchema ? `业务 Schema 头：${JSON.stringify(contract.businessSchema).slice(0, 4_000)}` : "",
  ]
    .filter(Boolean)
    .join("\n")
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
