/** df-protocol-compiler 插件壳：CompileService + struct_draft / compile_* 工具（00 §7、§10）。
 *
 * 「本体面前没有裸文本」：LLM 产出与用户手改都经同一确定性管线
 * （切块 → YAML → ajv → 本地语义 → EntityCommit）；struct_draft 反方向
 * 生成即合法（对象 → YAML 围栏 patch）。
 */
import { extractToEntities, loadLayerCodes, type ExtractResult } from "../../core/protocol/extract"
import { validateComputation } from "../../core/protocol/formula"
import { renderFence } from "../../core/protocol/render"
import { renderDdl, groupFieldsByTable, collectRegisteredDomains, assertBusinessDomains, type FieldEntity, type TableEntity } from "../../core/protocol/ddl"
import type { OntologyClient, OntologyEntityVO } from "../../core/gateway/client"
import type { Patch } from "../../shared/model"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { arrayOf, defineTool, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionCompile, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../sdk/runtime"
import { isDocsAgent } from "../../sdk/mode"
import type { Engine } from "../../sdk/workspace"

export interface CompileService {
  extract(artifact: string, module?: string): ExtractResult
  validateLocal(artifact: string, module?: string): { violations: ExtractResult["violations"]; errorCount: number }
}

/**
 * 表资产声明的字段 id 清单（relations.hasField，后端 TableAssetSyncService 写入）。
 * 兼容单值与数组两种形态，去空、去重、保序。
 */
export function declaredFieldIds(table: OntologyEntityVO): string[] {
  const raw = table.relations?.["hasField"]
  const values = Array.isArray(raw) ? raw : raw ? [raw] : []
  const out: string[] = []
  for (const value of values) {
    const id = typeof value === "string" ? value.trim() : ""
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

/**
 * 取目标表的全部 SourceField。
 *
 * <p>单页上限 100 意味着"一次 limit=2000"只能拿到前 100 个字段（按 assetId 排序，
 * dwd/dws/ods 往往整表落在 100 之后），因此：</p>
 * <ol>
 *   <li>优先按表资产 hasField 声明的字段 id 精确读取（50 个/批，钉同一发布版本），
 *       任意列数的表都能取全，且不必扫描全量字段；</li>
 *   <li>声明缺失或与发布内容不一致时，回退到 SourceField 全量翻页再按表分组；</li>
 *   <li>两条路径都取不到、或取到的字段少于声明数时明确报错，不静默当成"无字段"。</li>
 * </ol>
 */
export async function fetchTableFields(client: OntologyClient, tableId: string, table: OntologyEntityVO, publishVersion?: number): Promise<FieldEntity[]> {
  const declared = declaredFieldIds(table)
  let missing: string[] = []
  if (declared.length > 0) {
    const fetched = await client.publishedByIdsAll(declared, publishVersion)
    const byId = new Map(fetched.list.map((row) => [row.entityId, row]))
    missing = declared.filter((id) => !byId.has(id))
    if (missing.length === 0) return declared.map((id) => byId.get(id)!) as unknown as FieldEntity[]
  }

  const all = await client.publishedAll({ entityType: "SourceField", publishVersion, includePayload: true })
  const fields = groupFieldsByTable(all.list as unknown as FieldEntity[]).get(tableId) ?? []
  if (fields.length === 0) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      declared.length > 0
        ? `表 ${tableId} 声明的 ${declared.length} 个字段在发布版本 ${publishVersion ?? "（当前）"} 中均读取不到，无法渲染 DDL`
        : `表 ${tableId} 在发布版本 ${publishVersion ?? "（当前）"} 中没有任何 SourceField，无法渲染 DDL`
    )
  }
  if (fields.length < declared.length) {
    throw new ToolFailure(
      ErrCodes.ONT_BACKEND_ERROR,
      `表 ${tableId} 的 hasField 声明 ${declared.length} 个字段，按 id 读取缺 ${missing.length} 个（${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 等" : ""}），全量翻页只取到 ${fields.length} 个；发布内容与关系声明不一致，拒绝按残缺字段渲染 DDL`
    )
  }
  return fields
}

function buildTools(service: CompileService, gateway: import("../df-ontology-gateway").OntologyGateway) {
  /**
   * 取本体已注册业务域清单。查询失败 / 清单为空都抛错：
   * 业务域是 DDL 的必填声明，不能在生成侧凭空编造。
   */
  const fetchRegisteredDomains = async (publishVersion?: number) => {
    let snapshot: Awaited<ReturnType<typeof gateway.client.publishedAll>>
    try {
      snapshot = await gateway.client.publishedAll({
        entityType: "BusinessDomain",
        publishVersion,
        includePayload: true,
      })
    } catch (error) {
      throw new ToolFailure(
        ErrCodes.PC_BUSINESS_DOMAIN_MISSING,
        `业务域清单查询失败，无法生成 DDL：${error instanceof Error ? error.message : String(error)}`
      )
    }
    const domains = collectRegisteredDomains(snapshot.list)
    if (domains.length === 0) {
      throw new ToolFailure(
        ErrCodes.PC_BUSINESS_DOMAIN_MISSING,
        "本体未注册任何业务域（BusinessDomain），无法生成 DDL；请先在平台注册业务域后再生成"
      )
    }
    return { domains, publishVersion: snapshot.publishVersion }
  }

  return [
    defineTool<{ entityType: string; entityId: string; payload: Record<string, unknown>; relations?: Record<string, string | string[]> }>({
      name: "struct_draft",
      description:
        "生成即合法的结构化草稿：对象 → 确定性 YAML 围栏 patch（写入或更新 df-entity 围栏块）。参数 schema 由 schema 同步器编译，function calling 层即受约束",
      parameters: objSchema(
        {
          entityType: str,
          entityId: str,
          payload: { type: "object" },
          relations: { type: "object", additionalProperties: { type: ["array", "string"], items: { type: "string" } } },
        },
        ["entityType", "entityId", "payload"],
      ),
      execute: (args) => {
        const fence = renderFence({ entityId: args.entityId, entityType: args.entityType, payload: args.payload, relations: args.relations })
        return ok({ fenceLines: fence, hint: "将 fenceLines 经 vds_insertFence/patchLines 写入目标模块（本工具不直接写文档）" })
      },
    }),
    defineTool<{ drafts: Array<{ entityType: string; entityId: string; payload: Record<string, unknown>; relations?: Record<string, string | string[]> }> }>({
      name: "struct_draftMany",
      description: "批量结构化草稿（PTC 场景一次编排多条）",
      parameters: objSchema({ drafts: arrayOf({ type: "object" }) }, ["drafts"]),
      execute: (args) =>
        ok({
          fences: args.drafts.map((d) => ({ entityId: d.entityId, entityType: d.entityType, fenceLines: renderFence(d) })),
        }),
    }),
    defineTool<{ artifact: string; module?: string }>({
      name: "compile_extractToEntities",
      description: "文档块 → EntityCommit[]（确定性管线：YAML/表格 → schema → 本地语义 → 映射）",
      parameters: objSchema({ artifact: str, module: str }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(service.extract(args.artifact, args.module)),
    }),
    defineTool<{ artifact: string; module?: string }>({
      name: "compile_validateLocal",
      description: "本地校验（schema + formula + 分层闭合预检），不发远端",
      parameters: objSchema({ artifact: str, module: str }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(service.validateLocal(args.artifact, args.module)),
    }),
    defineTool<{ publishVersion?: number }>({
      name: "compile_listBusinessDomains",
      description: "查询本体已注册业务域清单（生成 DDL 前必须先查；只允许使用清单内的 domainCode）",
      parameters: objSchema({ publishVersion: { type: "number" } }, []),
      concurrencySafe: true,
      execute: async (args) => {
        const { domains, publishVersion } = await fetchRegisteredDomains(args.publishVersion)
        return ok({ domains, publishVersion })
      },
    }),
    defineTool<{ tableId: string; engine: string }>({
      name: "compile_renderDdl",
      description: "已发布 SourceEntity/SourceField → 方言 DDL（hive/doris/spark/flink，确定性渲染；Hive 输出主键/外键/业务域/表类型 TBLPROPERTIES）",
      parameters: objSchema({ tableId: str, engine: str }, ["tableId", "engine"]),
      concurrencySafe: true,
      execute: async (args) => {
        // 用插件本地 sessionGateway（按工具调用的 Agent 上下文懒解析）而不是 Cordis 注入的
        // ctx.ontology：跨插件服务调用会丢失 AsyncLocalStorage 中的 ACP Agent，
        // 导致 requireSession() 报 E_AGENT_SESSION（缺 session id）。
        // 发布快照必须全量翻页：/assets/published 单页上限 100，limit 放大无效。
        const snapshot = await gateway.client.publishedAll({ entityType: "SourceEntity", includePayload: true })
        const tableRow = snapshot.list.find((r) => r.entityId === args.tableId)
        if (!tableRow) return { ok: false, error: { code: "VDS_NOT_FOUND", message: `发布快照中不存在表: ${args.tableId}` } }
        const table = { entityId: tableRow.entityId, payload: (tableRow.payload ?? {}) as TableEntity["payload"] } as TableEntity
        // 表资产与字段、业务域钉在同一发布版本，避免翻页途中跨版本。
        const publishVersion = snapshot.publishVersion
        // 生成前必须先取已注册业务域：清单为空/查询失败/表未声明/域未注册都报错，禁止编造业务域。
        const { domains: registeredDomains } = await fetchRegisteredDomains(publishVersion)
        const businessDomains = assertBusinessDomains(table, registeredDomains)
        const tableFields = await fetchTableFields(gateway.client, args.tableId, tableRow, publishVersion)
        const ddl = renderDdl(
          { ...table, payload: { ...table.payload, businessDomains } },
          tableFields,
          args.engine as Engine
        )
        return ok({ ddl, engine: args.engine, tableId: args.tableId, businessDomains, publishVersion })
      },
    }),
  ]
}

export const name = "df-protocol-compiler"
export const inject = ["tools", "vds", "ontology"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const store = sessionStore(config)
  if (!store) throw new Error("[df-protocol-compiler] 需要 df-vds 先注册 vds 服务")
  const service = sessionCompile(config)
  if (typeof ctx.provide === "function") ctx.provide("compile", service)
  else (ctx as Record<string, unknown>).compile = service
  const tools = buildTools(service, sessionGateway(config))
  const ddlTools = ["compile_renderDdl", "compile_listBusinessDomains"]
  registerTools(ctx, tools.filter(tool => ddlTools.includes(tool.name)))
  registerTools(ctx, tools.filter(tool => !ddlTools.includes(tool.name)), { when: isDocsAgent, requiresMode: "docs" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
