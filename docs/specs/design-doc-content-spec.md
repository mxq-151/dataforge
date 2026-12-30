# docs-agent 数仓设计文档内容规范

> 定位：本文是 docs-agent 产出「数仓设计文档（Markdown 单一事实源，模型由 Markdown 当次解析得到，不再读写本地 JSON 模型文件）」中 2.1~2.7 各节的唯一权威口径，与 `contracts/src/design-doc-model/design-spec.ts`、`dsh-agent/src/core/design-doc-model/preflight.ts` 及 `docs_designDoc` 的解析与门禁规则同源。库表字段命名见 [warehouse-naming-spec.md](./warehouse-naming-spec.md)，code-agent 消费侧约束见 [code-agent-coding-spec.md](./code-agent-coding-spec.md)。

> 通用要求：2.1 为说明性章节（后端不解析），2.2–2.7 每节只允许一张表，可选单元格未声明留空，禁止写「—」「-」「无」。

---

## 1. 2.1 分层、粒度词典与物理表映射（说明性章节）

- 分层表保留「层编码 | 层名称 | 职责定义 | 选层判据 | 本层表数 | 本层物理表」，解析只取 `层编码` 与 `职责定义`；其余列与表后的「通用设计与覆盖原则」为派生展示，不进入模型。
- 粒度词典为可选块（`#### 粒度词典` + json 代码围栏，内容为 `{ "entities": [...], "rollups": [...] }` 的 JSON），仅在 `grainVocabulary` 非空时输出；块存在但 JSON 非法报 `E_DESIGN_DOC_GRAIN_VOCAB_INVALID`。
- 2.1 物理表映射表（`#### 物理表映射`）承载 `tableMappings` 全字段（`dws` / `ads` 表映射的 `sources` 必填，至少一个上游表「库.表」，缺失报 `mapping-sources-missing`）：

  | 列 | 对应模型字段 | 说明 |
  |---|---|---|
  | 映射编码 | `code` | 必填、唯一，与 `operation=design` 入参一致 |
  | 交付对象 | `deliveryCode` | 可选；ads 表必填 |
  | 分层 | `layer` | 必填，须已在 2.1 分层表声明（ods 除外） |
  | 物理表（库.表） | `database` + `table` | 必填，规范「库.表」，解析时拆分 |
  | 粒度 | `grain` | 可选 |
  | 引擎 | `engine` | 可选；同时作为 2.5/2.6/2.7 字段引用 canonical 化的引擎来源（缺省 `hive`） |
  | 物化指标 | `materializes` | 「、」分隔的指标编码列表 |
  | 来源 | `sources` | 「、」分隔的上游表「库.表」列表，可选 |

- 行顺序：按层顺序 `ods→dwd→dws→ads→dim→dqc→tmp`、同层按表名字典序；无映射时输出 `（暂无物理表映射）`。物理表映射由 `docs_designDoc` 的 `operation=design` 维护，不再落 JSON 模型。
- 2.1 表间关联表（`#### 表间关联`，承载 `design.tableRelations`）：固定 7 列 `关联编码 | 左表 | 左字段 | 右表 | 右字段 | 基数 | 备注`；左右表写「库.表」、左右字段写裸列名（多列用「、」分隔，数量一致）、基数为 `1:1 / 1:N / N:1 / N:M`（左:右）；跨表 join 必须在此声明；无关联时输出 `（暂无表间关联）`。

## 2. 2.2 指标定义（固定 21 列；可选扩展为 23 列）

```text
指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 单位 | 统计粒度 | 来源表 | 目标表 | 可加性 | 指标方向 | 舍入精度 | 可下钻维度 | 下钻路径 | 负责人 | 备注 | 时间字段 | 时间粒度 | 时间角色 | 必选过滤 | 时间备注
```

> 可选扩展（23 列，与后端兼容）：仅当存在多来源 sourceSpec 或窗口派生指标时，在表尾追加 `派生方式 | 窗口规格` 两列；全部指标为单来源 `SINGLE_AGG` 时保持 21 列。

