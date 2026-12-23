# docs-agent 数仓设计输出适配本体 v1.30 调整方案

> 状态：已实施并通过测试（contracts/theia-ext 623 项、dsh-agent 274 项）｜日期：2026-12-19｜适用项目：`dataforge-new`
>
> 依据：
> - 后端方案：[`ontology-v1.30-askdata-model-adjustment-plan.md`](../../dataforge-server/docs/ontology-v1.30-askdata-model-adjustment-plan.md)
> - 后端 release：`dataforge-server/src/main/resources/ontology/release/v1.30/`（`ontology.ttl`、`constraints.json`、`vocabulary.json`、`shapes.ttl`）
> - 后端代码：`MetricSqlExtractor`、`ExtractionContractGate`、`MetricComputationValidator`、`PayloadAliasValidator`、`QaReleaseCatalogBuilder`、`AskDataOntologyGraph/Resolver` 等
> - 关联文档：`dataforge-server/docs/ontology-v1.29-field-constraints-and-drilldown-plan.md`、`dataforge-server/docs/askdata-ontology-constrained-retrieval-plan.md`

---

## 0. 结论摘要

后端 v1.30 已实施：Metric 必填 `grain`（业务统计粒度，词表 `metricGrains`）、`sourceTable`（裸表名）、`timeBinding`（结构化事件时间契约，`timeFieldSource=explicit` 必填），新增可选 `aliases`、正式声明 `caliber`/`definition`/`remark`，删除 `timeBasis`、`timeSemantics`、`dependsOnCleaning`、`agg`、`meaning` 等 legacy 定义；清洗依赖收敛到 `relations.usesCleaning` / `payload.requiredFilters`。同时本体新增 `Metric.payload.aliases` 与 `SourceField.payload.aliases`，askdata 语义词典 YAML 保留通用检索词表并按 v2 对齐词表。

docs-agent 数仓设计输出需要做两类调整：

1. **结构/契约对齐（主改 `design-spec.ts`）**：2.2 指标定义表增加「统计粒度」「来源表」「时间绑定」「依赖清洗规则」「指标别名」列；新增 2.7「字段别名」表承载 `SourceField.aliases`；增加与 v1.30 对应的确定性校验（grain/sourceTable/timeBinding/usesCleaning/requiredFilters/aliases/标准维度字段选择），扩展 `@metric` 锚点防呆（属性 key 按小写归一匹配）。
2. **配套链路同步**：`rule-sql.ts`、`projector.ts`、`mapping.ts`、`record-gate.ts`、`versioning.ts`、`proposal.ts`、`theia-ext/assets-proposal-service.ts`、`preflight.ts`、`reference-context.ts`、`df-docs-mode` 系统提示词与 design 操作实现、`types.ts`/`schema.ts`/`outline.ts`、独立脚本 `scripts/design-doc-to-ontology.mjs` 必须同步改动，否则会出现 parse 阶段读不到必填字段、回写阶段写入 legacy 键、字段别名无法落库、双补丁覆盖等问题。

**语义词典归属边界（v1.30 方案 C）**：

| 内容 | 归属 | docs-agent 动作 |
|---|---|---|
| `Metric.payload.aliases`（指标别名/常用说法） | 本体 v1.30（可选） | 输出并回写：2.2「指标别名」列，模型字段 `fields.aliases`（JSON 字符串数组/「、」分隔），回写 `Metric.payload.aliases` |
| `SourceField.payload.aliases`（字段/维度别名） | 本体 v1.30（可选） | 输出并回写：2.7「字段别名」表 + `design.fieldAliases`，回写 `SourceField.payload.aliases` |
| `sliceableBy` 指向标准维度字段（而非辅助/保留字段） | 本体治理 + 维度词典 `canonical_fields` 落地 | `design-spec.ts` 列规则与系统提示词约束标准字段选择；preflight 通过 `canonicalFields` 接入点调用后端 `GET /asset-contract/ask-data/canonical-fields` 做确定性校验，接口不可用/空配置时直接报 error 阻断（本轮不做 remark 启发式） |
| `objects` 通用对象词（清理指标级别名） | askdata 服务端配置 `askdata-semantic-lexicon.yml` | **不输出**；指标别名由 `Metric.aliases` 承接，不再依赖 YAML 中的指标级别名（当前 v1.30 资源仍残留“商品件数/有效订单量/销量”等词，清理归属后端任务） |
| `measureFamilies` / `timeGrains` 中文同义词 / `dimensions.terms/field_terms/canonical_fields` | askdata 服务端配置 | **不输出**；docs-agent 只使用本体词表规范值（`metricGrains`/`timeGrains`/`metricUnits`）与已发布标准字段 canonical ID |
| YAML `v2`、词表一致性校验（R-S1） | 后端任务 | 不在 docs-agent 输出范围；docs-agent 输出值须与词表一致，避免双源漂移 |
| `QaReleaseCatalogBuilder`/`AskDataDocumentBuilder`/`AskDataOntologyResolver` 读取 aliases/timeBinding | 后端消费端（已按 v1.30 严格读取） | docs-agent **只负责按 v1.30 结构回写** payload/relations，不修改后端读取代码 |

---

## 1. 后端 v1.30 变更 → docs-agent 输出差距对照

