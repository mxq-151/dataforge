/** df-ontology-gateway 插件壳：OntologyGatewayService + ontology.* 工具（00 §6、§10）。
 *
 * 权限双保险（00 §11）：工具层按 agent 模式白名单暴露——写面工具（validate/createDraft/
 * commitMachineAsset）仅在 docs 模式 agent 注册（when 条件）；code 模式只有只读面 +
 * 复合工具。approve/publish 无模型入口。
 */
import { OntologyClient, type SchemaReleaseVO } from "../../core/gateway/client"
import { lineageOf, metricDevKit, qualityKit, tableSchema } from "../../core/gateway/composite"
import { assertSubmittable, checkReferences, submitOrchestrated, validateOrchestrated } from "../../core/gateway/orchestrate"
import { compileSchemas, loadSchemas, persistSchemas } from "../../core/gateway/schema-sync"
import type { EntityCommit } from "../../shared/model"
import { arrayOf, bool, defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import { EventLog, publishEvent } from "../../sdk/event-log"
import type { DshContext, DshPlugin, ToolRegistrationOptions } from "../../sdk/types"
import { isDocsAgent } from "../../sdk/mode"
import { sessionEventLog, sessionGateway, sessionStore } from "../../sdk/runtime"

const docsOnly: ToolRegistrationOptions["when"] = isDocsAgent

function buildTools(service: OntologyGateway) {
  const client = new Proxy({} as OntologyGateway["client"], {
    get(_target, property) {
      if (property === "then" || typeof property === "symbol") return undefined
      return async (...args: unknown[]) => {
        const actual = await service.client
        const method = (actual as unknown as Record<string, unknown>)[property]
        if (typeof method !== "function") throw new Error(`OntologyClient.${String(property)} 不存在`)
        return (method as (...callArgs: unknown[]) => unknown).apply(actual, args)
      }
    },
  })

  const readTools = [
    defineTool<{ entityType?: string; offset?: number; limit?: number }>({
      name: "ontology_publishedList",
      description: "已发布资产分页列表（不含 payload），开发基准",
      parameters: objSchema({ entityType: str, offset: num, limit: num }, []),
      concurrencySafe: true,
      execute: async (args) => ok(await client.publishedAssets({ entityType: args.entityType, offset: args.offset, limit: args.limit, includePayload: false })),
    }),
    defineTool<{ assetId: string }>({
      name: "ontology_assetDetail",
      description: "资产当前头完整 payload/relations（带 stale 标记）",
      parameters: objSchema({ assetId: str }, ["assetId"]),
      concurrencySafe: true,
      execute: async (args) => {
        const detail = await client.assetDetail(args.assetId) as import("../../core/gateway/client").OntologyEntityVO
        const anchor = service.store.anchors({ entityId: args.assetId })[0]
        return ok({ ...detail, stale: anchor?.stale ?? false, ontologyVersion: anchor?.ontologyVersion })
      },
    }),
    defineTool<{ entityType?: string; publishVersion?: number; offset?: number; limit?: number; includePayload?: boolean }>({
      name: "ontology_snapshotList",
      description: "不可变发布快照列表（代码开发基准，可带 payload）",
      parameters: objSchema({ entityType: str, publishVersion: num, offset: num, limit: num, includePayload: bool }, []),
      concurrencySafe: true,
      execute: async (args) => ok(await client.publishedAssets(args)),
    }),
    defineTool<{ query: string }>({
      name: "ontology_sparql",
      description: "只读 SPARQL（SELECT/ASK，发布投影图；写操作被白名单拦截）",
      parameters: objSchema({ query: str }, ["query"]),
      concurrencySafe: true,
      execute: async (args) => ok(await client.sparqlSafe(args.query)),
    }),
    defineTool<Record<string, never>>({
      name: "ontology_schemaLatest",
      description: "当前 schema release（词表/约束摘要 + 已编译实体卡）",
      parameters: objSchema({}, []),
      concurrencySafe: true,
      execute: async () =>
        ok({
          releaseVersion: service.schemas?.releaseVersion,
          cards: service.schemas ? [...service.schemas.cards.values()].map((c) => ({ entityType: c.entityType, summary: c.summary })) : [],
        }),
    }),
    // ── 复合工具（code 模式聚合展开，02 §3.1）─────────────────────
    defineTool<{ metricId: string; publishVersion?: number }>({
      name: "ontology_metricDevKit",
      description: "指标开发套件：指标卡 + operands 字段展开 + 清洗版本 + 维度",
      parameters: objSchema({ metricId: str, publishVersion: num }, ["metricId"]),
      concurrencySafe: true,
      execute: async (args) => ok(await metricDevKit(client, args.metricId, args.publishVersion ?? service.publishVersion)),
    }),
    defineTool<{ tableId: string; publishVersion?: number }>({
      name: "ontology_tableSchema",
      description: "表 schema 套件：表卡 + 字段清单（分区列标注）+ uniqueKeys",
      parameters: objSchema({ tableId: str, publishVersion: num }, ["tableId"]),
      concurrencySafe: true,
      execute: async (args) => ok(await tableSchema(client, args.tableId, args.publishVersion ?? service.publishVersion)),
    }),
    defineTool<{ tableId?: string; publishVersion?: number }>({
      name: "ontology_qualityKit",
      description: "质检套件：QualityRule 清单（可按表过滤）",
      parameters: objSchema({ tableId: str, publishVersion: num }, []),
      concurrencySafe: true,
      execute: async (args) => ok(await qualityKit(client, args.tableId, args.publishVersion ?? service.publishVersion)),
    }),
    defineTool<{ tableId: string; publishVersion?: number }>({
      name: "ontology_lineageOf",
      description: "血缘导航：某表上下游边 + 相邻表",
      parameters: objSchema({ tableId: str, publishVersion: num }, ["tableId"]),
      concurrencySafe: true,
      execute: async (args) => ok(await lineageOf(client, args.tableId, args.publishVersion ?? service.publishVersion)),
    }),
  ]

  const writeTools = [
    defineTool<{ entities: EntityCommit[] }>({
      name: "ontology_validate",
      description: "建议性校验：拓扑排序后单次批量 validation，违规带 entityId→blockId→docLine 定位",
      parameters: objSchema({ entities: arrayOf({ type: "object" }) }, ["entities"]),
      execute: async (args) => {
        const refs = await checkReferences(service.store, client, args.entities, service.cacheDir)
        const outcome = await validateOrchestrated(service.store, client, args.entities)
        return ok({ ...outcome, missingReferences: refs })
      },
    }),
    defineTool<{ entities: EntityCommit[]; requirementId?: string }>({
      name: "ontology_createDraft",
      description: "语义资产建草稿（validate 无 error 才可调用；回执写回 entity_anchor）",
      parameters: objSchema({ entities: arrayOf({ type: "object" }), requirementId: str }, ["entities"]),
      execute: async (args) => {
        const outcome = await validateOrchestrated(service.store, client, args.entities)
        assertSubmittable(outcome)
        const submitted = await submitOrchestrated(service.store, client, args.entities, {
          requirementId: args.requirementId,
          onEvent: (type, payload) => publishEvent(service.ctx, service.log, { type, ...payload }),
        })
        publishEvent(service.ctx, service.log, { type: "ontology.draft.created", count: submitted.drafts.length })
        return ok(submitted)
      },
    }),
    defineTool<{ entities: EntityCommit[]; requirementId?: string }>({
      name: "ontology_commitMachineAsset",
      description: "机器确定性资产直提（SourceEntity/SourceField/LineageEdge/DataTask/OpenQuestion）",
      parameters: objSchema({ entities: arrayOf({ type: "object" }), requirementId: str }, ["entities"]),
      execute: async (args) => {
        const machineOnly = args.entities.filter((e) => ["SourceEntity", "SourceField", "LineageEdge", "DataTask", "OpenQuestion"].includes(e.entityType))
        const submitted = await submitOrchestrated(service.store, client, machineOnly, {
          requirementId: args.requirementId,
          onEvent: (type, payload) => publishEvent(service.ctx, service.log, { type, ...payload }),
        })
        for (const receipt of submitted.committed) {
          publishEvent(service.ctx, service.log, { type: "ontology.committed", assetId: receipt.assetId, assetVersion: receipt.assetVersion })
        }
        return ok(submitted)
      },
    }),
  ]

  return { readTools, writeTools }
}

export interface OntologyGateway {
  client: OntologyClient
  store: import("../../core/vds/store").VdsStore
  ctx: DshContext
  log: EventLog
  cacheDir: string
  schemas?: ReturnType<typeof compileSchemas>
  publishVersion?: number
  syncSchema(): Promise<SchemaReleaseVO | undefined>
}

export const name = "df-ontology-gateway"
export const inject = ["tools", "vds"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const store = sessionStore(config)
  const log = sessionEventLog(config)
  const service = sessionGateway(config)
  if (!store) throw new Error("[df-ontology-gateway] 需要 df-vds 先注册 vds 服务（inject 顺序）")
  if (typeof ctx.provide === "function") ctx.provide("ontology", service)
  else (ctx as Record<string, unknown>).ontology = service

  const { readTools, writeTools } = buildTools(service)
  registerTools(ctx, readTools)
  // 写面仅 docs 模式 agent 可见（code 模式物理无写面工具）
  registerTools(ctx, writeTools, { when: docsOnly, requiresMode: "docs" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
