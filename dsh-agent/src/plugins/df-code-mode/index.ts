/** df-code-mode 插件壳：code 工具组 + 系统提示词（02 §9）+ 任务包组装器（02 §4）+ 沙箱工具（§3.3）。
 *
 * 边界（02 §1 硬约束）：markdown 文档对本模式物理不可读（df-vds 白名单）；
 * 语义规约只读面 + 复合工具（df-semspec-gateway 白名单）；写面端点无工具入口。
 */
import { runDqRule, runTest, sqlDryrun, engineOf, type SandboxResult } from "../../core/code/sandbox"
import { makeVerificationRecord, type VerificationKind } from "../../core/code/verification"
import { fingerprint } from "../../core/vds/fingerprint"
import { renderSkeleton } from "../../core/code/templates"
import { bareTableOf, deriveDependencies } from "../../core/code/dependencies"
import { buildTaskPackage, cleaningRuleMeta } from "../../core/code/task-package"
import { COMMON_CODE_PROMPT, buildEngineGuidance, resolveEngineVariant } from "../../core/code/engine-specs"
import { buildDesignDelta } from "../../core/code/delta"
import { buildIncrementalPlan, type IncrementalExpectedCleaning, type IncrementalExpectedQuality } from "../../core/code/incremental"
import { defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionConfig, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../runtime/session-runtime"
import type { Engine } from "../../sdk/workspace"
import { ToolFailure } from "../../shared/errors"
import { isCodeAgent } from "../../sdk/mode"
import { hasDataForgeRuntime, sessionContextForAgent } from "../../sdk/session-context"
import { resolveInsideWorkspace } from "../../shared/workspace-paths"
import { loadVerifiedDesignDocModel } from "../../core/design-doc-model/store"
import { runtimeFor } from "../../runtime/session-runtime"
import fs from "node:fs"

/** 公共规范常驻；引擎专属片段由 code_taskPackage / code_scaffold 的 engineGuidance 动态注入。 */
const CODE_SYSTEM_PROMPT = COMMON_CODE_PROMPT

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
      description: "组装开发任务包：必须提供 designDoc 并验证设计文档模型；引用设计文档模型 design 段（分层/tableMappings/cleaningMappings/qualityMappings + 2.2 指标逻辑契约）作为开发基线；CleaningRule 实体承载 payload.cleaningVersion/action/target/params 等清洗元数据；baseline=publishVersion + 实体卡 + 代码基线 + 用户手改。返回 delta（设计模型新增/变更/移除的指标/清洗/质检/交付对象/受影响目标表，用于增量开发）与 engineGuidance（按目标表权威引擎动态注入的引擎专属规范片段）。组装期 stale 实体阻断（SEMSPEC_ENTITY_STALE）",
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
        const delta = buildDesignDelta(verified?.model)
        const tableIdBare = args.tableId ? bareTableOf(args.tableId) : ""
        const mappedEngine = tableIdBare
          ? modelDesign?.tableMappings?.find((mapping) =>
              bareTableOf(mapping.table) === tableIdBare
              || (mapping.database ? `${mapping.database}.${mapping.table}` === args.tableId : false),
            )?.engine
          : modelDesign?.tableMappings?.find((mapping) => String(mapping.engine ?? "").trim())?.engine
        const taskEngine = String(pack.engine ?? "").trim() || String(mappedEngine ?? "").trim()
        const engineGuidance = buildEngineGuidance(taskEngine)
        const warnings = [...pack.warnings]
        if (!engineGuidance && taskEngine) {
          warnings.push(`引擎 ${taskEngine} 暂无专属规范片段（engineGuidance 未注入），请按目标引擎语法与集群配置执行`)
        }
        return ok({
          ...pack,
          warnings,
          designDocModel: verified?.model,
          design: modelDesign,
          delta,
          ...(engineGuidance ? { engineGuidance } : {}),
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
      datasource?: string
    }>({
      name: "code_scaffold",
      description: "按模板键落代码骨架（确定性渲染：顶部输出 v2 调度代码头（@备注/@引擎/@依赖/@程序参数/@数据源，不含 @数仓），随后 @publish/@entity 锚点；JVM 按目标表落 com/dataforge/{layer}/{domain}/job/{TablePascal}Job 并含 package/main；ETL SQL main 段含 @cleaning 与 @metric-binding 锚点占位；dq-job-{engine} 落 sql/{engine}/quality/{targetTable}.sql，包含 dt 分区过滤的 @quality 检查 SQL 骨架；不生成 DDL）；既存文件不覆盖，返回 incrementalPlan（期望/已有/缺失的 @cleaning/@metric-binding/@quality 锚点、建议锚点文本与插入行、actions 与 upToDate）；返回 engineGuidance（按当前模板变体 SQL/JVM/Python 与权威引擎注入的引擎专属规范）；LLM 只填实现/按 incrementalPlan 增量补锚点",
      parameters: objSchema({ templateId: str, engine: str, targetTable: str, metricId: str, baseline: num, designDoc: str, datasource: str }, ["templateId", "engine", "targetTable"]),
      execute: async (args, exec) => {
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
        const scaffoldWarnings: string[] = []
        // 引擎一致性：目标表 SourceEntity.payload.engine 与 scaffold engine 不一致直接拒绝
        const targetEntity = pack.entities.tables.find((table) => {
          const id = table.entityId
          return id === args.targetTable
            || id === bareTarget
            || id.split("/").pop() === bareTarget
            || id.split(":").pop() === bareTarget
        })
        const entityEngine = targetEntity ? String((targetEntity.payload ?? {})["engine"] ?? "").trim() : ""
        const mappingEngine = String(targetMapping?.engine ?? "").trim()
        if (mappingEngine && entityEngine && mappingEngine !== entityEngine) {
          throw new ToolFailure(
            "E_ENGINE_MISMATCH",
            `目标表 ${targetEntity?.entityId ?? args.targetTable} 在 tableMappings 中声明引擎 ${mappingEngine}，与已发布表引擎 ${entityEngine} 不一致`,
          )
        }
        const requestedEngine = String(args.engine ?? "").trim()
        // 无 designDoc 的独立/测试调用不因 mock 表引擎而阻断落位验证
        const expectedEngine = mappingEngine || (args.designDoc ? entityEngine : "")
        const effectiveEngine = requestedEngine || expectedEngine || String(pack.engine ?? "").trim()
        if (!effectiveEngine) {
          throw new ToolFailure("E_ENGINE_REQUIRED", `目标表 ${args.targetTable} 缺少引擎：请传入 engine 或发布目标表 engine 元数据`)
        }
        if (expectedEngine && effectiveEngine !== expectedEngine) {
          throw new ToolFailure(
            "E_ENGINE_MISMATCH",
            `目标表 ${targetEntity?.entityId ?? args.targetTable} 的引擎为 ${expectedEngine}，与 code_scaffold engine=${effectiveEngine} 不一致`,
          )
        }
        // 会话上下文：数据源 / 项目编码 / 部署环境（缺失不编造）
        let sessionContext: ReturnType<typeof sessionContextForAgent> | undefined
        try {
          sessionContext = sessionContextForAgent(exec?.agent)
        } catch (error) {
          // 未绑定上下文（独立宿主/测试）可降级；非法上下文必须 fail closed
          if (error instanceof ToolFailure && /E_SESSION_CONTEXT_(?:UNAVAILABLE|MISSING)/.test(error.message)) {
            sessionContext = undefined
          } else {
            throw error
          }
        }
        const rawDatasource = ((args.datasource ?? "").trim() || sessionContext?.datasource?.name?.trim() || "").trim()
        const datasource = /\s/.test(rawDatasource) ? undefined : rawDatasource || undefined
        if (rawDatasource && !datasource) {
          scaffoldWarnings.push(`@数据源 "${rawDatasource}" 含空白字符，已按缺失处理；请填写调度系统已注册的精确数据源名`)
        }
        // @依赖：从设计表来源 / 血缘推导上游表，匹配工作区产物后拼完整任务名
        const upstreamTables = new Set<string>()
        for (const source of targetMapping?.sources ?? []) {
          if (String(source ?? "").trim()) upstreamTables.add(String(source).trim())
        }
        const targetBare = bareTableOf(args.targetTable)
        for (const edge of pack.entities.lineage ?? []) {
          const payload = (edge.payload ?? {}) as Record<string, unknown>
          const downstream = String(payload["downstreamTable"] ?? "")
          const upstream = String(payload["upstreamTable"] ?? "")
          if (downstream && upstream && bareTableOf(downstream) === targetBare) upstreamTables.add(upstream)
        }
        const derivedDeps = deriveDependencies({
          workspaceRoot: root,
          upstreamTables: [...upstreamTables],
          targetTable: args.targetTable,
          ...(sessionContext?.projectCode ? { projectCode: sessionContext.projectCode } : {}),
          ...(sessionContext?.deployEnv ? { deployEnv: sessionContext.deployEnv } : {}),
        })
        if (derivedDeps.unresolved.length > 0) {
          scaffoldWarnings.push(
            `@依赖 无法解析上游任务：${derivedDeps.unresolved.join("、")}${derivedDeps.reason ? `（${derivedDeps.reason}）` : ""}；请按实际上游作业补全，勿编造任务名`,
          )
        }
        const cleaningMetas = pack.entities.cleaning.map(cleaningRuleMeta)
        const qualityMetas = pack.entities.qualityRules.map((q) => {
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
        })
        const skeleton = renderSkeleton(
          {
            templateId: args.templateId,
            baseline: pack.baseline.publishVersion,
            targetTable: args.targetTable,
            ...(targetMapping?.database ? { database: targetMapping.database } : {}),
            ...(targetMapping?.layer ? { layer: targetMapping.layer } : {}),
            ...(datasource ? { datasource } : {}),
            ...(derivedDeps.dependencies.length > 0 ? { dependencies: derivedDeps.dependencies } : {}),
            programArgs: ["--dt ${dt}"],
            metric: metric
              ? {
                  entityId: metric.entityId,
                  ...(metricCode ? { code: metricCode } : {}),
                  computation: (metric.payload ?? {})["computation"] as never,
                  sourceTable: (metric.payload ?? {})["sourceTable"] as string | undefined,
                  unit: (metric.payload ?? {})["unit"] as string | undefined,
                  ...(indicatorItem?.fields?.["definition"] || indicatorItem?.fields?.["caliber"]
                    ? { definition: indicatorItem.fields["definition"] || indicatorItem.fields["caliber"] }
                    : {}),
                  ...(indicatorItem?.fields?.["sliceableBy"]
                    ? { drillable: String(indicatorItem.fields["sliceableBy"]).split(/[、,，;；\n]+/).map(item => item.trim()).filter(Boolean) }
                    : {}),
                  ...(indicatorItem?.fields?.["timeBinding"] || indicatorItem?.fields?.["eventTimeField"] || indicatorItem?.fields?.["timeGrain"]
                    ? {
                        metricTime: {
                          ...(indicatorItem.fields["eventTimeField"]
                            ? { field: String(indicatorItem.fields["eventTimeField"]).split("/").pop() }
                            : {}),
                          ...(indicatorItem.fields["timeGrain"] ? { grain: indicatorItem.fields["timeGrain"] } : {}),
                          ...(indicatorItem.fields["eventTimeRole"] ? { role: indicatorItem.fields["eventTimeRole"] } : {}),
                          ...(indicatorItem.fields["timezone"] ? { timezone: indicatorItem.fields["timezone"] } : {}),
                          ...(indicatorItem.fields["alignment"] ? { alignment: indicatorItem.fields["alignment"] } : {}),
                          ...(indicatorItem.fields["timeRequiredFilter"] ? { requiredFilter: /^true$/i.test(indicatorItem.fields["timeRequiredFilter"]) } : {}),
                        },
                      }
                    : {}),
                }
              : undefined,
            cleaning: cleaningMetas,
            qualityRules: qualityMetas,
          },
          effectiveEngine as Engine,
        )
        const engineGuidance = buildEngineGuidance(
          effectiveEngine,
          resolveEngineVariant(args.templateId, skeleton.file),
        )
        if (skeleton.file.endsWith(".sql") && !datasource) {
          scaffoldWarnings.push("@数据源 缺失：SQL 任务必须在代码头 @数据源 填写调度系统已注册的数据源名称，请从上下文确认或报告缺口，禁止编造")
        }
        const abs = resolveInsideWorkspace(workspaceForCurrentCall(config), skeleton.file)
        if (fs.existsSync(abs)) {
          // 既有文件：返回基线信息与增量计划，不覆盖（增量走 patchCode）
          const existingContent = fs.readFileSync(abs, "utf8")
          const artifactKind: "etl" | "quality" = args.templateId.startsWith("dq-job")
            || /^sql\/[^/]+\/quality\//.test(skeleton.file.replaceAll("\\", "/"))
            ? "quality"
            : "etl"
          const expectedMetricCodes = new Set<string>()
          for (const code of targetMapping?.materializes ?? []) {
            if (String(code ?? "").trim()) expectedMetricCodes.add(String(code).trim())
          }
          if (metricCode) expectedMetricCodes.add(metricCode)
          if (!targetMapping) {
            for (const item of pack.entities.metrics) {
              const payload = (item.payload ?? {}) as Record<string, unknown>
              const src = typeof payload["sourceTable"] === "string" ? payload["sourceTable"] : ""
              if (!src || bareTableOf(src) === targetBare) {
                expectedMetricCodes.add(item.entityId.replace(/^metric:/i, ""))
              }
            }
          }
          const expectedCleaning: IncrementalExpectedCleaning[] = cleaningMetas.map((rule) => ({
            code: rule.ruleCode,
            ...(rule.action ? { action: rule.action } : {}),
            ...(rule.cleaningVersion ? { cleaningVersion: rule.cleaningVersion } : {}),
            ...(rule.target?.fields?.[0]
              ? { targetField: rule.target.fields[0].split("/").filter(Boolean).pop() }
              : {}),
            ...(rule.params ? { params: rule.params } : {}),
            ...(rule.executionOrder !== undefined ? { executionOrder: rule.executionOrder } : {}),
          }))
          const expectedQuality: IncrementalExpectedQuality[] = qualityMetas.map((rule) => ({
            code: rule.ruleCode,
            ...(rule.ruleType ? { type: rule.ruleType.toUpperCase().replace(/[-\s]+/g, "_") } : {}),
            ...(rule.sourceTable ? { targetTable: rule.sourceTable } : {}),
            ...(rule.column ? { column: rule.column } : {}),
            ...(rule.metricRef ? { metricRef: rule.metricRef } : {}),
          }))
          for (const mapping of modelDesign?.qualityMappings ?? []) {
            const mappedTable = bareTableOf(mapping.targetTable ?? "")
            if (mappedTable && mappedTable !== bareTableOf(bareTarget)) continue
            const code = String(mapping.ruleCode ?? mapping.code ?? "").trim()
            if (!code || expectedQuality.some((item) => item.code.toLowerCase() === code.toLowerCase())) continue
            const qualityItem = verified?.model?.qualityRules?.find(item => item.code === code)
            expectedQuality.push({
              code,
              ...(mapping.ruleType ? { type: String(mapping.ruleType).toUpperCase().replace(/[-\s]+/g, "_") } : {}),
              ...(mapping.targetTable ? { targetTable: mapping.targetTable } : {}),
              ...(mapping.targetField ? { column: String(mapping.targetField).split(/[、,，]/)[0]?.trim() } : {}),
              ...((qualityItem?.fields?.metricRef || mapping.metricRef)
                ? { metricRef: qualityItem?.fields?.metricRef || mapping.metricRef }
                : {}),
            })
          }
          const incrementalPlan = buildIncrementalPlan({
            file: skeleton.file,
            content: existingContent,
            artifactKind,
            metrics: [...expectedMetricCodes].map((code) => ({ code })),
            cleaning: expectedCleaning,
            quality: expectedQuality,
          })
          return ok({
            file: skeleton.file,
            existed: true,
            baseline: pack.baseline.publishVersion,
            ...(engineGuidance ? { engineGuidance } : {}),
            incrementalPlan,
            ...(scaffoldWarnings.length > 0 ? { warnings: scaffoldWarnings } : {}),
          })
        }
        store.newCodeFile(skeleton.file, skeleton.content, { author: "agent" })
        return ok({
          file: skeleton.file,
          existed: false,
          templateId: skeleton.templateId,
          engine: effectiveEngine,
          ...(engineGuidance ? { engineGuidance } : {}),
          ...(scaffoldWarnings.length > 0 ? { warnings: scaffoldWarnings } : {}),
        })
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