| 后端 v1.30 契约 | 当前 docs-agent 行为 | 需要调整 |
|---|---|---|
| `Metric.grain` 必填，枚举 `metricGrains` = `订单商品行/订单/自然人客户/评价/支付/卖家` | 指标 `fields.grain` 是设计行粒度「维度1 × 维度2」，`ruleBusinessInputs` 不发送 `grain`；`proposal.ts` 把它直接写入 `Metric.payload.grain` | 拆分语义：`fields.grain` 保留设计行粒度；新增 `fields.metricGrain`（词表枚举）在 `rule-sql.ts` 中特判映射到后端 `grain` |
| `Metric.sourceTable` 必填，裸表名，须在 SQL FROM/JOIN 中；agg 所有聚合叶子父表 = sourceTable；expr 的 joinPath 根表 = sourceTable；`eventTimeField` 父表 = sourceTable；可解析到 confirmed SourceEntity | `fields.sourceTable` 可空、可带库名或 `table:` IRI，无校验，未稳定随 businessInputs 发送 | 2.2 新增「来源表」列；强制裸表名 + 与物化 SQL 来源表/聚合叶子/时间字段一致性校验；发送到 businessInputs |
| `timeBinding` 必填：`eventTimeField`（canonical SourceField，必须真实参与 SQL WHERE/JOIN/GROUP BY/投影）、`grain`（`timeGrains`）、`timeFieldSource=explicit`；`requiredFilter` 必须 boolean、`window` 为 `{type,size,unit}` 对象 | 仅自由文本 `fields.time` 和零散 `fields.eventTimeField`；`record-gate.ts` 把 `fields.grain` 当 `timeBinding.grain`；`proposal.ts` 写 `timeBasis`（R-M23 error） | 新增扁平时间绑定字段并在 `rule-sql.ts` 组装 `timeBinding` 对象；2.2 新增「时间绑定」列；`proposal.ts` 删除 `timeBasis` |
| `dependsOnCleaning` 删除；清洗依赖只认 `relations.usesCleaning` / `payload.requiredFilters`（`cleanning_code=ruleCode`） | 文档要求 `fields.dependsOnCleaning`；`proposal.ts` 仍写 `payload.dependsOnCleaning`（R-M24 error）；未映射 `relations.usesCleaning` | 文档侧改 `usesCleaning`（清洗规则 code 列表），回写转 `relations.usesCleaning` canonical ID；删除 legacy 写入 |
| `payload.meaning` 删除；正式声明 `caliber`/`definition`/`remark` | `proposal.ts` 同时写 `definition` 与 `meaning`（R-M22 error），`caliber` 回退 `meaning` | 1.4 的 `fields.meaning` 映射为 `Metric.definition`，不再写 `meaning`；`caliber` 独立映射 |
| `Metric.payload.aliases` / `SourceField.payload.aliases` 可选 | 未支持 | 2.2 增加「指标别名」列、新增 2.7「字段别名」表；回写 payload；**不随 `/sql/parse` businessInputs 发送 aliases**（见 §2.7） |
| `sliceableBy` 只读 `relations.sliceableBy`；允许时间字段作为 SQL GROUP BY 白名单（问数维度槽位按 TIME 排除）；品类优先标准字段 | 已走 relations 且校验 canonical ID，提示词未说明时间字段口径与标准/辅助字段优先级 | 补充规范提示词（preflight 通过后端 `GET /asset-contract/ask-data/canonical-fields` 做标准字段校验，接口不可用时报错阻断）；标准维度字段落 `SourceField.aliases` |
| `fromField` 与 `computation` 显式一致；多表 expr 需 `joinPath` 根表 = `sourceTable`；`eventTimeField` 必须在 SQL 中使用 | 未做表达式主表/时间字段参与校验 | 2.2 表达式校验增加来源表、事件时间字段出现在 SQL 等确定性检查 |
| `payload.drillPaths`、`payload.querySemantics` 保留 | docs-agent 当前无输出 | 本轮不新增，保持可选 |

---

## 2. design-spec.ts 调整（核心）

### 2.1 新增与后端 v1.30 同源的词表常量

在 `METRIC_ADDITIVITIES` / `METRIC_DIRECTIONS` / `METRIC_INDICATOR_KINDS` 附近新增并导出（注释标注与 `ontology/release/v1.30/vocabulary.json` 同源，变更需同步）：

- `METRIC_GRAIN_VALUES = ['订单商品行', '订单', '自然人客户', '评价', '支付', '卖家']`
- `METRIC_TIME_GRAINS = ['minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']`
- `EVENT_TIME_ROLES = ['order', 'pay', 'ship', 'refund', 'snapshot', 'other']`
- `TIME_FIELD_SOURCES = ['explicit', 'inferred', 'fallback']`（docs 只允许 `explicit`）
- `TIME_BINDING_ALIGNMENTS = ['start_inclusive_end_exclusive', 'start_inclusive_end_inclusive']`
- `METRIC_UNIT_VALUES = ['元', '万元', '%', '件', '次', '人', '天', '家', '页', '个', '平方英尺']`（与 `metricUnits` 同源，可选校验 1.4 指标单位）
- `METRIC_LEGACY_PAYLOAD_FIELDS = ['dependsOnCleaning', 'timeBasis', 'timeSemantics', 'agg', 'meaning']`（仅用于后端 payload/锚点输入检查；**不适用于文档级 `fields.meaning`**，后者是 1.4 业务含义展示字段）
- `METRIC_ANCHOR_FORBIDDEN_ATTRIBUTES = ['fromFields', 'timeBasis', 'timeSemantics', 'dependsOnCleaning', 'meaning', 'agg', 'alias', 'statGrain', 'sourceTableId', 'mainTable']`（解析后按 `.toLowerCase()` 匹配，因 `parseRuleAnchors` 会把属性 key 统一小写）
- 别名约束：`METRIC_ALIAS_LIMITS = { minCodePoints: 2, maxCodePoints: 64, maxPerAsset: 20 }`

### 2.2 2.2「指标定义」表列规范调整

当前 `WAREHOUSE_DESIGN_TABLE_SPECS` 的 `metrics` 为 8 列：`指标编码 | 指标名称 | 物化分层 | 引擎 | 目标表 | 物化表达式 | 可下钻维度 | 备注`。调整后为 13 列（保持现有列语义，新增列放在「物化表达式」与「可下钻维度」之间）：

`指标编码 | 指标名称 | 物化分层 | 引擎 | 目标表 | 物化表达式 | 统计粒度 | 来源表 | 时间绑定 | 依赖清洗规则 | 指标别名 | 可下钻维度 | 备注`

新增列规则：

| 列头 | 必填 | 书写规则摘要 |
|---|---|---|
| `统计粒度` | 是 | 业务统计粒度 `Metric.grain`，只能取 `订单商品行/订单/自然人客户/评价/支付/卖家` 之一（后端 `metricGrains`）；**不是** 1.4/表的设计行粒度「维度1 × 维度2」；来源 `indicator.fields.metricGrain` |
| `来源表` | 是 | 指标主来源表裸表名（如 `dwd_olist_order_fact_d`，不带库前缀、不写 `table:` IRI、不写 `db.table`）；必须出现在物化表达式的 FROM/JOIN 中（agg 所有聚合叶子父表=来源表；expr 的 joinPath 根表=来源表）；不能是目标表自身（沿用现有 target-as-source 校验）；来源 `indicator.fields.sourceTable` |
| `时间绑定` | 是 | 至少写清 `eventTimeField`（canonical SourceField ID）、时间粒度 `timeGrain`、`timeFieldSource=explicit`；可选 `eventTimeRole`/`timezone`/`boundary`/`alignment`/`requiredFilter`/`window`；事件时间字段父表必须等于来源表，且字段必须在物化 SQL 的 WHERE/JOIN/GROUP BY/投影中真实出现；`timeGrain` 只能取本体 `timeGrains` 规范值（如 day/month，不写“按月”） |
| `依赖清洗规则` | 是 | 引用 1.5 清洗规则编码列表，用「、」分隔；无依赖写「—」；禁止再写 `dependsOnCleaning`；来源 `indicator.fields.usesCleaning` |
| `指标别名` | 否 | 业务别名/常用说法列表，用「、」分隔；缺省写「—」；对齐 R-A1：单条 2–64 个 Unicode 码点、≤20 条、非空、无换行/控制字符、归一（NFKC+trim+小写）后无重复、不与自身 name 相同、不与同库其他 Metric 别名或其它 Metric name 冲突；来源 `indicator.fields.aliases` |

同时更新：

