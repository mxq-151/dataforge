/** df-docs-mode 插件壳：docs 工具组 + 系统提示词（01 §9）+ 上下文注入器（01 §4）。
 *
 * 建议性本体校验（validate）由 df-ontology-gateway 按 docs 模式白名单注册；
 * agent 不自动写入本体，手动回写本体由 Theia 右键入口执行。本插件提供 docs 特有的确定性编排工具。
 */
import { fixLoopDecision, MAX_FIX_ROUNDS, type FixLoopState } from "../../core/context/fix-loop"
import { buildContextPack } from "../../core/context/pack"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { bool, defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionConfig, sessionCompile, sessionEventLog, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../runtime/session-runtime"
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
  readDesignDocModel,
  sha256Text,
  writeDesignDocModel,
} from "../../core/design-doc-model/store"
import { mergeModelItems, type ModelCollection } from "../../core/design-doc-model/mapping"
import { cleaningFingerprint } from "@dataforge/contracts"
import { preflightReferenceContext } from "./reference-context"
import { issueSignature, splitIssuesByBaseline, splitIssuesBySignatures } from "../../core/design-doc-model/issue-diff"
import {
  activeRuleEntries,
  currentMappingReceipt,
  isReceiptCurrent,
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
   - 「1. 分析需求」：业务语言，面向业务方，说明要什么、为什么、怎么用；禁止出现物理分层、物理表名、引擎、字段类型等工程细节。结构化内容：
     · 指标定义（1.4）：表格列固定为 指标名称、业务含义、所属业务域、计算口径、分析维度、过滤条件、数据时效、单位与精度、负责人；不展示指标编码，名称必须与 2.2 指标定义保持一致。数据时效（fields.refresh）只允许 实时/分钟/小时/天/周/月/年。全部用自然业务语言描述，禁止写物理表名、引擎、SQL、字段级实现或资产 ID；分析维度用业务语言列出，2.2 必须给出与之对应的可下钻维度白名单。
     · 数据清洗（1.5）：表格列固定为 规则名称、业务含义（解决什么脏数据/口径问题，写入 fields.meaning）、清洗对象（业务对象/字段）、清洗规则说明（业务可读描述）、执行时机、优先级、生效版本；不展示规则编码，名称必须与 2.3 数据清洗保持一致。物理实现、动作词表、目标表、异常处理留给 2.3，禁止在 1.5 重复写。派生字段类规则（派生字段/派生聚合/派生窗口，action=derive-field/derive-aggregate/derive-window）属于技术层面实现，不写入 1.5 分析需求，只在 2.3 数仓设计呈现。
     · 质检规则（1.6）：表格列固定为 规则名称、业务含义（写入 fields.meaning）、质检对象（业务对象/字段）、检查方式（非空/唯一/范围/一致性等自然语言）、检查说明（业务可读描述）、严重级别、负责人；不展示规则编码，名称必须与 2.4 质检规则保持一致。SQL 实现、规则类型编码、阈值、触发方式、处置动作留给 2.4，禁止在 1.6 重复写。
     · 使用方式：业务交付对象、业务粒度、承载指标、使用场景；验收标准单列。
   - 「2. 数仓设计」：技术语言，面向数据工程，写清物理实现，并逐条对应第 1 部分。结构化内容：
     · 数仓分层：层编码、层名称、职责定义、选层判据、本层表清单。
     · 指标定义（2.2）：指标编码、指标名称、物化分层、引擎、目标表、物化表达式、统计粒度、来源表、时间绑定、依赖清洗规则、指标别名、可下钻维度、备注（必填，写入 fields.remark，回写本体 Metric.remark，不得留空或写「—」）；一个指标编码一行，按 1.4 指标顺序排列，禁止多个指标编码合并在同一行。同一个指标可以写入多个目标表，把全部分层、引擎与目标表分别在对应列用「、」合并列出（目标表按 2.1 分层顺序与表名排序），物化表达式只写一份且各目标表必须完全相同（表达式不一致会被阻断）。目标表是指标定义写入的目标物理表，不是指标的上游来源表，仅作为来源、不物化指标的表不列入；物化表达式只写当前指标对应的 @metric 语句，FROM/JOIN 必须引用上游来源表，禁止把目标表自身当来源。indicatorKind 必须按真实计算方式填写：atomic=直接对来源字段做单一聚合的原子指标，derived/composite=通过其他指标复合计算得到的派生/复合指标；禁止把所有指标统一写成 derived。可下钻维度（sliceableBy）为已发布 confirmed SourceField canonical ID（table:{engine}/{db}/{table}/{column}）列表，来自 1.4 分析维度的物理字段落地，字段可来自事实表或维度表；1.4 声明了分析维度时 2.2 必须给出非空白名单，字段引用必须真实存在（可先用 ontology_snapshotList/ontology_assetDetail 查询字段资产），不得编造；当前按无序下钻，不声明下钻顺序；维度优先标准口径字段，不选辅助/保留筛选字段；时间字段仅作 SQL GROUP BY 白名单，不作为问数维度槽位。指标本体 v1.30 字段：fields.metricGrain 必填（业务统计粒度：订单商品行/订单/自然人客户/评价/支付/卖家，不是设计行粒度 grain）；fields.sourceTable 必填裸表名（须为物化 SQL 的 FROM/JOIN 来源表且 agg 叶子/expr joinPath 根表一致）；结构化时间绑定 fields.eventTimeField（canonical SourceField ID）、timeGrain（day/month 等 timeGrains 规范值，不写中文）、timeFieldSource=explicit，可选 eventTimeRole/timezone/boundary/alignment/timeRequiredFilter/timeWindow，且事件时间字段必须真实出现在物化 SQL 的 WHERE/JOIN/GROUP BY/投影中；fields.usesCleaning 必填（清洗规则编码列表，无依赖写「—」，禁止 dependsOnCleaning）；可选 fields.aliases（指标别名，用「、」或 JSON 字符串数组）。必须逐条回溯分析需求中的指标，不得新增未出现在分析需求中的指标或口径。
     · 数据清洗（2.3）：规则编码、规则名称、动作、目标表、目标层级、实现表达式、异常处理、备注（必填，写入 fields.remark，回写本体 CleaningRule.remark，不得留空或写「—」）。实现表达式写带 @cleaning 锚点的完整 SELECT；透传/继承类派生字段（清洗语句只是 SELECT x AS x FROM 上游表）免写 SQL：mapping.expression 留空，文档展示 fields.expression 的业务说明，但必须提供带同款锚点的 validationSql 供后端解析校验。必须覆盖分析需求中的每条清洗规则，不得遗漏或私自改变清洗目标；派生字段类技术清洗规则只在 2.3 呈现，不写入 1.5 分析需求。
     · 质检规则（2.4）：规则编码、规则名称、规则类型、实现表达式、阈值、严重级别、处置动作、触发方式、备注（必填，写入 fields.remark，回写本体 QualityRule.remark，不得留空或写「—」）。必须与分析需求的质检规则一一对应，不得放宽严重级别或删除规则。
     · 值域定义（2.5）：值域编码、值域名称、值类型、枚举值、引用字段、备注。仅登记被 ≥2 个字段/表复用、需要独立治理或条目数超过内嵌上限的共享 ValueDomain；单字段私有枚举不建共享资产。值域编码 name 用小写字母/数字/下划线（资产 ID 为 valuedomain:{name}），值类型取 string/integer/decimal/boolean/date；枚举值结构支持 code/label/description/aliases/ordinal/parentCode，共享值域 payload 禁止写 status/source/evidence；跨层同一标准码集引用同一值域，ODS 原始码集与标准码集分开建模并由 map-code 清洗规则映射。引用字段写已发布 confirmed SourceField canonical ID，字段不得同时内嵌 valueDomain 与引用共享值域，且枚举值必须满足字段类型与既有约束。
     · 字段层级（2.6）：子字段、父字段、备注。声明字段级 parentField 关系（子字段 → 父字段，单父、可跨表、不得自环或成环，端点均为已发布 confirmed SourceField canonical ID）；值内层级写 ValueDomain.values[].parentCode，派生/血缘写 LineageEdge 或清洗规则，不要混用。
     · 字段别名（2.7）：字段、字段别名、备注。声明 SourceField.aliases（v1.30）：字段为已发布 confirmed SourceField canonical ID，字段别名用「、」分隔（单条 2–64 码点、≤20 条、同表归一后唯一、不得与同表字段 name 或其他字段别名冲突）；仅标准维度字段/度量字段补充（如 product_category_en → 商品品类、品类、类目）；业务维度别名写入标准字段；通用对象同义词/查询词保留在 askdata 语义词典 YAML（objects/measureFamilies/timeGrains/dimensions），由服务端维护，不由 docs-agent 生成或修改。
     设计无法满足分析需求时（缺源表/缺字段/口径不可实现），必须明确报告缺口并阻断，不得静默降低要求。
0b. 生成方式（按顺序执行）：
   1) 建骨架：调用 docs_scaffold kind=design 生成单文档；两部分章节固定，不要增删或改编号。
   2) 写分析需求：先探查已发布本体与源表字段，再把指标、清洗、质检、验收与交付对象作为结构化条目，用 docs_designDoc operation=upsert 写入（1.4~1.8、1.10 节由模型自动投影）；1.1~1.3、1.9 用行级写作工具补充业务背景、数据现状、主题划分与口径假设。数据清洗只写业务清洗规则，派生字段类规则属于技术实现，不在 1.5 写出；指标要尽量多挖，体现数据价值。
      【三类规则 SQL 后端硬门禁】新增/修改 indicators/cleaningRules/qualityRules 时，必须在每条 item.fields.validationSql 提供一段完整、可解析的 SELECT/检查 SQL，并在 SQL 前写与 item.code 完全一致的锚点；工具会调用后端 /ontology/v2/sql/parse，只有唯一匹配候选 READY、无 error/unmapped/requiredInputs 才会落盘。不要把中文口径、省略号、INSERT 脚本或多条无关规则塞进 validationSql。失败时按 itemRef + requiredInputs + diagnostic 修复 SQL/字段后重试；后端不可用同样阻断，不得跳过。
      · 指标：-- @metric: <code> target=<SELECT输出别名> name=<中文名> additivity=additive|semi_additive|non_additive indicatorKind=atomic|derived|composite [unit=... direction=... grain=... sourceTable=...]。indicatorKind 必填且必须与真实计算方式一致：atomic=直接对来源字段做单一聚合（如 SUM(price)、COUNT(DISTINCT order_id)）；derived=通过其他指标复合计算得到（如多个聚合/度量的加减乘除、比率）；composite=由两个及以上其他指标复合得到；禁止全部写成 derived。多输出必须写 target；COUNT(*) 改为 COUNT(具体字段)；fields.metricGrain 必填并作为 businessInputs.grain 发送，fields.sourceTable 必填裸表名；锚点 grain=/sourceTable= 可选但必须与指标字段一致；锚点禁止 timeBasis/timeSemantics/dependsOnCleaning/meaning/agg/alias/statGrain/sourceTableId/mainTable/fromFields。
      · 清洗：-- @cleaning: <code> action=<封闭动作> [target=<输出别名>] [rulesetCode=... cleaningVersion=v1 ...]；@rule 仅为旧别名。filter-rows 整行过滤禁止 target，锚点绑定 WHERE 谓词；字段级动作必须写 target。dedupe 的 PARTITION BY、fill-missing 的 COALESCE、normalize-type 的 CAST 等必须由 SQL 真实表达，不能只写在注释里。
      · 质检：-- @quality: <code> type=NOT_NULL|PRIMARY_KEY_UNIQUE|VALUE_RANGE|ROW_COUNT_FLUCTUATION|ROW_COUNT_MOM|UPSTREAM_DOWNSTREAM_RECON|METRIC_CONSISTENCY。禁止在注释/businessInputs 写 sourceTable、column/fromFields；NOT_NULL/VALUE_RANGE 的 WHERE/HAVING 必须只引用一个带表别名的被检查字段，多字段拆成多条规则；PRIMARY_KEY_UNIQUE 用 GROUP BY 表达键；对账/一致性提供必要 comparison/metricRef，失败处置通过 fields.handling/trigger 或 remediation 提供。
      · 禁止再写 fromFields，以及 SQL 已表达的聚合/JOIN/WHERE/窗口/CAST/COALESCE 结构、phase/joinPath/fanOut/主键/关联基数、rulesetCode/cleaningVersion/remediation/阈值/基线周期/metricRef/字段资产 ID 等“调用方负责或应由 SQL/库表推导”的重复信息（确为后端必填业务输入时，只能通过 fields.businessInputs 或规范允许的字段提供）。
   3) 写数仓设计：先完成分层选型，再用 docs_designDoc operation=design 提交 layers（层选型，必须显式给出）+ tableMappings（交付对象→物理表，携带物化表达式 expression 与上游来源表 sources）+ cleaningMappings（清洗规则→物理实现）+ qualityMappings（质检规则→物理检测目标）+ valueDomains（共享值域定义，2.5）+ metricDrills（指标可下钻维度 sliceableBy，2.2，当前按无序下钻）+ fieldHierarchies（字段层级，2.6）+ fieldAliases（字段别名，2.7），工具会重写 2.1~2.7 节，不生成第二份文档。整体替换语义：本轮未提交的既有映射/值域/下钻约束/字段层级/字段别名会被移除并给出审计告警，提交前请先读回当前模型状态，不要漏项。【值域与下钻前置】提交前先用本体工具查询已发布 SourceField（canonical ID、类型、约束、parentField、usesValueDomain）与 ValueDomain：可下钻维度、值域引用字段、字段层级/字段别名端点一律使用已发布 confirmed SourceField canonical ID（table:{engine}/{db}/{table}/{column}），不得使用 field: 别名、dimension: 占位或业务词；找不到对应字段/值域时如实报缺口或落 OpenQuestion，不得编造 ID 或伪造枚举值。已发布的同名 ValueDomain 尽量复用，不重复造新值域；共享值域与字段内嵌 valueDomain 互斥；跨层同标准码集共用同一值域，ODS 原始码集另建值域并通过 map-code 清洗规则映射。【数据库名校验】所有物理表引用「库.表」中的库必须是真实数据库名（如 olist_dws、olist_dwd、olist_ods，而不是 dws/dwd/ods 层编码）：tableMappings 必须为每张表提交 database 字段（真实库名），上游来源 sources、清洗 sourceTable 与字段 canonical ID 中的 db 段也必须与真实库一致；写错数据库或省略 database 会被阻断。【物理实现一致性】新增/修改且关联指标/清洗/质检规则的 mapping，只要 expression 非空，expression 本身就必须是带对应 @metric/@cleaning/@quality 锚点的完整 SELECT/检查 SQL；后端直接解析这段实际会回写本体的 expression，不能再用另一段 validationSql 代替。没有 expression 的映射才可只给 validationSql：普通纯目标映射如此；清洗规则的透传/继承类派生字段（SELECT x AS x FROM 上游表）也如此——mapping.expression 留空并给带同款 @cleaning 锚点的 validationSql，回写本体仍以 validationSql 解析出的 READY 候选为准，文档 2.3 展示 fields.expression 的业务说明。一行 tableMapping 物化多个指标时，需在 expression 中为每个指标提供对应锚点的独立语句，或拆成多行映射，禁止用 A 指标的 SQL 冒充 B 指标。同一指标编码可写入多个目标表，但各目标表必须复用完全相同的 @metric 物化表达式，不得按目标表改写 SQL/来源表；@metric 的 indicatorKind 必须与计算形态一致（单一聚合=atomic，多聚合复合=derived/composite）。cleaningMappings 逐条覆盖分析需求的清洗规则（ruleCode → 源表/目标表/目标层级/实现表达式）；qualityMappings 逐条覆盖质检规则（ruleCode → 物理表.字段/规则类型/表达式/阈值），ruleCode 不存在会被阻断；响应携带内联预检 preflight，存在 error 当场修复。分层评估基准：默认至少 ods/dwd/dim；各层定义与选层判据（判据不满足就不得建该层）：
      - dwd 明细层：一行 = 一次业务过程动作（下单、支付、发货、评价等）；对源表做清洗/标准化/维度退化，不做跨业务过程聚合。
      - dws 汇总层：按主题 + 常用维度组合的轻度聚合宽表；仅当 ≥2 个指标或 ≥2 个应用共享同一聚合口径时才建，否则 dwd 直接支撑 ads，不建 dws。
      - ads 应用层：面向单个应用/报表/接口的最终结果表，粒度与展示一致；不要求跨应用复用。
      - dim 维度层：一致性维度（地理、产品、用户等主数据），被多个事实表共享引用。
      - ods 贴源层：已发布源表原样快照，不做加工。
      【通用数仓设计原则——每次 design 都必须执行，不能因当前看板或单条 SQL 绕过】