- 指标编码 `^[a-z][a-z0-9_]*$`，与 ETL SQL `-- @metric:` 编码一致。
- 业务定义必填，合并原「计算口径」要点（统计对象/业务边界/分子分母/过滤范围/时间窗口/单位/舍入），禁止写 SQL/字段级技术表达式；不再输出「计算口径」「逻辑表达式」「过滤谓词」「关联路径」「查询语义」列。
- 指标时间绑定列（时间字段/时间粒度/时间角色/必选过滤/时间备注）：每个 2.2 指标必须填写（缺失报 `metric-time-binding-missing`）；时间字段须为列名标识符 `[A-Za-z_][A-Za-z0-9_]*`（preflight 结合来源表列清单校验存在性）；粒度取 `minute/hour/day/week/month/quarter/year`；角色取 `order/pay/ship/refund/snapshot/other`；必选过滤写 `true` / `false`；与 ETL SQL `-- @metric-time` 的 4 键（`field/grain/role/required_filter`）一一对应。
- 来源表单来源写主来源表一张「库.表」（真实数据库名，如 `olist_dwd.dwd_olist_order_fact_d`），可追加元数据 `db.table{branchFilter=非空原始过滤表达式;timeField=列名标识符;drillableFields=db.table.column|db.table.column}`；多来源指标写 `UNION_ALL(db.t1, db.t2)` / `UNION_DISTINCT(db.t1, db.t2)` / `FULL_OUTER(db.t1, db.t2)`（至少 2 个「库.表」全限定且不重复，条目以顶层逗号分隔并尊重 `{}` 与引号；每项可带 `{opts}`，键严格 `branchFilter` / `timeField` / `drillableFields`，空值/非法格式/未知键/重复键/空列表报 `metric-source-table-invalid`（映射 `DESIGN_METRIC_MISSING`），示例 `UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid';drillableFields=dim.city|dim.state}, db.t2)`）；模型字段 `fields.sourceSpec` 可同义表达 `{combine, sources:[{table, branchFilter?, timeField?, drillableFields?}]}`，且必须与 `fields.sourceTable` 单元格（含元数据）完全一致；单来源普通聚合不写 `sourceSpec` 以保持旧 payload 不变。`timeField`/`drillableFields` 由 preflight 结合来源表列清单校验存在性。
- 窗口派生指标：`派生方式` 取 `SINGLE_AGG`（留空默认）或 `WINDOW`；`窗口规格` 为 JSON 对象字符串，仅允许 `partitionBy` / `orderBy` / `frame` 三键，`orderBy` 元素支持 `col` 或 `col ASC/DESC`，`frame` 须以 `ROWS|RANGE|GROUPS` 开头，至少一项非空；示例 `{"partitionBy":["customer_id"],"orderBy":["order_date DESC"],"frame":"ROWS BETWEEN 6 PRECEDING AND CURRENT ROW"}`；格式错误报 `DESIGN_WINDOW_SPEC_INVALID`。其他列数报 `DESIGN_COLUMN_MISMATCH`。
- 目标表条件必填：来源表为 ods/dwd 层时必填且至少一个目标表属于 dws/ads 层；来源表为 dws/ads/dim 时可选，填写则须为 dws/ads 层；目标表须在 `tableMappings` 中声明并物化该指标。
- 单位取自 `metricUnits` 词表（含本规范补入的 `期`、`分`）；统计粒度取 `订单商品行/订单/自然人客户/评价/支付/卖家`；可加性必填。
- 可下钻维度写「库.表.列」列表，与 ETL SQL `-- @metric-drillable:` 至少一处非空；下钻路径为 JSON 数组，与 `-- @metric-drill-paths:` 一致；备注必填。

## 3. 2.3 数据清洗（固定 12 列）

```text
规则编码 | 规则名称 | 业务含义 | 异常处理说明 | 负责人 | 备注 | 源表 | 目标表 | 动作 | 目标 | 版本 | 参数
```

- 规则编码 `^[a-z][a-z0-9_]*$`，与 ETL SQL `-- @cleaning:` 编码一致且双向闭环。
- 业务含义必填（自然语言说明业务目的/作用对象/预期结果，覆盖清洗、转换、过滤）；备注必填。
- 清洗物理实现列（源表/目标表/动作/目标/版本/参数）：源表为「库.表」列表（「、」分隔，可留空）；目标表为不带库前缀的裸表名；动作取封闭词表（`normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom`，缺失报 `cleaning-action-missing`，非法报 `invalid-cleaning-action`）；目标写 `row`（`filter-rows` / `dedupe` 必须为 `row`）或输出列别名（字段级动作，标识符 `[A-Za-z_][A-Za-z0-9_]*`，缺失/非法报 `cleaning-target-missing` / `cleaning-target-invalid`）；版本可留空（默认 `v1`），填写须匹配 `^v\d+(\.\d+)?$`（否则 `cleaning-version-invalid`）；参数为 JSON 对象字符串，可留空（非法报 `cleaning-params-invalid`）。实现由 ETL SQL 锚点承接：`-- @cleaning: <ruleCode> action=<action> version=<vN> target=<outputAlias|row> [params=<JSON>]`（执行顺序由锚点所在语句顺序决定）。
- **2.3 是清洗规则业务字段与物理实现列的唯一权威**（`meaning / exception / owner / remark` + `sourceTable / targetTable / action / target / version / params`）；`targetLayer` 不落文档，解析时由 `targetTable` 反查 2.1 物理表映射得到。

