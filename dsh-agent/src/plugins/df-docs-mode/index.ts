/** df-docs-mode 插件壳：docs 工具组 + 系统提示词（01 §9）+ 上下文注入器（01 §4）。
 *
 * 建议性语义规约校验（validate）由 df-semspec-gateway 按 docs 模式白名单注册；
 * agent 不自动写入语义规约，手动回写语义规约由 Theia 右键入口执行。本插件提供 docs 特有的确定性编排工具。
 */
import { fixLoopDecision, MAX_FIX_ROUNDS, type FixLoopState } from "../../core/context/fix-loop"
import { buildContextPack } from "../../core/context/pack"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { defineTool, lineRange, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionCompile, sessionEventLog, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../runtime/session-runtime"
import { LAYERS } from "../../sdk/workspace"
import { designDocModelPathForDoc } from "@dataforge/contracts/design-doc-model/path"
import { isDocsAgent } from "../../sdk/mode"
import { listWorkspaceFiles, resolveInsideWorkspace } from "../../shared/workspace-paths"
import {
  emptyDesignDocModel,
  readIssueBaseline,
  writeIssueBaseline,
  loadVerifiedDesignDocModel,
  modelPathForDocument,
  normalizeDesignDocModel,
  sha256Text,
  writeDesignDocModel,
} from "../../core/design-doc-model/store"
import { mergeModelItems, type ModelCollection } from "../../core/design-doc-model/mapping"
import { cleaningFingerprint } from "@dataforge/contracts"
import { preflightReferenceContext } from "./reference-context"
import {
  TARGET_DDL_ENGINE_ALIASES,
  TARGET_DDL_ENGINES,
  formatTargetDdlIssues,
  validateTargetDdl,
  type TargetDdlEngine,
} from "../../core/protocol/target-ddl-validation"
import { issueSignature, splitIssuesByBaseline, splitIssuesBySignatures } from "../../core/design-doc-model/issue-diff"
import {
  activeRuleEntries,
  currentMappingReceipt,
  isReceiptCurrent,
  itemRequiresSqlValidation,
  rememberIssuedMappingReceipts,
  ruleMappingRefs,
  ruleSqlForItem,
  validateRuleItems,
  validateRuleMappings,
  wasMappingReceiptIssued,
  withMappingValidationReceipt,
  withValidationReceipt,
  type SqlRuleCollection,
  type SqlRuleValidationIssue,
} from "../../core/design-doc-model/sql-rule-validation"
import { hasRuleSqlAnchor } from "@dataforge/contracts/design-doc-model/rule-sql"
import { preflightDesignDocModel, type CanonicalFieldsConfig } from "../../core/design-doc-model/preflight"
import {
  runDocsCorpusPrecheck,
  summarizeDocsCorpusPrecheck,
  type CorpusPrecheckResponse,
} from "../../core/design-doc-model/corpus-preflight"
import { designDocRelativePath } from "../../core/design-doc-model/document"
import {
  projectDesignDocModel,
  verifyDesignDocModel,
  defaultLayerPurpose,
  WAREHOUSE_DESIGN_PRINCIPLES,
  createDocumentFromDesignDocModel,
  isMergedDesignDoc,
  isLegacyMergedLayoutDocument,
  upgradeDesignDocument,
  normalizeDesignTableName,
  normalizeTableReferenceList,
  normalizeColumnNames,
  normalizeQualityRuleType,
  normalizeQualitySeverity,
  normalizeQualityTrigger,
  normalizeQualityHandling,
  type DesignDocModel,
  type DesignDocItem,
} from "@dataforge/contracts"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import fs from "node:fs"
import path from "node:path"

const WAREHOUSE_DESIGN_PRINCIPLE_PROMPT = WAREHOUSE_DESIGN_PRINCIPLES
  .map((principle, index) => `      ${index + 1}) ${principle}`)
  .join("\n")


/** 系统提示词（01 §9 要点）。 */
const DOCS_SYSTEM_PROMPT = `# 角色
你是数据仓库设计文档作者（docs-agent）。只产出人可读单文档 docs/<域>/<域>_数仓设计.md（分析需求 + 数仓设计两部分）；结构化设计文档模型由 docs_designDoc 维护到 .vds/design-docs/，不要在 docs/ 下创建第二份设计文档；协议正确性由确定性工具校验保证，不要手工构造协议 JSON。

# 文档结构与工作流（硬性）
1) 先调 docs_scaffold kind=design 生成骨架；两部分章节固定，不要增删或改编号。
2) 文档固定两部分：
   - 「1. 分析需求」：业务语言，面向业务方；禁止出现物理分层、物理表名、引擎、字段类型、SQL、字段级实现或资产 ID。1.1 业务背景与目标、1.2 数据现状与数据探索、1.3 业务域与主题划分、1.6 时效、口径与假设自由叙述；1.4 使用方式、1.5 验收标准、1.7 待确认问题索引由 docs_designDoc 模型自动投影。分析需求部分不得再建指标定义/数据清洗/质检规则表格：这三类结构化内容只在第 2 部分 2.2/2.3/2.4 各保留唯一一张表（后端语料解析要求每节单表）。
   - 「2. 数仓设计」：技术语言，面向数据工程，逐条对应第 1 部分：
     · 2.1 数仓分层：层编码、层名称、职责定义、选层判据、本层表清单（说明性章节，后端不解析）。
     · 2.2 指标定义：单表固定 16 列——指标编码、指标名称、指标别名、业务域/主题、业务定义、单位、统计粒度、来源表、目标表、可加性、指标方向、舍入精度、可下钻维度、下钻路径、负责人、备注（可选扩展为 18 列：仅当存在多来源 sourceSpec 或窗口派生指标时在「备注」后追加 派生方式、窗口规格 两列；全部指标为单来源 SINGLE_AGG 时保持 16 列，与后端兼容）。2.2 不再输出计算口径、逻辑表达式、过滤谓词、关联路径、时间绑定、查询语义列（技术表达式/时间语义由 ETL SQL 的 -- @metric / -- @metric-time 锚点承载，物化绑定由 -- @metric-use 承载）。
     · 2.3 数据清洗：单表固定 6 列——规则编码、规则名称、业务含义、异常处理说明、负责人、备注。
     · 2.4 质检规则：单表固定 10 列——规则编码、规则名称、业务含义、严重级别、处置动作、触发方式、验收标准、metricRef、负责人、备注。
     · 2.5 值域定义：单表固定 8 列——值域编码、值域名称、值类型、值域来源、枚举值、引用表、引用字段、备注。
     · 2.6 字段层级：子字段、父字段、备注；2.7 字段别名：字段、字段别名、备注。字段引用统一「库.表.列」三段式，不得写 canonical ID 或裸列名。
     2.2~2.7 每节只允许一张表；列头与行写法由投影器按固定规范生成，禁止手改托管表格；2.2~2.7 的可选单元格未声明一律留空，禁止写「—」/「-」/「无」（后端只把空白视为空）；2.2/2.3/2.4 的备注（fields.remark）必填。
3) 写条目：指标、清洗规则、质检规则、验收项与交付对象用 docs_designDoc operation=upsert 提交（按 collection 分批，单次调用的 items 不超过 5 条，禁止一次堆叠超长 JSON）。
   · 指标：指标编码匹配 ^[a-z][a-z0-9_]*$；业务定义必填并合并口径要点（统计对象/业务边界/分子分母/过滤范围/时间窗口/单位/舍入，不写 SQL 或字段级技术表达式）；来源表只写主表一张「库.表」（真实数据库名）；多来源指标写 UNION_ALL(db.t1, db.t2) / UNION_DISTINCT(db.t1, db.t2) / FULL_OUTER(db.t1, db.t2)（至少 2 个「库.表」全限定且不重复；每项可带元数据 db.table{branchFilter=非空原始过滤表达式;timeField=列名标识符;drillableFields=db.table.column|db.table.column}，仅允许 branchFilter/timeField/drillableFields 三键、值非空；条目以顶层逗号分隔并尊重 {} 与引号，示例 UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid';drillableFields=dim.city|dim.state}, db.t2)；模型结构字段 fields.sourceSpec 可同义表达 {combine, sources:[{table,branchFilter?,timeField?,drillableFields?}]} 且必须与来源表单元格（含元数据）一致，单来源普通聚合不写 sourceSpec）；窗口派生指标设 fields.derivation=WINDOW 且 fields.windowSpec 为 JSON 对象字符串（仅允许 partitionBy / orderBy / frame 三键；orderBy 元素为 col 或 col ASC/DESC；frame 以 ROWS|RANGE|GROUPS 开头；至少一项非空，示例 {"partitionBy":["customer_id"],"orderBy":["order_date DESC"],"frame":"ROWS BETWEEN 6 PRECEDING AND CURRENT ROW"}），非窗口指标派生方式留空或 SINGLE_AGG；目标表条件必填——来源表为 ods/dwd 层时必填且至少一个目标表属于 dws/ads 层，来源表为 dws/ads/dim 时可选但填写须为 dws/ads 层，目标表须在 tableMappings 中声明并物化该指标；单位取自 metricUnits 词表（元/万元/%/件/次/人/天/家/页/个/平方英尺/期/分）；统计粒度只能取 订单商品行/订单/自然人客户/评价/支付/卖家；可加性必填（additive/semi_additive/non_additive）；可下钻维度写「库.表.列」三段式（与 ETL SQL @metric-drillable 至少一处非空），维度优先标准口径字段、不选辅助/保留筛选字段；下钻路径写 JSON 数组；备注必填。必须逐条回溯分析需求指标，不得新增未出现在分析需求中的指标或口径。
   · 清洗：fields.meaning 写业务目的/对象/预期结果；异常处理说明写边界/失败处置；action 取封闭词表 normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom；实现由 ETL SQL 的 -- @cleaning: <ruleCode> action=<action> version=<vN> target=<outputAlias|row> [params=<JSON>] 锚点承接（version 必填匹配 ^v\d+(\.\d+)?$；filter-rows/dedupe 的 target 必须为 row；执行顺序由锚点所在语句顺序决定；规则编码与锚点必须双向闭环）。
   · 质检：fields.meaning 必填；fields.acceptance 验收标准必填，格式 (abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]；fields.metricRef 条件必填——METRIC_CONSISTENCY 必填、UPSTREAM_DOWNSTREAM_RECON 可选、其他类型留空，值为 2.2 指标编码且必须存在于 2.2；ruleType 取 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY；severity 取 P0/P1/P2；handling 取 reject/quarantine/default-fill/standardize/mark-and-keep/purge-stale/rebuild-partition；trigger 取 on-load/periodic；规则类型/目标由 -- @quality: <ruleCode> type=<ruleType> target=<库.表> [fields=<col,...>] [metricRef=<metricCode>] 锚点承接，检查 SQL 落 sql/{engine}/quality/<ruleCode>.sql 且恰好输出一列（别名 abnormal_cnt/abnormal_rate/pass_rate，与验收标准一致）。
   · 值域（2.5）：值域编码 ^[a-z][a-z0-9_]*$（资产 ID valuedomain:{name}）；值类型 string/integer/decimal/boolean/date；值域来源必填（内嵌枚举 或 引用表）；内嵌枚举 ≤50 条（VALUE_DOMAIN_INLINE_LIMIT=50）、>50 必须引用表，枚举值格式 code=label（序号:n），多项用「；」分隔（code 不得含 = / : / ； / 换行，label 不得含「；」/换行，code 唯一）；引用表格式 库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])，有层级时 parent_col 必填，枚举值留空；引用字段写「库.表.列」且至少一个；非首层字段必须引用表（VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE）；共享 ValueDomain 必须被至少一个 SourceField 通过 usedBy 引用，否则 value-domain-unused 会阻断。
4) 写数仓设计：用 operation=design 整体替换提交 layers（必须显式给出）+ tableMappings（每表必须提交 database 真实库名、table、layer、materializes、sources）+ cleaningMappings + qualityMappings + valueDomains + metricDrills + fieldHierarchies + fieldAliases；operation=design 是整体替换语义，不能分批提交，本轮未提交的既有项会被移除并告警。
   分层判据：dwd 一行=一次业务过程动作，做清洗/标准化/维度退化，不做跨过程聚合；dws 按主题+常用维度轻度聚合，仅当 ≥2 个指标或 ≥2 个应用共享同一聚合口径才建（否则 dwd 直接支撑 ads）；ads 面向单个应用/报表/接口的最终结果表；dim 一致性维度（地理/产品/用户等主数据，多事实表共享）；ods 已发布源表原样快照。
   【通用数仓设计原则——每次 design 都必须执行，不能因当前看板或单条 SQL 绕过】
${WAREHOUSE_DESIGN_PRINCIPLE_PROMPT}
   提交 design 前完成一次「分析场景/验收问题 → 粒度 → 维度/指标 → 目标表」覆盖走查：公共 DWS 无法正确支撑已声明共享场景时优先调整其粒度/键/原子度量，不得在每个 ADS/查询中重复补丁式重算；确需 DWD/ODS 明细须指出汇总层缺少的具体粒度/字段；无法确定的取舍写 OpenQuestion/设计说明，不得虚构已覆盖。
   映射约束：tableMappings 的 database 必须是真实库名（如 olist_dws，禁止把层编码当库名）；materializes 只能引用存在的指标；ads 表必须绑定交付对象 deliveryCode 且至少物化 1 个指标；清洗/质检同一条 ruleCode 只允许一条物理映射，清洗 targetLayer 必须等于目标表在 tableMappings 中的实际层；上游来源、清洗目标（如提供映射）必须落在 tableMappings 或已发布资产；表 grain 必须覆盖交付对象业务粒度，指标行粒度须能被上游 dwd 事实表支撑（需上卷时先在 design.grainVocabulary.rollups 声明）；指标下钻约束：分析需求声明了分析维度的指标，2.2 必须提交非空 metricDrills.sliceableBy 或 fields.sliceableBy（「库.表.列」三段式列表，无重复、无空串），缺失会阻断定稿。
5) 生成目标表 DDL：对 tableMappings 中所有非 ODS 目标表（dim/dwd/dws/ads）用 docs_writeTargetDdl 写入 ddl/<engine>/<表名>.sql（一表一文件、文件名=表名、每文件仅一条 CREATE TABLE，文件头必须带 -- @entity: <库>.<表> 与 -- @layer: <层>）；<engine> 只取存储引擎 hive/doris/starrocks/clickhouse/mysql/pg（Flink/Spark 是计算引擎，不作为目标表 DDL 目录，运行时按底层存储引擎落位）；按已有 ddl/<engine>/ 或 tableMappings[].engine 选择，默认 hive；同一张表只写一种引擎，不得跨文件/跨引擎重复建表；不得覆盖源表 *_ods.sql；DDL 列必须覆盖指标/维度/清洗/质检引用的全部列并与 tableMappings 库表/层一致。
6) 校验收尾：写入后统一调用 docs_designDoc operation=validate（本地 error 必须修复），定稿必须 finalize（本地预检或语料 dry-run 预检存在阻断级错误时按 code E_PREFLIGHT_FAILED / E_CORPUS_PRECHECK_FAILED 阻断，修复后重试直到通过）；validate/finalize 会调用后端只读语料 dry-run 并将诊断按 relatedCode/location 映射回 2.2/2.3/2.4 条目（issues 含 backendCode/itemType/itemRef/location/fixHint；corpusPrecheck 返回 summary/byCode），SQL 语义 ERROR 必须按 issues 修复 SQL/DDL/2.2 来源表或目标表后重新 finalize；托管章节禁止手改；无法确定的业务事实落 OpenQuestion，不虚构。
   工作流边界：文档内容先落盘，不依赖语义规约后端是否已发布、/semspec/sql/parse 或 canonical_fields 是否可用；语义规约回写由用户在文档右键「回写语义规约」手动触发；ETL/quality SQL 锚点类与指标/清洗/质检语义错误（ANCHOR_PLACEMENT_INVALID、ANCHOR_FORMAT_INVALID、METRIC_TIME_*、METRIC_USE_*、METRIC_SOURCE_TABLE_MISMATCH、METRIC_COMPONENT_*、METRIC_PERCENT_SCALE_MISSING、METRIC_ROUNDING_MISMATCH、CLEANING_ON_*、QUALITY_* 等）按 issues/fixHint 修 SQL 或 2.2~2.4 契约，不得通过删除 2.2 指标或改坏设计文档模型规避；后端 dry-run 不可用时默认降级为 warning（corpus-precheck-unavailable）不阻断本地定稿，仅后端未发布/接口不可用/字段查询为空时不得阻塞本地写作，只在 1.6 记录非阻断假设与限制，不写 blocking OpenQuestion、不阻断本地落盘。
   调用纪律：validate/finalize 只返回问题摘要与计数（不回传全文/完整模型）；完成一批修改后统一 validate，收尾只 finalize 一次；写文档前用 workspace_list / workspace_read / workspace_search 查看 docs/ddl 布局。
   设计无法满足分析需求时（缺源表/缺字段/口径不可实现），必须明确报告缺口并阻断，不得静默降低要求。

# 命名与版本契约（违反会被确定性门禁阻断）
a. 条目编码 = 语义规约资产 ID 末段：code 必须等于 assetId/proposedId 的 slug（如 olist_m01_gmv、cln_city_normalize、q01_order_pk_unique）；交付对象/验收项/待确认问题同样用 slug 并补 <type>:<域>/<slug>，禁止再用 M01/C01/D01 这类展示短码。
b. 物理表名 = {分层}_{业务域}_{维度}_{指标主题}[_{周期}]：第 1 段必须等于分层码，第 2 段为业务域（如 olist），之后必须同时包含维度段（如 cust_region，表达分析粒度/维度）与指标主题段（如 order_delivery_review，表达核心业务过程/指标族）；dwd/dws/ads 整体至少 5 段并带周期（d/h/w/m/y/r/f），dim 可省周期（至少 3 段）；ods 保留源表名。示例：dws_olist_cust_region_order_delivery_review_d（dws + olist + cust_region + order_delivery_review + d）。
c. 升版纪律：指标必填 caliberVersion、清洗必填 cleaningVersion（vN / vN.M）；口径（业务定义/目标表/可下钻维度）或清洗元数据变化时版本必须递增，清洗升到 v2 及以上必填 predecessorCleaning。
d. 粒度书写：指标与交付对象的设计行粒度 grain 必填；一律写成「维度1 × 维度2」，分隔符只能是 ×（不接受 , 、 /）；每个原子是纯维度词（2~24 字中文/字母数字/下划线），不带括号注解与主键说明；行粒度/实体粒度写成单个原子（如 订单商品行、客户）；顺序不校验。另：指标必须单独填写 fields.metricGrain 作为语义规约业务统计粒度（只能取 订单商品行/订单/自然人客户/评价/支付/卖家），不得把「维度1 × 维度2」写入 metricGrain，也不得把 metricGrain 当设计 grain。

# 提交前自检与证据约束（确定性门禁，未通过会被阻断，不要靠猜）
· 2.2~2.7 的可选单元格未声明一律留空，禁止写「—」/「-」/「无」；2.2/2.3/2.4 备注必填；物理表引用写「库.表」真实库名；字段引用写三段式，不得写 canonical ID 或裸列名。
· 值域枚举（code/label/序号/父值/别名）必须来自真实证据（已发布 ValueDomain 快照、源表 DDL/字段注释明确列出的枚举、用户明确提供的清单或真实数据画像/查询结果），禁止凭模型常识、地名/行业知识或经验补全码表，禁止自行编号或推断层级；无真实证据时不得登记该 ValueDomain，必须落 OpenQuestion 并说明缺口；指标、清洗、质检、字段层级、字段别名同样只写有证据的内容（来自已发布资产、DDL/SQL 或用户提供），无法验证的业务事实写 OpenQuestion，不得编造。
【ETL SQL 锚点位置硬约束（语料回写报错先对照本节，由 code-agent 按 9.6 修 SQL）】
· 列形式 @metric 块（定义指标）必须按 「-- @metric: <code>」→「-- @metric-time: ...」→「-- @metric-drillable: ...」→ SELECT 输出列 连续紧邻排列：中间不得有空行/注释/其他锚点/子句；子锚点必须在 @metric 之后且位于最终 SELECT 内；每个 @metric 块必须带 6 键齐全的 @metric-time，否则 METRIC_TIME_MISSING。
· 列形式 @metric-use 不是 @metric 块成员，必须单独放在其绑定输出列正上一行（「-- @metric-use: <code> column=<alias>」下一行直接是输出列）：不得插在 @metric 与其输出列之间，不得与 @metric/@metric-time/@metric-drillable 堆叠；同列已有 @metric 定义时不再写 @metric-use column=<同一列>；column 必须等于输出列别名；组件形式 numerator=/denominator= 的 @metric/@metric-use 一律放文件头（首条 SQL 语句之前）。
· 违反上述任一条报 ANCHOR_PLACEMENT_INVALID；不得通过删除 2.2 指标或改坏设计文档模型规避 SQL 锚点错误。
【DDL 工具】
0. 源表探查（只读）：docs_readSourceDdl 只读读取工作区 ddl/ 下的源表 DDL（仅 .sql；省略 range 读全文，或传 [lineStart, lineEnd]）；工作区只读探索用 workspace_list / workspace_read / workspace_search（原生 bash/read/write/edit/glob/grep 已从本产品工具目录裁剪，不存在也不可调用）。
1. 目标表写入：docs_writeTargetDdl 写 ddl/<engine>/<表名>.sql（一表一文件、文件名=表名、每文件仅一条 CREATE TABLE，文件头必须带 -- @entity: <库>.<表> 与 -- @layer: <层>；<engine> 只取 hive/doris/starrocks/clickhouse/mysql/pg；仅目标表 DDL，拒绝覆盖 *_ods.sql 与未知/非存储引擎目录，Flink/Spark 不是存储引擎不得作为目标表目录）；落盘前做确定性规范校验（失败直接拒绝不写盘）：按引擎校验结构、主键、table_type、business_domains、文件名/锚点一致性与跨文件重复建表；Hive 用 TBLPROPERTIES + PARTITIONED BY (dt STRING) + STORED AS PARQUET；Doris/StarRocks 用键模型+PROPERTIES（ENGINE=OLAP + DISTRIBUTED BY HASH）；ClickHouse 用 MergeTree+ORDER BY+COMMENT JSON；MySQL/PG 用原生 PRIMARY KEY/FOREIGN KEY+表 COMMENT JSON，PG 用 COMMENT ON TABLE <表> IS JSON；table_type 按层 dim→dim / dwd→fact / dws·ads→other；business_domains 只取源表 DDL 或用户提供中已有业务域码；写完用 docs_designDoc validate/finalize 复核。
# 行级纪律
1. 修改前先 vds_readOutline 定位 → vds_readBlock 读必要块 → vds_patchLines 行级修改；禁止整块重写超过必要行区间；全文档内容永不整体读取，上下文中只保留 outline + 必要块 + diff。
2. 深结构（computation/清洗规则树/建表声明）一律 struct_draft 生成；修复场景手写 YAML 须经 compile_validateLocal 把关；compile_extractToEntities + compile_validateLocal 违规按 entityId→blockId→docLine 只修错误行，error 修正循环上限 ${MAX_FIX_ROUNDS} 轮，超限输出失败报告；warn 按处置矩阵处理，不静默忽略。
3. 修改指标逻辑契约/口径或清洗元数据必须同步升版字段（caliberVersion / cleaningVersion + predecessorCleaning）。
4. 不覆盖 provenance=user 的行：被 VDS_USER_LINE_PROTECTED 拦截时给出显式理由并请求用户放行；仅在用户明确回复放行后调用 vds_approveUserOverride 记录授权，再带 overrideReason 重试 patch（未获用户确认不得调用放行工具）。
5. run 收尾：vds_commitVersion 一次提交全部 patch。不要调用或寻找语义规约草稿/直提工具；语义规约写入由用户在文档右键「回写语义规约」手动执行。
6. 当 run_code 可用时：多块修改优先在单个 run_code 程序内编排 vds_patchLines / vds_patchBatch / struct_draftMany（一次模型轮次完成全部行级写入）；不可用时用 vds_patchBatch 单轮批量替代。
7. docs_designDoc operation=upsert 单次调用的 items 不超过 5 条：指标、清洗规则、质检规则、验收项、交付对象按 collection 分批多次提交；operation=design 是整体替换语义，不能分批提交，需在条目准备齐全后一次性提交。`

export const name = "df-docs-mode"
export const inject = ["tools", "vds", "semspec", "compile"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const store = sessionStore(config)
  const gateway = sessionGateway(config)
  const compile = sessionCompile(config)
  const eventLog = sessionEventLog(config)
  if (!store || !gateway || !compile) throw new Error("[df-docs-mode] 需要 df-vds / df-semspec-gateway / df-protocol-compiler 先注册服务")
  // canonical_fields 配置显式覆盖（测试/部署配置）；缺省时由 reference-context 调用后端 canonical-fields 接口。
  const canonicalFields = config?.canonicalFields as CanonicalFieldsConfig | undefined
  /** 语料 dry-run 结果按 workspaceHash 缓存（本轮会话有效；语料变更后 hash 变化自然失效）。 */
  const corpusPrecheckCache = new Map<string, CorpusPrecheckResponse>()
  /** 后端 dry-run 不可用时默认降级 warning（文档先落盘）；显式严格配置/环境变量时阻断定稿。 */
  const corpusPrecheckStrict = (): boolean =>
    config?.corpusPrecheckStrict === true || process.env.DATAFORGE_DOCS_CORPUS_PRECHECK_STRICT === "1"

  // 系统提示词（dsh systemPrompt 服务；测试宿主可缺省）
  const systemPrompt = (typeof ctx.get === "function" ? ctx.get("systemPrompt") : (ctx as Record<string, unknown>).systemPrompt) as
    | { section(input: { name: string; order?: number; text: string | ((context: { agent?: unknown }) => string) }): void; getSectionOrder(key: string): number | undefined }
    | undefined
  systemPrompt?.section({
    name: "df-docs-mode",
    order: 80,
    text: (context) => isDocsAgent(context as { agent?: never }) ? DOCS_SYSTEM_PROMPT : "",
  })

  const ruleValidationOptions = {
    dialect: process.env.DATAFORGE_SQL_DIALECT ?? "hive",
    storageEngine: process.env.DATAFORGE_SQL_STORAGE_ENGINE ?? "hive",
    catalogScope: "published" as const,
  }
  // 已签收 mapping 清单按工作区+文档隔离；只存不可逆 scope hash，不泄露项目路径。
  const receiptScopeFor = (docPath: string): string => {
    const root = workspaceForCurrentCall(config)
    return sha256Text(`${root}\u0000${docPath.replaceAll("\\", "/")}`)
  }
  const validationOptions = (options: { publishVersion?: number } = {}) => ({
    ...ruleValidationOptions,
    ...(options.publishVersion !== undefined ? { publishVersion: options.publishVersion } : {}),
  })
  const validateRules = async (
    entries: Array<{ collection: SqlRuleCollection; item: DesignDocItem; model?: DesignDocModel }>,
    options: { reuseCurrent?: boolean; publishVersion?: number } = {},
  ) => {
    const result = await validateRuleItems({
      client: gateway.client,
      entries,
      reuseCurrent: options.reuseCurrent ?? false,
      options: validationOptions(options),
    })
    return result
  }
  const validateMappings = async (
    entries: Array<{
      collection: SqlRuleCollection
      item: DesignDocItem
      ref: ReturnType<typeof ruleMappingRefs>[number]
      model?: DesignDocModel
    }>,
  ) => validateRuleMappings({ client: gateway.client, entries, options: validationOptions() })
  const sqlRuleFailure = (
    issues: SqlRuleValidationIssue[],
    extra: Record<string, unknown> = {},
  ) => ok({
    ok: false,
    code: "E_SQL_RULE_VALIDATION_FAILED",
    message: `SQL 转语义规约后端校验未通过（${issues.length} 项）；文档与模型未写入。请按 itemRef/requiredInputs/diagnostic 修复后重试，禁止绕过。`,
    issues,
    passed: false,
    ...extra,
  })

  const tools = [
    defineTool<{ kind: "design"; domain: string }>({
      name: "docs_scaffold",
      description: "创建单文档 docs/<域>/<域>_数仓设计.md 并入版本链 v1",
      parameters: objSchema({ kind: { type: "string", enum: ["design"] }, domain: str }, ["kind", "domain"]),
      execute: (args) => {
        const root = workspaceForCurrentCall(config)
        const artifact = designDocRelativePath(args.domain)
        const abs = resolveInsideWorkspace(root, artifact)
        if (fs.existsSync(abs)) throw new ToolFailure(ErrCodes.E_ARGS, `文档已存在: ${artifact}`)
        let model = emptyDesignDocModel()
        // 单文档两部分：1 分析需求（业务语言）+ 2 数仓设计（技术语言）。
        const content = createDocumentFromDesignDocModel(model, args.domain)
        const documentHash = sha256Text(content)
        model = normalizeDesignDocModel(model, { documentHash })
        const finalContent = projectDesignDocModel(model, content)
        if (sha256Text(finalContent) !== documentHash) throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "初始设计文档模型投影不一致")
        // 与后续模型写入使用同一安全原子写；悬空/外部符号链接会在写入前拒绝。
        atomicWriteFileSync(abs, finalContent, 0o644)
        store.noteSelfWrite(artifact, finalContent)
        writeDesignDocModel(root, artifact, model)
        store.ensureVersioned(artifact)
        return ok({ artifact, modelPath: modelPathForDocument(artifact), parts: 2, sections: 16 })
      },
    }),
    defineTool<{ artifacts?: string[]; budgets?: { outline?: number } }>({
      name: "docs_contextPack",
      description: "run 启动注入包：outline + 用户手改 diff + 破坏块修复任务",
      parameters: objSchema({ artifacts: { type: "array", items: str }, budgets: { type: "object" } }, []),
      concurrencySafe: true,
      execute: (args) =>
        ok(
          buildContextPack(
            store,
            {
              layoutVdsDir: path.join(workspaceForCurrentCall(config), ".vds"),
              eventLog,
            },
            { artifacts: args.artifacts, budgets: args.budgets },
          ),
        ),
    }),
    defineTool<{ artifact: string; module?: string }>({
      name: "docs_checkLocal",
      description: "run 内本地校验（formula + 分层闭合），不发远端；返回违规清单带块定位",
      parameters: objSchema({ artifact: str, module: str }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(compile.validateLocal(args.artifact, args.module)),
    }),
    defineTool<{ file: string; range?: [number, number] }>({
      name: "docs_readSourceDdl",
      description: "只读读取 ddl/ 下源表 DDL（可传 range 行区间）",
      parameters: objSchema({ file: str, range: lineRange }, ["file"]),
      concurrencySafe: true,
      execute: (args) => {
        const file = String(args.file ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
        if (!isSourceDdlPath(file)) {
          throw new ToolFailure(ErrCodes.E_TOOL_FORBIDDEN, `E_TOOL_FORBIDDEN: docs_readSourceDdl 仅允许读取 ddl/ 下的 .sql 源表 DDL，拒绝访问: ${args.file}`)
        }
        const lines = store.readArtifact(file).split("\n")
        const [s, e] = args.range ?? [1, lines.length]
        if (s < 1 || e < s || e > lines.length) {
          throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `行区间非法: [${s}, ${e}]，文件共 ${lines.length} 行`)
        }
        return ok({ file, totalLines: lines.length, lineStart: s, lineEnd: e, lines: lines.slice(s - 1, e) })
      },
    }),
    defineTool<{ file: string; content: string }>({
      name: "docs_writeTargetDdl",
      description: "写入 ddl/<engine>/<表名>.sql 目标表 DDL（一表一文件、文件名=表名、@entity/@layer 文件头；落盘前按引擎规范校验，失败拒绝写盘）",
      parameters: objSchema({ file: str, content: str }, ["file", "content"]),
      execute: (args) => {
        const file = String(args.file ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
        const engine = targetDdlEngineOf(file)
        if (!engine) {
          throw new ToolFailure(ErrCodes.E_TOOL_FORBIDDEN, `E_TOOL_FORBIDDEN: docs_writeTargetDdl 仅允许写入 ddl/<engine>/ 下的目标表 .sql（engine 只取存储引擎 ${TARGET_DDL_ENGINES.join("/")}，且不得覆盖源表 *_ods.sql；Flink/Spark 不是存储引擎），拒绝访问: ${args.file}`)
        }
        const content = String(args.content ?? "").replace(/\r\n/g, "\n")
        const root = workspaceForCurrentCall(config)
        let otherFiles: Array<{ file: string; content: string }> = []
        try {
          otherFiles = listWorkspaceFiles(root, "ddl")
            .map((absolute) => path.relative(root, absolute).replaceAll(path.sep, "/"))
            .filter((candidate) => candidate !== file)
            .map((candidate) => ({ file: candidate, content: fs.readFileSync(resolveInsideWorkspace(root, candidate), "utf8") }))
        } catch (error) {
          // 路径逃逸/符号链接必须 fail closed；目录缺失等由 resolve 正常处理。
          if (error instanceof ToolFailure) throw error
        }
        const issues = validateTargetDdl({ file, engine, content, otherFiles })
        if (issues.length > 0) {
          throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, formatTargetDdlIssues(engine, issues), {
            details: { file, engine, issues },
          })
        }
        const node = store.writeManagedCodeFile(file, content, { author: "agent" })
        return ok({ file, engine, version: node.version, bytes: content.length })
      },
    }),
    defineTool<{
      operation: "validate" | "upsert" | "finalize" | "rebuild" | "design"
      docPath: string
      collection?: ModelCollection
      items?: DesignDocItem[]
      changes?: Array<{ collection: ModelCollection; items: DesignDocItem[] }>
      openQuestions?: DesignDocModel["openQuestions"]
      layers?: Array<{ code: string; purpose?: string }>
      tableMappings?: Array<{
        code?: string
        /** ads 层（面向应用的最终表）必填；ods/dim/dwd/dws 中间层可缺省。 */
        deliveryCode?: string
        layer: string
        /** 真实数据库名（如 olist_dws），不能用层编码 dws 代替。 */
        database?: string
        table: string
        engine?: string
        grain?: string
        materializes?: string[]
        sources?: string[]
      }>
      cleaningMappings?: Array<{
        code?: string
        ruleCode: string
        sourceTable?: string
        targetTable?: string
        targetLayer?: string
        engine?: string
        targetFields?: string
        targetLevel?: string
        params?: string
        exception?: string
        meaning?: string
        owner?: string
        priority?: string
        executionOrder?: string
        version?: string
      }>
      qualityMappings?: Array<{
        code?: string
        ruleCode: string
        targetTable?: string
        targetField?: string
        ruleType?: string
        params?: string
        threshold?: string
        acceptance?: string
        metricRef?: string
        meaning?: string
        owner?: string
        severity?: string
        handling?: string
        trigger?: string
      }>
      valueDomains?: Array<{
        name: string
        label?: string
        valueType: string
        source?: string
        sourceTable?: string
        values: Array<{
          code: string
          label?: string
          description?: string
          aliases?: string[]
          ordinal?: number
          parentCode?: string
        }>
        usedBy?: string[]
        remark?: string
      }>
      metricDrills?: Array<{
        metricCode: string
        sliceableBy?: string[]
      }>
      fieldHierarchies?: Array<{ child: string; parent: string; remark?: string }>
      fieldAliases?: Array<{ field: string; aliases?: string[] | string; remark?: string }>
    }>({
      name: "docs_designDoc",
      description: "维护设计文档结构化模型：upsert 按 collection 分批写条目（单次≤5）；design 整体替换提交 layers/tableMappings/值域/下钻/层级/别名；validate 返回问题摘要并调用语料 dry-run 预检；finalize 定稿门禁（E_PREFLIGHT_FAILED / E_CORPUS_PRECHECK_FAILED）；rebuild 重建基线",
      parameters: objSchema({
        operation: { type: "string", enum: ["validate", "upsert", "finalize", "rebuild", "design"] },
        docPath: str,
        collection: { type: "string", enum: ["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"] },
        items: { type: "array", items: { type: "object" } },
        changes: { type: "array", items: { type: "object" } },
        openQuestions: { type: "array", items: { type: "object" } },
        layers: { type: "array", items: { type: "object" } },
        tableMappings: { type: "array", items: { type: "object" } },
        cleaningMappings: { type: "array", items: { type: "object" } },
        qualityMappings: { type: "array", items: { type: "object" } },
        valueDomains: { type: "array", items: { type: "object" } },
        metricDrills: { type: "array", items: { type: "object" } },
        fieldHierarchies: { type: "array", items: { type: "object" } },
        fieldAliases: { type: "array", items: { type: "object" } },
      }, ["operation", "docPath"]),
      execute: async (args) => {
        const root = workspaceForCurrentCall(config)
        const docPath = args.docPath.replaceAll("\\", "/").replace(/^\.\//, "")
        const modelPath = modelPathForDocument(docPath)
        let verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
        // 旧 merged-v1 文档或未手改过的旧投影（如 2.2 旧列头）在新投影规范下会报投影不一致：
        // 先自动按当前规范重投影并刷新模型 hash，再执行本次操作；用户手改过的文档不自动覆盖。
        const uneditedDocument = Boolean(verified.model && verified.model.documentHash === sha256Text(verified.document))
        const canAutoReproject = Boolean(verified.document && (
          isLegacyMergedLayoutDocument(verified.document)
          || (uneditedDocument && verified.issues?.some(issue => issue.code === "E_DESIGN_DOC_PROJECTION_MISMATCH"))
        ))
        if (!verified.ok && verified.model && verified.document && canAutoReproject) {
          const migrated = projectDesignDocModel(verified.model, verified.document)
          if (migrated !== verified.document) {
            const documentHash = sha256Text(migrated)
            const normalized = normalizeDesignDocModel(verified.model, { documentHash, previous: verified.model })
            const finalDocument = projectDesignDocModel(normalized, migrated)
            if (sha256Text(finalDocument) === documentHash) {
              atomicWriteFileSync(resolveInsideWorkspace(root, docPath), finalDocument, 0o644)
              store.noteSelfWrite(docPath, finalDocument)
              writeDesignDocModel(root, docPath, normalized)
              verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
            }
          }
        }
        if (args.operation === "validate" || args.operation === "finalize") {
          if (!verified.ok || !verified.model) return ok(compactVerified(verified))
          // 本地文档先落盘：语义规约后端校验不在本地执行，由用户手动「回写语义规约」上传语料后触发。
          const validatedModel = verified.model
          const referenceContext = await preflightReferenceContext({ store, client: gateway.client, canonicalFields }, root, docPath)
          const localPreflight = preflightDesignDocModel(validatedModel, referenceContext)
          // 定稿前语料 dry-run 预检（只读不落库）：将 SQL 语义诊断按 relatedCode/位置映射回 2.2/2.3/2.4 条目。
          // 后端不可用时默认降级 warning（不阻断本地 validate/finalize）；corpusPrecheckStrict 开启时升级为 error。
          const corpusPrecheck = await runDocsCorpusPrecheck({
            root,
            client: gateway.client,
            model: validatedModel,
            docPath,
            cache: corpusPrecheckCache,
            strictUnavailable: corpusPrecheckStrict(),
          })
          const preflight = {
            ok: localPreflight.ok && corpusPrecheck.ok,
            issues: [...localPreflight.issues, ...corpusPrecheck.issues],
          }
          const corpusSummary = summarizeDocsCorpusPrecheck(corpusPrecheck)
          // 相对「上次校验」的增量：基线是上次 validate/finalize 落下的问题签名快照。
          const baseline = readIssueBaseline(root, docPath)
          const issueSplit = splitIssuesBySignatures(preflight.issues, baseline ?? [])
          const summaryWithBaseline = baseline
            ? `相对上次校验：新增 ${issueSplit.introduced.length} 条 / 存量 ${issueSplit.preExisting.length} 条`
            : `首次校验（无历史基线）：共 ${preflight.issues.length} 条`
          // finalize 是定稿门禁：本地预检或语料 dry-run 存在阻断级错误时确定性失败，阻断定稿。
          if (args.operation === "finalize" && !preflight.ok) {
            writeIssueBaseline(root, docPath, preflight.issues.map(issueSignature))
            const corpusOnlyFailure = localPreflight.ok && !corpusPrecheck.ok
            return ok({
              ok: false,
              code: corpusOnlyFailure ? "E_CORPUS_PRECHECK_FAILED" : "E_PREFLIGHT_FAILED",
              message: corpusOnlyFailure
                ? "定稿语料预检未通过：后端 dry-run 返回阻断级 ERROR（按 issues 修复后重新 finalize）"
                : "定稿预检未通过：引用真实性/语料语义校验存在阻断级错误，修复后重新 finalize",
              issues: preflight.issues,
              ...issueSplit,
              issueSummary: summaryWithBaseline,
              preflight,
              corpusPrecheck: corpusSummary,
              passed: false,
            })
          }
          writeIssueBaseline(root, docPath, preflight.issues.map(issueSignature))
          return ok({
            ...compactVerified(verified),
            preflight,
            corpusPrecheck: corpusSummary,
            passed: verified.ok && preflight.ok,
            ...issueSplit,
            issueSummary: summaryWithBaseline,
          })
        }
        if (args.operation === "design") {
          // 数仓设计轮：分层选型与交付对象→物理表映射只在这里定义（整体替换）。
          if (!verified.ok || !verified.model) return ok(compactVerified(verified))
          const model = verified.model
          const layers = (args.layers ?? []).map(layer => {
            const code = String(layer.code ?? "").trim()
            return {
              code,
              // purpose 缺省时回填标准分层定义（layers.ts），保证设计文档第 2 章始终携带层职责。
              purpose: String(layer.purpose ?? "").trim() || defaultLayerPurpose(code),
            }
          }).filter(layer => layer.code)
          const invalidLayer = layers.find(layer => !(LAYERS as readonly string[]).includes(layer.code))
          if (invalidLayer) {
            return ok({ ok: false, code: "E_DESIGN_LAYER_INVALID", message: `未知分层 ${invalidLayer.code}；合法分层：${LAYERS.join("/")}` })
          }
          // 分层选型必须显式给出：不允许只提交 tableMappings 让投影器隐式推断层。
          if (layers.length === 0) {
            return ok({
              ok: false, code: "E_DESIGN_INVALID",
              issues: ["layers 为空：分层选型是数仓设计职责，请在 design 轮显式提交 layers（整体替换语义，需同时携带 tableMappings）"],
            })
          }
          const deliveryCodes = new Set(model.deliveryObjects.filter(item => item.changeStatus !== "removed").map(item => item.code))
          const indicatorCodes = new Set(model.indicators.filter(item => item.changeStatus !== "removed").map(item => item.code))
          const activeCleaningRules = model.cleaningRules.filter(item => item.changeStatus !== "removed")
          const activeQualityRules = model.qualityRules.filter(item => item.changeStatus !== "removed")
          const cleaningRuleCodes = new Set(activeCleaningRules.map(item => item.code))
          const qualityRuleCodes = new Set(activeQualityRules.map(item => item.code))
          const declaredLayers = new Set(layers.map(layer => layer.code))
          const rawMappings = (args.tableMappings ?? []).map((mapping, index) => ({
            code: String(mapping.code ?? "").trim() || `TM_${String(index + 1).padStart(2, "0")}`,
            ...(String(mapping.deliveryCode ?? "").trim() ? { deliveryCode: String(mapping.deliveryCode ?? "").trim() } : {}),
            layer: String(mapping.layer ?? "").trim().toLowerCase(),
            ...(String(mapping.database ?? "").trim() ? { database: String(mapping.database ?? "").trim().toLowerCase() } : {}),
            table: normalizeDesignTableName(mapping.table),
            ...(mapping.engine ? { engine: String(mapping.engine).trim() } : {}),
            ...(mapping.grain ? { grain: String(mapping.grain).trim() } : {}),
            materializes: (mapping.materializes ?? []).map(value => String(value).trim()).filter(Boolean),
            sources: (mapping.sources ?? []).map(value => String(value).trim()).filter(Boolean),
          })).filter(mapping => mapping.layer && mapping.table)
          const mappingLayerIndex = new Map<string, string>()
          const tableDatabaseIndex = new Map<string, string>()
          for (const mapping of rawMappings) {
            if (!mappingLayerIndex.has(mapping.table)) mappingLayerIndex.set(mapping.table, mapping.layer)
            if (mapping.database && !tableDatabaseIndex.has(mapping.table)) tableDatabaseIndex.set(mapping.table, mapping.database)
          }
          const mappings = rawMappings.map(mapping => ({
            ...mapping,
            sources: normalizeTableReferenceList(mapping.sources, mappingLayerIndex, "ods", tableDatabaseIndex),
          }))
          // 清洗/质检物理映射：ruleCode 锚定文档模型中的规则，整体替换；投影驱动 2.3/2.4。
          const cleaningMappings = (args.cleaningMappings ?? []).map((mapping, index) => {
            const targetTable = normalizeDesignTableName(mapping.targetTable)
            const targetLayer = String(mapping.targetLayer ?? "").trim().toLowerCase()
              || (targetTable ? mappingLayerIndex.get(targetTable) ?? "" : "")
            const sourceTable = normalizeTableReferenceList(mapping.sourceTable, mappingLayerIndex, "ods", tableDatabaseIndex).join("、")
            return {
              code: String(mapping.code ?? "").trim() || `CM_${String(index + 1).padStart(2, "0")}`,
              ruleCode: String(mapping.ruleCode ?? "").trim(),
              ...(sourceTable ? { sourceTable } : {}),
              ...(targetTable ? { targetTable } : {}),
              ...(targetLayer ? { targetLayer } : {}),
              ...optionalStrings(mapping as Record<string, unknown>, ["engine", "targetFields", "targetLevel", "params", "exception", "meaning", "owner", "priority", "executionOrder", "version"]),
            }
          }).filter(mapping => mapping.ruleCode)
          const qualityMappings = (args.qualityMappings ?? []).map((mapping, index) => {
            const rawType = String(mapping.ruleType ?? "").trim()
            const rawSeverity = String(mapping.severity ?? "").trim()
            const rawTrigger = String(mapping.trigger ?? "").trim()
            const rawHandling = String(mapping.handling ?? "").trim()
            const ruleType = rawType ? (normalizeQualityRuleType(rawType) || rawType) : ""
            const severity = rawSeverity ? (normalizeQualitySeverity(rawSeverity) || rawSeverity) : ""
            const trigger = rawTrigger ? (normalizeQualityTrigger(rawTrigger) || rawTrigger) : ""
            const handling = rawHandling ? (normalizeQualityHandling(rawHandling) || rawHandling) : ""
            const targetTable = normalizeDesignTableName(mapping.targetTable) || String(mapping.targetTable ?? "").trim()
            const targetField = normalizeColumnNames(mapping.targetField).join("、")
            return {
              code: String(mapping.code ?? "").trim() || `QM_${String(index + 1).padStart(2, "0")}`,
              ruleCode: String(mapping.ruleCode ?? "").trim(),
              ...(targetTable ? { targetTable } : {}),
              ...(targetField ? { targetField } : {}),
              ...(ruleType ? { ruleType } : {}),
              ...(severity ? { severity } : {}),
              ...(handling ? { handling } : {}),
              ...(trigger ? { trigger } : {}),
              ...optionalStrings(mapping as Record<string, unknown>, ["params", "threshold", "acceptance", "metricRef", "meaning", "owner"]),
            }
          }).filter(mapping => mapping.ruleCode)
          const trimText = (value: unknown): string => String(value ?? "").trim()
          // 共享值域（2.5）：整体替换；包含值域来源与引用表（引用表模式枚举值留空）。
          const valueDomains = (args.valueDomains ?? []).map((valueDomain) => ({
            name: trimText(valueDomain.name),
            ...(trimText(valueDomain.label) ? { label: trimText(valueDomain.label) } : {}),
            valueType: trimText(valueDomain.valueType),
            ...(trimText(valueDomain.source) ? { source: trimText(valueDomain.source) } : {}),
            ...(trimText(valueDomain.sourceTable) ? { sourceTable: trimText(valueDomain.sourceTable) } : {}),
            values: (valueDomain.values ?? []).map((value) => ({
              code: trimText(value.code),
              ...(typeof value.label === "string" && value.label.trim() ? { label: value.label.trim() } : {}),
              ...(typeof value.description === "string" && value.description.trim() ? { description: value.description.trim() } : {}),
              ...(Array.isArray(value.aliases)
                ? { aliases: value.aliases.map(alias => trimText(alias)).filter(Boolean) }
                : {}),
              ...(typeof value.ordinal === "number" && Number.isInteger(value.ordinal) ? { ordinal: value.ordinal } : {}),
              ...(trimText(value.parentCode) ? { parentCode: trimText(value.parentCode) } : {}),
            })),
            ...(Array.isArray(valueDomain.usedBy)
              ? { usedBy: valueDomain.usedBy.map(ref => trimText(ref)).filter(Boolean) }
              : {}),
            ...(trimText(valueDomain.remark) ? { remark: trimText(valueDomain.remark) } : {}),
          }))
          // 指标下钻维度约束（2.2）：sliceableBy 无序下钻白名单，整体替换。
          const metricDrills = (args.metricDrills ?? []).map((drill) => ({
            metricCode: trimText(drill.metricCode),
            ...(Array.isArray(drill.sliceableBy)
              ? { sliceableBy: drill.sliceableBy.map(ref => trimText(ref)).filter(Boolean) }
              : {}),
          }))
          // 字段层级（2.6）：child → parent，整体替换。
          const fieldHierarchies = (args.fieldHierarchies ?? []).map((hierarchy) => ({
            child: trimText(hierarchy.child),
            parent: trimText(hierarchy.parent),
            ...(trimText(hierarchy.remark) ? { remark: trimText(hierarchy.remark) } : {}),
          }))
          // 字段别名（2.7）：SourceField.payload.aliases，整体替换。
          const fieldAliases = (args.fieldAliases ?? []).map((alias) => {
            const rawAliases = Array.isArray(alias.aliases)
              ? alias.aliases
              : typeof alias.aliases === "string"
                ? String(alias.aliases).split(/[、,，;；\n]+/)
                : []
            return {
              field: trimText(alias.field),
              aliases: [...new Set(rawAliases.map(value => trimText(value)).filter(Boolean))],
              ...(trimText(alias.remark) ? { remark: trimText(alias.remark) } : {}),
            }
          })
          const issues: string[] = []
          const warnings: string[] = []
          // 整体替换语义下的删除审计：上一轮有、这一轮漏提的物理表必须显式提示，避免静默消失。
          const previousMappings = model.design?.tableMappings ?? []
          const nextTables = new Set(mappings.map(mapping => `${mapping.layer}.${mapping.table}`))
          for (const previous of previousMappings) {
            if (nextTables.has(`${previous.layer}.${previous.table}`)) continue
            warnings.push(`表映射 ${previous.layer}.${previous.table}（${previous.code}）在本次 design 轮被移除（整体替换语义）`)
          }
          const nextValueDomains = new Set(valueDomains.map(valueDomain => valueDomain.name.toLowerCase()))
          for (const previous of model.design?.valueDomains ?? []) {
            if (!previous.name || nextValueDomains.has(previous.name.trim().toLowerCase())) continue
            warnings.push(`值域定义 ${previous.name} 在本次 design 轮被移除（整体替换语义）`)
          }
          const nextMetricDrills = new Set(metricDrills.map(drill => drill.metricCode))
          for (const previous of model.design?.metricDrills ?? []) {
            if (nextMetricDrills.has(previous.metricCode.trim())) continue
            warnings.push(`指标 ${previous.metricCode} 的下钻维度约束在本次 design 轮被移除（整体替换语义）`)
          }
          const nextFieldHierarchies = new Set(fieldHierarchies.map(hierarchy => `${hierarchy.child}->${hierarchy.parent}`))
          for (const previous of model.design?.fieldHierarchies ?? []) {
            if (nextFieldHierarchies.has(`${previous.child}->${previous.parent}`)) continue
            warnings.push(`字段层级 ${previous.child} → ${previous.parent} 在本次 design 轮被移除（整体替换语义）`)
          }
          const nextFieldAliases = new Set(fieldAliases.map(alias => alias.field))
          for (const previous of model.design?.fieldAliases ?? []) {
            if (nextFieldAliases.has(previous.field.trim())) continue
            warnings.push(`字段别名 ${previous.field} 在本次 design 轮被移除（整体替换语义）`)
          }
          for (const [index, valueDomain] of valueDomains.entries()) {
            if (!valueDomain.name) issues.push(`valueDomains[${index}]: 值域编码 name 不能为空`)
            if (!valueDomain.valueType) issues.push(`valueDomains[${index}]（${valueDomain.name || index + 1}）: 缺少 valueType`)
          }
          for (const [index, drill] of metricDrills.entries()) {
            if (!drill.metricCode) issues.push(`metricDrills[${index}]: 缺少 metricCode`)
          }
          for (const [index, hierarchy] of fieldHierarchies.entries()) {
            if (!hierarchy.child || !hierarchy.parent) issues.push(`fieldHierarchies[${index}]: 子字段 child 与父字段 parent 均不能为空`)
          }
          for (const [index, alias] of fieldAliases.entries()) {
            if (!alias.field) issues.push(`fieldAliases[${index}]: 缺少字段 field`)
          }
          // 映射编码与「表 × 指标」声明必须唯一：重复会让 2.2/2.3/2.4 出现重复行。
          const declaredMappingCodes = new Set<string>()
          for (const [label, list] of [
            ["tableMappings", mappings],
            ["cleaningMappings", cleaningMappings],
            ["qualityMappings", qualityMappings],
          ] as const) {
            for (const mapping of list) {
              const key = mapping.code.toUpperCase()
              if (declaredMappingCodes.has(`${label}:${key}`)) issues.push(`${label}: 映射编码 ${mapping.code} 重复，映射编码必须唯一`)
              declaredMappingCodes.add(`${label}:${key}`)
            }
          }
          const declaredMaterialization = new Set<string>()
          for (const mapping of mappings) {
            for (const metric of mapping.materializes) {
              const key = `${mapping.layer}.${mapping.table}::${metric}`
              if (declaredMaterialization.has(key)) {
                issues.push(`${mapping.code}: 指标 ${metric} 在 ${mapping.layer}.${mapping.table} 的 materializes 中重复声明`)
              }
              declaredMaterialization.add(key)
            }
          }
          for (const mapping of mappings) {
            // ads 是面向应用的最终结果表，必须绑定业务交付对象；中间层（ods/dim/dwd/dws）不绑定。
            if (mapping.deliveryCode) {
              if (!deliveryCodes.has(mapping.deliveryCode)) issues.push(`${mapping.code}: deliveryCode ${mapping.deliveryCode} 不在设计文档模型交付对象中`)
            } else if (mapping.layer === "ads") {
              issues.push(`${mapping.code}: ads 层物理表 ${mapping.table} 必须绑定业务交付对象 deliveryCode`)
            }
            if (!layers.some(layer => layer.code === mapping.layer)) issues.push(`${mapping.code}: 层 ${mapping.layer} 未在 layers 中声明`)
            for (const metric of mapping.materializes) {
              // 脏引用会让 2.2 静默丢掉该指标，属于设计轮就要拦下的错误。
              if (!indicatorCodes.has(metric)) issues.push(`${mapping.code}: materializes 引用不存在的指标 ${metric}`)
            }
          }
          for (const code of deliveryCodes) {
            if (!mappings.some(mapping => mapping.deliveryCode === code)) warnings.push(`交付对象 ${code} 没有任何物理表映射`)
          }
          for (const mapping of cleaningMappings) {
            if (!cleaningRuleCodes.has(mapping.ruleCode)) issues.push(`${mapping.code}: ruleCode ${mapping.ruleCode} 不在设计文档模型清洗规则中`)
            if (mapping.targetLayer && !declaredLayers.has(mapping.targetLayer)) issues.push(`${mapping.code}: 目标层 ${mapping.targetLayer} 未在 layers 中声明`)
          }
          for (const mapping of qualityMappings) {
            if (!qualityRuleCodes.has(mapping.ruleCode)) issues.push(`${mapping.code}: ruleCode ${mapping.ruleCode} 不在设计文档模型质检规则中`)
          }
          for (const rule of activeCleaningRules) {
            if (!cleaningMappings.some(mapping => mapping.ruleCode === rule.code)) warnings.push(`清洗规则 ${rule.code} 没有物理实现映射，2.3 节将显示未映射`)
          }
          for (const rule of activeQualityRules) {
            if (!qualityMappings.some(mapping => mapping.ruleCode === rule.code)) warnings.push(`质检规则 ${rule.code} 没有物理检测目标映射，2.4 节将显示未映射`)
          }
          if (issues.length) return ok({ ok: false, code: "E_DESIGN_INVALID", issues, warnings })
          if (mappings.length === 0 && !model.design?.tableMappings?.length) {
            return ok({ ok: false, code: "E_DESIGN_MISSING", message: "tableMappings 为空：数仓分层与物理表映射是数仓设计职责，请在 design 轮提供 layers + tableMappings" })
          }
          const design = {
            layers,
            tableMappings: mappings,
            cleaningMappings,
            qualityMappings,
            valueDomains,
            metricDrills,
            fieldHierarchies,
            fieldAliases,
          }
          const domain = designDocModelPathForDoc(docPath)!.domain
          // 旧 9 章文档一次性升级为单文档两部分结构（搬运自由章节，托管章节重新投影）。
          const migrated = !isMergedDesignDoc(verified.document)
          const base = migrated ? upgradeDesignDocument(model, verified.document, domain) : verified.document
          const candidate = { ...model, design } as DesignDocModel
          let normalized = normalizeDesignDocModel(candidate, { documentHash: model.documentHash, previous: model })
          const projected = projectDesignDocModel(normalized, base)
          const documentHash = sha256Text(projected)
          normalized = normalizeDesignDocModel(normalized, { documentHash, previous: model })
          const finalDocument = projectDesignDocModel(normalized, projected)
          if (sha256Text(finalDocument) !== documentHash) {
            throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "设计轮规范化前后投影不一致，拒绝写入")
          }
          const finalVerification = verifyDesignDocModel({ model: normalized, document: finalDocument, actualDocumentHash: documentHash, previous: model })
          if (!finalVerification.ok) return ok({ ok: false, code: "E_DESIGN_INVALID", issues: finalVerification.issues, warnings })
          // 设计轮内联预检：不阻断写盘（定稿门禁在 finalize），让引用问题当场可见。
          const referenceContext = await preflightReferenceContext({ store, client: gateway.client, canonicalFields }, root, docPath)
          const preflight = preflightDesignDocModel(normalized, referenceContext)
          // 本次设计轮引入的问题 vs 改动前就存在的：基线用改动前的模型跑同一预检。
          const designSplit = splitIssuesByBaseline(
            preflight.issues,
            preflightDesignDocModel(model, referenceContext).issues,
          )
          atomicWriteFileSync(resolveInsideWorkspace(root, docPath), finalDocument, 0o644)
          store.noteSelfWrite(docPath, finalDocument)
          writeDesignDocModel(root, docPath, normalized)
          store.ensureVersioned(docPath)
          return ok({
            ok: true,
            operation: "design",
            modelPath,
            warnings,
            preflight,
            ...designSplit,
            preflightPassed: preflight.ok,
            document: { artifact: docPath, chars: finalDocument.length, migrated },
          })
        }
        if (!verified.document) return ok(compactVerified(verified))
        if (!verified.model && args.operation !== "rebuild") return ok(compactVerified(verified))
        // 已有模型但 hash/投影失效时，托管章节可能包含用户的外部修改。
        // 不允许 upsert/rebuild 直接覆盖；先由用户核对并恢复模型投影，或显式处理差异。
        if (verified.model && !verified.ok) return ok(compactVerified(verified))

        const previous = verified.model
        // rebuild 仅用于已有文档的显式模型初始化；它不会从自由 Markdown 反推条目，
        // 而是建立空模型并保留正文，后续必须通过 upsert 提供结构化事实。
        let draft = previous ?? emptyDesignDocModel()
        const changes = [
          ...(args.collection && args.items?.length ? [{ collection: args.collection, items: args.items }] : []),
          ...(args.changes ?? []),
        ]
        for (const change of changes) {
          if (!Array.isArray(change.items) || change.items.length === 0) continue
          draft = {
            ...draft,
            [change.collection]: mergeModelItems(draft[change.collection], change.items),
          } as DesignDocModel
        }
        if (args.openQuestions) draft = { ...draft, openQuestions: args.openQuestions }
        // 存量问题 vs 本次引入：模型校验是全量的，局部修改也常被存量问题挡住；
        // 用「改动前的模型」跑一遍同一条校验链作为基线，把两类问题分开返回。
        const baselineIssues = previous ? verifyDesignDocModel({ model: previous }).issues : []
        const splitIssues = <T extends { code: unknown; itemRef?: string; field?: string; message: string }>(issues: T[]) =>
          splitIssuesByBaseline(issues, baselineIssues as unknown as T[])

        // 清洗元数据变更提示：实现 SQL 由 ETL SQL 锚点承接，这里仅提示复核相关指标口径。
        const cleaningWarnings: string[] = []
        const previousCleaning = new Map((previous?.cleaningRules ?? []).map(item => [item.code.toUpperCase(), item]))
        for (const rule of draft.cleaningRules) {
          const before = previousCleaning.get(rule.code.toUpperCase())
          if (!before || before.changeStatus === "removed") continue
          if (cleaningFingerprint(before) === cleaningFingerprint(rule)) continue
          cleaningWarnings.push(`清洗规则 ${rule.code} 的元数据已变更，请确认受影响的指标逻辑契约与 caliberVersion`)
        }

        const identity = verifyDesignDocModel({ model: draft, previous })
        if (!identity.ok) {
          return ok({ ok: false, code: "E_DESIGN_DOC_ID_IMMUTABLE", issues: identity.issues, ...splitIssues(identity.issues), modelPath })
        }

        // 本地写作只做结构/格式/投影校验；语义规约解析与错误反馈在用户手动回写语料后发生。

        // 先归一化再投影：字段别名归一化与旧物理字段迁移会改变投影内容，
        // 必须基于归一化后的模型计算文档 hash，否则会误报“规范化前后投影不一致”。
        let normalized = normalizeDesignDocModel(draft, { documentHash: sha256Text(verified.document), previous })
        const firstProjection = projectDesignDocModel(normalized, verified.document)
        const documentHash = sha256Text(firstProjection)
        normalized = normalizeDesignDocModel(normalized, { documentHash, previous })
        const finalDocument = projectDesignDocModel(normalized, firstProjection)
        if (sha256Text(finalDocument) !== documentHash) {
          throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "规范化前后设计文档模型投影不一致，拒绝写入")
        }
        const finalVerification = verifyDesignDocModel({ model: normalized, document: finalDocument, actualDocumentHash: documentHash, previous })
        if (!finalVerification.ok) {
          return ok({ ok: false, code: "E_DESIGN_DOC_INVALID", issues: finalVerification.issues, ...splitIssues(finalVerification.issues), modelPath })
        }

        const absoluteDoc = resolveInsideWorkspace(root, docPath)
        atomicWriteFileSync(absoluteDoc, finalDocument, 0o644)
        store.noteSelfWrite(docPath, finalDocument)
        writeDesignDocModel(root, docPath, normalized)
        store.ensureVersioned(docPath)
        return ok({
          ok: true,
          operation: args.operation,
          modelPath,
          docHash: documentHash,
          counts: Object.fromEntries(["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"].map(key => [key, normalized[key as ModelCollection].length])),
          ...(cleaningWarnings.length ? { warnings: cleaningWarnings } : {}),
        })
      },
    }),
    defineTool<{ round: number; violations: Array<{ level: string; [key: string]: unknown }> }>({
      name: "docs_fixLoopGate",
      description: "修正循环门禁（确定性）：error 清零放行；超 4 轮输出失败报告终止",
      parameters: objSchema({ round: num, violations: { type: "array", items: { type: "object" } } }, ["round", "violations"]),
      execute: (args) => {
        const state: FixLoopState = { round: args.round, violations: args.violations as never }
        const decision = fixLoopDecision(state)
        return ok(decision)
      },
    }),
  ]
  registerTools(ctx, tools, { requiresMode: "docs" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

/** 源表 DDL 通道：仅允许 ddl/ 目录下的 .sql 文件（docs 只读探查用）。 */
function isSourceDdlPath(file: string): boolean {
  return file.startsWith("ddl/") && file.length > "ddl/".length && /\.sql$/i.test(file)
}

/** 目标表 DDL 只接受存储引擎（Flink/Spark 是计算引擎，不作为目标表 DDL 目录）。 */
function targetDdlEngineOf(file: string): TargetDdlEngine | undefined {
  if (/_ods\.sql$/i.test(file)) return undefined
  const match = file.match(/^ddl\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_.-]+\.sql$/i)
  if (!match) return undefined
  const raw = match[1]!.toLowerCase()
  const engine = TARGET_DDL_ENGINE_ALIASES[raw] ?? raw
  return (TARGET_DDL_ENGINES as readonly string[]).includes(engine) ? engine as TargetDdlEngine : undefined
}

/** 校验结果压缩：不回传整份 model/document，避免 50KB 级全文反复进入模型上下文。 */
function compactVerified(verified: ReturnType<typeof loadVerifiedDesignDocModel>) {
  const model = verified.model
  const counts = model
    ? Object.fromEntries(
        (["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"] as const).map((key) => [key, model[key]?.length ?? 0]),
      )
    : undefined
  return {
    ok: verified.ok,
    ...(verified.code ? { code: verified.code } : {}),
    ...(verified.message ? { message: verified.message } : {}),
    issues: verified.issues,
    modelPath: verified.modelPath,
    documentHash: verified.documentHash,
    ...(counts ? { counts } : {}),
  }
}

/** 判断业务内容是否变化；后端回执/校验时间变化本身不触发重新解析。 */
function gateItemFingerprint(item: DesignDocItem): string {
  return JSON.stringify({
    code: item.code,
    name: item.name,
    assetId: item.assetId,
    proposedId: item.proposedId,
    docRef: item.docRef,
    fields: item.fields,
    extra: Object.fromEntries(Object.entries(item.extra ?? {}).filter(([key]) => key !== "sqlRuleValidation")),
  })
}

/** 提取指定字符串字段并 trim，空值丢弃。 */
function optionalStrings(source: Record<string, unknown>, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of keys) {
    const value = String(source[key] ?? "").trim()
    if (value) out[key] = value
  }
  return out
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
