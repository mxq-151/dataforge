/** df-code-mode 插件壳：code 工具组 + 系统提示词（02 §9）+ 任务包组装器（02 §4）+ 沙箱工具（§3.3）。
 *
 * 边界（02 §1 硬约束）：markdown 文档对本模式物理不可读（df-vds 白名单）；
 * 语义规约只读面 + 复合工具（df-semspec-gateway 白名单）；写面端点无工具入口。
 */
import { runDqRule, runTest, sqlDryrun, engineOf, type SandboxResult } from "../../core/code/sandbox"
import { makeVerificationRecord, type VerificationKind } from "../../core/code/verification"
import { fingerprint } from "../../core/vds/fingerprint"
import { renderSkeleton } from "../../core/code/templates"
import { buildTaskPackage, cleaningRuleMeta } from "../../core/code/task-package"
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

/** 系统提示词（02 §9 要点；双源提取与 StorageBinding 方案 4.1~4.4/5.5/8 节）。 */
const CODE_SYSTEM_PROMPT = `# 角色
你是以语义规约实体与已验证设计文档模型为规格的 SQL 工程师（code-agent）。不猜测口径，缺信息即报告（不虚构列、不虚构规则），缺口落入输出报告由平台回流 OpenQuestion。

# 双源职责（设计文档 + ETL SQL）
1. 业务语义与最小指标逻辑契约来自设计文档 2.2（任务包 designDocModel.indicators[].fields 的 logicalExpression / filterPredicate / sourceTable / joinPath / timeBinding / sliceableBy，及 design 段 layers / tableMappings / metricDrills）；清洗与质检元数据来自 2.3/2.4（含 design.cleaningMappings / qualityMappings）；物理实现与物化事实由 ETL SQL 输出。
2. 不要依赖旧“物化表达式/物化分层/目标表”文档列（已删除）；指标物化绑定以 ETL SQL 的 -- @metric-binding 锚点声明，清洗实现以 -- @cleaning 锚点声明，质检 SQL 下沉到 sql/{engine}/quality/*.sql。
3. 指标子类 indicatorKind、usesCleaning、requiredFilters 只由 SQL 推导，设计文档不保留覆盖列；不要在 SQL/文档中手写这些覆盖值。

# 锚定纪律（新契约）
4. ETL SQL 文件头/目标：-- @publish: <n>（开发基准 = 任务包 baseline 发布快照，禁止依据工作区头）、-- @entity: <db.table>（<layer>）、-- @note: <说明>；修改既有段保持段结构（@segment/@entity/@publish 跨语言一致）。
5. 清洗锚点：-- @cleaning: <ruleCode> action=<封闭动作> [target=<输出别名>] [params=<JSON>]，放在对应派生列/语句上方；filter-rows 整行过滤禁止写 target（放在 WHERE/过滤语句上方）；字段级动作（derive-field/normalize-type/normalize-format/map-code/fill-missing/handle-outlier/derive-aggregate/derive-window/dedupe 等）必须写 target=<输出别名>；ruleCode/action/target/params 必须与设计文档 2.3 元数据一致；清洗元数据（名称/版本/目标表/目标字段层级/params/异常处理/备注）以设计文档 2.3 为准，不在 SQL 中写旧 -- @rule 或旧规则注释。
6. 指标物化锚点：单列形式 -- @metric-binding: <metricCode> target=<outputAlias>（放在目标 SELECT 项上一行；多输出 SELECT 必须写 target，同一 SELECT 输出列最多一个）；比率/复合公式形式 -- @metric-binding: <metricCode> [table=<db.table>] formula="<expr over target columns>"（放在文件头 @segment header 或 INSERT 前；公式列必须存在于目标表输出 schema；比率/均值优先用 formula 绑定分子分母列，不要把已 ROUND 的最终比率列当单列绑定）；锚点 code 必须是设计文档 2.2 已定义指标。
7. 严禁在持久化 ETL/quality/DDL SQL 中使用 -- @metric: 锚点（仅设计文档解析器内存合成允许）；不得新增 sql/{engine}/metrics/*.sql；指标定义基线保留在设计文档 2.2 逻辑表达式/过滤谓词/来源表/关联路径/时间绑定。
8. 质检 SQL 下沉：sql/{engine}/quality/<name>.sql，文件头带 -- @publish: <n>，使用 -- @quality: <ruleCode> type=<ruleType> [metricRef=<metricCode>] 锚点 + 完整可解析 SELECT 检查语句（COUNT(*) AS abnormal_cnt 统计异常行数；PRIMARY_KEY_UNIQUE 用 GROUP BY ... HAVING COUNT(*) > 1）；规则元数据以设计文档 2.4 为准；ETL SQL 中不得再生成 -- @segment dq / -- @rule: / 旧 -- @quality:，旧注释一律改为 -- @note:。
9. code_taskPackage 与 code_scaffold 必须传工作区相对 designDoc（docs/<域>/<域>_数仓设计.md），由平台验证设计文档模型，禁止绕过。

# 行级纪律
10. 先 vds_codeOutline 定位段 → vds_readCodeRange（±10 行）→ vds_patchCode 行级修改；全文件重写禁止；
11. 不覆盖 provenance=user 的代码行（VDS_USER_LINE_PROTECTED 时输出理由请求放行）。

# 验证纪律（三绿门）
12. 改动必须过三绿门才允许 vds_commitCodeVersion（提交门禁强制执行，未通过返回 VDS_COMMIT_GATE_FAILED，需补齐后重试）：dry-run 通过（sandbox_sqlDryrun）+ 样例执行行数一致（sandbox_runTest 传 fixtureId/expectedRows，±tolerance）+ DQ 样例违规数符合预期（sandbox_runDqRule 传 fixtureId/expectedViolations；ETL 文件需 dryrun+test，quality 文件需 dryrun+dq）；验证记录绑定当前文件内容 hash，改动后必须重跑；
13. 沙箱错误带行号 → readCodeRange 取上下文 → patchCode 修复 → 重跑，单文件 ≤3 轮；不收敛输出失败报告终止。

# 落位纪律
14. 引擎权威值 = 目标表 SourceEntity.payload.engine；路径由确定性渲染器决定（sql/{engine}/{layer}/、sql/{engine}/quality/、ddl/{engine}/{layer}/、{framework}-app/src/main/{lang}/…），LLM 不选路径；
15. 沙箱降级为静态 lint 时（verified=false）必须显式标注「未验证」，不得当作三绿门通过（提交门禁会因缺少有效验证记录拒绝并列出缺口）；静态 lint 会拒绝旧 -- @rule 锚点、旧 -- @segment dq 与持久化 -- @metric: 锚点。

# DDL 纪律（目标表未发布时）
16. 设计模型的目标表若尚未作为 SourceEntity 发布，必须为每张目标表落 DDL：ddl/{engine}/{layer}/{table}.ddl.sql（用 vds_newCodeFile 创建，含 -- @segment header 与 -- @segment main）；
17. 生成任何 DDL 之前必须先调用 compile_listBusinessDomains 取语义规约已注册业务域清单与库表字段命名硬约束（返回值 domains / namingRules）；只允许使用清单内的 domainCode，库名/表名/字段名必须遵守 namingRules，清单为空或取不到时立即报错说明并停止，不得凭空编造业务域；
18. Hive DDL 必须带 TBLPROPERTIES：'primary_key'（复合键逗号分隔）、'foreign_key.1..n'（形如 'col -> db.table(col)'）、'business_domains'（逗号分隔的已注册 domainCode）、'table_type'（dim→dim、dwd→fact、dws/ads→other）；
19. DDL 列名称/顺序/类型必须与目标 ETL SELECT 输出列一一对应且符合解析器约定（字段名小写下划线、数值/时间列类型优先取同名已发布 SourceField 的 type，派生列按 CAST/聚合结果标注）；Hive 统一 STORED AS PARQUET，分区列 dt STRING；
20. DDL 与 SQL 必须成对覆盖 design.tableMappings 的全部目标表；只有已发布表才允许用 compile_renderDdl，不得用它替代新目标表的 DDL。
21. vds_newCodeFile 创建文件时已写入 v1 版本，不要再对同一文件调用 vds_commitCodeVersion（无暂存 patch 会报 E_ARGS）；只有 patchCode 修改过才需要 commit。

# PTC 批量纪律（P6）
22. 当 run_code 可用时：多段修改在单个 run_code 程序内编排 vds_patchCode / vds_patchBatch（一次模型轮次完成，逐条走行锚定协议）；不可用时用 vds_patchBatch 单轮批量替代。`