- `expression` 列规则补充：物化表达式必须包含事件时间字段的过滤/分组/投影（否则后端 requiredInput）；多表 expr 主 FROM 表 = `sourceTable`，且等值 JOIN 键可被后端观察为 `joinPath`。
- `sliceableBy` 列规则补充：字段必须是已发布 confirmed SourceField canonical ID；时间字段允许进白名单（仅作 SQL GROUP BY，问数不当作维度槽位）；维度优先标准口径字段，不指向辅助/保留字段；禁止 `payload.sliceableBy/sliceableDimensions` 旧写法。
- `rowRule` 补充新增列的必填与排序要求。
- `warehouseDesignTableSpecPrompt()` 由 spec 自动生成，无需另写提示文案。

### 2.3 新增 2.7「字段别名」表规范

`SourceField.aliases` 需要设计文档承载位置，新增第 2.7 节：

| 列头 | 必填 | 书写规则摘要 |
|---|---|---|
| `字段` | 是 | canonical SourceField ID：`table:{engine}/{db}/{table}/{column}`；必须是已发布 confirmed SourceField |
| `字段别名` | 是 | 字段业务别名/常用说法，用「、」分隔；缺省写「—」（表示不维护别名）；对齐 R-A1：2–64 码点、≤20 条、非空、无控制字符、归一后同表唯一；不得与同表字段 name 或其他字段别名冲突，跨表允许 |
| `备注` | 否 | 别名用途/口径说明；未填写写「—」 |

- 行规则：一条字段一行，按字段 ID 排序；仅标准维度字段/度量字段补充（如 `product_category_en` → `商品品类、品类、类目`；`valid_item_qty` → `有效订单商品件数、有效商品件数`）；业务维度别名写入标准字段，通用对象同义词/查询词仍保留在 askdata YAML `dimensions.terms`，不写入字段别名。
- 结构配套：`outline.ts` 增加 `2.7 字段别名`；`types.ts`/`schema.ts` 增加 `WarehouseDesignFieldAlias { field: string; aliases: string[]; remark?: string }` 与 `design.fieldAliases`；`docs_designDoc operation=design` 增加 `fieldAliases` 参数与整体替换告警。

### 2.4 新增指标本体契约确定性校验

在 `warehouseDesignSpecIssues` 中新增 `metricOntologySpecIssues(model)`（导出，由 preflight 自动消费），对每个活跃指标结合其物化映射校验：

**grain 相关**
- `metric-grain-missing` / `metric-grain-invalid`：`fields.metricGrain` 必填且 ∈ `METRIC_GRAIN_VALUES`；
- `metric-grain-legacy-field`：指标存在旧 `fields.dependsOnCleaning` 时 error，提示改用 `usesCleaning`；
- anchor 中若写了 `grain=`，必须与 `fields.metricGrain` 一致（`metric-grain-anchor-mismatch`）。

**sourceTable 相关**
- `metric-source-table-missing`：`fields.sourceTable` 缺失 error；
- `metric-source-table-not-bare`：含 `.`、`/`、`:`、空格或非 `[A-Za-z_][A-Za-z0-9_$]*` 即 error；
- `metric-source-table-not-in-sql`：用 `extractSqlSourceTables`（比较前对返回表引用截去库前缀后的尾段表名）校验 `sourceTable` 必须出现在物化表达式的 FROM/JOIN 中；
- `metric-source-table-not-root`：多来源表时，按计算形态校验 `sourceTable` 是 SQL 主 FROM 表（expr 需与后端 joinPath 根表规则一致）；agg 场景需保证所有聚合字段来自 `sourceTable`；
- 来源表等于目标表：复用现有 `metric-target-table-used-as-source` 校验（不新增重复规则）；
- anchor 写了 `sourceTable/table` 时必须与 model 一致（`metric-source-table-anchor-mismatch`）。

**timeBinding 相关**

文档字段采用扁平键（避免 `Record<string,string>` 存放 JSON 对象）：

- `eventTimeField`：canonical SourceField ID
- `timeGrain`：`METRIC_TIME_GRAINS`
- `timeFieldSource`：必须 `explicit`
- `eventTimeRole`：`EVENT_TIME_ROLES`（建议填，缺省仅 warning/允许省略）
- `timezone`、`boundary`/`alignment`、`timeRequiredFilter`（字符串 `true/false`，组装时转 boolean）、`timeWindow`（JSON 字符串 `{type,size,unit}`）可选

校验：

- `metric-time-binding-missing`：缺 `eventTimeField` / `timeGrain` / `timeFieldSource`；
- `metric-time-field-not-canonical`：`eventTimeField` 不是 canonical SourceField ID；
- `metric-time-field-table-mismatch`：`eventTimeField` 父表 ≠ `fields.sourceTable`；
- `metric-time-field-not-in-sql`：去掉 SQL 注释/字符串后，事件时间字段的列名未出现在物化表达式（WHERE/GROUP BY/JOIN/投影）中（本地按列名比对弱于后端 AST 字段 ID 校验，作为前移提示）；
- `metric-time-grain-invalid`：`timeGrain` 不在 `timeGrains`；
- `metric-time-field-source-invalid`：`timeFieldSource !== 'explicit'`（inferred/fallback 直接 error）；
- `metric-time-role-invalid` / `metric-time-alignment-invalid` / `metric-time-timezone-invalid` / `metric-time-required-filter-invalid`；
- `metric-time-binding-legacy-key`：出现 `field/fieldId/role/required` 等后端已拒绝的 timeBinding legacy 键。

**清洗依赖 / requiredFilters**
- `usesCleaning` 文档字段（清洗规则 code 列表，或无依赖 `—`）：引用 code 必须存在于活跃 `cleaningRules`（`metric-uses-cleaning-unknown`）；兼容 `、 , 空格` 分隔；
- 可选字段 `requiredFilters`（JSON 字符串 `{ cleanning_code, cleanning_version }`）：`cleanning_code` 必须按 `ruleCode` 匹配存在于清洗规则（禁止用中文名称），`cleanning_version` 必须等于该规则 `fields.cleaningVersion/version`；格式或引用错误 error（`metric-required-filters-*`）。

**锚点防呆扩展**
- 现有 `@metric` 锚点校验扩展 `METRIC_ANCHOR_FORBIDDEN_ATTRIBUTES`（key 统一小写后比对），命中报 `metric-anchor-forbidden-field`，提前拦截 `timeBasis/dependsOnCleaning/meaning/agg/fromFields/alias/statGrain/sourceTableId/mainTable` 等 legacy 键。

### 2.5 语义词典/标准维度字段规则