## 4. 2.4 质检规则（固定 14 列）

```text
规则编码 | 规则名称 | 业务含义 | 严重级别 | 处置动作 | 触发方式 | 验收标准 | metricRef | 负责人 | 备注 | 规则类型 | 目标表 | 目标字段 | 参数
```

- 规则编码 `^[a-z][a-z0-9_]*$`，与质检 SQL 文件名、`-- @quality:` 编码一致。
- 严重级别 `P0/P1/P2`；处置动作取 `reject/quarantine/default-fill/standardize/mark-and-keep/purge-stale/rebuild-partition`；触发方式 `on-load/periodic`；备注必填。
- 验收标准必填，格式 `(abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]`，如 `abnormal_cnt <= 0`、`pass_rate >= 99.9%`。
- `metricRef` 条件必填：`METRIC_CONSISTENCY` 必填；`UPSTREAM_DOWNSTREAM_RECON` 可选；其他规则类型留空；值为 2.2 指标编码且必须存在于 2.2。
- 质检 SQL 落 `sql/{engine}/{业务}_quality/<ruleCode>.sql`，锚点 `-- @quality: <ruleCode> type=<ruleType> target=<库.表> [fields=<col,...>] [metricRef=<metricCode>]`（只允许 `type/target/fields/metricRef` 四键；`target` 必须出现在 FROM/JOIN；`METRIC_CONSISTENCY` 必填 `metricRef` 且与 2.4 一致；SELECT 恰好输出一列，别名只能是 `abnormal_cnt/abnormal_rate/pass_rate` 且与验收标准指标一致）。
- **2.4 是质检规则业务字段与物理实现列的唯一权威**（`meaning / severity / handling / trigger / acceptance / metricRef / owner / remark` + `ruleType / targetTable / targetField / params`）；规则类型位于 2.4 的「规则类型」列，仍只能经 `operation=design` 的 `qualityMappings[].ruleType` 提交（upsert 条目字段携带 `ruleType/type/qualityType` 报 `E_DESIGN_DOC_FIELD_NOT_ALLOWED`）。
- 质检物理实现列（规则类型/目标表/目标字段/参数）：规则类型取封闭词表（`NOT_NULL` / `PRIMARY_KEY_UNIQUE` / `VALUE_RANGE` / `ROW_COUNT_FLUCTUATION` / `ROW_COUNT_MOM` / `UPSTREAM_DOWNSTREAM_RECON` / `METRIC_CONSISTENCY` / `VALUE_DOMAIN_CONFORM` / `UNIQUE_KEY` / `FOREIGN_KEY` / `REGEX_FORMAT`）；目标表为裸表名；目标字段为裸列名（单字段规则如 `NOT_NULL` / `VALUE_RANGE` 必填）；参数为 JSON 对象字符串（如范围上下界/波动阈值/对账容差），可留空（非法报 `quality-params-invalid`），是检查 SQL 条件阈值的权威来源。

## 5. 2.5 值域定义（固定 8 列）

```text
值域编码 | 值域名称 | 值类型 | 值域来源 | 枚举值 | 引用表 | 引用字段 | 备注
```

- 值域编码 `^[a-z][a-z0-9_]*$`（资产 ID `valuedomain:{name}`），归一后唯一；值类型 `string/integer/decimal/boolean/date`。
- 值域来源必填（不设默认）：`内嵌枚举` 或 `引用表`。
- 内嵌枚举：枚举值必填，`code=label（序号:n）`，多个用「；」分隔；条目数 ≤ 50（`VALUE_DOMAIN_INLINE_LIMIT = 50`），>50 报 `VALUE_DOMAIN_INLINE_TOO_MANY`；引用表列留空。
- 引用表：`库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])`，`code_col/label_col` 必填，有层级时 `parent_col` 必填；枚举值留空；静态解析只校验表和列存在，不展开枚举值。
- 有层级首层字段按 50 阈值决定内嵌或引用表；其他层级字段（2.6 中存在父字段）必须引用表（`VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE`）；形态 B 单字段值内层级统一引用表并声明 `parent_col`，不混合内嵌/引用表。
- 引用字段写「库.表.列」三段式（至少一个），用于建立 `usesValueDomain`。

