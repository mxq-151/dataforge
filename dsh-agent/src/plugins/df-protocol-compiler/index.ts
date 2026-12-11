/** df-protocol-compiler 插件壳：CompileService + struct_draft / compile_* 工具（00 §7、§10）。
 *
 * 「本体面前没有裸文本」：LLM 产出与用户手改都经同一确定性管线
 * （切块 → YAML → ajv → 本地语义 → EntityCommit）；struct_draft 反方向
 * 生成即合法（对象 → YAML 围栏 patch）。
 */
import { extractToEntities, loadLayerCodes, type ExtractResult } from "../../core/protocol/extract"
import { validateComputation } from "../../core/protocol/formula"
import { renderFence } from "../../core/protocol/render"
import { renderDdl, groupFieldsByTable, type FieldEntity, type TableEntity } from "../../core/protocol/ddl"
import type { Patch } from "../../shared/model"
import { arrayOf, defineTool, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionCompile, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../sdk/runtime"
import { isDocsAgent } from "../../sdk/mode"
import type { Engine } from "../../sdk/workspace"

export interface CompileService {
  extract(artifact: string, module?: string): ExtractResult
  validateLocal(artifact: string, module?: string): { violations: ExtractResult["violations"]; errorCount: number }
}

function buildTools(service: CompileService, gateway: import("../df-ontology-gateway").OntologyGateway) {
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
    defineTool<{ tableId: string; engine: string }>({
      name: "compile_renderDdl",
      description: "已发布 SourceEntity/SourceField → 方言 DDL（hive/doris/spark/flink，确定性渲染）",
      parameters: objSchema({ tableId: str, engine: str }, ["tableId", "engine"]),
      concurrencySafe: true,
      execute: async (args) => {
        // 用插件本地 sessionGateway（按工具调用的 Agent 上下文懒解析）而不是 Cordis 注入的
        // ctx.ontology：跨插件服务调用会丢失 AsyncLocalStorage 中的 ACP Agent，
        // 导致 requireSession() 报 E_AGENT_SESSION（缺 session id）。
        const snapshot = await gateway.client.publishedAssets({ entityType: "SourceEntity", includePayload: true, limit: 500 })
        const rows = snapshot.list
        const tableRow = rows.find((r) => r.entityId === args.tableId)
        if (!tableRow) return { ok: false, error: { code: "VDS_NOT_FOUND", message: `发布快照中不存在表: ${args.tableId}` } }
        const fieldsPage = await gateway.client.publishedAssets({ entityType: "SourceField", includePayload: true, limit: 2000 })
        const allFields = fieldsPage.list as unknown as FieldEntity[]
        const grouped = groupFieldsByTable(allFields)
        const table = { entityId: tableRow.entityId, payload: (tableRow.payload ?? {}) as TableEntity["payload"] } as TableEntity
        const ddl = renderDdl(table, grouped.get(args.tableId) ?? [], args.engine as Engine)
        return ok({ ddl, engine: args.engine, tableId: args.tableId })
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
  registerTools(ctx, tools.filter(tool => tool.name === "compile_renderDdl"))
  registerTools(ctx, tools.filter(tool => tool.name !== "compile_renderDdl"), { when: isDocsAgent, requiresMode: "docs" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