- 2.2 `sliceableBy` 规则：分析维度对应的白名单字段优先**标准口径字段**，不得选择辅助/保留筛选字段；业务维度别名写入标准字段的 `SourceField.aliases`。
- **辅助维度字段判定（已确认）**：本轮**不做基于字段 `remark` 关键词的启发式校验**；preflight 预留 `canonicalFields` 配置接入点，并接入确定性标准字段校验（`sliceableBy` 字段必须命中后端 `canonical_fields` 配置清单，时间字段按类型豁免）。preflight 从 `GET /asset-contract/ask-data/canonical-fields` 读取「维度概念 → 标准字段列名」配置（后端已剔除 `auxiliary_fields`）；**接口不可用、配置缺省/结构非法或标准字段清单为空时直接报 `canonical-fields-unavailable` error 阻断定稿，不再降级跳过**；同时通过 `design-spec.ts` 列规则与 docs 系统提示词约束 `sliceableBy` 选择标准字段。
- 词表对齐：`metricGrain` ∈ `metricGrains`；`timeGrain` ∈ `timeGrains`；1.4 指标 `unit` 若输出，与 `metricUnits` 对齐（校验/提示）；`timeBinding.grain` 只能写规范英文值（day/month/...），不写中文“按月”。

### 2.6 别名规范与本地校验

新增导出（`warehouseDesignSpecIssues` 内调用）：

- `normalizeAliasTerm`（NFKC+trim+lowercase）与 `aliasSpecIssues(model)`：
  - `metric-alias-invalid`（非字符串/长度/控制字符/超过 20 条/对象形式）
  - `metric-alias-duplicate`（指标内归一重复）
  - `metric-alias-name-conflict`（与自身 name 相同给 warning 并忽略；与其他指标 name 冲突 error）
  - `metric-alias-cross-conflict`（设计文档内同库/同域指标之间别名冲突 error；跨文档/跨库需 preflight 上下文时 warning）
  - `field-alias-invalid` / `field-alias-conflict`（字段别名格式/同表重复/与同表字段 name 或别名冲突）
  - `field-alias-unknown-field` / `field-alias-ref-invalid`（2.7 字段必须是已发布 confirmed SourceField，preflight 用 `context.sourceFields` 校验）
- `formatMetricAliases` / `formatFieldAliases` 供 projector 2.2/2.7 展示。

### 2.7 aliases 与 `/sql/parse` LOCAL 校验的约束（关键）

核对后端代码发现：`MetricSqlExtractor` 使用 `ValidationContext.local()` 调 `PayloadAliasValidator`；只要 `aliases` 非空，跨实体冲突在 LOCAL 返回 `unverifiable`，`ExtractionContractGate.toResult` 会把 `unverifiable` 转成 `requiredInputs`，候选状态变为 `NEEDS_INPUT`，导致 docs-agent parse 无法 READY。

因此明确：

1. **不把 `aliases` 放进 `/sql/parse` 的 `businessInputs`**（`rule-sql.ts` 不发送 aliases；模型 aliases 仅用于文档与回写）；
2. 文档侧用 `design-spec.ts` 的本地校验镜像 R-A1 结构/文档内冲突规则，保证 validate/finalize 可控；
3. 手动「回写本体」时由 `proposal.ts` 把 `fields.aliases` 解析为字符串数组写入 `Metric.payload.aliases`；
4. 后端 G5 校验中同库别名冲突/别名与其它 Metric name 冲突为 error，**跨库别名冲突仅 warn**；docs-agent 本地跨文档冲突提示按 warning 级展示，最终以 G5 结果为准。

### 2.8 新增导出辅助函数

- `isBareMetricSourceTable(value)`：裸表名校验；
- `parseMetricTimeBindingFields(fields)`：从扁平 indicator fields 解析并校验时间绑定结构（含 `timeRequiredFilter` 转 boolean、`timeWindow` JSON 解析），返回规范化对象/问题清单；
- `formatMetricTimeBinding(fields)`：2.2 文档展示格式（如 `olist_dwd.dwd_olist_order_fact_d.order_purchase_date（day / order / explicit）`）；
- `splitMetricDependencyCodes(raw)`：解析 `usesCleaning` 列表（支持 `、,，;；` 与 `—/-`）；
- `parseRequiredFilters(fields.requiredFilters)`：解析可选版本锁引用；
- `normalizeAliasList(raw)` / `formatAliasList(list)`：别名解析/展示（兼容 JSON 字符串数组与「、」分隔字符串）。

---

## 3. 指标文档字段模型（规范）

> `DesignDocItem.fields` 是 `Record<string, string>`，所有结构化值必须以字符串保存（JSON 字符串或分隔字符串）；`mapping.ts` 的 `fieldsOf`/`normalizeModelItemInput` 需对下列结构化字段做明确序列化，不能静默丢弃对象/数组。

| 文档字段（`item.fields`） | 类型/格式 | 语义 | 映射/去向 |
|---|---|---|---|
| `grain` | 字符串「维度1 × 维度2」 | 设计行粒度（现有，不变） | 仅用于设计粒度/表粒度校验，不再写入 `Metric.payload.grain` |
| `metricGrain` | 词表字符串 | 业务统计粒度（新增，必填，`metricGrains`） | `rule-sql.ts` 特判映射 → businessInputs `grain` → `Metric.payload.grain` |
| `sourceTable` | 裸表名字符串 | 指标主来源表（必填） | businessInputs `sourceTable`（或 @metric 锚点 `sourceTable=` 一致性校验） |
| `eventTimeField` / `timeGrain` / `timeFieldSource` / `eventTimeRole` / `timezone` / `boundary` / `alignment` | 字符串 | 结构化事件时间契约（扁平字段） | `rule-sql.ts` 组装 `businessInputs.timeBinding` |
| `timeRequiredFilter` | `"true"`/`"false"`（可缺省） | 时间必填过滤开关 | 转 boolean 写入 `timeBinding.requiredFilter` |
| `timeWindow` | JSON 字符串 `{"type":"trailing","size":30,"unit":"day"}` | 时间窗口（可缺省） | JSON.parse 后写入 `timeBinding.window` |
| `time` | 自由文本 | 业务时间口径描述（现有，仅文档/版本指纹） | 不再写 `payload.timeBasis`；`proposal.ts` 删除 timeBasis |
| `usesCleaning` | 「、」/逗号分隔字符串 | 文档侧清洗依赖（清洗规则 code 列表，`—` 表示无） | 版本指纹与升版检查；`proposal.ts` 解析为 `relations.usesCleaning` canonical ID；**parse 阶段不发送**（见已确认决策 3） |
| `requiredFilters` | JSON 字符串 `{cleanning_code, cleanning_version}` | 可选版本锁引用 | `proposal.ts` 写入 `payload.requiredFilters`；parse 阶段不发送未发布引用 |
| `caliber` / `definition` / `remark` | 字符串 | 计算口径 / 业务定义 / 备注 | `rule-sql.ts` 发送 `caliber`/`definition`/`remark`；`definition` 取自 `fields.definition ?? fields.meaning`；`remark` 现有必填 |
| `meaning` | 字符串 | 1.4 分析需求「业务含义」（现有展示字段） | 不再写 `Metric.payload.meaning`，作为 `definition` 来源；不得被 `METRIC_LEGACY_PAYLOAD_FIELDS` 误判为文档级违规 |
| `aliases` | JSON 字符串数组或「、」分隔字符串 | 指标别名列表（新增，可选） | 2.2「指标别名」列；`proposal.ts` 解析为 `string[]` 写 `payload.aliases`；**不随 parse 发送** |
| `indicatorKind` / `additivity` / `direction` / `unit` / `refresh` | 字符串 | 现有 | 保持；锚点/词表校验沿用 |

