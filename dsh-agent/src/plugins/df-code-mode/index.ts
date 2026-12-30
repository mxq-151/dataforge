/** df-code-mode 插件壳：code 工具组 + 系统提示词（02 §9）+ 任务包组装器（02 §4）+ 沙箱工具（§3.3）。
 *
 * 边界（02 §1 硬约束）：markdown 文档对本模式物理不可读（df-vds 白名单）；
 * 语义规约只读面 + 复合工具（df-semspec-gateway 白名单）；写面端点无工具入口。
 */
import { runDqRule, runTest, sqlDryrun, engineOf, type SandboxResult } from "../../core/code/sandbox"
import { makeVerificationRecord, type VerificationKind } from "../../core/code/verification"
import { fingerprint } from "../../core/vds/fingerprint"
import { renderSkeleton, type QualityRuleSkeletonInput } from "../../core/code/templates"
import { parseSchedulingHeader } from "../../core/code/scheduling-header"
import { bareTableOf, deriveDependencies } from "../../core/code/dependencies"
import { buildTaskPackage, cleaningRuleMeta, type CleaningRuleMeta } from "../../core/code/task-package"
import { COMMON_CODE_PROMPT, buildEngineGuidance, resolveEngineVariant } from "../../core/code/engine-specs"
import { buildDesignDelta } from "../../core/code/delta"
import { buildIncrementalPlan, type IncrementalExpectedCleaning, type IncrementalExpectedQuality } from "../../core/code/incremental"
import { collectCorpusWorkspace, summarizeCorpusPrecheck } from "../../core/code/corpus-precheck"
import { arrayOf, defineTool, lineRange, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionConfig, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../runtime/session-runtime"
import { isQualitySqlPath, layerPrefixOfTable, normalizeLayerCode, type Engine } from "../../sdk/workspace"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { designDocPathInfo } from "@dataforge/contracts/design-doc-model/path"
import { isCodeAgent } from "../../sdk/mode"
import { hasDataForgeRuntime, sessionContextForAgent } from "../../sdk/session-context"
import { resolveInsideWorkspace } from "../../shared/workspace-paths"
import {
  DesignDocModelError,
  loadPreviousDesignDocModel,
  readDesignDocDocument,
} from "../../core/design-doc-model/store"
import { normalizeCleaningAction, type DesignDocModel, type WarehouseDesign } from "@dataforge/contracts"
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
      description: "组装开发任务包：校验 designDoc，返回 baseline、实体卡、代码基线、用户手改、delta 与 engineGuidance；stale 实体阻断",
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
        const designSource = args.designDoc ? loadDesignDoc(root, args.designDoc) : undefined
        const designDocModel = designSource?.model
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
        const modelDesign = designOfModel(designDocModel)
        const hasDeliveries = (designDocModel?.deliveryObjects ?? []).length > 0
        if (designDocModel && hasDeliveries && !(modelDesign?.tableMappings?.length)) {
          throw new Error("E_DESIGN_MISSING: 设计文档模型有交付对象但缺少 design.tableMappings；请先在 docs 轮执行 docs_designDoc operation=design 定义分层与物理表映射")
        }
        const previousModel = designSource
          ? loadPreviousDesignDocModel(store, args.designDoc!, designSource.document)
          : null
        const delta = buildDesignDelta(designDocModel ?? null, previousModel)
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
        const tableSchemas = pack.tableSchemas ?? []
        for (const mapping of modelDesign?.tableMappings ?? []) {
          if (mapping.layer === "ods") continue
          const bare = bareTableOf(mapping.table)
          if (!tableSchemas.some(schema => schema.table === bare)) {
            warnings.push(`目标表 ${mapping.database ? `${mapping.database}.` : ""}${mapping.table} 缺少目标表 DDL（ddl/<engine>/<db>/<table>.sql）：tableSchemas 无法提供列清单/主键/分区，请先在 docs 侧补齐 DDL`)
          }
        }
        return ok({
          ...pack,
          warnings,
          designDocModel,
          design: modelDesign,
          delta,
          tableSchemas,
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
      description: "按模板键落代码骨架（新文件落 v1，含 v2 调度代码头与 @cleaning/@metric/@quality 占位；既有文件不覆盖，返回 incrementalPlan 与 engineGuidance）",
      parameters: objSchema({ templateId: str, engine: str, targetTable: str, metricId: str, baseline: num, designDoc: str, datasource: str }, ["templateId", "engine", "targetTable"]),
      execute: async (args, exec) => {
        const root = workspaceForCurrentCall(config)
        if (hasDataForgeRuntime() && !args.designDoc) throw new Error("E_DESIGN_DOC_REQUIRED: code_scaffold 需要已验证的 designDoc")
        const designDocModel = args.designDoc ? loadDesignDoc(root, args.designDoc).model : undefined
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
        const modelDesign = designOfModel(designDocModel)
        const bareTarget = args.targetTable.includes(".")
          ? args.targetTable.slice(args.targetTable.lastIndexOf(".") + 1)
          : args.targetTable
        const targetMapping = modelDesign?.tableMappings?.find((mapping) =>
          mapping.table === bareTarget
          || mapping.table === args.targetTable
          || mapping.code === args.targetTable
          || (mapping.database ? `${mapping.database}.${mapping.table}` === args.targetTable : false),
        )
        // 库/分层一致性：路径库目录、表名层前缀、tableMappings.layer、@layer、@entity 必须一致。
        const targetDbPrefix = args.targetTable.includes(".")
          ? args.targetTable.slice(0, args.targetTable.lastIndexOf(".")).trim()
          : undefined
        if (targetMapping?.database && targetDbPrefix && targetMapping.database.toLowerCase() !== targetDbPrefix.toLowerCase()) {
          throw new ToolFailure(
            "E_DATABASE_MISMATCH",
            `目标表 ${args.targetTable} 的库前缀（${targetDbPrefix}）与 tableMappings.database（${targetMapping.database}）不一致`,
          )
        }
        const tablePrefixLayer = layerPrefixOfTable(bareTarget)
        const mappingLayer = targetMapping?.layer === undefined ? undefined : normalizeLayerCode(targetMapping.layer)
        if (targetMapping?.layer && !mappingLayer) {
          throw new ToolFailure(
            "E_LAYER_MISMATCH",
            `目标表 ${bareTarget} 在 tableMappings 中声明 layer=${targetMapping.layer} 非法（只允许 ods/dim/dwd/dws/ads/dqc/tmp）`,
          )
        }
        if (mappingLayer && tablePrefixLayer && mappingLayer !== tablePrefixLayer) {
          throw new ToolFailure(
            "E_LAYER_MISMATCH",
            `目标表 ${bareTarget} 的表名层前缀（${tablePrefixLayer}）与 tableMappings.layer（${mappingLayer}）不一致；SQL 路径层目录、表名层前缀与 @layer 必须一致`,
          )
        }
        const metricCode = metric?.entityId.replace(/^metric:/i, "")
        const indicatorItem = metricCode
          ? designDocModel?.indicators?.find((item) => item.code === metricCode)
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
        const targetEntityPayload = (targetEntity?.payload ?? {}) as Record<string, unknown>
        const entityDatabase = String(targetEntityPayload["database"] ?? targetEntityPayload["rawDb"] ?? "").trim()
        const resolvedDatabase = targetMapping?.database?.trim() || targetDbPrefix?.trim() || entityDatabase
        if (resolvedDatabase) {
          for (const candidate of [targetMapping?.database, targetDbPrefix, entityDatabase]) {
            const value = String(candidate ?? "").trim()
            if (value && value.toLowerCase() !== resolvedDatabase.toLowerCase()) {
              throw new ToolFailure(
                "E_DATABASE_MISMATCH",
                `目标表 ${bareTarget} 的库名来源不一致（tableMappings.database=${targetMapping?.database ?? "-"}，目标表库前缀=${targetDbPrefix ?? "-"}，已发布表库=${entityDatabase || "-"}）`,
              )
            }
          }
        }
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
        // @依赖：ETL 从设计表来源/血缘推导上游表；质检 SQL 依赖被检表自身的 ETL 产物任务
        const isQualityJob = args.templateId.startsWith("dq-job")
        const upstreamTables = new Set<string>()
        const targetBare = bareTableOf(args.targetTable)
        if (isQualityJob) {
          if (String(args.targetTable ?? "").trim()) upstreamTables.add(String(args.targetTable).trim())
        } else {
          for (const source of targetMapping?.sources ?? []) {
            if (String(source ?? "").trim()) upstreamTables.add(String(source).trim())
          }
          for (const edge of pack.entities.lineage ?? []) {
            const payload = (edge.payload ?? {}) as Record<string, unknown>
            const downstream = String(payload["downstreamTable"] ?? "")
            const upstream = String(payload["upstreamTable"] ?? "")
            if (downstream && upstream && bareTableOf(downstream) === targetBare) upstreamTables.add(upstream)
          }
        }
        const derivedDeps = deriveDependencies({
          workspaceRoot: root,
          upstreamTables: [...upstreamTables],
          ...(isQualityJob ? {} : { targetTable: args.targetTable }),
          ...(sessionContext?.projectCode ? { projectCode: sessionContext.projectCode } : {}),
          ...(sessionContext?.deployEnv ? { deployEnv: sessionContext.deployEnv } : {}),
        })
        if (derivedDeps.unresolved.length > 0) {
          scaffoldWarnings.push(
            `@依赖 无法解析${isQualityJob ? "被检表 ETL 任务" : "上游任务"}：${derivedDeps.unresolved.join("、")}${derivedDeps.reason ? `（${derivedDeps.reason}）` : ""}；请按实际上游作业补全，勿编造任务名`,
          )
        }
        const parseJsonParams = (raw: unknown): Record<string, unknown> | undefined => {
          if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>
          if (typeof raw === "string" && raw.trim()) {
            try {
              const parsed = JSON.parse(raw) as unknown
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
            } catch {
              // 非法 JSON 由 docs preflight 拦截；此处按无参数处理
            }
          }
          return undefined
        }
        // 设计文档 2.3 清洗物理映射是 action/target/version/params 的权威来源；已发布 CleaningRule 资产仅作兜底。
        const designCleaningMetas: CleaningRuleMeta[] = (modelDesign?.cleaningMappings ?? [])
          .filter((mapping) => {
            const mapped = bareTableOf(mapping.targetTable ?? "")
            return !mapped || mapped === targetBare
          })
          .map((mapping) => {
            const rule = designDocModel?.cleaningRules?.find(item => item.code === mapping.ruleCode)
            const fields = rule?.fields ?? {}
            const actionRaw = String(mapping.action ?? fields.action ?? fields.phase ?? "").trim()
            const action = actionRaw ? (normalizeCleaningAction(actionRaw) || actionRaw) : ""
            const target = String(mapping.target ?? "").trim()
            const isRow = action === "filter-rows" || action === "dedupe" || target === "row"
            const params = parseJsonParams(mapping.params)
            return {
              entityId: `cleaning:${mapping.ruleCode}`,
              ruleCode: mapping.ruleCode,
              ...(rule?.name ? { name: rule.name } : {}),
              ...(action ? { action } : {}),
              ...(mapping.version ? { cleaningVersion: mapping.version } : {}),
              ...(mapping.sourceTable ? { sourceTable: mapping.sourceTable } : {}),
              target: { level: isRow ? "row" : "field", ...(target && !isRow ? { fields: [target] } : {}) },
              ...(params ? { params } : {}),
              ...(fields.remark ? { remark: String(fields.remark) } : {}),
            }
          })
        const cleaningMetas = (() => {
          const merged = new Map<string, CleaningRuleMeta>()
          for (const meta of pack.entities.cleaning.map(cleaningRuleMeta)) merged.set(meta.ruleCode.toLowerCase(), meta)
          for (const meta of designCleaningMetas) merged.set(meta.ruleCode.toLowerCase(), meta)
          return [...merged.values()]
        })()
        const publishedQualityMetas: QualityRuleSkeletonInput[] = pack.entities.qualityRules.map((q) => {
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
        // 设计文档 2.4 质检物理映射是 ruleType/targetField/params 的权威来源；已发布 QualityRule 资产仅作兜底。
        const designQualityMetas: QualityRuleSkeletonInput[] = (modelDesign?.qualityMappings ?? [])
          .filter((mapping) => {
            const mapped = bareTableOf(mapping.targetTable ?? "")
            return !mapped || mapped === targetBare
          })
          .map((mapping) => {
            const rule = designDocModel?.qualityRules?.find(item => item.code === mapping.ruleCode)
            const fields = rule?.fields ?? {}
            const params = parseJsonParams(mapping.params)
            const column = mapping.targetField ? String(mapping.targetField).split(/[、,，]/)[0]?.trim() : undefined
            return {
              entityId: `quality:${mapping.ruleCode}`,
              ruleCode: mapping.ruleCode,
              ...(mapping.ruleType ? { ruleType: mapping.ruleType } : {}),
              ...(column ? { column } : {}),
              ...(mapping.targetTable ? { sourceTable: mapping.targetTable } : {}),
              ...(fields.metricRef ? { metricRef: String(fields.metricRef) } : {}),
              ...(params ? { params } : {}),
            }
          })
        const qualityMetas = (() => {
          const merged = new Map<string, QualityRuleSkeletonInput>()
          for (const meta of publishedQualityMetas) merged.set((meta.ruleCode ?? meta.entityId).toLowerCase(), meta)
          for (const meta of designQualityMetas) merged.set((meta.ruleCode ?? meta.entityId).toLowerCase(), meta)
          return [...merged.values()]
        })()
        const targetSchema = (pack.tableSchemas ?? []).find(schema => schema.table === targetBare)
        const mappedTarget = (modelDesign?.tableMappings ?? []).some(mapping => bareTableOf(mapping.table) === targetBare)
        if (!targetSchema && mappedTarget) {
          scaffoldWarnings.push(`目标表 ${args.targetTable} 缺少目标表 DDL（ddl/<engine>/<db>/<table>.sql）：无法核对列清单/主键/分区，请先在 docs 侧补齐 DDL 再对齐输出列`)
        }
        const metricTimeBinding = metricCode
          ? (modelDesign?.metricTimeBindings ?? []).find(binding => binding.metricCode === metricCode)
          : undefined
        const legacyTimeBinding = indicatorItem?.fields?.["timeBinding"] || indicatorItem?.fields?.["eventTimeField"] || indicatorItem?.fields?.["timeGrain"]
        const metricTime = metricTimeBinding
          ? {
              field: metricTimeBinding.field,
              grain: metricTimeBinding.grain,
              role: metricTimeBinding.role,
              requiredFilter: metricTimeBinding.requiredFilter,
            }
          : legacyTimeBinding
            ? {
                ...(indicatorItem?.fields?.["eventTimeField"]
                  ? { field: String(indicatorItem.fields["eventTimeField"]).split("/").pop() }
                  : {}),
                ...(indicatorItem?.fields?.["timeGrain"] ? { grain: indicatorItem.fields["timeGrain"] } : {}),
                ...(indicatorItem?.fields?.["eventTimeRole"] ? { role: indicatorItem.fields["eventTimeRole"] } : {}),
                ...(indicatorItem?.fields?.["timeRequiredFilter"] ? { requiredFilter: /^true$/i.test(indicatorItem.fields["timeRequiredFilter"]) } : {}),
              }
            : undefined
        if (metric && !metricTime) {
          scaffoldWarnings.push(`指标 ${metricCode ?? metric.entityId} 缺少 2.2 指标时间绑定：@metric-time 4 键保留占位符，请先在设计文档 2.2 声明或按设计证据补齐，禁止臆造时间角色`)
        }
        const skeleton = renderSkeleton(
          {
            templateId: args.templateId,
            baseline: pack.baseline.publishVersion,
            targetTable: args.targetTable,
            ...(targetSchema?.columns?.length ? { targetColumns: targetSchema.columns } : {}),
            ...(args.templateId.startsWith("dq-job")
              ? (targetMapping?.database ? { database: targetMapping.database } : {})
              : resolvedDatabase ? { database: resolvedDatabase } : {}),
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
                  ...(metricTime ? { metricTime } : {}),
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
          const existingHeaderDependency = (parseSchedulingHeader(existingContent).fields["依赖"] ?? "").trim()
          if (derivedDeps.dependencies.length > 0 && (!existingHeaderDependency || existingHeaderDependency === "无")) {
            const lines = existingContent.split(/\r?\n/)
            const depLineIndex = lines.findIndex((line, index) => index < 20 && /@依赖\s*[:：]/.test(line))
            const depLine = depLineIndex >= 0 ? `第 ${depLineIndex + 1} 行` : "代码头 @依赖 行"
            scaffoldWarnings.push(
              `代码头 @依赖 当前为「${existingHeaderDependency || "空"}」，但已从设计来源推导出前置任务：${derivedDeps.dependencies.join(",")}；请用 vds_patchCode 把${depLine}的 @依赖 值改为「${derivedDeps.dependencies.join(",")}」，保持其余字段与顺序不变`,
            )
          }
          const artifactKind: "etl" | "quality" = args.templateId.startsWith("dq-job")
            || isQualitySqlPath(skeleton.file)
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
            code: rule.ruleCode ?? rule.entityId.replace(/^quality:/i, ""),
            ...(rule.ruleType ? { type: rule.ruleType.toUpperCase().replace(/[-\s]+/g, "_") } : {}),
            ...(rule.sourceTable ? { targetTable: rule.sourceTable } : {}),
            ...(rule.column ? { column: rule.column } : {}),
            ...(rule.metricRef ? { metricRef: rule.metricRef } : {}),
          }))
          for (const mapping of modelDesign?.qualityMappings ?? []) {
            const mappedTable = bareTableOf(mapping.targetTable ?? "")
            if (mappedTable && mappedTable !== bareTableOf(bareTarget)) continue
            const code = String(mapping.ruleCode ?? "").trim()
            if (!code || expectedQuality.some((item) => item.code.toLowerCase() === code.toLowerCase())) continue
            const qualityItem = designDocModel?.qualityRules?.find(item => item.code === code)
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
            ...(derivedDeps.dependencies.length > 0 ? { dependencies: derivedDeps.dependencies } : {}),
            ...(scaffoldWarnings.length > 0 ? { warnings: scaffoldWarnings } : {}),
          })
        }
        // 脚手架为确定性模板（含 TODO/占位），由后续 patchCode 与提交门禁执行落盘前规范校验。
        store.newCodeFile(skeleton.file, skeleton.content, { author: "agent", skipSpecValidation: true })
        return ok({
          file: skeleton.file,
          existed: false,
          templateId: skeleton.templateId,
          engine: effectiveEngine,
          ...(engineGuidance ? { engineGuidance } : {}),
          ...(derivedDeps.dependencies.length > 0 ? { dependencies: derivedDeps.dependencies } : {}),
          ...(scaffoldWarnings.length > 0 ? { warnings: scaffoldWarnings } : {}),
        })
      },
    }),
    // ── 沙箱（02 §3.3）────────────────────────────────────────────
    defineTool<{ file: string }>({
      name: "sandbox_sqlDryrun",
      description: "SQL dry-run（静态 lint + 可选引擎执行）；结果计入提交门禁证据",
      parameters: objSchema({ file: str }, ["file"]),
      execute: (args) => {
        const result = sqlDryrun(cfg.workspaceRoot, args.file)
        recordSandbox(args.file, "dryrun", result)
        return ok(result)
      },
    }),
    defineTool<{ file: string; fixtureId: string; expectedRows?: number; tolerance?: number }>({
      name: "sandbox_runTest",
      description: "样例执行核对行数（fixtureId/expectedRows±tolerance）；结果计入提交门禁证据",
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
      description: "质检规则样例执行（fixtureId/expectedViolations 断言）；结果计入提交门禁证据",
      parameters: objSchema({ dqFile: str, ruleId: str, fixtureId: str, expectedViolations: num }, ["dqFile", "ruleId"]),
      execute: (args) => {
        const result = runDqRule(cfg.workspaceRoot, args.dqFile, args.ruleId, args.fixtureId, {
          ...(typeof args.expectedViolations === "number" ? { expectedViolations: args.expectedViolations } : {}),
        })
        recordSandbox(args.dqFile, "dq", result, args.ruleId)
        return ok(result)
      },
    }),
    defineTool<{ paths?: string[]; designDocPath?: string; filePath?: string; maxDetails?: number }>({
      name: "sandbox_corpusPrecheck",
      description: "工作区语料预检（后端权威 dry-run，只读不落库）：收集 docs/ddl/sql/functions 语料并返回按错误码/文件聚合的诊断摘要与修复提示；记录工作区级回执供 SQL/DDL 提交门禁核验；可按 filePath 查看该文件全部诊断（上限 500）",
      parameters: objSchema({ paths: arrayOf(str), designDocPath: str, filePath: str, maxDetails: num }, []),
      execute: async (args) => {
        const input = (args ?? {}) as { paths?: string[]; designDocPath?: string; filePath?: string; maxDetails?: number }
        const collection = collectCorpusWorkspace(cfg.workspaceRoot, {
          ...(Array.isArray(input.paths) ? { paths: input.paths } : {}),
          ...(input.designDocPath ? { designDocPath: input.designDocPath } : {}),
        })
        const response = await gateway.client.dryRunCorpus({
          files: collection.files.map((file) => ({ path: file.path, content: file.content })),
          ...(collection.designDocPath ? { designDocPath: collection.designDocPath } : {}),
        })
        const summary = summarizeCorpusPrecheck(response, collection, {
          ...(input.filePath ? { filePath: input.filePath } : {}),
          ...(typeof input.maxDetails === "number"
            ? { maxDetails: input.maxDetails }
            : input.filePath ? { maxDetails: 500 } : {}),
        })
        store.recordCorpusPrecheckReceipt(summary.receipt)
        return ok(summary)
      },
    }),
    defineTool<{ file: string }>({
      name: "code_engineOf",
      description: "代码文件引擎归属（sql/{engine}/… 目录权威）",
      parameters: objSchema({ file: str }, ["file"]),
      concurrencySafe: true,
      execute: (args) => ok({ file: args.file, engine: engineOf(args.file) }),
    }),
    defineTool<{ designDoc: string; range?: [number, number] }>({
      name: "code_readDesignDoc",
      description: "只读读取 docs/<域>/<域>_数仓设计.md（可传 range 行区间）",
      parameters: objSchema({ designDoc: str, range: lineRange }, ["designDoc"]),
      concurrencySafe: true,
      execute: (args) => {
        const file = String(args.designDoc ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
        if (!designDocPathInfo(file)) {
          throw new ToolFailure(ErrCodes.E_TOOL_FORBIDDEN, `E_TOOL_FORBIDDEN: code_readDesignDoc 仅允许读取 docs/<域>/<域>_数仓设计.md，拒绝访问: ${args.designDoc}`)
        }
        const lines = store.readArtifact(file).split("\n")
        const [s, e] = args.range ?? [1, lines.length]
        if (s < 1 || e < s || e > lines.length) {
          throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `行区间非法: [${s}, ${e}]，文件共 ${lines.length} 行`)
        }
        return ok({ file, totalLines: lines.length, lineStart: s, lineEnd: e, lines: lines.slice(s - 1, e) })
      },
    }),
  ]
  registerTools(ctx, tools, { requiresMode: "code" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

/** 解析器始终返回空 design 骨架；无任何设计内容时对 code 侧保持旧形状（undefined）。 */
function designOfModel(model?: DesignDocModel): WarehouseDesign | undefined {
  const design = model?.design
  if (!design) return undefined
  const hasContent = design.layers.length > 0
    || design.tableMappings.length > 0
    || (design.cleaningMappings ?? []).length > 0
    || (design.qualityMappings ?? []).length > 0
    || (design.valueDomains ?? []).length > 0
    || (design.metricDrills ?? []).length > 0
    || (design.fieldHierarchies ?? []).length > 0
    || (design.fieldAliases ?? []).length > 0
    || Boolean(design.grainVocabulary && ((design.grainVocabulary.entities ?? []).length > 0 || (design.grainVocabulary.rollups ?? []).length > 0))
  return hasContent ? design : undefined
}

/** 读取并解析设计文档 Markdown：非 merged-v2 或存在 error 级解析问题时抛带码错误。 */
function loadDesignDoc(root: string, docPath: string): { document: string; model: DesignDocModel } {
  let source: ReturnType<typeof readDesignDocDocument>
  try {
    source = readDesignDocDocument(root, docPath)
  } catch (error) {
    if (error instanceof DesignDocModelError) throw new Error(`${error.code}: ${error.message}`)
    throw error
  }
  const { document, parsed } = source
  if (parsed.layout === "legacy") {
    throw new Error(`E_DESIGN_DOC_INVALID: 设计文档为旧布局（9 章或 merged-v1），请先迁移为 merged-v2: ${docPath}`)
  }
  if (parsed.layout !== "merged-v2") {
    throw new Error(`E_DESIGN_DOC_INVALID: 无法识别设计文档布局（需要 merged-v2）: ${docPath}`)
  }
  const errors = parsed.issues.filter((issue) => issue.severity === "error")
  if (errors.length > 0) {
    const first = errors[0]!
    throw new Error(`E_DESIGN_DOC_PARSE_FAILED: 设计文档解析失败：${first.message}${first.line !== undefined ? `（第 ${first.line} 行）` : ""}`)
  }
  return { document, model: parsed.model }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
