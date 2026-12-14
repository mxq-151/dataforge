/** df-code-mode 插件壳：code 工具组 + 系统提示词（02 §9）+ 任务包组装器（02 §4）+ 沙箱工具（§3.3）。
 *
 * 边界（02 §1 硬约束）：markdown 文档对本模式物理不可读（df-vds 白名单）；
 * 本体只读面 + 复合工具（df-ontology-gateway 白名单）；写面端点无工具入口。
 */
import { runDqRule, runTest, sqlDryrun, engineOf } from "../../core/code/sandbox"
import { renderSkeleton } from "../../core/code/templates"
import { buildTaskPackage } from "../../core/code/task-package"
import { defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionConfig, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../runtime/session-runtime"
import type { Engine } from "../../sdk/workspace"
import { ToolFailure } from "../../shared/errors"
import { isCodeAgent } from "../../sdk/mode"
import { hasDataForgeRuntime } from "../../sdk/session-context"
import { resolveInsideWorkspace } from "../../shared/workspace-paths"
import { loadVerifiedDesignDocModel } from "../../core/design-doc-model/store"
import { runtimeFor } from "../../runtime/session-runtime"
import fs from "node:fs"
import path from "node:path"

/** 系统提示词（02 §9 要点）。 */
const CODE_SYSTEM_PROMPT = `# 角色
你是以本体实体为规格的 SQL 工程师（code-agent）。实体 payload 即规格：不猜测口径，缺信息即报告（不虚构列、不虚构规则），缺口落入输出报告由平台回流 OpenQuestion。

# 锚定纪律
1. 新增实现必须写 @entity 注释；修改既有段保持段结构（@segment/@entity/@publish/@rule 跨语言一致）；
2. 开发基准 = 任务包 baseline 发布快照（@publish），禁止依据工作区头；code_taskPackage 与 code_scaffold 必须传工作区相对 designDoc（docs/<域>/<域>_数仓设计.md），由平台验证设计文档模型，禁止绕过。

# 行级纪律
3. 先 vds_codeOutline 定位段 → vds_readCodeRange（±10 行）→ vds_patchCode 行级修改；全文件重写禁止；
4. 不覆盖 provenance=user 的代码行（VDS_USER_LINE_PROTECTED 时输出理由请求放行）。

# 验证纪律（三绿门）
5. 改动必须过三绿门才允许 vds_commitCodeVersion：dry-run 通过 + 样例执行行数一致（±阈值）+ DQ 样例违规数符合预期；
6. 沙箱错误带行号 → readCodeRange 取上下文 → patchCode 修复 → 重跑，单文件 ≤3 轮；不收敛输出失败报告终止。

# 落位纪律
7. 引擎权威值 = 目标表 SourceEntity.payload.engine；路径由确定性渲染器决定（sql/{engine}/{layer}/、ddl/{engine}/{layer}/、{framework}-app/src/main/{lang}/…），LLM 不选路径；
8. 沙箱降级为静态 lint 时（verified=false）必须显式标注「未验证」，不得当作三绿门通过。

# DDL 纪律（目标表未发布时）
9. 设计 2.5 的目标表若尚未作为 SourceEntity 发布，必须为每张目标表落 DDL：ddl/{engine}/{layer}/{table}.ddl.sql（用 vds_newCodeFile 创建，含 -- @segment header 与 -- @segment main）；
10. 生成任何 DDL 之前必须先调用 compile_listBusinessDomains 取本体已注册业务域清单；只允许使用清单内的 domainCode，清单为空或取不到时立即报错说明并停止，不得凭空编造业务域；
11. Hive DDL 必须带 TBLPROPERTIES：'primary_key'（复合键逗号分隔）、'foreign_key.1..n'（形如 'col -> db.table(col)'）、'business_domains'（逗号分隔的已注册 domainCode）、'table_type'（dim→dim、dwd→fact、dws/ads→other）；
12. DDL 列与加工 SQL 的 SELECT 列一一对应，类型优先取同名已发布 SourceField 的 type，派生列按口径标注；Hive 统一 STORED AS PARQUET，分区列 dt STRING；
13. DDL 与 SQL 必须成对覆盖 design.tableMappings 的全部目标表；只有已发布表才允许用 compile_renderDdl，不得用它替代新目标表的 DDL。
14. vds_newCodeFile 创建文件时已写入 v1 版本，不要再对同一文件调用 vds_commitCodeVersion（无暂存 patch 会报 E_ARGS）；只有 patchCode 修改过才需要 commit。

# PTC 批量纪律（P6）
15. 当 run_code 可用时：多段修改在单个 run_code 程序内编排 vds_patchCode / vds_patchBatch（一次模型轮次完成，逐条走行锚定协议）；不可用时用 vds_patchBatch 单轮批量替代。`

export const name = "df-code-mode"
export const inject = ["tools", "vds", "ontology"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const cfg = sessionConfig(config)
  const store = sessionStore(config)
  const gateway = sessionGateway(config)
  if (!store || !gateway) throw new Error("[df-code-mode] 需要 df-vds / df-ontology-gateway 先注册服务")

  const systemPrompt = (typeof ctx.get === "function" ? ctx.get("systemPrompt") : (ctx as Record<string, unknown>).systemPrompt) as {
    section(input: { name: string; order?: number; text: string | ((context: { agent?: unknown }) => string) }): void
  } | undefined
  systemPrompt?.section({
    name: "df-code-mode",
    order: 80,
    text: (context) => isCodeAgent(context as { agent?: never }) ? CODE_SYSTEM_PROMPT : "",
  })

  const tools = [
    defineTool<{
      task: string
      metricId?: string
      tableId?: string
      publishVersion?: number
      transitionalEntities?: string[]
      includeCodeBaseline?: boolean
      designDoc?: string
    }>({
      name: "code_taskPackage",
      description: "组装开发任务包：必须提供 designDoc 并验证设计文档模型；引用设计文档模型 design 段（分层 + 交付对象→物理表映射）作为开发基线；baseline=publishVersion + 实体卡 + 代码基线 + 用户手改。组装期 stale 实体阻断（ONT_ENTITY_STALE）",
      parameters: objSchema(
        {
          task: str,
          metricId: str,
          tableId: str,
          publishVersion: num,
          transitionalEntities: { type: "array", items: str },
          includeCodeBaseline: { type: "boolean" },
        designDoc: str,
        },
        ["task"],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const root = workspaceForCurrentCall(config)
        if (hasDataForgeRuntime() && !args.designDoc) {
          throw new Error("E_DESIGN_DOC_REQUIRED: code 任务必须提供工作区相对 docs/<域>/<域>_数仓设计.md 路径")
        }
        const verified = args.designDoc
          ? loadVerifiedDesignDocModel({ workspace: root, docPath: args.designDoc })
          : undefined
        if (verified && (!verified.ok || !verified.model)) {
          throw new Error(`${verified.code ?? "E_DESIGN_DOC_INVALID"}: ${verified.message ?? "设计文档模型未通过校验"}`)
        }
        const runtime = runtimeFor(config)
        // 首次解析后由会话 pin 钉定；后续轮次的模型参数不能切换开发基线。
        const publishVersion = runtime.publishVersion
        if (publishVersion !== undefined && args.publishVersion !== undefined && args.publishVersion !== publishVersion) {
          throw new ToolFailure("E_PUBLISH_VERSION_PINNED", `当前会话已固定发布版本 v${publishVersion}，不能改用 v${args.publishVersion}`)
        }
        const pack = await buildTaskPackage(store, gateway.client, {
          task: args.task,
          runId: exec.agent?.session?.header?.id ?? exec.agent?.id,
          metricId: args.metricId,
          tableId: args.tableId,
          publishVersion: publishVersion ?? args.publishVersion,
          transitionalEntities: args.transitionalEntities,
          workspaceRoot: root,
          currentPublishVersion: publishVersion,
        })
        runtime.publishVersion = pack.baseline.publishVersion
        const modelDesign = verified?.model?.design
        const hasDeliveries = (verified?.model?.deliveryObjects ?? []).some(item => item.changeStatus !== "removed")
        if (verified?.ok && hasDeliveries && !(modelDesign?.tableMappings?.length)) {
          throw new Error("E_DESIGN_MISSING: 设计文档模型有交付对象但缺少 design.tableMappings；请先在 docs 轮执行 docs_designDoc operation=design 定义分层与物理表映射")
        }
        return ok({
          ...pack,
          designDocModel: verified?.model,
          design: modelDesign,
        })
      },
    }),
    defineTool<{
      templateId: string
      engine: string
      targetTable: string
      metricId?: string
      baseline?: number
      designDoc?: string
    }>({
      name: "code_scaffold",
      description: "按模板键落代码骨架（确定性渲染：@segment/@entity/@publish 锚定 + computation kind 分段）；LLM 只填实现",
      parameters: objSchema({ templateId: str, engine: str, targetTable: str, metricId: str, baseline: num, designDoc: str }, ["templateId", "engine", "targetTable"]),
      execute: async (args) => {
        const root = workspaceForCurrentCall(config)
        if (hasDataForgeRuntime() && !args.designDoc) throw new Error("E_DESIGN_DOC_REQUIRED: code_scaffold 需要已验证的 designDoc")
        if (args.designDoc) {
          const verified = loadVerifiedDesignDocModel({ workspace: root, docPath: args.designDoc })
          if (!verified.ok) throw new Error(`${verified.code}: ${verified.message}`)
        }
        const runtime = runtimeFor(config)
        const publishVersion = runtime.publishVersion
        if (publishVersion !== undefined && args.baseline !== undefined && args.baseline !== publishVersion) {
          throw new ToolFailure("E_PUBLISH_VERSION_PINNED", `当前会话已固定发布版本 v${publishVersion}，不能改用 v${args.baseline}`)
        }
        const pack = await buildTaskPackage(store, gateway.client, {
          task: `scaffold ${args.targetTable}`,
          metricId: args.metricId,
          tableId: args.targetTable,
          publishVersion: publishVersion ?? args.baseline,
          workspaceRoot: root,
          currentPublishVersion: publishVersion,
        })
        runtime.publishVersion = pack.baseline.publishVersion
        // 未显式指定 metricId 时，DWD 明细任务不应任意绑定第一个指标，
        // 否则模板会把“平均评分”等无关口径写进订单明细骨架。
        const metric = args.metricId
          ? pack.entities.metrics.find((m) => m.entityId === args.metricId)
          : undefined
        const skeleton = renderSkeleton(
          {
            templateId: args.templateId,
            baseline: pack.baseline.publishVersion,
            targetTable: args.targetTable,
            metric: metric
              ? {
                  entityId: metric.entityId,
                  computation: (metric.payload ?? {})["computation"] as never,
                  sourceTable: (metric.payload ?? {})["sourceTable"] as string | undefined,
                }
              : undefined,
            cleaning: pack.entities.cleaning.map((c) => ({ entityId: c.entityId, rules: (c.payload ?? {})["rules"] as Array<Record<string, unknown>> })),
            qualityRules: pack.entities.qualityRules.map((q) => ({
              entityId: q.entityId,
              ruleType: (q.payload ?? {})["ruleType"] as string | undefined,
              column: (q.payload ?? {})["column"] as string | undefined,
            })),
          },
          args.engine as Engine,
        )
        const abs = resolveInsideWorkspace(workspaceForCurrentCall(config), skeleton.file)
        if (fs.existsSync(abs)) {
          // 既有文件：返回基线信息，不覆盖（增量走 patchCode）
          return ok({ file: skeleton.file, existed: true, baseline: pack.baseline.publishVersion })
        }
        store.newCodeFile(skeleton.file, skeleton.content, { author: "agent" })
        return ok({ file: skeleton.file, existed: false, templateId: skeleton.templateId, engine: args.engine })
      },
    }),
    // ── 沙箱（02 §3.3）────────────────────────────────────────────
    defineTool<{ file: string }>({
      name: "sandbox_sqlDryrun",
      description: "SQL dry-run（方言按 sql/{engine}/ 目录解析）；引擎 CLI 缺失时降级静态 lint 并标注 verified=false（未验证）",
      parameters: objSchema({ file: str }, ["file"]),
      execute: (args) => ok(sqlDryrun(store, cfg.workspaceRoot, args.file)),
    }),
    defineTool<{ file: string; fixtureId: string }>({
      name: "sandbox_runTest",
      description: "样例数据执行（fixture 位于 sandbox/fixtures/{fixtureId}.csv），输出行数/校验结果",
      parameters: objSchema({ file: str, fixtureId: str }, ["file", "fixtureId"]),
      execute: (args) => ok(runTest(store, cfg.workspaceRoot, args.file, args.fixtureId)),
    }),
    defineTool<{ dqFile: string; ruleId: string; fixtureId?: string }>({
      name: "sandbox_runDqRule",
      description: "执行质检规则样例（@rule 段），输出违规计数",
      parameters: objSchema({ dqFile: str, ruleId: str, fixtureId: str }, ["dqFile", "ruleId"]),
      execute: (args) => ok(runDqRule(store, cfg.workspaceRoot, args.dqFile, args.ruleId, args.fixtureId)),
    }),
    defineTool<{ file: string }>({
      name: "code_engineOf",
      description: "代码文件引擎归属（sql/{engine}/… 目录权威）",
      parameters: objSchema({ file: str }, ["file"]),
      concurrencySafe: true,
      execute: (args) => ok({ file: args.file, engine: engineOf(args.file) }),
    }),
  ]
  registerTools(ctx, tools, { requiresMode: "code" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