指标 `@metric` 锚点：`-- @metric: <code> target=<别名> name=<中文名> additivity=<...> indicatorKind=<atomic|derived|composite> [unit=... direction=... grain=... sourceTable=...]`；`grain`/`sourceTable` 为可选一致性属性（模型字段为权威输入）；锚点禁止 legacy 属性。

---

## 4. 必须同步的配套改动

| 文件 | 调整内容 |
|---|---|
| `contracts/src/design-doc-model/design-spec.ts` | 2.2 列规范 + 2.7 表规范 + 词表常量 + `metricOntologySpecIssues` + `aliasSpecIssues` + 辅助函数（核心） |
| `contracts/src/design-doc-model/types.ts` / `schema.ts` | 新增 `WarehouseDesignFieldAlias` 与 `design.fieldAliases` |
| `contracts/src/design-doc-model/outline.ts` | `DESIGN_SECTIONS` 增加 `2.7 字段别名` |
| `contracts/src/design-doc-model/projector.ts` | 2.2 按新列顺序输出 13 列（新增统计粒度/来源表/时间绑定/依赖清洗规则/指标别名）；新增 2.7 渲染；保持多目标表合并一行、表达式只写一份 |
| `contracts/src/design-doc-model/rule-sql.ts` | ① **不得直接把 `grain` 加入 `RULE_INPUT_KEYS` 走通用循环**（`fields.grain` 是设计行粒度）；须特判 `fields.metricGrain` → `grain`；② 移除/不发送 `usesCleaning`（当前 `RULE_INPUT_KEYS.indicators` 已含它，需从 parse 输入剔除）与 `requiredFilters`（parse 阶段）；③ 增加 `timeBinding` 组装（扁平字段→对象，`timeRequiredFilter`→boolean、`timeWindow`→JSON.parse）、`caliber`、`definition`（`fields.definition ?? fields.meaning`）、`remark`、`drillPaths`；④ 不发送 `aliases`；⑤ 不发送任何 legacy 键（`meaning/dependsOnCleaning/timeBasis/timeSemantics/agg`） |
| `contracts/src/design-doc-model/proposal.ts` | ① `metricAsset` 删除 `meaning`、`dependsOnCleaning`、`timeBasis`；`definition` 改由 `fields.definition ?? fields.meaning`；`grain` 改由 `fields.metricGrain`；`businessKeys` 白名单移除 `meaning/dependsOnCleaning/timeBasis`，加入 `aliases`（解析为 `string[]`）、`definition`、`caliber`、`remark`、`requiredFilters`（如模型提供）；② 将 `fields.aliases` 解析为字符串数组写入 `Metric.payload.aliases`；③ `codeToAssetId` 扩展覆盖 cleaningRules；根据 `usesCleaning` 解析清洗规则 code → CleaningRule canonical assetId 写入 `relations.usesCleaning`；④ 生成字段补丁资产：`fieldAliases` 与既有 `fieldRelations` **按同一 field assetId 合并为单一补丁资产**（同时含 `payloadPatch` 与 `relationPatch`），避免重复写入/互相覆盖；`ProposalAsset` 增加 `payloadPatch?: Record<string, unknown>` |
| `theia-ext/src/browser/dataforge/assets/assets-proposal-service.ts` | ① `writeRelationPatch` 扩展为通用字段补丁写入：读取头 payload/relations，先合并 `payloadPatch`（仅覆盖 `aliases` 等指定键）再合并 `relationPatch`，保留其余既有 payload；② 写入分支条件从 `if (asset.relationPatch)` 改为同时识别 `payloadPatch`，避免含 payloadPatch 的资产走 `writeDraft` 用空 payload 覆盖原字段；③ SourceField 不作为批次残留删除（已有保护） |
| `dsh-agent/src/core/design-doc-model/mapping.ts` | ① **移除** `time` 别名中的 `eventTimeField`（否则被误归一为自由文本 `fields.time`）；② `fieldsOf` 与 `normalizeModelItemInput` 对数组/对象入参归一：`usesCleaning` 数组→「、」/JSON 字符串、`aliases` 数组→JSON 字符串、`requiredFilters`/`timeWindow` 对象→JSON 字符串；③ `design.fieldAliases` 整体替换 |
| `contracts/src/design-doc-model/record-gate.ts` | `indicatorRecord` 去掉 `timeBinding.grain = fields.grain` 的语义错配，改读 `metricGrain`/`timeGrain`/timeBinding 字段；不再拼装 `timeBasis` 等 legacy 语义；补充缺失提示（与 design-spec 不重复） |
| `contracts/src/design-doc-model/versioning.ts` | `designDocCleaningDependencyIssues` 的字段从 `fields.dependsOnCleaning` 改为 `fields.usesCleaning`；`CALIBER_KEYS` 增加 `metricGrain`、`eventTimeField`、`timeGrain`、`timeFieldSource`、`eventTimeRole` 等（保留 `grain/time/sourceTable`），确保时间绑定/统计粒度变化触发 caliberVersion 升版检查；**旧模型迁移策略**：旧模型缺少 `usesCleaning` 时给出明确迁移提示（或在 `normalizeDesignDocModel` 将旧 `dependsOnCleaning` 映射为 `usesCleaning` 并标注迁移），不静默双读 |
| `dsh-agent/src/core/design-doc-model/preflight.ts` | ① `sourceTable` 引用真实性（**已确认**）：preflight 允许解析到 tableMappings 中新建表或已发布 SourceEntity；与 `/sql/parse` 使用 `catalogScope=published` 的差异保留说明（parse 仍要求未发布上游表可见，否则由后端返回 requiredInput）；② `eventTimeField` 必须在 `context.sourceFields` 中存在（已发布 confirmed SourceField），字段 db 一致性沿用 `checkFieldDatabase`；③ 2.7 字段存在性/同表字段别名冲突；④ **本轮不做 `sliceableBy` 辅助字段启发式校验**；preflight 增加 `canonicalFields` 配置接入点做确定性标准字段校验（`reference-context.ts` 调用后端 `GET /asset-contract/ask-data/canonical-fields` 注入），接口不可用/配置缺省或为空时报 `canonical-fields-unavailable` error 阻断，字段不在配置标准字段清单内时报 `non-canonical-sliceable-by` error 阻断（时间字段按类型豁免）；⑤ 现有 `unresolved-time-reference` 仅针对自由文本 `fields.time`，不与 `eventTimeField` IRI 混判；⑥ 扩展 `PublishedSourceFieldInfo` 增加 `name/aliases`（`remark` 可选保留），由 `reference-context.ts` 的 `sourceFieldInfoOf` 读取 |
| `dsh-agent/src/plugins/df-docs-mode/reference-context.ts` | `sourceFieldInfoOf` 增加读取字段 `name` 与 `payload.aliases`（以及可选 `remark`）信息；调整 `if (!type && ...)` 判定使仅有 name/aliases 的字段也返回信息，供 preflight 校验字段存在性与同表别名冲突；不用于辅助字段启发式判定 |
| `dsh-agent/src/plugins/df-docs-mode/index.ts` | ① 系统提示词 `DOCS_SYSTEM_PROMPT`：0a 的 2.2 新列（含五列说明）与 2.7 字段别名表；1.4 保留 `fields.meaning` 作为业务含义（映射为 `definition` 而非 `Metric.meaning`）；`@metric` 锚点说明补充 `grain/sourceTable` 与 `timeBinding` 约束，不写 legacy 属性；明确两种 grain 区分（`grain` 设计行粒度 vs `metricGrain` 业务统计粒度）；`dependsOnCleaning` 全部改 `usesCleaning`；2.2 自检补充事件时间必须在 SQL 中、sourceTable 裸表名、时间字段进 sliceableBy 的说明；2.7 字段别名规则与标准维度字段；明确 askdata 语义词典 YAML 不由 docs-agent 生成/修改；指标别名从 1.4 业务常用说法提炼，不写通用对象词、不与其他指标 name 冲突；② `docs_designDoc` 工具描述与参数 schema：`design` operation 增加 `fieldAliases` 参数（`field/aliases/remark`）并在描述中改为 2.1~2.7；③ `design` 操作实现：构造 `fieldAliases` 整体替换、删除审计告警、写入 `design` 对象并走投影/预检；④ upsert 中依赖检测硬编码 `fields.dependsOnCleaning`（约 882 行）改为 `fields.usesCleaning`；⑤ `fieldAliases` 与 `metricDrills`/`valueDomains`/`fieldHierarchies` 的引用校验同样接入 |
| `contracts/src/design-doc-model/layers.ts` | 可选：`WAREHOUSE_DESIGN_PRINCIPLES` 增加“时间契约先行：事件时间、时间粒度与统计粒度分开声明，且必须被物化 SQL 真实引用” |
| `scripts/design-doc-to-ontology.mjs` | 该独立脚本复制了 `RULE_INPUT_KEYS`/businessInputs/contentFor 白名单，仍写 `meaning/dependsOnCleaning/timeBasis/fields.grain`；必须同步 v1.30 字段组装/去 legacy，或明确标记弃用并拒绝执行，避免绕过主链路 |
| 测试与夹具 | 同步 `theia-ext/test/design-doc-projector.test.ts`、`design-doc-proposal.test.ts`、`design-doc-grain.test.ts`、`design-doc-versioning.test.ts`、`dsh-agent/test/unit/design-doc-preflight.test.ts`、`dsh-agent/test/integration/design-doc-workflow.test.ts` 等（2.2 列数 13、2.7 输出、新字段校验、回写 payload 断言） |

