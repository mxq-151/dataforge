/** G1 上下文：按 run 固定版本读取指标/实体/关系/join，组装成对齐用视图。 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { hasApiAccess, toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getLatestSchemaRelease, listAssets, semanticContext } from "../../shared/lib/ontology"
import type { AlignContext, AlignTable } from "../lib/align"
import { isVersionGone, VERSION_EXPIRED_MESSAGE } from "../lib/errors"
import { patchRun, readRun, recordEvidence } from "../lib/run"

type AnyRecord = Record<string, unknown>

function rec(value: unknown): AnyRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AnyRecord) : {}
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** 资产 payload 是 `{payload:{...}, relations:{...}}` 双包；兼容单层。 */
function innerPayload(value: unknown): AnyRecord {
  const outer = rec(value)
  const inner = rec(outer.payload)
  return Object.keys(inner).length ? inner : outer
}

function lastSegment(assetId: string): string {
  const index = assetId.lastIndexOf("/")
  return index > 0 ? assetId.slice(index + 1) : assetId
}

const def = tool({
  description:
    "G1 上下文：按 run 固定的发布版调用 semantic/context，读回指标口径、实体物理表/属性与关系 join；"
    + "组装成源表字段视图、指标视图与 join 视图供 dw-align/dw-model 使用。"
    + "推理或语义上下文不可用时降级为 warning（不阻断），并显式记录。返回 counts、gaps、evidencePath。",
  args: {
    runId: z.string().min(1).describe("dw-intake 返回的 runId"),
    detail: z.enum(["summary", "full"]).optional().describe("full 时返回完整视图，默认 summary"),
    entityTypes: z.array(z.string()).optional().describe("可选：限制实体类型（本版本仅记录）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const warnings: string[] = []

      const result = hasApiAccess()
        ? await semanticContext({ publishVersion: run.publishVersion })
        : ({ status: "error", code: "E_API_UNAVAILABLE", message: "未注入 DATAFORGE_API_HOST" } as const)
      if (result.status !== "ok") {
        if (isVersionGone(result.code)) return toolFail("E_PINNED_VERSION_EXPIRED", VERSION_EXPIRED_MESSAGE)
        warnings.push(`semantic/context 不可用：${result.message}；降级为 assets + business-schema 视图。`)
      }

      const tables = new Map<string, AlignTable>()
      const metrics: AlignContext["metrics"] = []
      const joins: NonNullable<AlignContext["joins"]> = []
      const cleaningRules: NonNullable<AlignContext["cleaningRules"]> = []
      const qualityRules: NonNullable<AlignContext["qualityRules"]> = []
      const deliveryObjects: NonNullable<AlignContext["deliveryObjects"]> = []
      if (result.status === "ok") {
        const data = result.data
        warnings.push(...(data.warnings ?? []))
        for (const metric of data.metrics ?? []) {
          metrics.push({
            assetId: metric.assetId,
            code: metric.metricCode,
            name: metric.name,
            unit: metric.unit ?? undefined,
            sourceTables: metric.sourceTables ?? [],
            sourceFields: metric.sourceFields ?? [],
            computation: metric.computation as unknown as Record<string, unknown>,
          })
        }
        for (const entity of data.entities ?? []) {
          for (const physical of entity.physical?.tables ?? []) {
            const parts = physical.split(".")
            const db = parts.length >= 2 ? parts[parts.length - 2] : undefined
            const name = parts[parts.length - 1]
            const assetId = `table:dw/_unset/${parts.join("/")}`
            const fields = (entity.attributes ?? [])
              .filter((attribute) => {
                const table = attribute.source?.table
                return !table || table === physical || table === name
              })
              .map((attribute) => ({
                column: attribute.source?.column ?? attribute.code ?? "",
                type: attribute.type ?? undefined,
              }))
              .filter((field) => Boolean(field.column))
            const existing = tables.get(assetId)
            tables.set(assetId, {
              assetId,
              db,
              name,
              layerCode: undefined,
              fields: [...(existing?.fields ?? []), ...fields.filter((field) => !(existing?.fields ?? []).some((item) => item.column === field.column))],
            })
          }
        }
        let seq = 0
        for (const relation of data.relations ?? []) {
          const join = relation.join ?? {}
          if (!join.fromTable || !join.toTable) continue
          seq += 1
          joins.push({
            id: `J-${seq}`,
            left: `table:dw/_unset/${join.fromTable.split(".").join("/")}`,
            right: `table:dw/_unset/${join.toTable.split(".").join("/")}`,
            on: (join.fromColumns ?? []).map((field, index) => ({ leftField: field, rightField: join.toColumns?.[index] ?? field })),
            type: "left",
            cardinality: relation.cardinality ?? "n:1",
            status: relation.join?.status === "RESOLVED" ? "RESOLVED" : "UNRESOLVED",
            reqRefs: [],
            source: "business-schema",
          })
        }
      }

      // assets 补充：真实表身份/字段、清洗/质检/交付对象（semantic/context 缺失时仍可工作）
      if (hasApiAccess()) {
        const readType = async (entityType: string) => {
          const page = await listAssets({
            entityType,
            scope: "published",
            publishVersion: run.publishVersion,
            includePayload: true,
            size: 500,
          })
          if (page.status !== "ok") {
            warnings.push(`assets/${entityType} 读取失败：${page.message}`)
            return [] as Array<{ assetId: string; payload?: unknown; entityType?: string }>
          }
          return page.data.records ?? []
        }
        try {
          const [entities, fields] = await Promise.all([readType("SourceEntity"), readType("SourceField")])
          const fieldsByTable = new Map<string, Array<{ column: string; type?: string }>>()
          for (const field of fields) {
            const parent = field.assetId.slice(0, Math.max(0, field.assetId.lastIndexOf("/")))
            const payload = innerPayload(field.payload)
            const column = text(payload.name) ?? lastSegment(field.assetId)
            fieldsByTable.set(parent, [
              ...(fieldsByTable.get(parent) ?? []),
              { column, type: text(payload.dataType) ?? text(payload.type) },
            ])
          }
          for (const entity of entities) {
            const payload = innerPayload(entity.payload)
            const name = text(payload.tableName) ?? text(payload.table) ?? text(payload.name) ?? lastSegment(entity.assetId)
            const db = text(payload.database) ?? text(payload.db) ?? (entity.assetId.split("/").length >= 2 ? entity.assetId.split("/").at(-2) : undefined)
            tables.set(entity.assetId, {
              assetId: entity.assetId,
              db,
              name,
              layerCode: text(payload.layerCode),
              fields: fieldsByTable.get(entity.assetId) ?? [],
            })
          }
          const [cleaningVersions, cleaningRuleAssets, qualityAssets, deliveryAssets] = await Promise.all([
            readType("CleaningVersion"),
            readType("CleaningRule"),
            readType("QualityRule"),
            readType("DeliveryObject"),
          ])
          for (const asset of [...cleaningVersions, ...cleaningRuleAssets]) {
            const payload = innerPayload(asset.payload)
            cleaningRules.push({
              assetId: asset.assetId,
              ruleCode: text(payload.ruleCode) ?? text(payload.rulesetCode) ?? lastSegment(asset.assetId),
              phase: text(payload.phase),
              action: text(payload.action),
              target: rec(payload.target),
            })
          }
          for (const asset of qualityAssets) {
            const payload = innerPayload(asset.payload)
            qualityRules.push({
              assetId: asset.assetId,
              ruleCode: text(payload.ruleCode) ?? lastSegment(asset.assetId),
              ruleType: text(payload.ruleType),
            })
          }
          for (const asset of deliveryAssets) {
            const payload = innerPayload(asset.payload)
            deliveryObjects.push({
              assetId: asset.assetId,
              deliveredTable: text(payload.deliveredTable) ?? text(payload.outputTable),
            })
          }
        } catch (error) {
          warnings.push(`assets 补充失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 词表版本只做兼容性提示
      if (hasApiAccess()) {
        const schema = await getLatestSchemaRelease()
        if (schema.status === "ok" && run.schemaRelease && schema.data.schemaVersion !== run.schemaRelease) {
          warnings.push(`schemaRelease 已从 ${run.schemaRelease} 变化到 ${schema.data.schemaVersion}；形状不兼容时需重跑 W1/W3。`)
        }
      }

      const view: AlignContext & { counts: Record<string, number> } = {
        tables: [...tables.values()],
        metrics,
        joins,
        cleaningRules,
        qualityRules,
        deliveryObjects,
        counts: {
          tables: tables.size,
          fields: [...tables.values()].reduce((sum, table) => sum + (table.fields?.length ?? 0), 0),
          metrics: metrics.length,
          joins: joins.length,
          resolvedJoins: joins.filter((join) => join.status === "RESOLVED").length,
          cleaningRules: cleaningRules.length,
          qualityRules: qualityRules.length,
          deliveryObjects: deliveryObjects.length,
        },
      }
      patchRun(root, args.runId, (state) => ({
        ...state,
        stage: "G1",
        context: view as unknown as Record<string, unknown>,
        warnings: [...new Set([...state.warnings, ...warnings])],
      }))
      const sourceTables = (view.tables ?? []).map((table) => (table.db ? `${table.db}.${table.name}` : table.name))
      const fieldView = (view.tables ?? []).flatMap((table) =>
        (table.fields ?? []).map((field) => ({ table: table.name, column: field.column, type: field.type })),
      )
      const evidencePath = recordEvidence(root, args.runId, "context.json", {
        publishVersionPinned: true,
        degraded: result.status !== "ok",
        counts: view.counts,
        tables: args.detail === "full" ? view.tables : view.tables?.slice(0, 20),
        metrics: args.detail === "full" ? view.metrics : view.metrics?.slice(0, 20),
        joins: view.joins,
        cleaningRules: view.cleaningRules,
        qualityRules: view.qualityRules,
        deliveryObjects: view.deliveryObjects,
        warnings,
      }, "dw-context")

      return toolOk(
        {
          runId: args.runId,
          counts: view.counts,
          sourceTables: args.detail === "full" ? sourceTables : sourceTables.slice(0, 30),
          fields: args.detail === "full" ? fieldView : fieldView.slice(0, 60),
          tables: args.detail === "full" ? view.tables : view.tables?.slice(0, 20),
          metrics: args.detail === "full" ? view.metrics : view.metrics?.slice(0, 20),
          joins: view.joins,
          cleaningRules: args.detail === "full" ? view.cleaningRules : view.cleaningRules?.slice(0, 20),
          qualityRules: args.detail === "full" ? view.qualityRules : view.qualityRules?.slice(0, 20),
          deliveryObjects: args.detail === "full" ? view.deliveryObjects : view.deliveryObjects?.slice(0, 20),
          gaps: warnings,
          warnings,
          evidencePath,
          next: "dw-align（需求条目 → 源资产绑定）",
        },
        { maxBytes: 24 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-context", def)