## 6. 2.6 字段层级 / 2.7 字段别名

- 2.6 固定 3 列：`子字段 | 父字段 | 备注`；子/父字段均写「库.表.列」，子字段单父、可跨表、不得自环或成环，同一子字段重复声明不同父字段报错。
- 2.7 固定 3 列：`字段 | 字段别名 | 备注`；字段写「库.表.列」，别名用「、」分隔，单条 2–64 码点、≤20 条、同表归一唯一、不得与同表字段 name 或其他字段别名冲突。

## 7. 物理实现列约束（并入 2.2 / 2.3 / 2.4）

> 原 2.8 物理实现映射章节已删除：指标时间绑定列并入 2.2 指标定义，清洗物理实现列并入 2.3 数据清洗，质检物理实现列并入 2.4 质检规则；code-agent 直接消费，SQL 锚点（`-- @cleaning` / `-- @quality` / `-- @metric-time`）与对应列一致并由语料预检做交叉校验。

- 2.2 时间绑定列：每个 2.2 指标必须填写（缺失报 `metric-time-binding-missing`）；字段须为列名标识符 `[A-Za-z_][A-Za-z0-9_]*`（preflight 结合来源表列清单校验存在性）；粒度取 `minute/hour/day/week/month/quarter/year`；角色取 `order/pay/ship/refund/snapshot/other`；必选过滤写 `true` / `false`；与 ETL SQL `-- @metric-time` 的 4 键（`field/grain/role/required_filter`）一一对应。
- 2.3 清洗物理实现列：动作/目标/版本/参数是 `-- @cleaning` 锚点的权威来源；源表为「库.表」列表（「、」分隔，可留空）；目标表为不带库前缀的裸表名；动作取封闭词表；目标写 `row`（`filter-rows` / `dedupe` 必须为 `row`）或输出列别名；版本可留空（默认 `v1`）；参数为 JSON 对象字符串。
- 2.4 质检物理实现列：规则类型/目标表/目标字段/参数是 `-- @quality` 锚点与检查 SQL 阈值的权威来源；规则类型取封闭词表；目标表为裸表名；目标字段为裸列名（单字段规则如 `NOT_NULL` / `VALUE_RANGE` 必填）；参数为 JSON 对象字符串。
- **`ruleCode` 是映射唯一键**：一条规则只允许一行（重复报 `duplicate-cleaning-mapping` / `duplicate-quality-mapping`）；映射不再有独立编码（`mapping.code` 已删除）。**`targetLayer` 不落文档**：解析时由 `targetTable` 反查 2.1 物理表映射得到（查不到为空串）。

## 8. ETL / 质检 SQL 锚点协议

文件头（首条 SQL 语句之前）：

```sql
-- @publish: <n>
-- @entity: <db.table>
-- @layer: <ods|dim|dwd|dws|ads|dqc|tmp>
-- @note: <说明>
-- @metric: <metricCode> numerator=<numerator_col> denominator=<denominator_col>
-- @metric-time: field=<列>, grain=<minute|hour|day|week|month|quarter|year>, role=<order|pay|ship|refund|snapshot|other>, required_filter=<true|false>
-- @metric-drillable: <db.table.col>,<db.table.col>
-- @metric-use: <metricCode> numerator=<numerator_col> denominator=<denominator_col>
```

最终 SELECT 内（列形式，锚点下一行必须直接是输出项）：

```sql
SELECT
  -- @metric: <metricCode>
  -- @metric-time: field=<列>, grain=day, role=order, required_filter=false
  -- @metric-drillable: <db.table.col>
  SUM(x) AS <outputAlias>,
  -- @metric-use: <metricCode> column=<outputAlias>
  <expr> AS <outputAlias>,
  ...
```