**无需改动的部分**：2.3 数据清洗、2.4 质检规则、2.5 值域定义、2.6 字段层级对应的后端模型在 v1.30 未变更；`metricDrillSpecIssues`、`valueDomainSpecIssues`、`fieldHierarchySpecIssues` 结构校验保持，仅补充 2.2 `sliceableBy` 文本规范。

---

## 5. 已确认决策

1. **统计粒度字段命名（已确认）**：文档模型新增 `fields.metricGrain`，与现有设计行粒度 `fields.grain`（「维度1 × 维度2」）彻底分开；`rule-sql.ts` 将 `metricGrain` 特判映射为后端 `grain`（不能用通用循环取 `fields.grain`）。
2. **timeBinding 存储形态（已确认）**：采用扁平字段 `eventTimeField/timeGrain/timeFieldSource/eventTimeRole/timezone/boundary/alignment/timeRequiredFilter/timeWindow`，`rule-sql.ts` 组装 `businessInputs.timeBinding`；其中 `timeRequiredFilter` 按 `"true"/"false"` 转 boolean，`timeWindow` 为 JSON 字符串解析为对象。
3. **usesCleaning / requiredFilters 发送与同批引用（已确认）**：v1.30 后端 parse 使用已发布快照校验引用，新设计的 CleaningRule 尚未发布，若随 `businessInputs` 发送 `usesCleaning`/`requiredFilters` 会触发 R-C1/R-M19 导致指标 NEEDS_INPUT。**已核对后端发布链路确认 G5 支持同批引用**：parse 阶段不发送，二者作为文档侧治理字段保留；手动「回写本体」时由 `proposal.ts` 解析为 canonical CleaningRule assetId 写入 `relations.usesCleaning`，并按需写 `payload.requiredFilters`（与同批清洗规则一起写入草稿、一起审批、同一次全局发布进入同一快照）。详见 §8。
4. **aliases 的实施方式（已确认）**：按 §2.7 执行——不随 parse 发送，文档侧本地校验 R-A1，回写时写入 payload；后端 G5 做最终冲突校验（同库/name 冲突 error，跨库冲突仅 warn）。
5. **字段别名落文档方式（已确认）**：新增 **2.7「字段别名」章节** + `design.fieldAliases`，并完成 `outline.ts`/`types.ts`/`schema.ts`/`projector.ts`/`docs_designDoc operation=design`/`proposal.ts` 全链路接入。
6. **preflight 与 parse 的 sourceTable 可见性（已确认）**：`preflight` 允许 `sourceTable` 引用 `tableMappings` 中新建表或已发布 SourceEntity；`/sql/parse` 仍使用 `catalogScope=published`，若上游新表未发布则按后端返回的 requiredInput 处理（不改变后端 catalogScope）。
7. **辅助维度字段判定（已确认）**：本轮**不实现**基于已发布字段 `remark` 关键词的启发式判定；后端已提供 `GET /asset-contract/ask-data/canonical-fields`（返回 `{version, dimensions:{维度概念:[标准字段列名]}}`，已剔除 `auxiliary_fields`），docs preflight 通过 `OntologyClient.canonicalFields()` 拉取并注入 `canonicalFields` 做确定性标准字段校验（仍支持显式注入覆盖，用于测试/部署配置）；**接口不可用、配置缺省/结构非法或标准字段清单为空时直接报 `canonical-fields-unavailable` error 阻断定稿**，字段不在标准字段清单内报 `non-canonical-sliceable-by` error 阻断（时间字段按类型豁免）；同时通过 `design-spec.ts` 列规则与 docs 系统提示词约束 `sliceableBy` 选择标准字段。
8. **词表同步方式（已确认）**：`metricGrains` 目前是 v1.30 固定 6 值（olist 口径）。`design-spec.ts` 先以导出常量镜像并注明与后端 `vocabulary.json` 同源；后续若支持多业务域扩展词表，再改为启动时从后端词表接口拉取或生成共享常量文件。

---

## 6. 验证与测试计划

