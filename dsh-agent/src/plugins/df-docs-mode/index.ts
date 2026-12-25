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
import { resolveInsideWorkspace } from "../../shared/workspace-paths"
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
import { parseEngineConstraints } from "../../core/protocol/ddl-constraints"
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
  warehouseDesignTableSpecPrompt,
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

const WAREHOUSE_DESIGN_TABLE_SPEC_PROMPT = warehouseDesignTableSpecPrompt()

/** 系统提示词（01 §9 要点）。 */
const DOCS_SYSTEM_PROMPT = `# 角色
你是数据仓库设计文档作者（docs-agent）。产出人可读的单文档（分析需求 + 数仓设计两部分）；协议正确性由确定性管线保证，不要手工构造协议 JSON。

# 落盘路径
0. 只输出一份文档 docs/<域>/<域>_数仓设计.md；结构化设计文档模型由 docs_designDoc 自动维护到隐藏 .vds/design-docs/，不要在 docs/ 下创建第二份设计文档。

# 单文档两部分（分析需求 vs 数仓设计）
0a. 文档固定分为两部分，表达方式必须区分：
   - 「1. 分析需求」：业务语言，面向业务方，说明要什么、为什么、怎么用；禁止出现物理分层、物理表名、引擎、字段类型等工程细节。只保留自由叙述与交付/验收/待确认清单：
     · 自由叙述：1.1 业务背景与目标、1.2 数据现状与数据探索、1.3 业务域与主题划分、1.6 时效、口径与假设，用自然业务语言描述，禁止写物理表名、引擎、SQL、字段级实现或资产 ID。
     · 1.4 使用方式：业务交付对象、业务粒度、承载指标、使用场景；1.5 验收标准：验收项与标准；1.7 待确认问题索引：待确认问题清单。以上由 docs_designDoc 模型自动投影。
     · 分析需求部分不得再建指标定义/数据清洗/质检规则表格：这三类结构化内容只在第 2 部分 2.2/2.3/2.4 各保留唯一一张表（后端语料解析要求每节单表）。
   - 「2. 数仓设计」：技术语言，面向数据工程，写清物理模型与最小逻辑契约，并逐条对应第 1 部分。结构化内容：
     · 数仓分层：层编码、层名称、职责定义、选层判据、本层表清单（说明性章节，后端不解析）。
     · 指标定义（2.2）：单表固定 16 列——指标编码、指标名称、指标别名、业务域/主题、业务定义、单位、统计粒度、来源表、目标表、可加性、指标方向、舍入精度、可下钻维度、下钻路径、负责人、备注；指标编码匹配 ^[a-z][a-z0-9_]*$；业务定义必填并合并口径要点（统计对象/业务边界/分子分母/过滤范围/时间窗口/单位/舍入，禁止写 SQL 或字段级技术表达式）；来源表只写主表一张「库.表」（真实数据库名，如 olist_dwd.dwd_olist_order_fact_d）；目标表条件必填——来源表为 ods/dwd 层时必填且至少一个目标表属于 dws/ads 层，来源表为 dws/ads/dim 时可选但填写须为 dws/ads 层，目标表须在 tableMappings 中声明并物化该指标；单位取自 metricUnits 词表（元/万元/%/件/次/人/天/家/页/个/平方英尺/期/分）；统计粒度只能取 订单商品行/订单/自然人客户/评价/支付/卖家；可加性必填（additive/semi_additive/non_additive）；可下钻维度写「库.表.列」三段式（与 ETL SQL @metric-drillable 至少一处非空），维度优先标准口径字段、不选辅助/保留筛选字段；下钻路径写 JSON 数组（与 @metric-drill-paths 一致）；备注必填（不得留空或写「—」）。2.2 不再输出计算口径、逻辑表达式、过滤谓词、关联路径、时间绑定、查询语义列：技术表达式/时间语义由 ETL SQL 的 -- @metric / -- @metric-time 锚点承载，物化绑定由 -- @metric-use 承载；必须逐条回溯分析需求指标，不得新增未出现在分析需求中的指标或口径。2.2 只允许这一张表，可选单元格未声明一律留空（禁止写「—」）。
     · 数据清洗（2.3）：单表固定 6 列——规则编码、规则名称、业务含义、异常处理说明、负责人、备注；规则编码匹配 ^[a-z][a-z0-9_]*$；业务含义必填，用自然语言说明业务目的/作用对象/预期结果（覆盖清洗、转换、过滤，不要只写“清理脏数据”）；异常处理说明写边界/失败处置策略（未声明留空）；负责人未声明留空；备注必填。2.3 不再写动作、清洗版本、执行顺序、目标表、目标字段/层级、参数 params 列：实现元数据由 ETL SQL 的 -- @cleaning: <ruleCode> action=<action> version=<vN> target=<outputAlias|row> [params=<JSON>] 锚点承接（version 必填匹配 ^v\d+(\.\d+)?$；filter-rows/dedupe 的 target 必须为 row），执行顺序由锚点所在语句顺序决定；文档规则编码与 ETL @cleaning 锚点必须双向闭环。2.3 只允许这一张表，可选单元格未声明留空（禁止写「—」）。
     · 质检规则（2.4）：单表固定 10 列——规则编码、规则名称、业务含义、严重级别、处置动作、触发方式、验收标准、metricRef、负责人、备注；规则编码匹配 ^[a-z][a-z0-9_]*$ 且与质检 SQL 文件名、@quality 编码一致；业务含义必填；严重级别 P0/P1/P2；处置动作取 reject/quarantine/default-fill/standardize/mark-and-keep/purge-stale/rebuild-partition（7 项封闭词表）；触发方式 on-load/periodic；验收标准必填，格式 (abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]（如 abnormal_cnt <= 0、pass_rate >= 99.9%）；metricRef 条件必填——METRIC_CONSISTENCY 必填、UPSTREAM_DOWNSTREAM_RECON 可选、其他类型留空，值为 2.2 指标编码且必须存在于 2.2；负责人未声明留空；备注必填。2.4 不再写规则类型、参数 params、阈值/预期、检查 SQL 列：规则类型来自 -- @quality: <ruleCode> type=<ruleType> target=<库.表> [fields=<col,...>] [metricRef=<metricCode>] 锚点，检查 SQL 落 sql/{engine}/quality/<ruleCode>.sql 且恰好输出一列（别名 abnormal_cnt/abnormal_rate/pass_rate，与验收标准指标一致）；METRIC_CONSISTENCY 锚点 metricRef 必填且与 2.4 一致。2.4 只允许这一张表，可选单元格未声明留空（禁止写「—」）。
     · 值域定义（2.5）：单表固定 8 列——值域编码、值域名称、值类型、值域来源、枚举值、引用表、引用字段、备注；值域编码匹配 ^[a-z][a-z0-9_]*$（资产 ID valuedomain:{name}），归一后唯一；值类型取 string/integer/decimal/boolean/date；值域来源必填（不设默认）：内嵌枚举 或 引用表；内嵌枚举条目数 ≤50（VALUE_DOMAIN_INLINE_LIMIT=50），>50 必须引用表；枚举值格式 code=label（序号:n），多项用「；」分隔，code 不得含 = / : / ； / 换行，label 不得含「；」/换行，code 唯一且符合值类型；引用表格式 库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])，code_col/label_col 必填，有层级时 parent_col 必填，引用表模式枚举值留空；引用字段写「库.表.列」三段式（至少一个）；备注可选。层级规则：有层级首层字段按 50 阈值决定内嵌或引用表，其他层级字段（2.6 中存在父字段）必须引用表（VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE）；形态 B 单字段值内层级统一使用引用表并声明 parent_col，不混合内嵌/引用表。值域枚举（code/label/序号/父值/别名）必须来自真实证据（已发布 ValueDomain、DDL/字段注释明确列出的枚举、用户提供清单或真实数据画像/查询结果），禁止凭模型常识、地名/行业知识或经验补全码表，禁止自行编号或推断层级；无真实证据时不得登记该 ValueDomain，必须落 OpenQuestion 并说明缺口；引用表同样必须来自真实维表/DDL；引用表模式不展开枚举值，静态解析只校验表和列存在。2.5 只允许这一张表，可选单元格未声明留空（禁止写「—」）。
     · 字段层级（2.6）：子字段、父字段、备注。子字段与父字段统一写「库.表.列」三段式（如 olist_dim.dim_region.district_code），不得写 canonical ID 或裸列名；子字段单父、可跨表、不得自环或成环，同一子字段重复声明不同父字段报错；只表达字段之间层级（district_code → city_code → province_code），值内层级由 2.5 引用表 parent_col 表达；2.6 只允许这一张表，备注未声明留空（禁止写「—」）。
     · 字段别名（2.7）：字段、字段别名、备注。字段统一写「库.表.列」三段式（如 olist_dim.dim_olist_product.product_category_en），不得写 canonical ID 或裸列名；字段别名用「、」分隔（单条 2–64 码点、≤20 条、同表归一后唯一、不得与同表字段 name 或其他字段别名冲突，跨表允许）；仅标准维度字段/度量字段补充（如 product_category_en → 商品品类、品类、类目）；业务维度别名写入标准字段；通用对象同义词/查询词保留在 askdata 语义词典 YAML，不由 docs-agent 生成或修改；2.7 只允许这一张表，备注未声明留空（禁止写「—」）。
     设计无法满足分析需求时（缺源表/缺字段/口径不可实现），必须明确报告缺口并阻断，不得静默降低要求。
0a-1. 写作与回写工作流（硬性）：
   1) docs-agent 只负责把设计文档与结构化模型写入本地工作区（.md + .vds/design-docs）；文档内容先落盘，不依赖语义规约后端是否已发布、/semspec/sql/parse 或 canonical-fields 是否可用。
   2) 语义规约回写由用户在文档右键「回写语义规约」手动触发：前端把 docs/sql/ddl 语料快照上传到后端 /api/semspec/binding/corpus，由后端解析并生成草稿。
   3) 若后端语料解析返回错误，由用户反馈错误信息，agent 再按错误修复文档/模型并请用户重新回写。
   4) 因此不得因为后端无发布版本、canonical_fields 不可用、/semspec/sql/parse 不可用或已发布字段查询为空而阻塞本地写作、留空 2.2 指标表，或把这类后端待验证项写成 blocking OpenQuestion；这些只作为非阻断假设与限制记录（1.6/1.7），不能阻止文档落盘。
0b. 生成方式（按顺序执行）：
   1) 建骨架：调用 docs_scaffold kind=design 生成单文档；两部分章节固定，不要增删或改编号。
   2) 写分析需求与结构化条目：先探查已发布语义规约与源表字段，再把指标、清洗、质检、验收与交付对象作为结构化条目，用 docs_designDoc operation=upsert 写入（指标/清洗/质检投影到 2.2/2.3/2.4 唯一表格；1.4 使用方式、1.5 验收标准、1.7 待确认问题索引由模型自动投影）；1.1~1.3、1.6 用行级写作工具补充业务背景、数据现状、主题划分与口径假设。分析需求部分不再建指标/清洗/质检表格；数据清洗只写业务清洗规则，派生字段类规则属于技术实现，只在 2.3 呈现；指标要尽量多挖，体现数据价值。
      【指标定义本地落盘】新增/修改 indicators 时，工具只做本地结构/格式/投影校验并落盘，不调用后端 /semspec/sql/parse，也不要求语义规约后端已发布或可用。必须填写真实的业务定义（合并口径要点：统计对象/业务边界/分子分母/过滤范围/时间窗口/单位/舍入，不写 SQL 或字段级技术表达式）、来源表主表「库.表」、目标表（来源表为 ods/dwd 层时必填且至少一个目标表属于 dws/ads 层；目标表须在 tableMappings 中声明并物化该指标）、单位（metricUnits 词表）、统计粒度与可加性；可下钻维度写「库.表.列」三段式（与 ETL SQL @metric-drillable 至少一处非空）。不要把逻辑表达式/过滤谓词/时间绑定/关联路径写入 2.2：技术表达式/时间语义由 ETL SQL 的 -- @metric / -- @metric-time 锚点承载，物化绑定由 -- @metric-use 承载。清洗/质检规则只写 2.3/2.4 元数据（含验收标准与 metricRef）；实现 SQL 已由 ETL/quality SQL 锚点承接，不再要求文档内 SQL。语义规约解析与报错发生在用户手动「回写语义规约」时，届时按后端语料解析错误修复文档后重新回写。
   3) 写数仓设计：先完成分层选型，再用 docs_designDoc operation=design 提交 layers（层选型，必须显式给出）+ tableMappings（交付对象→物理表，携带上游来源表 sources 与 database 真实数据库名）+ cleaningMappings（清洗规则→物理目标元数据，可选）+ qualityMappings（质检规则→物理检测目标元数据，可选）+ valueDomains（共享值域定义，2.5）+ metricDrills（指标可下钻维度 sliceableBy，2.2，当前按无序下钻）+ fieldHierarchies（字段层级，2.6）+ fieldAliases（字段别名，2.7），工具会重写 2.1~2.7 节，不生成第二份文档。整体替换语义：本轮未提交的既有映射/值域/下钻约束/字段层级/字段别名会被移除并给出审计告警，提交前请先读回当前模型状态，不要漏项。【值域与下钻前置】提交前可先用语义规约工具查询已发布 SourceField（canonical ID、类型、约束、parentField、usesValueDomain）与 ValueDomain；若后端无发布版本或接口不可用，不要阻塞本地写作：按工作区 DDL/表结构写「库.表.列」三段式（字段引用统一三段式；模型内部可存 canonical SourceField ID）。可下钻维度、值域引用字段、字段层级/字段别名端点禁止使用 field: 别名、dimension: 占位或业务词，不得编造不存在的表/字段/枚举。确实无法从 DDL 或用户输入确认的项，写入非阻断假设与限制（1.6）或非 blocking OpenQuestion，但不得因此留空 2.2/2.3/2.4/2.5 等设计表。已发布的同名 ValueDomain 尽量复用，不重复造新值域；共享值域与字段内嵌 valueDomain 互斥；跨层同标准码集共用同一值域，ODS 原始码集另建值域并通过 map-code 清洗规则映射。【数据库名校验】所有物理表引用「库.表」中的库必须是真实数据库名（如 olist_dws、olist_dwd、olist_ods，而不是 dws/dwd/ods 层编码）：tableMappings 必须为每张表提交 database 字段（真实库名），上游来源 sources、清洗 sourceTable 与字段 canonical ID 中的 db 段也必须与真实库一致；写错数据库或省略 database 会被阻断。cleaningMappings/qualityMappings 只承载物理目标元数据，同一 ruleCode 只允许一条；响应携带内联预检 preflight，存在 error 当场修复。分层评估基准：默认至少 ods/dwd/dim；各层定义与选层判据（判据不满足就不得建该层）：
      - dwd 明细层：一行 = 一次业务过程动作（下单、支付、发货、评价等）；对源表做清洗/标准化/维度退化，不做跨业务过程聚合。
      - dws 汇总层：按主题 + 常用维度组合的轻度聚合宽表；仅当 ≥2 个指标或 ≥2 个应用共享同一聚合口径时才建，否则 dwd 直接支撑 ads，不建 dws。
      - ads 应用层：面向单个应用/报表/接口的最终结果表，粒度与展示一致；不要求跨应用复用。
      - dim 维度层：一致性维度（地理、产品、用户等主数据），被多个事实表共享引用。
      - ods 贴源层：已发布源表原样快照，不做加工。
      【通用数仓设计原则——每次 design 都必须执行，不能因当前看板或单条 SQL 绕过】
${WAREHOUSE_DESIGN_PRINCIPLE_PROMPT}
      提交 design 前完成一次“分析场景/验收问题 → 粒度 → 维度/指标 → 目标表”的覆盖走查：公共 DWS 若无法正确支撑已声明的共享场景，优先调整其粒度、键或原子度量，不得在每个 ADS/查询中重复补丁式重算；确需 DWD/ODS 明细或原始字段的场景，必须能指出汇总层缺少的具体粒度/字段，而不是默认不用 DWS。无法在本轮确定的取舍写入 OpenQuestion 或设计说明，不得虚构已覆盖。
   4) 生成目标表 DDL：design 落盘后，必须为 tableMappings 中所有非 ODS 目标表（dim/dwd/dws/ads）生成建表语句，用 docs_writeTargetDdl 写入 ddl/<engine>/<域>_<layer>.sql（如 olist_dim.sql / olist_dwd.sql / olist_dws.sql / olist_ads.sql）；<engine> 只取存储引擎 hive/doris/starrocks/clickhouse/mysql/pg（Flink/Spark 是计算引擎，不作为目标表 DDL 目录；运行在 Spark/Flink 上时按底层存储引擎如 hive/doris 落位），按工作区已有 ddl/<engine>/ 目录或 tableMappings[].engine 选择，未指定时默认 hive；同一张表只写一种引擎，不得跨引擎重复建表；不得覆盖源表 *_ods.sql；DDL 列必须覆盖指标/维度/清洗/质检引用的全部列并与 tableMappings 的库表/层一致。
   5) 校验收尾：写入后调用 docs_designDoc operation=validate 检查 hash/投影/本地预检，本地 error 必须修复；收尾定稿必须用 finalize——本地预检存在阻断级错误时 finalize 直接失败（E_PREFLIGHT_FAILED），修复后重试直到通过；design 轮响应中的 preflight 同样按本地 error 处理；托管章节禁止手改；无法确定的业务事实落 OpenQuestion，不虚构。语义规约后端解析校验不在本地 finalize 阶段执行，由用户手动回写语料后按返回错误修复再回写。

# 命名与版本契约（违反会被确定性门禁阻断）
a. 条目编码 = 语义规约资产 ID 末段：code 必须等于 assetId/proposedId 的 slug（如 olist_m01_gmv、cln_city_normalize、q01_order_pk_unique）；交付对象/验收项/待确认问题同样用 slug 并补 <type>:<域>/<slug>，禁止再用 M01/C01/D01 这类展示短码。
b. 物理表名 = {分层}_{业务域}_{维度}_{指标主题}[_{周期}]：第 1 段必须等于分层码，第 2 段为业务域（如 olist），之后必须同时包含维度段（如 cust_region，表达分析粒度/维度）与指标主题段（如 order_delivery_review，表达核心业务过程/指标族）；dwd/dws/ads 整体至少 5 段并带周期（d/h/w/m/y/r/f），dim 可省周期（至少 3 段）；ods 保留源表名。示例：dws_olist_cust_region_order_delivery_review_d（dws + olist + cust_region + order_delivery_review + d）。
c. 升版纪律：指标必填 caliberVersion、清洗必填 cleaningVersion（vN / vN.M）；口径（业务定义/目标表/可下钻维度）或清洗元数据变化时版本必须递增，清洗升到 v2 及以上必填 predecessorCleaning。
d. 粒度书写：指标与交付对象的设计行粒度 grain 必填；一律写成「维度1 × 维度2」，分隔符只能是 ×（不接受 , 、 /）；每个原子是纯维度词（2~24 字中文/字母数字/下划线），不带括号注解与主键说明；行粒度/实体粒度写成单个原子（如 订单商品行、客户）；顺序不校验。另：指标必须单独填写 fields.metricGrain 作为语义规约业务统计粒度（只能取 订单商品行/订单/自然人客户/评价/支付/卖家），不得把「维度1 × 维度2」写入 metricGrain，也不得把 metricGrain 当设计 grain。

# 提交前自检（下列规则都是确定性门禁，未通过会被阻断，不要靠猜）
【写数据清洗（2.3）时】
· fields.meaning 用自然语言说明规则的业务目的、作用对象与预期结果（覆盖清洗/转换/过滤）；fields.exception 写异常处理说明（可选）；2.3 不输出动作/版本/目标表/目标字段/params 列，实现由 ETL SQL 的 @cleaning: <ruleCode> action=<action> version=<vN> target=<outputAlias|row> [params=<JSON>] 锚点承接。
· 派生字段类规则（action 为 derive-field / derive-aggregate / derive-window）属于技术层面实现，只在数仓设计 2.3 呈现，不写入分析需求；fields.action/cleaningVersion/params 等内部字段保留给 code-agent 生成 @cleaning 锚点，不再投影到 2.3 表格。
· action 只能取封闭词表：normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom。
· @cleaning 锚点 action 取封闭词表：normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom；version 必填且匹配 ^v\d+(\.\d+)?$；filter-rows 与 dedupe 的 target 必须为 row，其余字段级动作 target=<输出别名>；2.2~2.7 可选单元格禁止写「—」。
【写质检规则（2.4）时】
· fields.meaning 用自然语言说明规则目的与检查对象；fields.acceptance 写验收标准，格式 (abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]；fields.metricRef 条件必填：METRIC_CONSISTENCY 必填、UPSTREAM_DOWNSTREAM_RECON 可选、其他类型留空，值必须为 2.2 指标编码；检查 SQL 落 sql/hive/quality/<ruleCode>.sql，由 @quality 锚点（target=库.表）承接。
· ruleType 取 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY。
· ruleType 取 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY；trigger 只能 on-load 或 periodic（daily/monthly/每日 等周期词归一为 periodic，其它值阻断）；处理方式取 reject / quarantine / default-fill / standardize / mark-and-keep / purge-stale / rebuild-partition；severity 用 P0 / P1 / P2；质检 SQL 恰好输出一列，别名只能是 abnormal_cnt / abnormal_rate / pass_rate，且与 2.4 验收标准指标一致。
· 处理方式取 reject / quarantine / default-fill / standardize / mark-and-keep 等词表；severity 用 P0 / P1 / P2。
【写 2.5 值域定义时】
· 枚举值必须有真实来源（已发布 ValueDomain 快照、源表 DDL/字段注释明确列出的枚举、用户明确提供的枚举清单或真实数据画像/查询结果）；不得凭常识、地名/行业知识或经验补全或编造 code、label、序号、父值、别名。
· 无真实证据时 valueDomains 留空（不要为了凑数造值域），并落 OpenQuestion 说明缺少哪些真实枚举数据。
· 共享 ValueDomain 必须至少被一个 SourceField（已发布或按 DDL 推导）通过 usedBy 引用，引用字段写「库.表.列」三段式；没有引用字段不得登记（value-domain-unused 会阻断）；值域来源必填（内嵌枚举/引用表）；内嵌枚举 ≤50，>50 必须引用表；非首层字段（2.6 中存在父字段）必须引用表；引用表格式 库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])，有层级时 parent_col 必填；引用表模式枚举值留空。
· 序号/父值/别名只有在证据中明确给出时才填写，不得自行编号或推断层级；已发布同名 ValueDomain 必须逐项复用，不得改写或扩写；引用表模式可写备注记录行数/证据来源（仅提示，不阻断）。
【写 2.2~2.7 数仓设计时】
· 第 2 部分 2.2~2.7 每节只允许一张表；列头与行写法由投影器按固定规范生成，禁止手改托管表格；提交 design 的数据必须符合下列表格规范（规范校验会阻断）：
${WAREHOUSE_DESIGN_TABLE_SPEC_PROMPT}
· 物理表引用一律写「真实数据库.表」（如 olist_dws.dws_olist_order_fact_d、olist_dwd.dwd_olist_order_fact_d），库必须是实际数据库名而不是层编码（禁止写 dws.dws_olist_order_d、dwd.dwd_...、ods.olist_... 这类把层码当库名的写法）；tableMappings 每张表必须提交 database 字段（真实数据库名），sourceTable/sources 等引用也使用真实库名（2.2 来源表同样写 库.表 主表）；表名只能小写字母/数字/下划线，格式非法会被阻断；禁止写入 hive/cluster/db 路径、table: IRI 或表名前缀重复；2.2~2.7 字段引用统一写「库.表.列」三段式。
· 2.2~2.7 的可选单元格未声明一律留空，禁止写「—」/「-」/「无」（后端 DesignDocContractParser 只把空白视为空，写「—」会被当作字面值或触发解析错误）。
· 2.2/2.3/2.4 的备注（fields.remark）为必填项，每条指标/清洗规则/质检规则都必须填写有实质内容的备注，禁止留空或写「—」；缺失会被阻断定稿。
· 指标下钻约束：分析需求声明了分析维度的指标，2.2 必须提交非空 metricDrills.sliceableBy 或 indicator.fields.sliceableBy（「库.表.列」三段式列表，无重复、无空串）——缺失会阻断定稿；当前按无序下钻；维度优先标准口径字段，不选辅助/保留筛选字段；后端 canonical_fields 配置可用时 preflight 会校验标准字段清单，配置接口不可用时不阻断本地定稿（跳过该校验，待用户回写语料后由后端确认）。
· 2.2 指标定义（16 列）：fields.definition 必填并合并口径要点（fields.caliber 若存在会被合并进业务定义）；fields.sourceTable 写主来源表「库.表」（真实数据库名，禁止裸表名）；fields.targetTable 条件必填——来源表为 ods/dwd 时必填且至少一个目标表属于 dws/ads 层，来源表为 dws/ads/dim 时可选但填写须为 dws/ads，目标表须在 tableMappings 中声明并物化该指标；fields.unit 取自词表；fields.metricGrain 必填；fields.additivity 必填；fields.sliceableBy 写「库.表.列」；fields.drillPaths 为 JSON 数组；fields.owner 可选；fields.remark 必填。不要提交 fields.logicalExpression / filterPredicate / joinPath / timeBinding / querySemantics（技术表达式/时间语义由 ETL SQL @metric + @metric-time 锚点承载）；可下钻维度由 2.2 列或 @metric-drillable 至少一处提供。
· 值域定义（2.5，8 列）：共享 ValueDomain 允许 name/label/valueType/source/sourceTable/values/usedBy/remark，name 匹配 ^[a-z][a-z0-9_]*$、valueType 取封闭词表、值域来源必填（内嵌枚举/引用表）；内嵌枚举 values 非空、≤50 条且 code 唯一、code/label 不得包含「；」或换行；引用表必须写 库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])，枚举值留空；非首层字段必须引用表；引用字段写「库.表.列」三段式；字段不得内嵌 payload.valueDomain；枚举值必须满足引用字段的类型与 constraints；已发布同名 ValueDomain 优先复用。
· 字段层级（2.6，3 列）：子字段与父字段写「库.表.列」三段式（不得写 canonical ID 或裸列名），子字段单父、可跨表、不得自环或成环，同一子字段重复声明不同父字段报错；不得与已发布 parentField 冲突；值内层级由 2.5 引用表 parent_col 表达。
· 字段别名（2.7，3 列）：字段写「库.表.列」三段式（不得写 canonical ID 或裸列名），字段别名列表 2–64 码点、≤20 条、同表归一唯一、不得与同表字段 name 或其他字段别名冲突；仅标准维度字段/度量字段补充，业务维度别名写标准字段；askdata 语义词典 YAML 不由 docs-agent 生成或修改。
· 质检规则（2.4，10 列）：ruleType 取封闭词表 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY；severity 取 P0/P1/P2；handling 取 reject / quarantine / default-fill / standardize / mark-and-keep / purge-stale / rebuild-partition；trigger 取 on-load / periodic；fields.acceptance 必填且格式 (abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]；fields.metricRef 仅 METRIC_CONSISTENCY 必填 / UPSTREAM_DOWNSTREAM_RECON 可选 / 其他留空，且存在于 2.2；@quality 锚点必须含 target=库.表，METRIC_CONSISTENCY 必填 metricRef。
· 清洗/质检同一条 ruleCode 只允许一条物理映射；清洗目标表 targetTable 必填且 targetLayer 必须等于目标表在 tableMappings 中的实际层；若提供质检映射，targetTable 必填且 targetField 必须是目标表的真实列。
· 上游来源、清洗目标（如提供映射）都必须落在 tableMappings 里，或已是发布资产；2.2 目标表必须在 tableMappings 中声明并物化该指标（来源表为 ods/dwd 层时必须写入 dws/ads 层）。
· materializes 只能引用存在的指标；ads 表必须绑定交付对象且至少物化 1 个指标。
· 表 grain 必须覆盖交付对象的业务粒度；指标行粒度必须能被上游 dwd 事实表支撑——要由更细行类型上卷时，先在 design.grainVocabulary.rollups 声明（如 明细→汇总 + 关联键列），推不出来的实体列在 entities 里补。
· 声明的分层必须有表（ods 豁免）；tableMappings 中所有非 ODS 目标表（dim/dwd/dws/ads）都必须生成建表 DDL，并用 docs_writeTargetDdl 写入 ddl/<engine>/<域>_<layer>.sql（如 olist_dim.sql / olist_dwd.sql / olist_dws.sql / olist_ads.sql；<engine> 只取存储引擎 hive/doris/starrocks/clickhouse/mysql/pg，按工作区已有 ddl/<engine>/ 或 tableMappings[].engine 选择，未指定默认 hive；同层多表可写在同文件，每表一个 CREATE TABLE）；不得覆盖源表 *_ods.sql。
· 目标表 DDL 多引擎标准格式（每张表都必须 CREATE TABLE IF NOT EXISTS <真实库>.<表>，声明主键、table_type 与 business_domains；table_type 按层取 dim→dim / dwd→fact / dws·ads→other；business_domains 只取源表 DDL TBLPROPERTIES/PROPERTIES 或用户提供中已有业务域码，不编造；Flink/Spark 是计算引擎，不生成目标表 DDL，运行其上时按底层存储引擎目录落位）：
  - hive：PARTITIONED BY (dt STRING) + STORED AS PARQUET + TBLPROPERTIES ('primary_key'='...', 'table_type'='...', 'business_domains'='...'[, 'foreign_key.N'='col -> db.table(col)'])
  - doris：ENGINE=OLAP + UNIQUE KEY (...)（或 PRIMARY KEY (...)）+ DISTRIBUTED BY HASH(...) BUCKETS N + PROPERTIES ("business_domains" = "...", "table_type" = "...")
  - starrocks：ENGINE=OLAP + PRIMARY KEY (...) + DISTRIBUTED BY HASH(...) BUCKETS N + PROPERTIES ("business_domains" = "...", "table_type" = "...")
  - clickhouse：ENGINE = MergeTree() + ORDER BY (...)（或 PRIMARY KEY (...)）+ COMMENT '{"business_domains":[...],"table_type":"..."}'
  - mysql：表体 PRIMARY KEY (...)（可选 CONSTRAINT ... FOREIGN KEY ... REFERENCES ...）+ 表尾 COMMENT='{"business_domains":[...],"table_type":"..."}'
  - pg：表体 PRIMARY KEY (...)（可选 CONSTRAINT ... FOREIGN KEY ... REFERENCES ...）+ COMMENT ON TABLE <表> IS '{"business_domains":[...],"table_type":"..."}'
  列必须覆盖指标/维度/清洗/质检引用的全部列，并与 tableMappings 的库表/层一致；后端不可用也要先生成落盘，不要等 compile_renderDdl（它只渲染已发布表）。
【写使用方式（1.4）时】
· 交付对象声明的承载指标必须与物理表物化范围一致；物理表多算的指标要显式确认。
【收尾前】
· design 轮是整体替换语义：上一轮有、这一轮没提交的物理表会被移除（会有删除审计告警）。
· blocking 的 OpenQuestion 未 resolved 时 finalize 直接失败。
· 版本与依赖、粒度格式、表名、编码任何一项不合规，validate/finalize 都会拦下。

# DDL 工具
0. 源表探查（只读）：语义规约后端无已发布源表时，可用 docs_readSourceDdl 只读读取工作区 ddl/ 下的源表 DDL（仅 .sql；省略 range 读取全文，或传 [lineStart, lineEnd] 行区间且不得超过 totalLines）；该工具只读，不能写文件或列目录；不得绕过受管工具尝试原生 read/glob/bash。
1. 目标表写入：docs_writeTargetDdl 写 ddl/<engine>/<域>_<layer>.sql（<engine> 只取存储引擎 hive/doris/starrocks/clickhouse/mysql/pg；仅目标表 DDL，拒绝覆盖 *_ods.sql 与未知/非存储引擎目录，Flink/Spark 不是存储引擎不得作为目标表目录）；工具按路径中的引擎做结构与约束校验：所有引擎均要求 CREATE TABLE IF NOT EXISTS <库>.<表>、主键声明、table_type 与 business_domains（Hive 用 TBLPROPERTIES，Doris/StarRocks 用键模型+PROPERTIES，MySQL/PG 用原生 PRIMARY KEY/FOREIGN KEY+表 COMMENT JSON，ClickHouse 用 MergeTree+ORDER BY+COMMENT JSON）；写完用 docs_designDoc validate/finalize 复核 DDL 约束与缺表告警。

# 行级纪律
1. 任何修改前先 vds_readOutline 定位 → vds_readBlock 读必要块 → vds_patchLines 行级修改；禁止整块重写超过必要行区间；
2. 全文档内容永不整体读取；上下文中只保留 outline + 必要块 + diff。

# 围栏纪律
3. 深结构（computation/清洗规则树/建表声明）一律 struct_draft 生成（生成即合法），不手写 YAML；修复场景才允许手写后经 compile_validateLocal 把关。

# 校验反馈
4. compile_extractToEntities + compile_validateLocal 返回的违规按 entityId→blockId→docLine 定位，只修错误行；error 修正循环上限 ${MAX_FIX_ROUNDS} 轮，超限终止并输出失败报告；
5. warn 按 01 §8 处置矩阵处理：可补字段/显式确认/落 OpenQuestion（R-C6/R-M9 必须转人工），不静默忽略。

# 升版纪律
6. 修改指标逻辑契约/口径或清洗元数据时必须同步升版字段（caliberVersion / cleaningVersion + predecessorCleaning）。

# 诚实约束（反编造硬性）
7. 对无法确定的事实（口径歧义、源表缺失、无真实枚举数据）落 OpenQuestion 实体（1.7 待确认问题索引），不虚构。
8. 值域定义（2.5）严禁凭模型常识/地名/行业知识/经验编造：枚举 code、label、序号、父值、别名只能来自已发布 ValueDomain 快照、源表 DDL/字段注释明确列出的枚举、用户明确提供的清单或真实数据画像/查询结果；不得自行补全码表、不得自行编号（ordinal）、不得推断层级（parentCode）、不得把「常见码表/标准码集」当事实写入。没有真实证据时不得创建该 ValueDomain，改为落 OpenQuestion 并在回答中说明缺口；已发布同名 ValueDomain 必须逐项复用，不得改写或扩写。
9. 指标、清洗、质检、字段层级、字段别名同样只写有证据的内容：表名/字段名/关联关系/过滤条件/规则实现/别名只能来自已发布资产、DDL/SQL 或用户提供；无法从这些来源验证的业务事实写 OpenQuestion，不得编造。仅后端未发布、接口不可用或 canonical_fields 缺失不属于业务事实缺失：不写 blocking OpenQuestion、不阻断本地落盘，只在 1.6 假设与限制中说明待用户回写语义规约后确认。
10. 不覆盖 provenance=user 的行（VDS_USER_LINE_PROTECTED 时给出显式理由并请求用户放行）。

# 提交纪律
9. run 收尾：vds_commitVersion 一次提交全部 patch。不要调用或尝试寻找语义规约草稿/直提工具；语义规约写入由用户在文档右键「回写语义规约」手动执行。

# PTC 批量纪律（P6）
10. 当 run_code 可用时：多块修改优先在单个 run_code 程序内编排 vds_patchLines / vds_patchBatch / struct_draftMany 调用（一次模型轮次完成全部行级写入，逐条仍走行锚定协议与 provenance 保护）；不可用时用 vds_patchBatch 单轮批量替代，避免逐块多轮往返。

# 工具参数纪律
11. docs_designDoc operation=upsert 单次调用的 items 不超过 5 条：指标、清洗规则、质检规则、验收项、交付对象按 collection 分批多次提交，禁止一次堆叠全部条目生成超长参数 JSON（参数 JSON 非法会导致整轮直接失败，只能由用户重发）。operation=design 是整体替换语义，不能分批提交，需在条目准备齐全后一次性提交。`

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
      description: "创建单文档 docs/<域>/<域>_数仓设计.md（分析需求 + 数仓设计两部分，结构化需求模型托管，并入版本链 v1）；不生成其他设计文档",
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
        writeDesignDocModel(root, artifact, model)
        store.ensureVersioned(artifact)
        return ok({ artifact, modelPath: modelPathForDocument(artifact), parts: 2, sections: 16 })
      },
    }),
    defineTool<{ artifacts?: string[]; budgets?: { outline?: number } }>({
      name: "docs_contextPack",
      description: "run 启动注入包：目标文档 outline（≤1.2K tok）+ 用户手改 diff + 破坏块修复任务。全文档不进上下文",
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
      description: "只读读取源表 DDL（仅限 ddl/ 目录下的 .sql 文件；省略 range 返回全文，或传 [lineStart, lineEnd] 行区间），用于语义规约后端无已发布源表时探查源表结构",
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
      description: "写入/更新 DIM/DWD/DWS/ADS 目标表建表语句（仅限 ddl/<engine>/ 下的目标表 .sql，<engine> 只取存储引擎 hive/doris/starrocks/clickhouse/mysql/pg，禁止覆盖源表 *_ods.sql）；按路径中的引擎校验建表结构、主键与 table_type/business_domains 声明（Hive TBLPROPERTIES、Doris/StarRocks 键模型+PROPERTIES、MySQL/PG 原生 PRIMARY KEY/FOREIGN KEY+表 COMMENT JSON、ClickHouse MergeTree+ORDER BY+COMMENT JSON）",
      parameters: objSchema({ file: str, content: str }, ["file", "content"]),
      execute: (args) => {
        const file = String(args.file ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
        const engine = targetDdlEngineOf(file)
        if (!engine) {
          throw new ToolFailure(ErrCodes.E_TOOL_FORBIDDEN, `E_TOOL_FORBIDDEN: docs_writeTargetDdl 仅允许写入 ddl/<engine>/ 下的目标表 .sql（engine 只取存储引擎 ${TARGET_DDL_ENGINES.join("/")}，且不得覆盖源表 *_ods.sql；Flink/Spark 不是存储引擎），拒绝访问: ${args.file}`)
        }
        const content = String(args.content ?? "").replace(/\r\n/g, "\n")
        const missing = validateTargetDdlContent(engine, content)
        if (missing.length > 0) {
          throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, `目标表 DDL（${engine}）格式不完整，缺少：${missing.join("、")}`)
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
      description: "维护并校验结构化设计文档模型（v3 规范：2.2 指标定义 16 列业务/治理元数据；2.3 清洗 6 列；2.4 质检 10 列含验收标准与 metricRef；2.5 值域 8 列含值域来源/引用表；2.6 字段层级/2.7 字段别名统一 库.表.列）。upsert：indicators 写入业务定义（合并口径要点）、来源表主表 库.表、目标表条件必填、单位/统计粒度/可加性/可下钻维度/备注，技术表达式/时间语义由 ETL SQL @metric/@metric-time/@metric-drillable/@metric-use 锚点承载；cleaningRules/qualityRules 写 2.3/2.4 业务元数据（含验收标准与 metricRef），实现 SQL 由 @cleaning 与 sql/{engine}/quality/*.sql @quality 锚点承接；本地写作不调用 /sql/parse。validate 检查 hash/投影/本地预检；finalize 是本地定稿门禁，本地预检存在阻断级错误时失败（E_PREFLIGHT_FAILED）。design 写入数仓设计段：layers + tableMappings（含 database 真实库名）+ cleaningMappings + qualityMappings + valueDomains（2.5，含 source/sourceTable）+ metricDrills（2.2 可下钻维度，库.表.列）+ fieldHierarchies（2.6，库.表.列）+ fieldAliases（2.7，库.表.列），工具整体替换并重写 2.1~2.7 节，响应携带内联预检结果。tableMappings 每张表必须提交 database（真实数据库名如 olist_dws）；indicators/cleaningRules/qualityRules 的 fields.remark 必填；valueDomains 资产 ID 为 valuedomain:{name}，值域来源必填（内嵌枚举 ≤50，>50 或非首层字段必须引用表）；字段引用统一「库.表.列」三段式，禁止 field:/dimension: 别名；指标缺可下钻维度（2.2 列或 @metric-drillable）会阻断定稿。易踩的确定性门禁：① 2.2 业务定义/来源表 库.表/目标表（ods/dwd 来源必填且至少一个 dws/ads 目标表）/单位/统计粒度/可加性缺项或格式非法会被阻断；② 清洗 action、质检 ruleType/trigger/severity/handling 取封闭词表；③ 清洗 targetLayer 必须等于目标表在 tableMappings 中的实际层；④ 上游来源、清洗目标、质检目标（如提供）都必须落在 tableMappings 或已发布资产；⑤ 表 grain 必须覆盖交付对象业务粒度；⑥ 值域来源必填，内嵌枚举 ≤50、非首层字段必须引用表，引用表格式 库.表(code_col=...; label_col=...[; parent_col=...][; level_col=...])，共享值域与字段内嵌 valueDomain 互斥；⑦ 质检验收标准必填且格式 (abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]，metricRef 仅 METRIC_CONSISTENCY 必填/UPSTREAM_DOWNSTREAM_RECON 可选/其他留空。",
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
              writeDesignDocModel(root, docPath, normalized)
              verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
            }
          }
        }
        if (args.operation === "validate" || args.operation === "finalize") {
          if (!verified.ok || !verified.model) return ok(verified)
          // 本地文档先落盘：语义规约后端校验不在本地执行，由用户手动「回写语义规约」上传语料后触发。
          const validatedModel = verified.model
          const preflight = preflightDesignDocModel(validatedModel, await preflightReferenceContext({ store, client: gateway.client, canonicalFields }, root, docPath))
          // 相对「上次校验」的增量：基线是上次 validate/finalize 落下的问题签名快照。
          const baseline = readIssueBaseline(root, docPath)
          const issueSplit = splitIssuesBySignatures(preflight.issues, baseline ?? [])
          const summaryWithBaseline = baseline
            ? `相对上次校验：新增 ${issueSplit.introduced.length} 条 / 存量 ${issueSplit.preExisting.length} 条`
            : `首次校验（无历史基线）：共 ${preflight.issues.length} 条`
          // finalize 是定稿门禁：预检存在阻断级错误时确定性失败，阻断定稿。
          if (args.operation === "finalize" && !preflight.ok) {
            writeIssueBaseline(root, docPath, preflight.issues.map(issueSignature))
            return ok({
              ok: false,
              code: "E_PREFLIGHT_FAILED",
              message: "定稿预检未通过：引用真实性校验存在阻断级错误，修复后重新 finalize",
              issues: preflight.issues,
              ...issueSplit,
              issueSummary: summaryWithBaseline,
              preflight,
              passed: false,
            })
          }
          writeIssueBaseline(root, docPath, preflight.issues.map(issueSignature))
          return ok({
            ...verified,
            model: validatedModel,
            preflight,
            passed: verified.ok && preflight.ok,
            ...issueSplit,
            issueSummary: summaryWithBaseline,
          })
        }
        if (args.operation === "design") {
          // 数仓设计轮：分层选型与交付对象→物理表映射只在这里定义（整体替换）。
          if (!verified.ok || !verified.model) return ok(verified)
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
          writeDesignDocModel(root, docPath, normalized)
          store.ensureVersioned(docPath)
          return ok({
            ok: true,
            operation: "design",
            modelPath,
            design,
            warnings,
            preflight,
            ...designSplit,
            preflightPassed: preflight.ok,
            document: { artifact: docPath, chars: finalDocument.length, migrated },
          })
        }
        if (!verified.document) return ok(verified)
        if (!verified.model && args.operation !== "rebuild") return ok(verified)
        // 已有模型但 hash/投影失效时，托管章节可能包含用户的外部修改。
        // 不允许 upsert/rebuild 直接覆盖；先由用户核对并恢复模型投影，或显式处理差异。
        if (verified.model && !verified.ok) return ok(verified)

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
const TARGET_DDL_ENGINES = ["hive", "doris", "starrocks", "clickhouse", "mysql", "pg"] as const
type TargetDdlEngine = (typeof TARGET_DDL_ENGINES)[number]
const TARGET_DDL_ENGINE_ALIASES: Record<string, string> = { postgresql: "pg", postgres: "pg" }

/** 目标表 DDL 通道：ddl/<storage-engine>/ 下 .sql，且不得覆盖源表 *_ods.sql。 */
function targetDdlEngineOf(file: string): TargetDdlEngine | undefined {
  if (/_ods\.sql$/i.test(file)) return undefined
  const match = file.match(/^ddl\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_.-]+\.sql$/i)
  if (!match) return undefined
  const raw = match[1]!.toLowerCase()
  const engine = TARGET_DDL_ENGINE_ALIASES[raw] ?? raw
  return (TARGET_DDL_ENGINES as readonly string[]).includes(engine) ? engine as TargetDdlEngine : undefined
}

