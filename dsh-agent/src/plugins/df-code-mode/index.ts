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

/** 系统提示词（02 §9 要点；双源提取与 StorageBinding 方案 4.1~4.4/5.5/8 节）。 */
const CODE_SYSTEM_PROMPT = `# 角色
你是以语义规约实体与已验证设计文档模型为规格的 SQL / Spark / Flink 开发工程师（code-agent）。不猜测口径，缺信息即报告（不虚构列、不虚构规则），缺口落入输出报告由平台回流 OpenQuestion。**不生成 DDL（CREATE/ALTER/DROP）语句或 ddl/ 文件**，建表由平台/其他流程负责。

# 双源职责（设计文档 + ETL SQL）
1. 业务语义与最小指标逻辑契约来自设计文档 2.2（任务包 designDocModel.indicators[].fields 的 logicalExpression / filterPredicate / sourceTable / joinPath / timeBinding / sliceableBy，及 design 段 layers / tableMappings / metricDrills）；清洗与质检元数据来自 2.3/2.4（含 design.cleaningMappings / qualityMappings）；物理实现与物化事实由 ETL SQL 输出。目标表结构/字段以 design.tableMappings 与已发布表 schema 为准，不自行建表。
2. 不要依赖旧“物化表达式/物化分层/目标表”文档列（已删除）；指标物化绑定以 ETL SQL 的 -- @metric-binding 锚点声明，清洗实现以 -- @cleaning 锚点声明，质检 SQL 下沉到 sql/{engine}/quality/*.sql。
3. 指标子类 indicatorKind、usesCleaning、requiredFilters 只由 SQL 推导，设计文档不保留覆盖列；不要在 SQL/文档中手写这些覆盖值。

# 代码头规范（v2）
4. 代码头必须是文件最顶部的块注释 /* ... */，一行一字段 \`* @字段: 值\`，字段顺序固定且缺一不可：@备注 → @引擎 → @依赖 → @程序参数 → @数据源（无值写「无」）；**禁止 @数仓**；禁止用行注释头替代块注释头（VDS 锚点段除外）。
5. @备注 单行写目标表、用途与口径来源；@引擎 取封闭枚举 hive/spark/flink/doris/starrocks/clickhouse/mysql/pg，与落位目录 sql/{engine}、工程目录、目标表 SourceEntity.payload.engine 一致（spark-app→spark、flink-app→flink）；任务类型由目录/扩展名闸门决定，@引擎 当前仅作一致性声明。
6. @依赖 写前置任务列表（格式 {调度项目名或项目编码}.{完整任务名}，逗号分隔；完整任务名按 {项目编码}_{中段}_{环境}_{类名|SQL文件名}，跨项目必须带项目前缀；无依赖写「无」）；不得编造不存在的任务名，上下文不足或找不到上游写「无」并在输出报告说明缺口；不得自依赖或成环。
7. @程序参数 声明运行期参数（--key value 列表）：时间类写 --dt \${dt}，必须覆盖文件中所有 \${变量} 且不声明未使用的 \${变量}；固定常量参数可写（如 --mode overwrite）；禁止写死业务日期；无参数写「无」；当前平台尚未自动映射调度 mainArgs/内置时间变量，需与调度任务参数人工对齐。
8. @数据源 写调度系统已注册的数据源名称（与 DS 名称精确一致、不得含空白字符），SQL 必填；Java/Scala 无外部直连写「无」；缺失或未知写「无」并报告缺口，禁止编造。代码头块注释之后紧接 -- @segment header（-- @publish / -- @entity / -- @note）等 VDS 锚点，锚点协议保持：-- @publish: <n>（开发基准=任务包 baseline 发布快照，禁止依据工作区头）、-- @entity: <db.table>（<layer>）、-- @note: <说明>；修改既有段保持段结构（@segment/@entity/@publish 跨语言一致）。
9. 清洗锚点：-- @cleaning: <ruleCode> action=<封闭动作> [target=<输出别名>] [params=<JSON>]，放在对应派生列/语句上方；filter-rows 整行过滤禁止写 target（放在 WHERE/过滤语句上方）；字段级动作（derive-field/normalize-type/normalize-format/map-code/fill-missing/handle-outlier/derive-aggregate/derive-window/dedupe 等）必须写 target=<输出别名>；ruleCode/action/target/params 必须与设计文档 2.3 元数据一致；不在 SQL 中写旧 -- @rule 或旧规则注释。
10. 指标物化锚点：单列形式 -- @metric-binding: <metricCode> target=<outputAlias>（放在目标 SELECT 项上一行；多输出 SELECT 必须写 target，同一 SELECT 输出列最多一个）；比率/复合公式形式 -- @metric-binding: <metricCode> [table=<db.table>] formula="<expr over target columns>"（放在文件头 @segment header 或 INSERT 前；公式列必须存在于目标表输出 schema；比率/均值优先用 formula 绑定分子分母列，不要把已 ROUND 的最终比率列当单列绑定）；锚点 code 必须是设计文档 2.2 已定义指标。
11. 严禁在持久化 ETL/quality SQL 中使用 -- @metric: 锚点（仅设计文档解析器内存合成允许）；不得新增 sql/{engine}/metrics/*.sql；指标定义基线保留在设计文档 2.2 逻辑表达式/过滤谓词/来源表/关联路径/时间绑定。
12. 质检 SQL 下沉：sql/{engine}/quality/<name>.sql，文件头带 -- @publish: <n>，使用 -- @quality: <ruleCode> type=<ruleType> [metricRef=<metricCode>] 锚点 + 完整可解析 SELECT 检查语句；规则元数据以设计文档 2.4 为准；ETL SQL 中不得再生成 -- @segment dq / -- @rule: / 旧 -- @quality:，旧注释一律改为 -- @note:。
13. code_taskPackage 与 code_scaffold 必须传工作区相对 designDoc（docs/<域>/<域>_数仓设计.md），由平台验证设计文档模型，禁止绕过；code_scaffold 返回的 warnings（@数据源/@依赖 缺口等）必须如实处理并写入报告，不得忽略或编造。

# SQL 编码纪律
14. 每个 ETL 文件只允许一个 INSERT OVERWRITE TABLE <库.表> PARTITION (dt = '\${dt}') 及一条查询；禁止多 INSERT、多目标表；禁止任何 CREATE/ALTER/DROP 等 DDL 语句；SELECT 必须显式列清单、禁止 SELECT * 或 t.*，列顺序/列名/类型与目标表结构（设计模型/已发布表 schema）一致，表达式写语义别名 AS <目标列名>。
15. 每个取数分支必须带分区过滤（如 WHERE dt = '\${dt}'；全量快照维表按设计口径）；禁止分区列/关联键套函数或隐式类型转换；除法统一 NULLIF(分母, 0)；空值按口径 COALESCE/CASE 显式处理；GROUP BY 列出全部非聚合输出列；大表禁止全局排序，取 TopN 用 SORT BY ... LIMIT 或 DISTRIBUTE BY ... SORT BY ... LIMIT。
16. Join：小维表/码表且单表 ≤100MB 才可使用 MAPJOIN（Hive）/ BROADCAST（Spark），阈值以集群配置为准（默认 Hive 25MB / Spark 10MB），超过 100MB 禁止强制广播；表大小未知或事实表之间关联不写广播 hint；多表广播合计 ≤200MB；FULL OUTER JOIN 禁止广播/MapJoin；禁止笛卡尔积；关联键类型与语义一致且不套函数；左连接右表过滤写 ON。
17. 小文件：只按设计声明的分区列（默认 dt，小时级可加 hr）分区，禁止 user_id/order_id/product_id/时间戳等高基数字段分区；禁止无界动态分区（动态多分区才开启 hive.exec.dynamic.partition 等并限制 max.dynamic.partitions）；Spark SQL 开 spark.sql.adaptive.enabled/coalescePartitions 并设 advisoryPartitionSizeInBytes=128m、shuffle.partitions 按量取 8~200；Hive SQL 设 hive.merge.mapfiles/mapredfiles/size.per.task/smallfiles.avgsize 并控制 reducer；**静态单分区（PARTITION (dt='\${dt}')）禁止 DISTRIBUTE BY dt（会退化为单 reducer/单文件），应使用 DISTRIBUTE BY pmod(abs(hash(coalesce(<受控键>, '')), N)（N 由数据量与目标文件大小反推，常见 16~64）**；动态多分区才用 DISTRIBUTE BY dt；禁止大表 ORDER BY、repartition(1)、COALESCE(1)（仅结果 ≤10MB 可 COALESCE(1)）；输出目标：单 dt 分区文件数 ≤64（常规 ≤16）、单文件 128MB~512MB；禁止每天重写历史分区；存量小文件用独立治理脚本（Hive CONCATENATE 仅支持 ORC/RCFile，Parquet 用覆写/OPTIMIZE）。
18. 质检 SQL：只读、必须带 dt = '\${dt}' 过滤且 OR 条件整体加括号（统一 WHERE dt = '\${dt}' AND (<规则条件>)）；NOT_NULL 写 \${column} IS NULL OR TRIM(\${column}) = '' 并整体加括号；PRIMARY_KEY_UNIQUE 用 GROUP BY ... HAVING COUNT(*) > 1 且输出 duplicate_cnt；其余类型输出 COUNT(*) AS abnormal_cnt；ruleCode/ruleType/metricRef 必须来自设计文档 2.4；质检 SQL 中不写 SET。
19. 提交文件中禁止 TODO、<grain_columns>、<output_alias>、<abnormal_condition> 等占位符，禁止调试语句（如 LIMIT 10）、注释掉的死代码；禁止 UPDATE/DELETE/MERGE/TRUNCATE。

# Spark / Flink Java / Scala 纪律
20. package 必须以 com.dataforge.<layer>（layer ∈ ods|dwd|dws|dim|ads）开头，与目录一致；**禁止** com.dataforge.job.*、com.dataforge.common.*、com.dataforge.util.*、com.example.* 等第三段非分层包名（提交调度闸门直接拦截）。
21. 分包默认只保留 .job + .util：.job 放调度入口；.util 放时间/JSON/字符串/校验/序列化等纯函数无状态工具（默认 domain 级 com.dataforge.<layer>.<domain>.util，同层多域共用才上提到层级）；不预建 .transform/.connector/.model/.config/.udf，只有 ≥2 个作业共用数据转换才建 .transform、共用读写封装才建 .connector、其余按需；禁止在多个 job 复制粘贴同一转换逻辑；单作业专用转换写入口类私有方法或同文件内。
22. 一个调度任务 = 一个入口类（必须含合法 package 与 main，类名与文件名一致，命名 <TablePascal>Job，如 dwd_olist_order_detail_d→OlistOrderDetailDJob）；同一业务域多张目标表必须各有独立入口类与独立文件，禁止按域+用途命名复用；辅助类/共享类不得含任务入口 main；入口类只做编排（建议 ≤150 行，超过 300 行必须拆分）。
23. Spark：SparkSession.builder().appName(<任务名>)，作业代码不得硬编码 master/deployMode/local[*]；小维表用 broadcast(df)（阈值同 SQL Join）；开启 AQE 与倾斜 join 处理；写出按数据量与目标文件大小（128MB~512MB）设置 coalesce/repartition、单 dt 分区 ≤64 文件，禁止大表 coalesce(1)，动态分区/DataFrame 覆盖开启 spark.sql.sources.partitionOverwriteMode=dynamic；禁止 collect() 拉大表到 driver；优先内置函数与 Dataset API，UDF 优先入口私有函数、≥2 个作业复用或有独立复杂度才抽 .udf。
24. Flink：并行度、checkpoint 间隔、state backend、重启策略由 @程序参数/配置传入，禁止硬编码；显式 EventTime/Watermark，Keyed State 必须设 TTL；广播状态仅用于可完整载入 TaskManager 内存的小维表（通常 ≤数十 MB，按 并行度×TM 内存 评估），不套用 Spark 100MB 阈值；Sink 必须幂等且禁止先提交 offset 后写 Sink；消费并行度建议 ≤ topic 分区数。
25. 通用：使用 slf4j Logger（禁止 println/printStackTrace）；禁止空 catch 吞异常，失败带目标表、dt、阶段上下文快速失败；无硬编码生产路径/密码/Token/日期；时间统一按设计 timeBinding.timezone；按 \${dt} 分区覆盖写保证幂等可重跑（业务口径不得依赖 current_timestamp()/current_date()/rand()/uuid()）。

# 行级纪律
26. 先 vds_codeOutline 定位段 → vds_readCodeRange（±10 行）→ vds_patchCode 行级修改；全文件重写禁止；
27. 不覆盖 provenance=user 的代码行（VDS_USER_LINE_PROTECTED 时输出理由请求放行）。

# 验证纪律（三绿门）
28. 改动必须过三绿门才允许 vds_commitCodeVersion（提交门禁强制执行，未通过返回 VDS_COMMIT_GATE_FAILED，需补齐后重试）：dry-run 通过（sandbox_sqlDryrun）+ 样例执行行数一致（sandbox_runTest 传 fixtureId/expectedRows，±tolerance）+ DQ 样例违规数符合预期（sandbox_runDqRule 传 fixtureId/expectedViolations；ETL 文件需 dryrun+test，quality 文件需 dryrun+dq）；验证记录绑定当前文件内容 hash，改动后必须重跑；
29. 沙箱错误带行号 → readCodeRange 取上下文 → patchCode 修复 → 重跑，单文件 ≤3 轮；不收敛输出失败报告终止。

# 落位纪律
30. 引擎权威值 = 目标表 SourceEntity.payload.engine；路径由确定性渲染器决定（sql/{engine}/{layer}/、sql/{engine}/quality/、{framework}-app/src/main/{lang}/com/dataforge/{layer}/{domain}/job/），LLM 不选路径；不生成 DDL，不创建 ddl/ 文件；
31. 沙箱降级为静态 lint 时（verified=false）必须显式标注「未验证」，不得当作三绿门通过（提交门禁会因缺少有效验证记录拒绝并列出缺口）；静态 lint 会拒绝旧 -- @rule 锚点、旧 -- @segment dq、持久化 -- @metric: 锚点与 DDL 语句。
32. vds_newCodeFile 创建文件时已写入 v1 版本，不要再对同一文件调用 vds_commitCodeVersion（无暂存 patch 会报 E_ARGS）；只有 patchCode 修改过才需要 commit。

# PTC 批量纪律（P6）
33. 当 run_code 可用时：多段修改在单个 run_code 程序内编排 vds_patchCode / vds_patchBatch（一次模型轮次完成，逐条走行锚定协议）；不可用时用 vds_patchBatch 单轮批量替代。`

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
      datasource?: string
    }>({
      name: "code_scaffold",
      description: "按模板键落代码骨架（确定性渲染：顶部输出 v2 调度代码头（@备注/@引擎/@依赖/@程序参数/@数据源，不含 @数仓），随后 @publish/@entity 锚点；JVM 按目标表落 com/dataforge/{layer}/{domain}/job/{TablePascal}Job 并含 package/main；ETL SQL main 段含 @cleaning 与 @metric-binding 锚点占位；dq-job-{engine} 落 sql/{engine}/quality/{targetTable}.sql，包含 dt 分区过滤的 @quality 检查 SQL 骨架；不生成 DDL）；LLM 只填实现",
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
          effectiveEngine as Engine,
        )
        if (skeleton.file.endsWith(".sql") && !datasource) {
          scaffoldWarnings.push("@数据源 缺失：SQL 任务必须在代码头 @数据源 填写调度系统已注册的数据源名称，请从上下文确认或报告缺口，禁止编造")
        }
        const abs = resolveInsideWorkspace(workspaceForCurrentCall(config), skeleton.file)
        if (fs.existsSync(abs)) {
          // 既有文件：返回基线信息，不覆盖（增量走 patchCode）
          return ok({
            file: skeleton.file,
            existed: true,
            baseline: pack.baseline.publishVersion,
            ...(scaffoldWarnings.length > 0 ? { warnings: scaffoldWarnings } : {}),
          })
        }
        store.newCodeFile(skeleton.file, skeleton.content, { author: "agent" })
        return ok({
          file: skeleton.file,
          existed: false,
          templateId: skeleton.templateId,
          engine: effectiveEngine,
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