- **contracts 单测**：新增 design-spec 校验用例——metricGrain 必填/非法、sourceTable 裸表名/不在 SQL/非根表、eventTimeField 非 canonical/父表不一致/未出现在 SQL、timeFieldSource=inferred 拒绝、usesCleaning 引用未知、requiredFilters 非法、legacy 字段/锚点拒绝、指标别名/字段别名 R-A1 边界与冲突；更新列头/`warehouseDesignTableSpecPrompt` 快照。（不做 remark 启发式；preflight 缺 `canonicalFields` 配置时报错阻断、字段非标准字段时报错阻断、时间字段豁免的用例本轮补测；`OntologyClient.canonicalFields()` 正常解析/错误体/缺 `dimensions` 单测，以及 docs-workflow 通过 mock 后端 `/asset-contract/ask-data/canonical-fields` 联调用例已补。）
- **projector/proposal 单测**：2.2 输出 13 列（含指标别名）与 2.7 输出；回写 payload 不含 `meaning/dependsOnCleaning/timeBasis`，含 `grain/sourceTable/timeBinding/caliber/definition/remark/aliases`；`relations.usesCleaning` 正确解析为清洗规则 assetId；字段补丁资产按 assetId 合并 `payloadPatch` + `relationPatch`，保留既有 payload 字段。
- **dsh-agent 集成**：用 v1.30 后端 `/asset-contract/sql/parse` 验证带 `@metric` 的 2.2 表达式可 READY（提供 metricGrain/sourceTable/timeBinding，事件时间字段参与 SQL）；缺字段时 requiredInputs 定位正确；带 aliases 的指标 parse 仍 READY（aliases 不随 parse 发送）；validate/finalize 能阻断新契约错误。
- **preflight 测试**：`design.fieldAliases` 字段不存在/未发布、同表别名冲突、sourceTable 可引用 tableMappings 新建表/已发布表、eventTimeField 引用真实性；`reference-context` 能返回字段 name/aliases。
- **脚本/测试夹具迁移**：`scripts/design-doc-to-ontology.mjs` 同步后做冒烟校验；上述测试文件更新列数、字段与回写断言。
- **验收**：`validate/finalize` 对缺少 metricGrain/sourceTable/timeBinding/usesCleaning 的指标阻断并给出可修复路径；回写计划 POST payload 通过 v1.30 后端校验（无 R-M22/R-M23/R-M24/R-A1 error）；2.2/2.7 文档与模型投影一致。

---

## 7. 子 agent 校验记录（2026-12-19）

已启动独立只读评审子 agent 对照后端 v1.30 代码/release 与 docs-agent 现状校验本方案，结论“方向正确、需修改”，并已在本版修正以下问题：

- 修正 `rule-sql.ts` 通用循环风险：不得把 `grain` 直接加入 `RULE_INPUT_KEYS`，须特判 `metricGrain→grain`；移除 parse 阶段发送的 `usesCleaning`/`requiredFilters`；明确 `aliases` 不发送。
- 修正 `fields` 类型约束：`DesignDocItem.fields` 是 `Record<string,string>`，aliases/requiredFilters/timeWindow 等需统一字符串化并覆盖 `mapping.ts` 的 `fieldsOf`/`normalizeModelItemInput`。
- 补充时间绑定类型：`timeRequiredFilter` 转 boolean、`timeWindow` 解析为 `{type,size,unit}` 对象；事件时间字段允许出现在 SQL 投影中。
- 修正 sourceTable 表述：后端要求 sourceTable ∈ SQL FROM/JOIN 且满足 agg 叶子父表/expr joinPath 根表一致性，并非简单“主 FROM 表”；删除与现有 `metric-target-table-used-as-source` 重复的规则。
- 修正锚点防呆大小写：`parseRuleAnchors` 将属性 key 转小写，禁止属性清单需按小写匹配。
- 修正 legacy 判定范围：`METRIC_LEGACY_PAYLOAD_FIELDS` 仅约束后端 payload/锚点输入，不得误伤 1.4 文档级 `fields.meaning`。
- 补充遗漏配套文件：`df-docs-mode/index.ts` 的 design 操作实现/参数 schema/依赖告警、`reference-context.ts` 的 `sourceFieldInfoOf`、`scripts/design-doc-to-ontology.mjs`、相关测试夹具、旧模型 `dependsOnCleaning→usesCleaning` 迁移提示。
- 修正回写实现要点：`proposal.ts` 的 `requiredFilters` 白名单、cleaning `codeToAssetId`、同 field assetId 的 `payloadPatch`/`relationPatch` 合并；`assets-proposal-service.ts` 提交分支需识别 `payloadPatch`。
- 修正 aliases 冲突级别说明：G5 同库/name 冲突 error，跨库冲突仅 warn。

---

## 8. G5 同批引用确认与最终回写方案

### 8.1 结论：**支持同批引用**

代码核对证据（`dataforge-server`）：

1. **发布快照包含工作区全部已审批资产**：`AssetPublishService.buildSnapshot()` 选取 `deleteTag=0 && assetState=STATE_PUBLISHED(1)` 的全部 head 及其 payload，不按 batchId 过滤；同批次回写的 Metric 与 CleaningRule 只要都审批通过，就同时进入本次发布快照。
2. **G2 引用闭合允许同快照目标**：`PublishGate.checkReferencesAndPayload()` 先把 `snapshot.assets()` 的全部 assetId 放入 `eligible` 集合；metric `relations.usesCleaning` 指向同快照中的 CleaningRule assetId 时直接通过；若目标未审批（`asset_state=0`）或不存在，则报 `引用目标 ... 未审批（asset_state=0）/不存在`。
3. **G5 语义校验使用同一快照构建 confirmed 视图**：`ClasspathSnapshotConstraintValidator.buildLookup(snapshot)` 从 `snapshot.assets()` 收集全部资产的 `payloads`、`types`、`confirmedByType()`，且 `hasCompleteSnapshot()=true`。
   - `R-C1`（`MetricComputationValidator.validateCleaningDependencies`）通过 `confirmedPayload(usesCleaning 目标)` 与 `entityType()` 校验：目标存在、类型为 `CleaningRule`、`status` 非 `draft`/`retired`、`cleaningVersion` 非空 —— 同快照的新 CleaningRule 可见。
   - `R-M19`（`validateRequiredFilters`）通过 `confirmedByType("CleaningRule")` 按 `ruleCode`（payload.ruleCode 优先，否则 assetId 尾段）+ `cleaningVersion` 查找 —— 同快照的新 CleaningRule 可见。
   - `R-A1` 别名跨实体冲突校验因 `hasCompleteSnapshot=true` 做完整快照冲突检查（同库/name 冲突 error、跨库 warn），不再返回 `unverifiable`。
4. **写入端点不做事前引用校验**：`AssetWriteController` 的 `createDraft/updateDraft/approve/commit` 只落库与翻转 `asset_state`，不校验 `relations` 目标；引用闭合与语义规则统一在全局发布时由 G1–G6 执行。因此写入顺序不影响结果（推荐先写 CleaningRule 再写 Metric）。

### 8.2 必须同时满足的条件