- ETL/DDL 文件头必须同时有独立的 `-- @entity: <db.table>` 与 `-- @layer: <layer>`；`@entity` 尾随括号 `（<layer>）` 会被扫描器丢弃，不能替代 `@layer`。
- 多语句 ETL：单 ETL 文件允许多条 `INSERT OVERWRITE / INSERT INTO ... SELECT`（每条仍是单 SELECT）；`INSERT OVERWRITE` → write_mode=OVERWRITE，`INSERT INTO` → APPEND；同一目标表允许多条 APPEND，但多条 OVERWRITE 或 OVERWRITE/INSERT INTO 混用报 `DEPENDENCY_MULTIPLE_PRODUCERS`；多语句目标表必须落在 `@entity` 主目标表集合内，否则报 `ETL_ENTITY_TARGET_MISMATCH`；ETL 中禁止 DDL 与 `UPDATE`/`DELETE`/`MERGE`/`TRUNCATE` 写操作。
- **「紧邻」的确定性定义（后端 `DefaultAnchorScanner`）**：列形式锚点（`@metric` 含其块内子锚点、`@metric-use`）的下一行必须是非空、非注释的 SELECT 输出项，且位于最终 SELECT（`paren depth = 0`，不得在 CTE/子查询内）。锚点行与输出项之间出现空行、`--` 注释、其他锚点或其他行，均报 `ANCHOR_PLACEMENT_INVALID`。列形式锚点放在文件头（首条 SQL 语句之前）同样报 `ANCHOR_PLACEMENT_INVALID`。
- `@metric` 列形式必须紧邻最终 SELECT 输出项；其块内子锚点只能是紧跟 `@metric` 行的 `@metric-time` / `@metric-drillable` / `@metric-drill-paths`（不得在 `@metric` 前、不得空行隔开、不得移到 `INSERT` 前；孤立子锚点报 `ANCHOR_PLACEMENT_INVALID: 必须位于 @metric 锚点块内`），块内子锚点之后直接接输出项。每个 `@metric` 块必须带 `@metric-time` 且 4 键齐全（`field/grain/role/required_filter`）。
- 组件形式 `@metric: <metricCode> numerator=<col> denominator=<col>` 必须位于文件头，紧跟 `@metric-time`（及可选 `@metric-drillable`）；组件形式 `@metric-use: <metricCode> numerator=<col> denominator=<col>` 同置文件头。
- `@metric-use` 列形式**不是** `@metric` 块成员：必须单独放在所绑定输出列的正上一行，不得插在 `@metric` 与其输出列之间，也不得与 `@metric` / `@metric-time` / `@metric-drillable` 堆叠在同一列上方。
- **同列互斥**：已用 `@metric` 定义的输出列由直通投影自动继承物化，不得再写 `@metric-use column=<同一列>`（会触发重复绑定或位置错误）；`@metric-use` 仅用于把已在其他文件/列定义的指标显式绑定到本表输出列，`column` 必须等于该输出列别名且表达式须与指标定义等价（`METRIC_USE_EQUIVALENCE_UNPROVEN` 会拒绝绑定）。同一列只能有一条单列绑定。
- `@metric-drillable` 字段为 `库.表.列`，与 2.2 可下钻维度一致且至少一处非空。
- 旧 `-- @metric-binding:` 已标记 legacy，不再生成；静态 lint 会拒绝旧 `@rule`、旧 `@segment dq`、旧 `@metric-binding`、DDL 与 DML 写操作，并校验多语句 ETL 写模式（同目标多 OVERWRITE/混用报 `DEPENDENCY_MULTIPLE_PRODUCERS`，目标越出 `@entity` 报 `ETL_ENTITY_TARGET_MISMATCH`）。
- 质检 SQL 锚点 `-- @quality: <ruleCode> type=<ruleType> target=<db.table> [fields=<col,...>] [metricRef=<metricCode>]` 必须在文件头（首个 SQL 语句之前），只允许 `type/target/fields/metricRef` 四键，`target` 必须为 `库.表` 且出现在 FROM/JOIN；质检 SQL 只读且必须带 `dt = '${dt}'` 过滤。

常见 `ANCHOR_PLACEMENT_INVALID` 反例（均会被语料解析拒绝）：

```sql
-- ✗ 反例 1：@metric 与输出列之间隔着 @metric-use（同列双锚点，@metric-use 也隔断了 @metric）
SELECT
  -- @metric: m1
  -- @metric-time: ...
  -- @metric-drillable: ...
  -- @metric-use: m1 column=c1
  expr AS c1,

-- ✗ 反例 2：@metric-use 与输出列之间有空行或其他注释
SELECT
  -- @metric-use: m2 column=c2

  expr AS c2,

-- ✗ 反例 3：@metric-time/@metric-drillable 放在 @metric 之前或 INSERT 前（成为孤立子锚点）
-- @metric-time: ...
-- @metric: m3
INSERT OVERWRITE TABLE ...
SELECT
  -- @metric-drillable: ...
  expr AS c3
```

---