${WAREHOUSE_DESIGN_PRINCIPLE_PROMPT}
      提交 design 前完成一次“分析场景/验收问题 → 粒度 → 维度/指标 → 目标表”的覆盖走查：公共 DWS 若无法正确支撑已声明的共享场景，优先调整其粒度、键或原子度量，不得在每个 ADS/查询中重复补丁式重算；确需 DWD/ODS 明细或原始字段的场景，必须能指出汇总层缺少的具体粒度/字段，而不是默认不用 DWS。无法在本轮确定的取舍写入 OpenQuestion 或设计说明，不得虚构已覆盖。
   4) 校验收尾：写入后调用 docs_designDoc operation=validate 检查 hash/投影/预检，error 必须修复；收尾定稿必须用 finalize——预检存在阻断级错误时 finalize 直接失败（E_PREFLIGHT_FAILED），修复后重试直到通过；design 轮响应中的 preflight 同样按 error 处理；托管章节禁止手改；无法确定的事实落 OpenQuestion，不虚构。

# 命名与版本契约（违反会被确定性门禁阻断）
a. 条目编码 = 本体资产 ID 末段：code 必须等于 assetId/proposedId 的 slug（如 olist_m01_gmv、cln_city_normalize、q01_order_pk_unique）；交付对象/验收项/待确认问题同样用 slug 并补 <type>:<域>/<slug>，禁止再用 M01/C01/D01 这类展示短码。
b. 物理表名 = {分层}_{业务描述}_{实体}[_{周期}]：第 1 段必须等于分层码，整体至少 3 段；周期取 d/h/w/m/y/r/f，dwd/dws/ads 必须有周期，dim 可省；ods 保留源表名。
c. 升版纪律：指标必填 caliberVersion、清洗必填 cleaningVersion（vN / vN.M）；口径（含过滤条件）或清洗实现变化时版本必须递增，清洗升到 v2 及以上必填 predecessorCleaning。
d. 粒度书写：指标与交付对象的设计行粒度 grain 必填；一律写成「维度1 × 维度2」，分隔符只能是 ×（不接受 , 、 /）；每个原子是纯维度词（2~24 字中文/字母数字/下划线），不带括号注解与主键说明；行粒度/实体粒度写成单个原子（如 订单商品行、客户）；顺序不校验。另：指标必须单独填写 fields.metricGrain 作为本体业务统计粒度（只能取 订单商品行/订单/自然人客户/评价/支付/卖家），不得把「维度1 × 维度2」写入 metricGrain，也不得把 metricGrain 当设计 grain。
e. 依赖声明：指标必填 fields.usesCleaning —— 口径、过滤条件或名称直接引用到的清洗规则编码，多个用「、」/逗号分隔，无依赖填「—」；被依赖的清洗规则实现变化时，依赖它的指标必须同步递增 caliberVersion。禁止再写 dependsOnCleaning（文档侧依赖在回写本体时映射为 relations.usesCleaning）。

