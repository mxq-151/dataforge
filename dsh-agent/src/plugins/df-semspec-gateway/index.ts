/** df-semspec-gateway 插件壳：SemspecGateway + semspec.* 只读工具（00 §6、§10）。
 *
 * 权限双保险（00 §11）：工具层按 agent 模式白名单暴露只读面与复合工具；
 * agent 不自动写入语义规约，草稿/机器资产写入只由用户在 Theia 右键「回写语义规约」后执行；
 * approve/publish 无模型入口。
 */
import { SemspecClient } from "../../core/gateway/client"
import { lineageOf, metricDevKit, qualityKit, tableSchema } from "../../core/gateway/composite"
import { bool, defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import { EventLog } from "../../sdk/event-log"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionGateway, sessionStore } from "../../runtime/session-runtime"

function buildTools(service: SemspecGateway) {
  const client = new Proxy({} as SemspecGateway["client"], {
    get(_target, property) {
      if (property === "then" || typeof property === "symbol") return undefined
      return async (...args: unknown[]) => {
        const actual = await service.client
        const method = (actual as unknown as Record<string, unknown>)[property]
        if (typeof method !== "function") throw new Error(`SemspecClient.${String(property)} 不存在`)
        return (method as (...callArgs: unknown[]) => unknown).apply(actual, args)
      }
    },
  })

  const readTools = [
    defineTool<{ entityType?: string; offset?: number; limit?: number }>({
      name: "semspec_publishedList",
      description: "已发布资产分页列表（不含 payload），开发基准",
      parameters: objSchema({ entityType: str, offset: num, limit: num }, []),
      concurrencySafe: true,
      execute: async (args) => ok(await client.publishedAssets({ entityType: args.entityType, offset: args.offset, limit: args.limit, includePayload: false })),
    }),
    defineTool<{ assetId: string }>({
      name: "semspec_assetDetail",
      description: "资产当前头完整 payload/relations（带 stale 标记）",
      parameters: objSchema({ assetId: str }, ["assetId"]),
      concurrencySafe: true,
      execute: async (args) => {
        const detail = await client.assetDetail(args.assetId) as import("../../core/gateway/client").SemspecEntityVO
        const anchor = service.store.anchors({ entityId: args.assetId })[0]
        return ok({ ...detail, stale: anchor?.stale ?? false, semspecVersion: anchor?.semspecVersion })
      },
    }),
    defineTool<{ entityType?: string; publishVersion?: number; offset?: number; limit?: number; includePayload?: boolean }>({
      name: "semspec_snapshotList",
      description: "不可变发布快照列表（代码开发基准，可带 payload）",
      parameters: objSchema({ entityType: str, publishVersion: num, offset: num, limit: num, includePayload: bool }, []),
      concurrencySafe: true,
      execute: async (args) => ok(await client.publishedAssets(args)),
    }),
    // ── 复合工具（code 模式聚合展开，02 §3.1）─────────────────────
    defineTool<{ metricId: string; publishVersion?: number }>({
      name: "semspec_metricDevKit",
      description: "指标开发套件：指标卡 + operands 字段展开 + 清洗版本 + 维度",
      parameters: objSchema({ metricId: str, publishVersion: num }, ["metricId"]),
      concurrencySafe: true,
      execute: async (args) => ok(await metricDevKit(client, args.metricId, args.publishVersion ?? service.publishVersion)),
    }),
    defineTool<{ tableId: string; publishVersion?: number }>({
      name: "semspec_tableSchema",
      description: "表 schema 套件：表卡 + 字段清单（分区列标注）+ uniqueKeys",
      parameters: objSchema({ tableId: str, publishVersion: num }, ["tableId"]),
      concurrencySafe: true,
      execute: async (args) => ok(await tableSchema(client, args.tableId, args.publishVersion ?? service.publishVersion)),
    }),
    defineTool<{ tableId?: string; publishVersion?: number }>({
      name: "semspec_qualityKit",
      description: "质检套件：QualityRule 清单（可按表过滤）",
      parameters: objSchema({ tableId: str, publishVersion: num }, []),
      concurrencySafe: true,
      execute: async (args) => ok(await qualityKit(client, args.tableId, args.publishVersion ?? service.publishVersion)),
    }),
    defineTool<{ tableId: string; publishVersion?: number }>({
      name: "semspec_lineageOf",
      description: "血缘导航：某表上下游边 + 相邻表",
      parameters: objSchema({ tableId: str, publishVersion: num }, ["tableId"]),
      concurrencySafe: true,
      execute: async (args) => ok(await lineageOf(client, args.tableId, args.publishVersion ?? service.publishVersion)),
    }),
  ]

  return readTools
}

export interface SemspecGateway {
  client: SemspecClient
  store: import("../../core/vds/store").VdsStore
  ctx: DshContext
  log: EventLog
  publishVersion?: number
}

export const name = "df-semspec-gateway"
export const inject = ["tools", "vds"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const store = sessionStore(config)
  const service = sessionGateway(config)
  if (!store) throw new Error("[df-semspec-gateway] 需要 df-vds 先注册 vds 服务（inject 顺序）")
  if (typeof ctx.provide === "function") ctx.provide("semspec", service)
  else (ctx as Record<string, unknown>).semspec = service

  registerTools(ctx, buildTools(service), { requiresMode: "non-data" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
