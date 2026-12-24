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

function deltaItems(items: DesignDocItem[] | undefined): DesignDeltaItem[] {
  const out: DesignDeltaItem[] = []
  for (const item of items ?? []) {
    const status = item.changeStatus
    if (status !== "added" && status !== "changed" && status !== "removed") continue
    out.push({
      code: item.code,
      ...(item.name ? { name: item.name } : {}),
      status,
    })
  }
  return out
}

function bareTable(value: string | undefined): string {
  const text = String(value ?? "").trim()
  if (!text) return ""
  const last = text.includes(".") ? text.slice(text.lastIndexOf(".") + 1) : text
  return last.trim().toLowerCase()
}

/** 汇总设计模型里相对上一版的增量项，并映射到受影响的目标表映射。 */
export function buildDesignDelta(model?: DesignDocModel | null): CodeTaskDelta {
  const metrics = deltaItems(model?.indicators)
  const cleaningRules = deltaItems(model?.cleaningRules)
  const qualityRules = deltaItems(model?.qualityRules)
  const deliveryObjects = deltaItems(model?.deliveryObjects)
  const mappings = model?.design?.tableMappings ?? []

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
    const hit = (model?.design?.cleaningMappings ?? []).find((mapping) =>
      mapping.ruleCode === rule.code || mapping.code === rule.code,
    )
    if (hit) addMapping(findTableMapping(hit.targetTable, hit.targetLayer), reason)
  }
  for (const rule of qualityRules) {
    const reason = `quality:${rule.code}`
    const hit = (model?.design?.qualityMappings ?? []).find((mapping) =>
      mapping.ruleCode === rule.code || mapping.code === rule.code,
    )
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