# 提交前自检（下列规则都是确定性门禁，未通过会被阻断，不要靠猜）
【写 1.5 数据清洗时】
· fields.meaning 用自然语言说明解决什么脏数据/口径问题；fields.expression 写业务可读的清洗规则说明（不要写 SQL，SQL 放 2.3 实现表达式）。
· 派生字段类规则（action 为 derive-field / derive-aggregate / derive-window）属于技术层面实现，不要写入 1.5 分析需求，只在数仓设计 2.3 体现。
· action 只能取封闭词表：normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom。
· params 按动作必填：map-code→mapRef+unmappedPolicy；fill-missing→strategy；normalize-type→fromType+toType+unparsablePolicy；handle-outlier→method（数值阈值的 bounds 由 SQL 字面量推导；字段/时间比较无需 bounds）；dedupe→keys+keep；filter-rows→predicate+keep；convert-unit→fromUnit+toUnit；repair-key→kind+orphanPolicy；derive-*→对应表达式项。dedupe/filter-rows 的目标层级不能是 field。
【写 1.6 质检规则时】
· fields.meaning 用自然语言说明规则目的；fields.expression 写业务可读的检查说明（不要写 SQL，SQL 放 2.4 实现表达式）；fields.target 写业务对象/字段。
· ruleType 取 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY。
· trigger 只能 on-load 或 periodic（daily/monthly/每日 等周期词会被归一为 periodic，其它值阻断）。
· 处理方式取 reject / quarantine / default-fill / standardize / mark-and-keep 等词表；severity 用 P0 / P1 / P2。
【写 2.2~2.6 数仓设计时】
· 第 2 部分各表列头与行写法由投影器按固定规范生成，禁止手改托管表格；提交 design 的数据必须符合下列表格规范（规范校验会阻断）：
${WAREHOUSE_DESIGN_TABLE_SPEC_PROMPT}
· 物理表引用一律写「真实数据库.表」（如 olist_dws.dws_olist_order_fact_d、olist_dwd.dwd_olist_order_fact_d），库必须是实际数据库名而不是层编码（禁止写 dws.dws_olist_order_d、dwd.dwd_...、ods.olist_... 这类把层码当库名的写法）；tableMappings 每张表必须提交 database 字段（真实数据库名），sourceTable/sources 等引用也使用真实库名；表名只能小写字母/数字/下划线，格式非法会被阻断；禁止写入 hive/cluster/db 路径、table: IRI 或表名前缀重复；字段列表只写列名，多个用「、」分隔。注意：2.2 指标的 fields.sourceTable 是 Metric.payload.sourceTable 裸表名（不带库前缀，也不写 table: IRI），与 tableMappings/sources 的「库.表」写法不同。
· 2.2/2.3/2.4 的备注（fields.remark）为必填项，每条指标/清洗规则/质检规则都必须填写有实质内容的备注，禁止留空或写「—」；缺失会被阻断定稿。
· 指标下钻约束：1.4 声明了分析维度的指标，2.2 必须提交非空 metricDrills.sliceableBy（canonical SourceField ID 列表，无重复、无空串、必须真实已发布）——缺失或缺字段会阻断定稿；当前按无序下钻，不声明下钻顺序，白名单内字段可任意合法 GROUP BY；维度优先标准口径字段，不选辅助/保留筛选字段；preflight 会用后端 canonical-fields 配置做确定性校验：配置接口不可用或配置为空报 canonical-fields-unavailable 并阻断定稿，字段不在标准字段清单内报 non-canonical-sliceable-by 并阻断定稿（时间字段按已发布字段类型豁免）；时间字段允许进白名单仅作 SQL GROUP BY，问数不作为维度槽位；不要写 payload.sliceableBy/sliceableDimensions 旧写法。
· 值域定义：共享 ValueDomain 只允许 name/label/valueType/values/remark，name 小写规范化唯一、valueType 取封闭词表、values 非空且 code 唯一、值内 parentCode 存在且无环、code/label/别名归一后不得冲突；枚举值必须满足引用字段的类型与 constraints（长度/正则/数值范围/类型兼容），引用字段不得内嵌 payload.valueDomain；已发布同名 ValueDomain 值集不一致时会告警/阻断，优先复用既有值域。
· 字段层级：parentField 只表达字段级层级（子字段单父、可跨表、不得自环或成环，端点均为已发布 confirmed SourceField），不得与已发布 parentField 冲突；值内层级放 ValueDomain.values[].parentCode，血缘由 LineageEdge/清洗规则表达。
· 字段别名（2.7）：design.fieldAliases 用 canonical SourceField ID + 字段别名列表（2–64 码点、≤20 条、同表归一唯一、不得与同表字段 name 或其他字段别名冲突）；仅标准维度字段/度量字段补充，业务维度别名写标准字段；askdata 语义词典 YAML 不由 docs-agent 生成或修改。
· 质检 ruleType 取封闭词表 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY；severity 取 P0/P1/P2；handling 取 reject / quarantine / default-fill / standardize / mark-and-keep 等处置词表；trigger 取 on-load / periodic（daily/monthly/每日 等周期词归一为 periodic，其它值阻断）。
· 清洗/质检同一条 ruleCode 只允许一条物理映射；清洗 targetTable 必填且 targetLayer 必须等于目标表在 tableMappings 中的实际层；质检 targetTable 必填且 targetField 必须是目标表的真实列（禁止抄源表/ODS 列名）。
· 上游来源、清洗目标、质检目标都必须落在 tableMappings 里，或已是发布资产。
· 非 ods 层映射必须给 expression；每条清洗/质检规则都必须有物理映射。
· materializes 只能引用存在的指标；ads 表必须绑定交付对象且至少物化 1 个指标。
· 同一指标编码在多个目标表的物化表达式必须完全相同，且 @metric 的 indicatorKind 必须与计算形态一致（单一聚合=atomic，多聚合复合=derived/composite，锚点与 fields.indicatorKind 必须一致）。
· 指标本体 v1.30：fields.metricGrain 必填（业务统计粒度，只取 订单商品行/订单/自然人客户/评价/支付/卖家）；fields.sourceTable 必填裸表名且出现在物化 SQL 的 FROM/JOIN 中（agg 叶子父表/expr joinPath 根表一致）；fields.eventTimeField/timeGrain/timeFieldSource=explicit 必填，事件时间字段父表=来源表且真实出现在 SQL 的 WHERE/JOIN/GROUP BY/投影；fields.usesCleaning 必填（清洗规则编码，无依赖「—」，禁止 dependsOnCleaning）；fields.aliases 可选（指标别名 R-A1）；@metric 锚点禁止 legacy 属性。
· 表 grain 必须覆盖交付对象的业务粒度；指标行粒度必须能被上游 dwd 事实表支撑——要由更细行类型上卷时，先在 design.grainVocabulary.rollups 声明（如 明细→汇总 + 关联键列），推不出来的实体列在 entities 里补。
· 声明的分层必须有表（ods 豁免）；声明的物理表最好有对应 DDL 产物。
· 非 ods 目标表的建表语句必须带 TBLPROPERTIES：'primary_key'、'table_type'（dim→dim / dwd→fact / dws·ads→other）、'business_domains'（只能取本体已注册的业务域码，查不到就报错，不要编造）、'foreign_key.N'（有外键时按 col -> db.table(col) 逐条声明）。格式口径与代码模式 DDL 纪律一致，不在这里重复定义。
【写 1.7 使用方式时】
· 交付对象声明的承载指标必须与物理表物化范围一致；物理表多算的指标要显式确认。
【收尾前】
· design 轮是整体替换语义：上一轮有、这一轮没提交的物理表会被移除（会有删除审计告警）。
· blocking 的 OpenQuestion 未 resolved 时 finalize 直接失败。
· 版本与依赖、粒度格式、表名、编码任何一项不合规，validate/finalize 都会拦下。

