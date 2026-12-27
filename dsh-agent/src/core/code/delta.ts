/** 设计文档模型增量摘要：供 code_taskPackage 输出 delta，驱动需求级增量开发。 */
import type { DesignDocItem, DesignDocModel, WarehouseDesignTableMapping } from "@dataforge/contracts"

export type DeltaStatus = "added" | "changed" | "removed"

export interface DesignDeltaItem {
  code: string
  name?: string
  status: DeltaStatus
}

export interface AffectedTableDelta {
  layer: string
  database?: string
  table: string
  engine?: string
  /** 命中该表的增量项原因（metric:xxx / cleaning:xxx / quality:xxx / delivery:xxx）。 */
  reasons: string[]
}

export interface CodeTaskDelta {
  hasChanges: boolean
  metrics: DesignDeltaItem[]
  cleaningRules: DesignDeltaItem[]
  qualityRules: DesignDeltaItem[]
  deliveryObjects: DesignDeltaItem[]
  affectedTables: AffectedTableDelta[]
}

function codeKey(value: string): string {
  return String(value ?? "").trim().toLowerCase()
}

function itemChanged(before: DesignDocItem, current: DesignDocItem): boolean {
  return JSON.stringify({ name: before.name, fields: before.fields ?? {} })
    !== JSON.stringify({ name: current.name, fields: current.fields ?? {} })
}

function deltaItems(current: DesignDocItem[] | undefined, baseline: DesignDocItem[] | undefined): DesignDeltaItem[] {
  const out: DesignDeltaItem[] = []
  const currentItems = current ?? []
  const baseItems = baseline ?? []
  const baseByCode = new Map(baseItems.map(item => [codeKey(item.code), item]))
  const currentCodes = new Set(currentItems.map(item => codeKey(item.code)))
  for (const item of currentItems) {
    const before = baseByCode.get(codeKey(item.code))
    if (!before) {
      out.push({ code: item.code, ...(item.name ? { name: item.name } : {}), status: "added" })
      continue
    }
    if (itemChanged(before, item)) {
      out.push({ code: item.code, ...(item.name ? { name: item.name } : {}), status: "changed" })
    }
  }
  for (const item of baseItems) {
    if (currentCodes.has(codeKey(item.code))) continue
    out.push({ code: item.code, ...(item.name ? { name: item.name } : {}), status: "removed" })
  }
  return out
}

function bareTable(value: string | undefined): string {
  const text = String(value ?? "").trim()
  if (!text) return ""
  const last = text.includes(".") ? text.slice(text.lastIndexOf(".") + 1) : text
  return last.trim().toLowerCase()
}

/** 汇总当前设计模型相对基线快照的增量项，并映射到受影响的目标表映射。 */
export function buildDesignDelta(
  current?: DesignDocModel | null,
  baseline?: DesignDocModel | null,
): CodeTaskDelta {
  const empty: CodeTaskDelta = {
    hasChanges: false,
    metrics: [],
    cleaningRules: [],
    qualityRules: [],
    deliveryObjects: [],
    affectedTables: [],
  }
  if (!current || !baseline) return empty
  const metrics = deltaItems(current.indicators, baseline.indicators)
  const cleaningRules = deltaItems(current.cleaningRules, baseline.cleaningRules)
  const qualityRules = deltaItems(current.qualityRules, baseline.qualityRules)
  const deliveryObjects = deltaItems(current.deliveryObjects, baseline.deliveryObjects)
  const mappings = current.design?.tableMappings ?? []

  const affected = new Map<string, AffectedTableDelta>()
  const addMapping = (mapping: WarehouseDesignTableMapping | undefined, reason: string) => {
    if (!mapping) return
    const key = `${mapping.layer}.${mapping.table}`.toLowerCase()
    const entry = affected.get(key) ?? {
      layer: mapping.layer,
      ...(mapping.database ? { database: mapping.database } : {}),
      table: mapping.table,
      ...(mapping.engine ? { engine: mapping.engine } : {}),
      reasons: [],
    }
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason)
    affected.set(key, entry)
  }

  for (const metric of metrics) {
    const reason = `metric:${metric.code}`
    for (const mapping of mappings) {
      if ((mapping.materializes ?? []).includes(metric.code)) addMapping(mapping, reason)
    }
  }
  for (const delivery of deliveryObjects) {
    const reason = `delivery:${delivery.code}`
    for (const mapping of mappings) {
      if (mapping.deliveryCode === delivery.code) addMapping(mapping, reason)
    }
  }
  const findTableMapping = (table: string | undefined, layer: string | undefined): WarehouseDesignTableMapping | undefined => {
    const bare = bareTable(table)
    if (!bare) return undefined
    const layerLower = String(layer ?? "").trim().toLowerCase()
    return mappings.find((mapping) =>
      bareTable(mapping.table) === bare && (!layerLower || String(mapping.layer ?? "").toLowerCase() === layerLower),
    ) ?? mappings.find((mapping) => bareTable(mapping.table) === bare)
  }
  for (const rule of cleaningRules) {
    const reason = `cleaning:${rule.code}`
    const hit = (current.design?.cleaningMappings ?? []).find((mapping) => mapping.ruleCode === rule.code)
    if (hit) addMapping(findTableMapping(hit.targetTable, hit.targetLayer), reason)
  }
  for (const rule of qualityRules) {
    const reason = `quality:${rule.code}`
    const hit = (current.design?.qualityMappings ?? []).find((mapping) => mapping.ruleCode === rule.code)
    if (hit) addMapping(findTableMapping(hit.targetTable, undefined), reason)
  }

  return {
    hasChanges: metrics.length + cleaningRules.length + qualityRules.length + deliveryObjects.length > 0,
    metrics,
    cleaningRules,
    qualityRules,
    deliveryObjects,
    affectedTables: [...affected.values()],
  }
}