1. **同批资产都要审批**：CleaningRule 与 Metric 均须在「知识库 → 资产审批」中审批为 `STATE_PUBLISHED(1)`，再执行全局发布。若 Metric 已审批而 CleaningRule 仍是草稿，G2 会报目标未审批；工作区若存在其它未审批草稿，G1 也会阻断发布（现有全局行为）。
2. **assetId 必须精确一致**：Metric `relations.usesCleaning` 必须使用 CleaningRule 实际落库的 canonical assetId。docs 回写链路中 CleaningRule 的最终 assetId 来自 READY 候选 `validation.assetId`（`CleaningSqlExtractor` 生成 `cleaning:{tableSegment}[/{rulesetCode}]/{cleaningVersion}/{ruleCode}`），无候选 assetId 时才用模型 `assetId/proposedId` 或生成 ID；`proposal.ts` 必须用同一映射同时决定 CleaningRule 资产 ID 与 Metric `usesCleaning` 引用。
3. **CleaningRule 可被 R-C1 解析**：最终 CleaningRule payload 必须 `status='active'`（非 draft/retired）、`cleaningVersion` 非空、`ruleCode` 与文档 code 一致（proposal 默认 `ruleCode=item.code`；`cleaningVersion` 来自 READY 候选/`fields.cleaningVersion`）。
4. **requiredFilters 双字段一致**：`cleanning_code` 必须等于 CleaningRule 的 `ruleCode`，`cleanning_version` 必须等于该 CleaningRule 的 `cleaningVersion`（候选 payload / 模型字段解析值）。proposal 负责校验并把模型提供的值规范化后写入 payload。
5. **同批回写使用同一 batchId**：不参与 G2/G5 判定，但用于批次删除检测与审计，保持现有 `batchId = 项目名_设计文档文件名` 约定。

### 8.3 最终回写方案

**文档/模型侧（当前方案 §2~§3）**

- 指标 `fields.usesCleaning` 保存清洗规则 code 列表（支持 `—`/`-` 表示无依赖）；`fields.requiredFilters` 可选保存 `{cleanning_code, cleanning_version}`（与同文档清洗规则 code/version 一致）。
- `/sql/parse` 阶段不发送 `usesCleaning`、`requiredFilters`、`aliases`；只发送 `metricGrain→grain`、`sourceTable`、`timeBinding`、`caliber/definition/remark`、`sliceableBy` 等可独立校验字段。
- `design-spec.ts`/`preflight.ts` 在文档侧校验 `usesCleaning` 引用 code 存在且未 removed、`requiredFilters` 的 code/version 与文档 CleaningRule 一致；避免回写时才发现悬空引用。

**回写计划生成（`proposal.ts`）**

1. 先为全部活跃 `cleaningRules` 建立解析表 `cleaningResolveByCode`：
   - `assetId`：`ruleValidations[code].assetId`（READY 候选）→ `item.assetId/proposedId` → `resolveProposalAssetId('cleaningRules', docPath, item)`（与现有 CleaningRule 资产写入逻辑一致）；
   - `ruleCode`：`ruleValidations[code].payload.ruleCode ?? item.code`；
   - `cleaningVersion`：`ruleValidations[code].payload.cleaningVersion ?? fields.cleaningVersion ?? fields.version ?? 'v1'`。
2. CleaningRule 资产写入时使用上述 `assetId`，并确保最终 payload 保留 `ruleCode`、`cleaningVersion`、`status='active'`。
3. 对每个活跃指标生成回写资产：
   - `payload` 以 READY 候选 `validation.payload` 为基础，`businessKeys` 白名单移除 `meaning/dependsOnCleaning/timeBasis`，加入 `definition`（`fields.definition ?? fields.meaning`）、`caliber`、`remark`、`aliases`（解析为 `string[]`，空则不写）、`requiredFilters`（若模型提供，按清洗规则解析表校验/补齐 `cleanning_code`、`cleanning_version` 后写入）；`grain/sourceTable/timeBinding` 取候选 payload（候选缺失时可按 `validatedInputs`/模型 `metricGrain/sourceTable/timeBinding` 回填，但绝不使用设计行粒度 `fields.grain` 写 `Metric.grain`）。
   - `relations` 以 READY 候选 `validation.relations` 为基础（含 `fromField`/`sliceableBy`），新增 `usesCleaning`：把 `fields.usesCleaning` 的 code 列表逐一映射为 `cleaningResolveByCode[code].assetId`，去重排序；若 code 不在解析表（已 removed/未定义）则整个回写计划失败并给出明确错误，不静默丢弃。若上游 `validation.relations` 意外已有 `usesCleaning` 则与其并集去重。
4. 字段别名补丁：`design.fieldAliases` 生成 SourceField 补丁资产，与 `design.valueDomains.usedBy`/`fieldHierarchies` 生成的 `fieldRelations` 按同一 field assetId 合并为单一资产，携带 `payloadPatch: { aliases: [...] }` 与 `relationPatch`（如 usesValueDomain/parentField）。
5. 删除/墓碑条目仍只生成删除计划，不生成内容；被指标引用但 `changeStatus=removed` 的清洗规则会让指标回写计划直接报错（由设计门禁先阻断）。

**回写执行（`assets-proposal-service.ts`）**

1. 同一 `plan.batchId` 下依次写入：先写 CleaningRule 草稿，再写 Metric 草稿（顺序非强制），最后写 SourceField 字段补丁；每个资产草稿带同一 batchId。
2. `writeRelationPatch` 扩展为 `writeFieldPatch`：读取当前 head 的 payload/relations，合并 `payloadPatch`（仅覆盖 `aliases` 等指定键）与 `relationPatch`，保留其余既有内容；提交分支同时识别 `payloadPatch`/`relationPatch`，避免走普通 `writeDraft` 用空 payload 覆盖。
3. 写入完成后提示用户：到「知识库 → 资产审批」审批本批次全部资产（含新建 CleaningRule 与 Metric），全部审批通过后再执行全局发布；可在发布前调用 `GET /asset-contract/publish/precheck` 查看 G1–G6 违规详情。
4. 发布门禁预期：同批 CleaningRule + Metric 同处一个快照 → G1 通过（无草稿）、G2 通过（引用目标在快照内且已审批）、G5 通过（R-C1/R-M19 在同快照 lookup 中可解析）。

**验收用例**

- 回写计划单测：指标 `usesCleaning` 解析出的 canonical ID 与 CleaningRule 计划资产 assetId 完全一致；`requiredFilters` 的 code/version 与 CleaningRule 计划 payload 一致；payload 无任何 legacy 键；`aliases` 为字符串数组；字段补丁保留既有 payload。
- 联调/集成：用真实后端把同批 CleaningRule 草稿 + Metric 草稿全部审批后执行 `publish/precheck` 与全局发布，确认无 G1/G2/G5 报错；构造“CleaningRule 未审批”“assetId 不一致”“cleaning_version 不一致”反例，确认分别被 G1/G2/R-M19 拦截。