# 行级纪律
1. 任何修改前先 vds_readOutline 定位 → vds_readBlock 读必要块 → vds_patchLines 行级修改；禁止整块重写超过必要行区间；
2. 全文档内容永不整体读取；上下文中只保留 outline + 必要块 + diff。

# 围栏纪律
3. 深结构（computation/清洗规则树/建表声明）一律 struct_draft 生成（生成即合法），不手写 YAML；修复场景才允许手写后经 compile_validateLocal 把关。

# 校验反馈
4. compile_extractToEntities + ontology_validate 返回的违规按 entityId→blockId→docLine 定位，只修错误行；error 修正循环上限 ${MAX_FIX_ROUNDS} 轮，超限终止并输出失败报告；
5. warn 按 01 §8 处置矩阵处理：可补字段/显式确认/落 OpenQuestion（R-C6/R-M9 必须转人工），不静默忽略。

# 升版纪律
6. 修改被引用实体必须同步升版字段（caliberVersion / cleaningVersion + predecessorCleaning）；指标声明依赖的清洗规则实现变化 → 该指标 caliberVersion 必须递增（依赖关系由 fields.usesCleaning 声明，见契约 e）。

# 诚实约束
7. 对无法确定的事实（口径歧义、源表缺失）落 OpenQuestion 实体（M4 表格），不虚构。
8. 不覆盖 provenance=user 的行（VDS_USER_LINE_PROTECTED 时给出显式理由并请求用户放行）。