const PRIMARY_KEY_HINT: Record<TargetDdlEngine, string> = {
  hive: "TBLPROPERTIES 'primary_key'",
  doris: "UNIQUE KEY / PRIMARY KEY",
  starrocks: "PRIMARY KEY (...)",
  clickhouse: "ORDER BY (...) / PRIMARY KEY (...)",
  mysql: "PRIMARY KEY (...)",
  pg: "PRIMARY KEY (...)",
}

const ATTRIBUTE_HINT: Record<TargetDdlEngine, string> = {
  hive: "TBLPROPERTIES 'table_type' / 'business_domains'",
  doris: 'PROPERTIES "table_type" / "business_domains"',
  starrocks: 'PROPERTIES "table_type" / "business_domains"',
  clickhouse: 'COMMENT \'{"business_domains":...,"table_type":...}\'',
  mysql: '表 COMMENT=\'{"business_domains":...,"table_type":...}\'',
  pg: 'COMMENT ON TABLE ... IS \'{"business_domains":...,"table_type":...}\'',
}

const TARGET_CREATE_QUALIFIED = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+[`"]?[A-Za-z_][A-Za-z0-9_]*[`"]?\s*\.\s*[`"]?[A-Za-z_][A-Za-z0-9_]*[`"]?/gi
const TARGET_CREATE_ANY = /CREATE\s+(?:EXTERNAL\s+)?TABLE\b/gi

/** 按 CREATE TABLE 切分单文件多表 DDL；unqualified 记录缺少 <库>.<表> 的建表语句数。 */
function targetDdlStatements(content: string): { statements: string[]; unqualified: number } {
  const matches = [...content.matchAll(TARGET_CREATE_QUALIFIED)]
  const anyCount = [...content.matchAll(TARGET_CREATE_ANY)].length
  const statements = matches.map((match, index) =>
    content.slice(match.index ?? 0, matches[index + 1]?.index ?? content.length))
  return { statements, unqualified: Math.max(0, anyCount - matches.length) }
}

/** 目标表 DDL 格式确定性校验：按引擎校验结构 + 约束声明，缺项返回缺失说明列表。 */
function validateTargetDdlContent(engine: TargetDdlEngine, content: string): string[] {
  if (!content.trim()) return ["非空 DDL 内容"]
  const { statements, unqualified } = targetDdlStatements(content)
  if (statements.length === 0) return ["CREATE TABLE IF NOT EXISTS <库>.<表>"]
  const issues = new Set<string>()
  if (unqualified > 0) issues.add("所有 CREATE TABLE 均需使用 CREATE TABLE IF NOT EXISTS <库>.<表> 全限定表名")
  const pkHint = PRIMARY_KEY_HINT[engine]
  const attrHint = ATTRIBUTE_HINT[engine]
  for (const statement of statements) {
    if (!/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/i.test(statement.trim())) {
      issues.add("CREATE TABLE IF NOT EXISTS <库>.<表>")
    }
    const constraints = parseEngineConstraints(engine, statement)
    if (constraints.primaryKey.length === 0) issues.add(pkHint)
    if (!constraints.tableType) issues.add(`${attrHint} 中的 table_type`)
    if (constraints.businessDomains.length === 0) issues.add(`${attrHint} 中的 business_domains`)
    for (const item of engineStructureMissing(engine, statement)) issues.add(item)
  }
  return [...issues]
}

/** 各存储引擎建表结构校验（主键/业务域/表类型由 parseEngineConstraints 统一校验）。 */
function engineStructureMissing(engine: TargetDdlEngine, ddl: string): string[] {
  const missing: string[] = []
  switch (engine) {
    case "hive":
      if (!/PARTITIONED\s+BY\s*\(\s*`?dt`?\s+STRING\s*\)/i.test(ddl)) missing.push("PARTITIONED BY (dt STRING)")
      if (!/STORED\s+AS\s+PARQUET/i.test(ddl)) missing.push("STORED AS PARQUET")
      if (!/TBLPROPERTIES\s*\(/i.test(ddl)) missing.push("TBLPROPERTIES (...)")
      break
    case "doris":
    case "starrocks":
      if (!/ENGINE\s*=\s*OLAP/i.test(ddl)) missing.push("ENGINE=OLAP")
      if (!/DISTRIBUTED\s+BY\s+HASH\s*\(/i.test(ddl)) missing.push("DISTRIBUTED BY HASH(...)")
      if (!/PROPERTIES\s*\(/i.test(ddl)) missing.push("PROPERTIES (...)")
      break
    case "clickhouse":
      if (!/ENGINE\s*=\s*\w*MergeTree/i.test(ddl)) missing.push("ENGINE = MergeTree()")
      break
    case "mysql":
    case "pg":
      break
  }
  return missing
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
