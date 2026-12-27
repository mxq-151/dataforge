/** 新协议实体 → 设计文档模型条目。只做确定性字段映射，不生成随机或伪造 ID。 */
import type {
  WarehouseDesignLayer,
  WarehouseDesignTableMapping,
  DesignDocModel,
  DesignDocItem,
} from "@dataforge/contracts"
import { designDocItemIdentity } from "@dataforge/contracts"

export type ModelCollection = "indicators" | "cleaningRules" | "qualityRules" | "acceptanceItems" | "deliveryObjects"

function text(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

const STRUCTURED_FIELD_KEYS = new Set([
  "params", "aliases", "timeWindow", "timeBinding", "sourceSpec", "windowSpec",
  "businessInputs", "parserInputs", "comparison", "remediation",
])

/** 结构化字段统一落为字符串：aliases 数组用 JSON，其它对象用 JSON。 */
function structuredFieldText(key: string, value: unknown): string {
  if (key === "aliases" && Array.isArray(value)) {
    return JSON.stringify(value.map(text).filter(Boolean))
  }
  if (value && typeof value === "object") return JSON.stringify(value)
  return text(value)
}

/** 条目顶层元数据键：不进入 fields。旧字段（assetId/proposedId/docRef/extra 等）忽略而不落为 fields。 */
const ITEM_NON_FIELD_KEYS = new Set([
  "code", "name", "fields", "schemaVersion",
  "assetId", "proposedId", "docRef", "extra", "changeStatus", "contentHash",
])

/**
 * 模型工具同时接受 {fields:{...}} 和业务字段直接放在条目顶层的写法。
 * 投影器/记录映射只读取 fields；若不归一化，后者会显示为整行空列。
 */
export function normalizeModelItemInput(item: DesignDocItem | Record<string, unknown>): DesignDocItem {
  const raw = item as Record<string, unknown>
  const fields: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (ITEM_NON_FIELD_KEYS.has(key) || value === undefined || value === null || value === "") continue
    if (typeof value === "object") {
      if (STRUCTURED_FIELD_KEYS.has(key)) fields[key] = structuredFieldText(key, value)
      continue
    }
    fields[key] = String(value)
  }
  const explicitFields = raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields)
    ? raw.fields as Record<string, unknown>
    : {}
  for (const [key, value] of Object.entries(explicitFields)) {
    if (value === undefined || value === null || value === "") continue
    if (typeof value === "object") {
      fields[key] = STRUCTURED_FIELD_KEYS.has(key)
        ? structuredFieldText(key, value)
        : JSON.stringify(value)
    } else {
      fields[key] = String(value)
    }
  }
  const aliases: Record<string, string[]> = {
    sourceTable: ["source", "dataSource", "dataSourceTable"],
    sourceField: ["sourceFields", "sourceColumn"],
    time: ["timeDimension", "timeField", "timeDim"],
    drill: ["drillDims", "drillDimensions", "dimensions"],
    refresh: ["updateFreq", "updateFrequency", "refreshFrequency"],
    // 交付对象常用 granularity/metrics 叙述承载范围；不归一化则 1.4 投影读不到粒度与承载指标，
    // 交付对象 ↔ 物理表物化的范围校验也会因缺字段而失效。
    grain: ["granularity"],
    materializes: ["metrics", "indicators"],
    targetKind: ["targetType", "targetKind"],
    handling: ["onError", "exceptionHandling", "remediation"],
    targetFields: ["targetField"],
    targetLevel: ["targetLayer"],
  }
  for (const [canonical, candidates] of Object.entries(aliases)) {
    if (fields[canonical]) continue
    const sourceKey = candidates.find(key => fields[key])
    if (sourceKey) fields[canonical] = fields[sourceKey]
  }

  return {
    code: String(raw.code ?? ""),
    ...(raw.name !== undefined ? { name: String(raw.name) } : {}),
    fields,
  }
}

/** deliveryObjects 中的物理字段：属数仓设计侧，读取时迁移到 design 段并从业务侧剥离。 */
const DELIVERY_PHYSICAL_KEYS = new Set(["layer", "deliveredTable", "engine", "mappingCode"])

