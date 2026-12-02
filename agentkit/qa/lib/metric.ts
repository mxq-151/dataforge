/**
 * 从发布资产读面（/assets 详情或 semantic/context）提取指标契约。
 *
 * 指标口径只读 `Metric.payload.caliber/computation/timeBinding` 与
 * `relations.sliceableBy`；这里只做形状归一，不推断、不改写任何口径文本。
 */
import type { AssetDetailVO, SemanticMetricVO } from "../../shared/lib/ontology"

type JsonObject = Record<string, unknown>

const asObject = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null)

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

/** 资产 id → 业务 code（兼容 `metric:gmv` 形态）。 */
export function stripAssetPrefix(assetId: string, prefix: string): string {
  return assetId.startsWith(`${prefix}:`) ? assetId.slice(prefix.length + 1) : assetId
}

export function isMetricAsset(detail: AssetDetailVO): boolean {
  return detail.entityType.toLowerCase() === "metric"
}

/** payload 可能是 `{payload:{...},relations:{...}}` 双包，也可能直接是业务字段。 */
function contentOf(detail: AssetDetailVO): { payload: JsonObject; relations: JsonObject } {
  const root = asObject(detail.payload)
  const inner = asObject(root.payload)
  const payload = Object.keys(inner).length > 0 ? inner : root
  const relations =
    Object.keys(asObject(root.relations)).length > 0 ? asObject(root.relations) : asObject(detail.relations)
  return { payload, relations }
}

export function extractMetricContract(detail: AssetDetailVO): SemanticMetricVO | null {
  if (!isMetricAsset(detail)) return null
  const { payload, relations } = contentOf(detail)
  const metricCode = asString(payload.metricCode) ?? stripAssetPrefix(detail.assetId, "metric")
  const name = asString(payload.name) ?? metricCode
  const caliber = asString(payload.caliber) ?? ""

  const sourceFieldsRaw = Array.isArray(payload.sourceFields) ? payload.sourceFields : []
  const sourceFields = sourceFieldsRaw
    .map((item) => asObject(item))
    .map((item) => ({
      table: asString(item.table) ?? "",
      column: asString(item.column) ?? "",
      ...(asString(item.fieldAssetId) ? { fieldAssetId: asString(item.fieldAssetId) as string } : {}),
    }))
    .filter((item) => item.table && item.column)

  const explicitTables = asStringArray(payload.sourceTables)
  const singleTable = asString(payload.sourceTable)
  const sourceTables =
    explicitTables.length > 0
      ? explicitTables
      : singleTable
        ? [singleTable]
        : [...new Set(sourceFields.map((field) => field.table))]

  const computationRaw = asObject(payload.computation)
  const computation = {
    kind: (asString(computationRaw.kind) ?? (asString(computationRaw.fn) ? "agg" : "unknown")) as string,
    fn: asString(computationRaw.fn) ?? asString(computationRaw.agg),
    formula: asString(computationRaw.formula),
    operands: Object.keys(asObject(computationRaw.operands)).length > 0 ? asObject(computationRaw.operands) : null,
    fromField:
      Array.isArray(computationRaw.fromField)
        ? asStringArray(computationRaw.fromField)
        : asString(computationRaw.fromField),
    joinPath: (computationRaw.joinPath as JsonObject | string | null | undefined) ?? null,
    nullHandling: asString(computationRaw.nullHandling),
  }

  const timeBindingRaw = asObject(payload.timeBinding)
  const timeBinding = {
    ...timeBindingRaw,
    eventTimeField: asString(timeBindingRaw.eventTimeField),
    grain: asString(timeBindingRaw.grain),
    timeFieldSource: asString(timeBindingRaw.timeFieldSource),
    timezone: asString(timeBindingRaw.timezone),
    partitionField: asString(timeBindingRaw.partitionField),
  }

  return {
    assetId: detail.assetId,
    metricCode,
    name,
    caliber,
    unit: asString(payload.unit),
    indicatorKind: asString(payload.indicatorKind),
    additivity: asString(payload.additivity),
    computation,
    timeBinding,
    sourceTables,
    sourceFields,
    dimensionCodes: [
      ...new Set([...asStringArray(payload.dimensionCodes), ...asStringArray(relations.sliceableBy)]),
    ],
  }
}

/** 契约是否可进入后续计划：口径与计算方式缺一不可。 */
export function contractGaps(contract: SemanticMetricVO): string[] {
  const gaps: string[] = []
  if (!contract.caliber.trim()) gaps.push("缺少口径原文（caliber）")
  const kind = contract.computation?.kind
  if (kind !== "agg" && kind !== "expr" && kind !== "derived") gaps.push("缺少计算方式（computation）")
  if (kind === "agg" && !contract.computation.fn) gaps.push("聚合指标缺少聚合函数（fn）")
  if ((kind === "expr" || kind === "derived") && !contract.computation.formula) gaps.push("表达式指标缺少公式（formula）")
  if (contract.sourceTables.length === 0) gaps.push("缺少承载表（sourceTables）")
  return gaps
}
