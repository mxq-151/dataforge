/**
 * 高置信语义种子：只依据 DDL 事实生成，词根来自可注入的通用/业务词表，
 * 本模块不内置任何具体数据集的表名/词根。
 *
 * 自动生成的两类概念：
 * - 列注释明确列出至少两个取值的枚举；
 * - 列名明确表达稳定业务标识（unique_id / natural_key / business_key 等）的归并主体。
 *
 * 业务域直接沿用承载同一来源表的已有实体，或表清单/服务端已经声明的域；
 * 不根据表名猜测新的业务域。地理归属、时间拆分、角色层级仍由模型结合
 * 表注释抽象；种子只保证“明确事实”不会因为模型本轮省略而丢失。
 */
import {
  convergeModelDomains,
  normalizeModelSpec,
  type DdlContext,
  type DdlContextColumn,
  type DdlContextTable,
  type ModelSpec,
  type ModelSpecDomain,
  type ModelSpecEntity,
} from "./model-spec"
import {
  DEFAULT_SEMANTIC_SIGNAL_RULES,
  detectTableSemanticSignals,
  enumIndividualsFromComment,
  type SemanticSignalRules,
} from "./semantic-signals"

function uniqueEntityCode(base: string, known: Set<string>): string {
  let code = base
  let suffix = 2
  while (known.has(code)) {
    code = `${base}_${suffix}`
    suffix += 1
  }
  known.add(code)
  return code
}

const stableToken = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")

const singularToken = (value: string): string =>
  /ies$/i.test(value) ? value.slice(0, -3) + "y" : /s$/i.test(value) ? value.slice(0, -1) : value

/** 取表名最后一个业务词；不识别也不移除任何数据集专属前缀。 */
function tableEntityToken(tableName: string): string {
  const tokens = stableToken(tableName).split("_").filter(Boolean)
  return singularToken(tokens[tokens.length - 1] ?? "entity") || "entity"
}

/**
 * 概念编码优先直接使用稳定列名（如 order_status）；只有裸 type/status 这类
 * 通用列名才用表实体词限定。不拼接数据集名，也不随展示名变化。
 */
function conceptCode(table: DdlContextTable, columnName: string): string {
  const column = stableToken(columnName) || "enum"
  if (column.includes("_")) return column
  return `${tableEntityToken(table.tableName)}_${column}`
}

/** 注释首句通常是字段业务名；过长或仍是取值说明时退回列名，不编造中文名。 */
function conceptName(column: DdlContextColumn, fallback: string): string {
  const comment = (column.comment ?? "").replace(/\s+/g, " ").trim()
  const first = comment.split(/[。；;\n]/)[0]?.trim() ?? ""
  if (first && first.length <= 24 && !/取值|可选值|枚举值/.test(first)) return first
  return fallback
}

export function ensureSemanticSeeds(
  model: ModelSpec,
  context: DdlContext,
  rules: SemanticSignalRules = DEFAULT_SEMANTIC_SIGNAL_RULES,
): ModelSpec {
  // 模型已创建的枚举/身份概念优先；即使 entityCode 不同，也不再按列重复播种。
  const coveredColumns = new Set<string>()
  for (const entity of model.entities) {
    if (!entity.derivationKind || (entity.derivationKind !== "value_enum" && entity.derivationKind !== "identity_merge")) continue
    for (const source of entity.derivationSources ?? []) {
      for (const column of source.columns ?? []) coveredColumns.add(`${source.tableAssetId ?? ""}:${column.toLowerCase()}`)
      for (const fieldId of source.fieldIds ?? []) coveredColumns.add(`field:${fieldId}`)
    }
  }
  const known = new Set(model.entities.map(entity => entity.entityCode))
  const domains: ModelSpecDomain[] = [...model.domains]
  const knownDomains = new Set(domains.map(domain => domain.domainCode))
  const existingDomainNames = new Map((context.existingDomains ?? []).map(domain => [domain.domainCode, domain.name]))
  const entities: ModelSpecEntity[] = []

  const ensureDomain = (code: string): string[] => {
    if (!knownDomains.has(code)) {
      knownDomains.add(code)
      domains.push({ domainCode: code, name: existingDomainNames.get(code) || code })
    }
    return [code]
  }

  // 派生概念与来源物理实体同域；没有物理实体时才使用表/服务端已声明的域。
  const tableDomains = new Map<string, string[]>()
  for (const entity of model.entities) {
    if (entity.representedBy.length === 0) continue
    for (const tableAssetId of entity.representedBy) {
      if (entity.domainCodes.length > 0) tableDomains.set(tableAssetId, entity.domainCodes)
    }
  }
  const domainsOfTable = (table: DdlContextTable): string[] => {
    const fromEntity = tableDomains.get(table.tableAssetId)
    const declared = fromEntity?.length ? fromEntity : (table.businessDomains ?? []).filter(Boolean)
    return [...new Set(declared)].flatMap(code => ensureDomain(code))
  }

  for (const table of context.tables ?? []) {
    const signals = detectTableSemanticSignals(table, rules)
    if (signals.referenceTable) continue
    const domainCodes = domainsOfTable(table)

    for (const column of signals.enumColumns) {
      // 外键列由参考实体/关系表达，不重复生成枚举。
      if (signals.foreignKeyColumns.includes(column.name.toLowerCase())) continue
      if (coveredColumns.has(`${table.tableAssetId}:${column.name.toLowerCase()}`)
        || coveredColumns.has(`field:${column.fieldAssetId}`)) continue
      const individuals = enumIndividualsFromComment(column.comment)
      if (individuals.length < 2) continue
      const code = uniqueEntityCode(conceptCode(table, column.name), known)
      const sourceColumn = table.columns?.find(item => item.name === column.name)
      entities.push({
        entityCode: code,
        name: conceptName(sourceColumn ?? { name: column.name, fieldAssetId: column.fieldAssetId }, column.name),
        entityKind: "reference",
        entityNature: "enumerated",
        derivationKind: "value_enum",
        derivationNote: `由 ${table.tableName}.${column.name} 注释中的明确取值提升`,
        derivationSources: [{ tableAssetId: table.tableAssetId, columns: [column.name] }],
        domainCodes,
        representedBy: [],
        naturalKey: [],
        attributes: [],
        enumIndividuals: individuals,
      })
    }

    for (const column of signals.identityColumns) {
      if (coveredColumns.has(`${table.tableAssetId}:${column.name.toLowerCase()}`)
        || coveredColumns.has(`field:${column.fieldAssetId}`)) continue
      const base = stableToken(column.name).replace(/_(unique_id|natural_key|business_key|uk)$/i, "")
      const code = uniqueEntityCode(`${base || tableEntityToken(table.tableName)}_identity`, known)
      const sourceColumn = table.columns?.find(item => item.name === column.name)
      entities.push({
        entityCode: code,
        name: conceptName(
          sourceColumn ?? { name: column.name, fieldAssetId: column.fieldAssetId },
          `${base || tableEntityToken(table.tableName)} 主体`,
        ),
        entityKind: "master",
        entityNature: "derived",
        derivationKind: "identity_merge",
        derivationNote: `按 ${table.tableName}.${column.name} 跨记录归并同一业务主体`,
        derivationSources: [{ tableAssetId: table.tableAssetId, columns: [column.name] }],
        domainCodes,
        representedBy: [],
        naturalKey: [],
        attributes: [],
      })
    }
  }

  if (entities.length === 0) return model
  return convergeModelDomains(normalizeModelSpec({ ...model, domains, entities: [...model.entities, ...entities] }))
}