/**
 * 旧模型把 layer/engine/deliveredTable 写在 deliveryObjects.fields 里；
 * 统一迁移为 design.tableMappings + design.layers，并从业务侧剥离物理字段。
 * 幂等：已有 design.tableMappings 时直接返回原模型。
 */
export function migrateLegacyDeliveryToDesign(model: DesignDocModel): DesignDocModel {
  if (model.design?.tableMappings?.length) return model
  const mappings: WarehouseDesignTableMapping[] = []
  const layerCodes = new Set<string>()
  let index = 0
  for (const item of model.deliveryObjects) {
    const fields = item.fields ?? {}
    const delivered = String(fields.deliveredTable ?? "")
    const layer = String(fields.layer ?? (delivered.includes(".") ? delivered.split(".")[0] : ""))
    const table = delivered.includes(".") ? delivered.split(".").slice(1).join(".") : delivered
    if (!layer || !table) continue
    index += 1
    mappings.push({
      code: String(fields.mappingCode ?? `TM_${String(index).padStart(2, "0")}`),
      deliveryCode: item.code,
      layer,
      table,
      ...(fields.engine ? { engine: fields.engine } : {}),
      ...(fields.grain ? { grain: fields.grain } : {}),
      materializes: String(fields.materializes ?? "")
        .split(/[,，;；]/)
        .map(value => value.trim())
        .filter(Boolean),
    })
    layerCodes.add(layer)
  }
  if (mappings.length === 0) return model
  // ods 是源数据层，任何分层规划都以它为上游起点。
  layerCodes.add("ods")
  const layers: WarehouseDesignLayer[] = [...layerCodes].map(code => ({
    code,
    ...(code === "ods" ? { purpose: "贴源层：已发布源表快照" } : {}),
  }))
  return {
    ...model,
    deliveryObjects: model.deliveryObjects.map(item => {
      const fields = { ...(item.fields ?? {}) }
      for (const key of DELIVERY_PHYSICAL_KEYS) delete fields[key]
      return { ...item, fields }
    }),
    design: { layers, tableMappings: mappings },
  }
}

/** 条目身份键：code 与 fields.ruleCode/metricCode/qualityCode 别名。 */
function itemIdentityKeys(item: DesignDocItem): string[] {
  const keys: string[] = []
  const code = String(item.code ?? "").trim().toLowerCase()
  if (code) keys.push(`code:${code}`)
  const fields = item.fields ?? {}
  const alias = String(fields.ruleCode ?? fields.metricCode ?? fields.qualityCode ?? "").trim().toLowerCase()
  if (alias) keys.push(`alias:${alias}`)
  return keys
}

export function mergeModelItems(current: DesignDocItem[], incoming: DesignDocItem[]): DesignDocItem[] {
  const byCode = new Map(current.map(item => [item.code.toUpperCase(), item]))
  const codeByIdentity = new Map<string, string>()
  const register = (item: DesignDocItem): void => {
    const target = item.code.toUpperCase()
    for (const key of itemIdentityKeys(item)) {
      if (!codeByIdentity.has(key)) codeByIdentity.set(key, target)
    }
    // 纯 code 身份也登记（去掉 code: 前缀），供别名命中后回落。
    const codeKey = designDocItemIdentity(item)
    if (codeKey) codeByIdentity.set(`alias:${codeKey}`, codeByIdentity.get(`alias:${codeKey}`) ?? target)
  }
  for (const item of current) register(item)
  for (const rawItem of incoming) {
    const item = normalizeModelItemInput(rawItem)
    const keys = itemIdentityKeys(item)
    const matched = keys.map(key => codeByIdentity.get(key)).find(Boolean)
    const targetCode = matched ?? item.code.toUpperCase()
    const previous = byCode.get(targetCode)
    const merged: DesignDocItem = {
      code: previous?.code ?? item.code,
      ...(item.name !== undefined ? { name: item.name } : previous?.name !== undefined ? { name: previous.name } : {}),
      fields: { ...previous?.fields, ...item.fields },
    }
    byCode.set(targetCode, merged)
    register(merged)
  }
  return [...byCode.values()]
}