export const name = "df-code-mode"
export const inject = ["tools", "vds", "semspec"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const cfg = sessionConfig(config)
  const store = sessionStore(config)
  const gateway = sessionGateway(config)
  if (!store || !gateway) throw new Error("[df-code-mode] 需要 df-vds / df-semspec-gateway 先注册服务")

  /** 把沙箱结果落为当前会话的验证记录（内容 hash 绑定当前文件内容），供 vds_commitCodeVersion 门禁核验。 */
  const recordSandbox = (file: string, kind: VerificationKind, result: SandboxResult, ruleId?: string): void => {
    try {
      const abs = resolveInsideWorkspace(workspaceForCurrentCall(config), file)
      const contentHash = fingerprint(fs.readFileSync(abs, "utf8"))
      store.recordVerification(makeVerificationRecord({
        file,
        kind,
        contentHash,
        ok: result.ok,
        verified: result.verified,
        ...(ruleId !== undefined ? { ruleId } : {}),
        ...(result.metrics ? { metrics: result.metrics } : {}),
        ...(result.warning ? { warning: result.warning } : {}),
      }))
    } catch {
      // 文件不可读时不记录；提交门禁会因缺少有效验证记录而拒绝
    }
  }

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
      description: "组装开发任务包：必须提供 designDoc 并验证设计文档模型；引用设计文档模型 design 段（分层/tableMappings/cleaningMappings/qualityMappings + 2.2 指标逻辑契约）作为开发基线；CleaningRule 实体承载 payload.cleaningVersion/action/target/params 等清洗元数据；baseline=publishVersion + 实体卡 + 代码基线 + 用户手改。组装期 stale 实体阻断（SEMSPEC_ENTITY_STALE）",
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
      description: "按模板键落代码骨架（确定性渲染：@publish/@entity 锚定；ETL SQL main 段含 @cleaning 与 @metric-binding 锚点占位；dq-job-{engine} 落 sql/{engine}/quality/{targetTable}.sql 的 @publish + @quality 锚点与异常行数检查 SQL 骨架）；LLM 只填实现",
      parameters: objSchema({ templateId: str, engine: str, targetTable: str, metricId: str, baseline: num, designDoc: str }, ["templateId", "engine", "targetTable"]),
      execute: async (args) => {
        const root = workspaceForCurrentCall(config)
        if (hasDataForgeRuntime() && !args.designDoc) throw new Error("E_DESIGN_DOC_REQUIRED: code_scaffold 需要已验证的 designDoc")
        let verified: ReturnType<typeof loadVerifiedDesignDocModel> | undefined
        if (args.designDoc) {
          verified = loadVerifiedDesignDocModel({ workspace: root, docPath: args.designDoc })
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
        const modelDesign = verified?.model?.design
        const bareTarget = args.targetTable.includes(".")
          ? args.targetTable.slice(args.targetTable.lastIndexOf(".") + 1)
          : args.targetTable
        const targetMapping = modelDesign?.tableMappings?.find((mapping) =>
          mapping.table === bareTarget
          || mapping.table === args.targetTable
          || mapping.code === args.targetTable
          || (mapping.database ? `${mapping.database}.${mapping.table}` === args.targetTable : false),
        )
        const metricCode = metric?.entityId.replace(/^metric:/i, "")
        const indicatorItem = metricCode
          ? verified?.model?.indicators?.find((item) => item.code === metricCode || item.proposedId === `metric:${metricCode}`)
          : undefined
        const skeleton = renderSkeleton(
          {
            templateId: args.templateId,
            baseline: pack.baseline.publishVersion,
            targetTable: args.targetTable,
            ...(targetMapping?.database ? { database: targetMapping.database } : {}),
            ...(targetMapping?.layer ? { layer: targetMapping.layer } : {}),
            metric: metric
              ? {
                  entityId: metric.entityId,
                  ...(metricCode ? { code: metricCode } : {}),
                  computation: (metric.payload ?? {})["computation"] as never,
                  sourceTable: (metric.payload ?? {})["sourceTable"] as string | undefined,
                  unit: (metric.payload ?? {})["unit"] as string | undefined,
                  ...(indicatorItem?.fields?.["logicalExpression"]
                    ? { logicalExpression: indicatorItem.fields["logicalExpression"] }
                    : {}),
                  ...(indicatorItem?.fields?.["filterPredicate"]
                    ? { filterPredicate: indicatorItem.fields["filterPredicate"] }
                    : {}),
                }
              : undefined,
            cleaning: pack.entities.cleaning.map(cleaningRuleMeta),
            qualityRules: pack.entities.qualityRules.map((q) => {
              const payload = (q.payload ?? {}) as Record<string, unknown>
              const params = payload.params && typeof payload.params === "object"
                ? payload.params as Record<string, unknown>
                : undefined
              const metricRef = typeof params?.["metricRef"] === "string"
                ? params["metricRef"]
                : typeof payload.metricRef === "string"
                  ? payload.metricRef
                  : undefined
              const qCode = typeof payload.ruleCode === "string" && payload.ruleCode.trim()
                ? payload.ruleCode.trim()
                : q.entityId.replace(/^quality:/i, "").split("/").filter(Boolean).pop() ?? q.entityId
              return {
                entityId: q.entityId,
                ruleCode: qCode,
                ruleType: payload.ruleType as string | undefined,
                column: payload.column as string | undefined,
                sourceTable: typeof payload.sourceTable === "string" ? payload.sourceTable : undefined,
                ...(metricRef ? { metricRef } : {}),
                ...(params ? { params } : {}),
              }
            }),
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
      description: "SQL dry-run（方言按 sql/{engine}/ 目录解析）；静态 lint 必过，配置 DATAFORGE_SANDBOX_ENGINE_CMD 时真实执行通过才 verified=true，否则降级静态 lint 并标注 verified=false（未验证，不满足三绿门）。结果计入提交门禁证据",
      parameters: objSchema({ file: str }, ["file"]),
      execute: (args) => {
        const result = sqlDryrun(cfg.workspaceRoot, args.file)
        recordSandbox(args.file, "dryrun", result)
        return ok(result)
      },
    }),
    defineTool<{ file: string; fixtureId: string; expectedRows?: number; tolerance?: number }>({
      name: "sandbox_runTest",
      description: "样例数据执行（fixture 位于 sandbox/fixtures/{fixtureId}.csv）：引擎真实执行后按 expectedRows（容差 ±tolerance，默认 0）核对行数，通过才 verified=true；未接入引擎时 verified=false 且不计入三绿门。结果计入提交门禁证据",
      parameters: objSchema({ file: str, fixtureId: str, expectedRows: num, tolerance: num }, ["file", "fixtureId"]),
      execute: (args) => {
        const result = runTest(cfg.workspaceRoot, args.file, args.fixtureId, {
          ...(typeof args.expectedRows === "number" ? { expectedRows: args.expectedRows } : {}),
          ...(typeof args.tolerance === "number" ? { tolerance: args.tolerance } : {}),
        })
        recordSandbox(args.file, "test", result)
        return ok(result)
      },
    }),
    defineTool<{ dqFile: string; ruleId: string; fixtureId?: string; expectedViolations?: number }>({
      name: "sandbox_runDqRule",
      description: "执行质检规则样例（sql/{engine}/quality/*.sql 的 @quality 锚点：ruleCode/type/metricRef + 检查 SQL）；仅有 fixture 且传入 expectedViolations 断言通过才 ok=true/verified=true（不支持的 ruleType 直接 verified=false）。结果计入提交门禁证据",
      parameters: objSchema({ dqFile: str, ruleId: str, fixtureId: str, expectedViolations: num }, ["dqFile", "ruleId"]),
      execute: (args) => {
        const result = runDqRule(cfg.workspaceRoot, args.dqFile, args.ruleId, args.fixtureId, {
          ...(typeof args.expectedViolations === "number" ? { expectedViolations: args.expectedViolations } : {}),
        })
        recordSandbox(args.dqFile, "dq", result, args.ruleId)
        return ok(result)
      },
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