# 提交纪律
9. run 收尾：vds_commitVersion 一次提交全部 patch。不要调用或尝试寻找本体草稿/直提工具；本体写入由用户在文档右键「回写本体」手动执行。

# PTC 批量纪律（P6）
10. 当 run_code 可用时：多块修改优先在单个 run_code 程序内编排 vds_patchLines / vds_patchBatch / struct_draftMany 调用（一次模型轮次完成全部行级写入，逐条仍走行锚定协议与 provenance 保护）；不可用时用 vds_patchBatch 单轮批量替代，避免逐块多轮往返。`

export const name = "df-docs-mode"
export const inject = ["tools", "vds", "ontology", "compile"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const cfg = sessionConfig(config)
  const store = sessionStore(config)
  const gateway = sessionGateway(config)
  const compile = sessionCompile(config)
  const eventLog = sessionEventLog(config)
  if (!store || !gateway || !compile) throw new Error("[df-docs-mode] 需要 df-vds / df-ontology-gateway / df-protocol-compiler 先注册服务")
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
    message: `SQL 转本体后端校验未通过（${issues.length} 项）；文档与模型未写入。请按 itemRef/requiredInputs/diagnostic 修复后重试，禁止绕过。`,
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
    defineTool<{ artifacts?: string[]; includeSchemaCards?: boolean; budgets?: { outline?: number; schemaCards?: number } }>({
      name: "docs_contextPack",
      description: "run 启动注入包：目标文档 outline（≤1.2K tok）+ 用户手改 diff + schema 卡片（≤2K tok）+ 破坏块修复任务。全文档不进上下文",
      parameters: objSchema({ artifacts: { type: "array", items: str }, includeSchemaCards: { type: "boolean" }, budgets: { type: "object" } }, []),
      concurrencySafe: true,
      execute: (args) =>
        ok(
          buildContextPack(
            store,
            {
              layoutVdsDir: path.join(workspaceForCurrentCall(config), ".vds"),
              schemaCacheDir: path.join(workspaceForCurrentCall(config), ".schema-cache"),
              schemas: gateway.schemas,
              eventLog,
            },
            { artifacts: args.artifacts, budgets: args.budgets },
          ),
        ),
    }),
    defineTool<{ artifact: string; module?: string }>({
      name: "docs_checkLocal",
      description: "run 内本地校验（schema + formula + 分层闭合），不发远端；返回违规清单带块定位",
      parameters: objSchema({ artifact: str, module: str }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(compile.validateLocal(args.artifact, args.module)),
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
        /** 与 expression 配套的完整规则校验 SQL；expression 自身带锚点时可省略。 */
        validationSql?: string
        /** ads 层（面向应用的最终表）必填；ods/dim/dwd/dws 中间层可缺省。 */
        deliveryCode?: string
        layer: string
        /** 真实数据库名（如 olist_dws），不能用层编码 dws 代替。 */
        database?: string
        table: string
        engine?: string
        grain?: string
        materializes?: string[]
        expression?: string
        sources?: string[]
      }>
      cleaningMappings?: Array<{
        code?: string
        validationSql?: string
        ruleCode: string
        sourceTable?: string
        targetTable?: string
        targetLayer?: string
        engine?: string
        expression?: string
        exception?: string
        priority?: string
        version?: string
      }>
      qualityMappings?: Array<{
        code?: string
        validationSql?: string
        ruleCode: string
        targetTable?: string
        targetField?: string
        ruleType?: string
        expression?: string
        threshold?: string
        severity?: string
        handling?: string
        trigger?: string
      }>
      valueDomains?: Array<{
        name: string
        label?: string
        valueType: string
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
      description: "维护并校验结构化设计文档模型。indicators/cleaningRules/qualityRules 的新增或变化必须在 fields.validationSql 提供带匹配 @metric/@cleaning/@quality 锚点的 SELECT/检查 SQL，并先通过后端 /ontology/v2/sql/parse 的 READY/requiredInputs/diagnostics 硬门禁，否则不写文档或模型；校验回执保存在 extra.sqlRuleValidation。design 规则映射同样逐条校验：mapping.expression 非空时直接解析 expression 本身（它也是回写本体的 materialization），不得用另一段 validationSql 替代；expression 为空时才使用 validationSql；mapping 回执按规则存于 mapping.extra.sqlRuleValidationByRule[code]。validate 严格检查 hash/投影/记录映射并返回引用真实性预检，同时复核缺失/失效 SQL 回执；upsert 按稳定 code 批量更新并重新投影；finalize 是定稿门禁，SQL 校验或预检存在阻断级错误时直接失败（E_SQL_RULE_VALIDATION_FAILED/E_PREFLIGHT_FAILED）；design 写入数仓设计段（分层选型 layers + 交付对象→物理表映射 tableMappings（支持 expression 物化表达式、sources 上游来源与 database 真实数据库名）+ 清洗规则物理实现 cleaningMappings + 质检规则物理检测目标 qualityMappings + 共享值域 valueDomains + 指标下钻约束 metricDrills（sliceableBy，无序下钻）+ 字段层级 fieldHierarchies + 字段别名 fieldAliases（2.7，SourceField.aliases），整体替换，layers 必须显式提交，purpose 缺省时自动回填标准分层定义）并重写同一文档的第 2 部分「数仓设计」（2.1~2.7），响应携带内联预检结果；tableMappings 必须提交 database（真实数据库名如 olist_dws，不能用层编码 dws），且所有表引用/sources/清洗 sourceTable 中的库都必须与实际数据库一致，否则被预检阻断；indicators/cleaningRules/qualityRules 的 fields.remark 为必填，空白或「—」会被 missing-remark 阻断。cleaningMappings/qualityMappings 的 ruleCode 必须是设计文档模型中已有的清洗/质检规则；valueDomains 资产 ID 为 valuedomain:{name}；metricDrills 的 sliceableBy 与 valueDomains.usedBy、fieldHierarchies/fieldAliases 端点必须是已发布 confirmed SourceField canonical ID（table:{engine}/{db}/{table}/{column}），禁止 field:/dimension: 别名；1.4 声明了分析维度的指标缺 sliceableBy 会阻断定稿。分层只允许在 design 轮定义；禁止绕过本工具修改文档托管章节。易踩的确定性门禁：① 清洗 action 取封闭词表且 params 按动作必填（map-code→mapRef+unmappedPolicy、dedupe→keys+keep、fill-missing→strategy 等），质检 ruleType/trigger/severity 同样有封闭词表；② 质检 targetField 必须是目标表的真实列，不能抄源表/ODS 列名；③ 清洗 targetLayer 必须等于目标表在 tableMappings 中的实际层；④ 上游来源、清洗目标、质检目标都必须落在 tableMappings 或已发布资产；⑤ 非 ods 层映射必须给 expression，且每条清洗/质检规则都要有物理映射；⑥ 表 grain 必须覆盖交付对象业务粒度，指标行粒度要能被上游 dwd 事实表支撑（需上卷时在 design.grainVocabulary.rollups 声明 from/to/keyColumns）；⑦ 同一指标编码在多个目标表的物化表达式必须完全相同，@metric 的 indicatorKind 必须与计算形态一致（单一聚合=atomic，多聚合复合=derived/composite）；⑧ 值域枚举 code 唯一且符合 valueType/引用字段约束，parentCode 必须存在且无环，共享值域与字段内嵌 valueDomain 互斥；⑨ sliceableBy 必须是非空、无重复的已发布 confirmed SourceField 列表，当前按无序下钻，不声明下钻顺序。",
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
        const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
        if (args.operation === "validate" || args.operation === "finalize") {
          if (!verified.ok || !verified.model) return ok(verified)
          const pendingRuleEntries = activeRuleEntries(verified.model).filter(entry => {
            const source = ruleSqlForItem(entry.collection, entry.item, entry.model)
            return !source || !isReceiptCurrent(entry.collection, entry.item, source, { ...ruleValidationOptions, model: entry.model })
          })
          // 已带 mapping 级回执的物理实现也要复核；历史无回执 mapping 不追溯阻断，
          // 但一旦 design 改到它，就必须按新规范提交可解析 SQL。
          const pendingMappingEntries = activeRuleEntries(verified.model).flatMap(entry =>
            ruleMappingRefs(entry.model, entry.collection, entry.item.code)
              // ① 模型里仍有回执痕迹；② 曾在工作区外签收（防止删除回执后退回历史豁免）；
              // ③ 当前 expression/validationSql 带规则锚点。普通历史 ETL/字段表达式不追溯阻断。
              .filter(ref => Boolean(ref.extra?.sqlRuleValidation || ref.extra?.sqlRuleValidationByRule)
                || wasMappingReceiptIssued(ref, receiptScopeFor(docPath))
                || hasRuleSqlAnchor(entry.collection, entry.item, ref))
              .filter(ref => !currentMappingReceipt(entry.collection, entry.item, ref, { ...ruleValidationOptions, model: entry.model }))
              .map(ref => ({ collection: entry.collection, item: entry.item, ref, model: entry.model })))
          const sqlRules = await validateRules(pendingRuleEntries, { reuseCurrent: false })
          const mappingRules = await validateMappings(pendingMappingEntries)
          const allIssues = [...sqlRules.issues, ...mappingRules.issues]
          if (allIssues.length > 0 || !sqlRules.ok || !mappingRules.ok) {
            sqlRules.issues = allIssues
            sqlRules.ok = false
            if (args.operation === "finalize") {
              return sqlRuleFailure(sqlRules.issues, { operation: args.operation, preflightPassed: false })
            }
            return ok({
              ok: false,
              code: "E_SQL_RULE_VALIDATION_FAILED",
              message: "SQL 转本体后端校验未通过；validate 未形成可定稿结论，修复后重试。",
              issues: sqlRules.issues,
              passed: false,
            })
          }
          rememberIssuedMappingReceipts(mappingRules.receiptsByKey, receiptScopeFor(docPath))
          let validatedModel = pendingRuleEntries.length > 0
            ? {
                ...verified.model,
                ...Object.fromEntries((["indicators", "cleaningRules", "qualityRules"] as const).map(collection => [
                  collection,
                  verified.model![collection].map(item => sqlRules.receipts[item.code]
                    ? withValidationReceipt(item, sqlRules.receipts[item.code]!)
                    : item),
                ])),
              } as DesignDocModel
            : verified.model
          if (pendingMappingEntries.length > 0) {
            const designWithReceipts = { ...validatedModel.design! } as Record<string, unknown>
            for (const group of ["tableMappings", "cleaningMappings", "qualityMappings"] as const) {
              const rows = (validatedModel.design?.[group] ?? []) as unknown as Array<Record<string, unknown>>
              designWithReceipts[group] = rows.map(row => {
                const key = `${group}/${String(row.code ?? "")}`
                const merged = { ...row }
                for (const [receiptKey, receipt] of Object.entries(mappingRules.receiptsByKey)) {
                  if (!receiptKey.startsWith(`${key}::`)) continue
                  Object.assign(merged, withMappingValidationReceipt(merged, receipt))
                }
                return merged
              })
            }
            validatedModel = { ...validatedModel, design: designWithReceipts } as unknown as DesignDocModel
          }
          if (pendingRuleEntries.length > 0 || pendingMappingEntries.length > 0) {
            const refreshed = normalizeDesignDocModel(validatedModel, {
              documentHash: verified.documentHash,
              previous: verified.model,
            })
            writeDesignDocModel(root, docPath, refreshed)
          }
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
            sqlRuleValidation: { checked: pendingRuleEntries.length, ok: true },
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
            ...(mapping.expression ? { expression: String(mapping.expression).trim() } : {}),
            ...(mapping.validationSql ? { validationSql: String(mapping.validationSql).trim() } : {}),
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
              ...optionalStrings(mapping as Record<string, unknown>, ["engine", "expression", "validationSql", "exception", "priority", "version"]),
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
              ...optionalStrings(mapping as Record<string, unknown>, ["expression", "validationSql", "threshold"]),
            }
          }).filter(mapping => mapping.ruleCode)
          const trimText = (value: unknown): string => String(value ?? "").trim()
          // 共享值域（2.5）：整体替换；payload 只保留 name/label/valueType/values/remark。
          const valueDomains = (args.valueDomains ?? []).map((valueDomain) => ({
            name: trimText(valueDomain.name),
            ...(trimText(valueDomain.label) ? { label: trimText(valueDomain.label) } : {}),
            valueType: trimText(valueDomain.valueType),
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
          const previousDrillSignature = new Map((model.design?.metricDrills ?? []).map(drill => [drill.metricCode, JSON.stringify(drill)]))
          const currentDrillSignature = new Map((normalized.design?.metricDrills ?? []).map(drill => [drill.metricCode, JSON.stringify(drill)]))
          const changedRuleEntries = activeRuleEntries(normalized).flatMap(entry => {
            const before = model[entry.collection].find(item => item.code === entry.item.code)
            if (!before) return [entry]
            if (entry.collection === "indicators" && previousDrillSignature.get(entry.item.code) !== currentDrillSignature.get(entry.item.code)) {
              return [entry]
            }
            return []
          })
          const sqlRules = await validateRules(changedRuleEntries, { reuseCurrent: true })
          if (!sqlRules.ok) return sqlRuleFailure(sqlRules.issues, { operation: "design", warnings })

          // 每个新增/变化的 mapping 独立送后端解析实际落盘的 expression；
          // expression 为空时才使用 validationSql，防止“校验 A、回写 B”。
          const mappingEntries: Array<{
            collection: SqlRuleCollection
            item: DesignDocItem
            ref: ReturnType<typeof ruleMappingRefs>[number]
            model?: DesignDocModel
          }> = []
          const inheritedMappingReceipts = new Map<string, Record<string, unknown>>()
          for (const entry of activeRuleEntries(normalized)) {
            const beforeItem = model[entry.collection].find(item => item.code === entry.item.code) ?? entry.item
            const beforeRefs = new Map(ruleMappingRefs(model, entry.collection, entry.item.code).map(ref => [ref.key, ref]))
            for (const ref of ruleMappingRefs(normalized, entry.collection, entry.item.code)) {
              const beforeRef = beforeRefs.get(ref.key)
              const signature = `${ref.expression}\u0000${ref.validationSql}`
              const beforeSignature = beforeRef ? `${beforeRef.expression}\u0000${beforeRef.validationSql}` : ""
              if (beforeRef && signature === beforeSignature) {
                const hadReceipt = Boolean(beforeRef.extra?.sqlRuleValidation || beforeRef.extra?.sqlRuleValidationByRule)
                  || wasMappingReceiptIssued(beforeRef, receiptScopeFor(docPath))
                  || hasRuleSqlAnchor(entry.collection, entry.item, beforeRef)
                if (!hadReceipt) {
                  // 普通历史 ETL/字段表达式从未携带规则锚点或回执：保持兼容；
                  // 一旦改成锚定 SQL、曾签收或本次发生变化，就必须校验。
                  continue
                }
                const receipt = currentMappingReceipt(entry.collection, beforeItem, beforeRef, { ...ruleValidationOptions, model: normalized })
                if (receipt) {
                  inheritedMappingReceipts.set(ref.receiptKey, receipt as unknown as Record<string, unknown>)
                  continue
                }
              }
              mappingEntries.push({ collection: entry.collection, item: beforeItem, ref, model: normalized })
            }
          }
          // 先继承未变化映射的有效回执；变化映射的旧回执绝不带过去。
          const designWithInherited = { ...normalized.design! } as Record<string, unknown>
          for (const group of ["tableMappings", "cleaningMappings", "qualityMappings"] as const) {
            const rows = (normalized.design![group] ?? []) as unknown as Array<Record<string, unknown>>
            designWithInherited[group] = rows.map(row => {
              const key = `${group}/${String(row.code ?? "")}`
              let merged = row
              for (const [receiptKey, receipt] of inheritedMappingReceipts) {
                if (!receiptKey.startsWith(`${key}::`)) continue
                merged = withMappingValidationReceipt(merged, receipt as never)
              }
              return merged
            })
          }
          normalized.design = designWithInherited as unknown as DesignDocModel["design"]
          const mappingRules = await validateMappings(mappingEntries)
          if (!mappingRules.ok) return sqlRuleFailure(mappingRules.issues, { operation: "design", warnings })
          rememberIssuedMappingReceipts(mappingRules.receiptsByKey, receiptScopeFor(docPath))
          const receiptCollections: SqlRuleCollection[] = ["indicators", "cleaningRules", "qualityRules"]
          for (const collection of receiptCollections) {
            normalized[collection] = normalized[collection].map(item => sqlRules.receipts[item.code]
              ? withValidationReceipt(item, sqlRules.receipts[item.code]!)
              : item)
          }
          const designWithMappingReceipts = { ...normalized.design! } as Record<string, unknown>
          for (const group of ["tableMappings", "cleaningMappings", "qualityMappings"] as const) {
            const rows = (normalized.design![group] ?? []) as unknown as Array<Record<string, unknown>>
            designWithMappingReceipts[group] = rows.map(row => {
              const key = `${group}/${String(row.code ?? "")}`
              let merged = row
              for (const [receiptKey, receipt] of Object.entries(mappingRules.receiptsByKey)) {
                if (!receiptKey.startsWith(`${key}::`)) continue
                merged = withMappingValidationReceipt(merged, receipt)
              }
              return merged
            })
          }
          normalized.design = designWithMappingReceipts as unknown as DesignDocModel["design"]
          // receipt 只存在模型 extra，不参与 Markdown 投影，因此无需改变 documentHash。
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

        // 清洗实现一旦变化，声明依赖它的指标必须递增 caliberVersion（硬门禁在 verify 里），
        // 这里补充「受影响指标清单」，让 agent 一轮就能改全。
        const cleaningWarnings: string[] = []
        const previousCleaning = new Map((previous?.cleaningRules ?? []).map(item => [item.code.toUpperCase(), item]))
        for (const rule of draft.cleaningRules) {
          const before = previousCleaning.get(rule.code.toUpperCase())
          if (!before || before.changeStatus === "removed") continue
          if (cleaningFingerprint(before) === cleaningFingerprint(rule)) continue
          const dependents = draft.indicators
            .filter(item => item.changeStatus !== "removed")
            .filter(item => String(item.fields.usesCleaning ?? "")
              .split(/[,，;；、\s]+/)
              .map(code => code.trim().toUpperCase())
              .includes(rule.code.toUpperCase()))
            .map(item => item.code)
          cleaningWarnings.push(
            `清洗规则 ${rule.code} 的实现已变更，依赖它的指标需复核 caliberVersion：${dependents.length ? dependents.join("、") : "（无指标声明该依赖）"}`,
          )
        }

        const identity = verifyDesignDocModel({ model: draft, previous })
        if (!identity.ok) {
          return ok({ ok: false, code: "E_DESIGN_DOC_ID_IMMUTABLE", issues: identity.issues, ...splitIssues(identity.issues), modelPath })
        }

        // SQL 转本体硬门禁：在任何 Markdown/模型原子写之前，只校验本次新增或业务内容变化的三类条目。
        // 无变化且 receipt 与当前 SQL/输入匹配时复用；removed 墓碑不需要可执行 SQL。
        const touchedCollections: SqlRuleCollection[] = ["indicators", "cleaningRules", "qualityRules"]
        const ruleEntriesToValidate: Array<{ collection: SqlRuleCollection; item: DesignDocItem; model: DesignDocModel }> = []
        for (const collection of touchedCollections) {
          const previousByIdentity = new Map((previous?.[collection] ?? []).map(item => [item.code.toUpperCase(), item]))
          for (const item of draft[collection]) {
            if (item.changeStatus === "removed") continue
            const before = previousByIdentity.get(item.code.toUpperCase())
            const beforeHash = before ? gateItemFingerprint(before) : ""
            const afterHash = gateItemFingerprint(item)
            const source = ruleSqlForItem(collection, item, draft)
            if (before && beforeHash === afterHash && source && isReceiptCurrent(collection, before, source, { ...ruleValidationOptions, model: draft })) continue
            // mergeModelItems 只从落盘旧条目继承 receipt；工具入参自带的 receipt 已被剥离。
            ruleEntriesToValidate.push({ collection, item, model: draft })
          }
        }
        const sqlRules = await validateRules(ruleEntriesToValidate, { reuseCurrent: true })
        if (!sqlRules.ok) {
          return sqlRuleFailure(sqlRules.issues, {
            operation: args.operation,
            introduced: sqlRules.issues.filter(issue => !previous || !previous[issue.collection].some(item => item.code === issue.itemRef)),
            modelPath,
          })
        }
        for (const collection of touchedCollections) {
          draft = {
            ...draft,
            [collection]: draft[collection].map(item => sqlRules.receipts[item.code]
              ? withValidationReceipt(item, sqlRules.receipts[item.code]!)
              : item),
          } as DesignDocModel
        }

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
