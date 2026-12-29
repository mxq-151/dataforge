# docs-agent 库表命名规范

> 版本：V1.0｜日期：2026-12-24｜适用对象：DataForge `docs-agent`（`dataforge-docs` preset）
> 依据：附件《数据仓库表与字段命名规范 V1.0》，结合项目既有确定性门禁与工程口径收敛。
> 定位：本文是 docs-agent 产出「数仓设计文档（Markdown 单一事实源，模型按需解析、不落 JSON）」以及 code-agent 生成 DDL / SQL 时的库 / 表 / 字段命名唯一口径，与 `preflight.ts`、`tableConvention.ts` 的解析规则保持一致；违反其中硬约束会被 `validate` / `finalize` 阻断。
> 加载方式：库表字段硬约束**不常驻** `DOCS_SYSTEM_PROMPT`（避免提示词膨胀）；code-agent 生成任何 DDL 前必须调用 `compile_listBusinessDomains`，该工具在返回业务域清单的同时返回 `namingRules`（即 `dsh-agent/src/shared/naming-rules.ts` 的 `DDL_NAMING_RULES` 压缩段）。docs-agent 的系统提示词只保留「命名与版本契约」a~d 的基础表名 / 版本 / 粒度规则。

---

## 0. 与附件的对齐与项目化调整

附件是通用数仓规范，落地到 DataForge / docs-agent 时做以下收敛，其余章节沿用附件框架：

| 项目 | 附件写法 | docs-agent 采用口径 | 理由 |
|---|---|---|---|
| 分层集合 | ods / dwd / dws / ads / dim / tmp / bak | ods / dwd / dws / ads / dim / dqc / tmp | 与 `preflight.ts`、`layers.ts`、`tableConvention.ts` 的分层集合一致；当前平台无 `bak` 层，归档走生命周期，不在设计文档产出备份表 |
| 表名结构 | `{layer}_{domain}_{entity}_{type}_{suffix}` | `{layer}_{domain}_{dimension}_{metricTheme}[_{cycle}]` | 与 docs 提示词「命名与版本契约 b」及 preflight 门禁一致；dwd/dws/ads 至少 5 段且必须带周期 |
| 刷新周期 / 类型后缀 | di / df / fact / dim / snap / agg / 1d / 7d / 30d | d / h / w / m / y / r / f（周期段）；dim / fact / other（DDL `table_type`） | 周期码与后端 `TableNameConventionParser` 完全一致；表类型语义落 `TBLPROPERTIES 'table_type'`，不写进表名 |
| 维度段与指标主题段 | 业务过程 / 实体 + 类型或粒度 | 第 3 段起为「维度段 + 指标主题段」 | 表名要同时表达分析粒度（维度）与核心业务过程/指标族（指标主题） |
| 周期指标字段后缀 | `_1d/_7d/_30d/_mtd/_ytd` | 保留 | 字段周期是「指标统计窗口」，与表级刷新周期 `d/h/w/m/y/r/f` 是两套语义，不混用 |
| 业务域示例 | trade / user / pay | 以 `olist` 为当前注册业务域，客户统一 `customer` | 与本体已注册业务域及已发布资产（`olist_dim.dim_olist_customer`）一致 |
| 库命名 | 附件未单列 | 新增第 2.1 节 `{layer}_{domain}[_{env}]` | 与 `prodDatabaseGuard.ts` 的库名分层前缀、环境后缀口径一致 |
| 审计字段 | `dw_` 前缀 | 保留 | 与附件一致，不与业务字段混淆 |

---

## 一、总体原则

1. 统一小写字母 + 下划线分隔，禁止中文、空格、大小写混写、连字符等特殊字符；库名、表名、字段名均须匹配 `^[a-z][a-z0-9_]*$`（表名/库名以分层码开头）。
2. 见名知意：表名要看出分层、业务域、分析维度、指标主题与刷新周期；字段名要看出业务主体、属性/度量与限定词。
3. 表名、库名、字段名均不超过 64 个字符。
4. 一套规范贯穿 ods / dwd / dws / ads / dim / dqc / tmp，不因引擎或项目另起一套写法。
5. 名称不体现物理存储细节：不写负责人姓名、部门、集群名、数据库类型（hive / ck / doris 等）、存储格式或路径。
6. 已发布资产尽量不改名：表名、字段名、业务域码一经发布不随意变更；废弃对象走下线流程（字段先标 `deprecated` 再下线，表下线走资产下线流程）。
7. 字段名与字段注释必须同步维护，注释写清中文含义、单位、枚举值、来源；设计文档 2.2 / 2.3 / 2.4 的备注（`fields.remark`）必填且不得写「—」。
8. 缩写必须登记到本文第四章《数仓缩写词典》，同一含义只允许一种写法，禁止拼音混英文、无意义编号、保留字裸用。
9. 临时表（`tmp_`）与临时字段（`tmp_`）禁止被下游长期依赖，必须有清理周期或明确生命周期。
10. 名称必须是确定性门禁可通过的写法：库名、表名、字段名写错会被 `docs_designDoc` 的预检直接拦截，不能靠「先写后改」绕过。

---

## 二、库与表命名规范

### 2.1 库命名

格式：

```text
{layer}_{domain}[_{env}]
```

| 组成 | 取值 | 说明 |
|---|---|---|
| layer | ods / dwd / dws / ads / dim / dqc / tmp | 必须与库内资产所属分层一致，小写 |
| domain | 业务域码，`^[a-z][a-z0-9]{1,31}$` | 单段、不含下划线；当前已注册业务域：`olist` |
| env | prod / test / gray（可选） | 部署环境后缀；生产提交调度时以 `_prod` 结尾的库为生产库 |

规则：

1. 库名必须是**真实数据库名**，不能拿分层码当库名（禁止 `dws.dws_olist_xxx_d`、`dwd.dwd_olist_xxx_d`、`ods.olist_xxx` 这类写法）。
2. 当前工程常见真实库：`olist_ods`、`olist_dim`、`olist_dwd`、`olist_dws`、`olist_ads`；写「库.表」时须与工作区实际库名完全一致。
3. `tableMappings[].database` 必填，且与 `sources`、2.3 清洗规则表「源表」列（`cleaningMappings.sourceTable`）、字段 canonical ID（`table:{engine}/{db}/{table}/{column}`）中的 `db` 段保持一致。
4. 库名不承载负责人、项目组、集群、引擎等物理信息。

### 2.2 推荐表命名结构

```text
{layer}_{domain}_{dimension}_{metricTheme}[_{cycle}]
```

| 段 | 必填 | 说明 |
|---|---|---|
| layer | 是 | 分层码，必须等于 `tableMappings[].layer` |
| domain | 是 | 业务域码，第 2 段，匹配 `^[a-z][a-z0-9]{1,31}$`，须为本体已注册业务域（如 `olist`） |
| dimension | 是（dwd/dws/ads） | 维度段，表达分析粒度/主维度组合，如 `cust_region`、`order_item` |
| metricTheme | 是（dwd/dws/ads） | 指标主题段，表达核心业务过程/指标族，如 `order_detail`、`order_delivery_review` |
| cycle | dwd/dws/ads 必填；dim 可省 | 刷新周期码：`d` 日 / `h` 小时 / `w` 周 / `m` 月 / `y` 年 / `r` 实时 / `f` 全量 |

硬约束（与 `dsh-agent/src/core/design-doc-model/preflight.ts` 一致）：

- 表名只允许小写字母、数字、下划线（`^[a-z0-9_]+$`，且实际以分层码开头）。
- 表名第 1 段必须等于映射分层；段数至少 3。
- `dwd` / `dws` / `ads`：段数至少 5，即 `layer + domain + dimension + metricTheme + cycle` 全部齐全，末段必须是 `d/h/w/m/y/r/f`。
- `dim`：至少 3 段，周期可省；带周期时末段同样取周期码。
- `ods`：保留源表名，不套本模板（门禁豁免）。
- 表名总长 ≤ 64 字符。

### 2.3 分层前缀

| 层级 | 前缀 | 说明 |
|---|---|---|
| 贴源层 | ods | 原始数据接入，保留源表名与源字段 |
| 明细层 | dwd | 清洗后明细，一行 = 一次业务过程动作 |
| 汇总层 | dws | 主题汇总 / 轻度汇总，一行 = 主题 + 维度组合 |
| 应用层 | ads | 报表、接口、应用指标，粒度与展示一致 |
| 维度层 | dim | 公共一致性维度 |
| 质检层 | dqc | 质量规则执行过程与结果表 |
| 临时层 | tmp | 临时计算，禁止长期依赖 |

> 平台当前不支持 `bak` 分层，设计文档不得产出 `bak_` 表。

### 2.4 周期码与表类型

| 周期码 | 含义 |
|---|---|
| d | 日 |
| h | 小时 |
| w | 周 |
| m | 月 |
| y | 年 |
| r | 实时 |
| f | 全量 |

表类型（`dim` / `fact` / `other`）通过建表语句 `TBLPROPERTIES 'table_type'` 表达，与分层对应：`dim → dim`、`dwd → fact`、`dws/ads → other`；**不写进表名**，禁止 `_dim`、`_fact`、`_di`、`_df`、`_agg`、`_snap` 等后缀。

### 2.5 各层命名格式与示例

ODS 层（保留源表名，不重命名）：

```text
格式：<源系统原始表名>
示例：olist_orders、olist_order_items、olist_customers
说明：库里为 olist_ods；ods 表不做改名、不加层前缀，字段保留源系统原始字段名
```

DIM 层：

```text
格式：dim_{业务域}_{维度实体}[_{周期}]
示例：
dim_olist_customer_d
dim_olist_product_d
dim_olist_seller_d
dim_olist_geolocation_d
```

DWD 层：

```text
格式：dwd_{业务域}_{维度}_{指标主题}_{周期}
示例：
dwd_olist_cust_region_order_detail_d
dwd_olist_customer_payment_detail_d
dwd_olist_seller_delivery_detail_d
```

DWS 层：

```text
格式：dws_{业务域}_{维度}_{指标主题}_{周期}
示例：
dws_olist_cust_region_order_delivery_review_d
dws_olist_customer_order_agg_w
```

ADS 层：

```text
格式：ads_{业务域}_{维度}_{指标主题}_{周期}
示例：
ads_olist_cust_region_order_delivery_report_d
ads_olist_customer_growth_dashboard_d
```

DQC 层：

```text
格式：dqc_{业务域}_{对象}_{质检主题}_{周期}
示例：
dqc_olist_order_detail_quality_d
```

TMP 层：

```text
格式：tmp_{业务域}_{用途}_{周期}
示例：
tmp_olist_order_dedup_d
说明：必须有清理周期，不得被下游模型 / 报表长期依赖，不得进入交付链路
```

### 2.6 段写法要求

- `domain` 单段写业务域码，如 `olist`；禁止用 `olist_trade` 这类带下划线的域，禁止伪造未注册域。
- `dimension` 表达分析粒度/主维度组合，如 `cust_region`（客户 × 地区）；字段名中客户维度仍用全称 `customer_*`，`cust` 仅允许在表名维度段做长度收敛，不得写成 `cust_id`。
- `metricTheme` 表达核心业务过程或指标族，如 `order_detail`、`order_delivery_review`；不得写 `data`、`info`、`result` 等无业务含义词。
- 分层语义与类型语义不重复表达：推荐 `dim_olist_customer_d`，禁止 `dim_olist_customer_dim_d`、`dws_olist_order_dws_d`。

### 2.7 表命名禁止项

1. 禁止 `table1`、`table2`、`test`、`new`、`final`、`tmp1`、`t_xxx` 等无业务含义名称。
2. 禁止拼音混英文，如 `dingdan_order`、`yonghu_dim`。
3. 禁止在表名中写负责人、部门、集群名、数据库类型、存储格式。
4. 禁止保留字单独作为表名或段，如 `order`、`user`、`group`、`select`。
5. 禁止重复层前缀或重复类型后缀（`_dim`、`_fact`、`_di`、`_df`、`_agg`、`_snap`）。
6. 禁止临时表被下游长期依赖；`tmp_` 表必须有清理周期。
7. 禁止同一业务含义多种命名混用（如 `order` / `orders` / `trade_order`；`customer` / `cust` / `buyer` 在字段名中混用）。
8. 禁止大写、连字符、空格、中文、特殊字符，以及超过 64 字符。
9. 禁止把层编码当库名（`dws.dws_olist_xxx_d`），禁止把 `bak` 作为分层。

---

## 三、字段命名规范

### 3.1 字段命名总则

1. 统一小写字母 + 下划线（snake_case），格式 `^[a-z][a-z0-9_]*$`，必须以小写字母开头，长度 ≤ 64。
2. 只允许小写字母、数字、下划线；禁止中文、空格、特殊字符、单字母、拼音缩写、无意义编号。
3. 字段名能看出「业务主体 + 属性/度量 + 限定词/周期/单位」。
4. 不重复表名已表达的前缀：订单表里用 `order_id`，不要写 `dwd_order_order_id`。
5. 禁止裸用 `id`、`name`、`status`、`type`、`date`、`time`、`flag`、`code`。
6. 金额、比率、时长等字段必须明确单位；金额必要时带币种字段 `currency_code`（或 `ccy_code`）。
7. 枚举字段必须有字典说明或维表 / ValueDomain 关联；布尔字段用 `is_xxx` 或 `xxx_flag`，不得用 `status` 承载 0/1。
8. 字段名与字段注释同步维护；上线字段尽量不改名，废弃先标记 `deprecated` 再下线。
9. **例外**：ODS 贴源字段保留源系统原名（如 `order_purchase_date`、`price`）；已发布字段不改名。新增字段与 DWD 及以上层统一遵循本规范。
10. docs-agent 在 2.2 可下钻维度 / 2.5 引用字段 / 2.6 子父字段 / 2.7 字段别名中统一写「库.表.列」三段式，在 ETL SQL 的 `@metric` / `@metric-time` / `@cleaning` 与质检 `@quality` 锚点中写列名/输出别名/裸列名；所有引用列必须是已发布字段或目标表真实列，不得自造列名。

### 3.2 推荐字段模板

```text
{业务主体}_{属性/度量}_{限定词/周期/单位}
```

示例：

```text
order_amt
order_amt_1d
customer_order_cnt_30d
buyer_pay_amt
pay_channel_code
is_first_order
first_order_time
last_login_date
customer_active_days_7d
```

> 客户实体统一用 `customer`（已发布维度 `dim_olist_customer`），不再混用 `user` / `uid` / `buyer` 指代同一客户实体；`buyer_id` 仅用于明确表示订单买方角色的外键。

### 3.3 常用字段前缀 / 后缀

| 类型 | 推荐命名 | 说明 |
|---|---|---|
| 主键/实体 ID | `xxx_id` | 如 `order_id`、`customer_id` |
| 业务编号 | `xxx_no` | 如 `order_no`，与内部 ID 区分 |
| 编码 | `xxx_code` | 如 `channel_code`、`customer_state` |
| 名称 | `xxx_name` | 如 `customer_name`、`shop_name` |
| 描述 | `xxx_desc` | 如 `order_desc` |
| 金额 | `xxx_amt` | 如 `pay_amt`、`refund_amt` |
| 数量/计数 | `xxx_cnt` | 如 `order_cnt`、`customer_cnt` |
| 件数/数量 | `xxx_qty` | 如 `sku_qty`，与 `cnt` 区分 |
| 比率 | `xxx_rate` | 取值 0~1 小数 |
| 百分比 | `xxx_pct` | 取值 0~100 |
| 状态 | `xxx_status` | 如 `order_status` |
| 类型 | `xxx_type` | 如 `order_type` |
| 层级 | `xxx_level` | 如 `member_level` |
| 布尔 | `is_xxx` | 如 `is_paid`、`is_deleted` |
| 标记 | `xxx_flag` | 如 `risk_flag` |
| 日期 | `xxx_date` | 格式统一 `yyyyMMdd` |
| 时间 | `xxx_time` | 事件时间 / 业务时间 |
| 时间戳 | `xxx_ts` | 注释注明秒/毫秒单位 |
| 时长 | `xxx_duration` | 注释注明秒/毫秒单位 |
| JSON | `xxx_json` | 如 `ext_json` |
| 数组 | `xxx_list` | 如 `tag_list` |
| Map | `xxx_map` | 如 `attr_map` |
| 扩展字段 | `xxx_ext` | 如 `order_ext` |
| 原始字段 | `xxx_raw` | 贴源保留原始值 |
| 来源 | `xxx_src` | 如 `order_src` |
| 批次 | `xxx_batch_id` | ETL 批次（审计字段用 `dw_batch_id`） |
| 代理键 | `xxx_sk` | 数仓代理键 |
| 自然键 | `xxx_nk` | 业务自然键 |

### 3.4 时间、日期、分区字段规范

1. 分区字段全库统一 `dt`，格式 `yyyyMMdd`（Hive 分区列为 `dt STRING`）。
2. 小时分区统一 `hr`，格式 `HH`；不得混用 `hour`、`hh`。
3. 业务日期用 `xxx_date`，业务时间用 `xxx_time`，时间戳用 `xxx_ts`。
4. 事件发生时间：`event_time`；创建时间：`create_time`；更新时间：`update_time`。
5. 业务节点时间：`pay_time`、`ship_time`、`finish_time`、`cancel_time`。
6. 统计日期：`stat_date`；统计周期：`stat_period`。
7. 拉链表字段：`start_date`、`end_date`、`is_current`。
8. 快照表字段：`snap_date`。
9. 禁止裸用 `date`、`time`、`dt_time` 等无主体字段名；分区字段 `dt` / `hr` 是唯一豁免。

### 3.5 金额、数量、比率类字段规范

金额：

1. 统一后缀 `_amt`，禁止 `amount` / `money` 混写。
2. 必须明确币种：单币种在字段注释写明币种；多币种增加 `currency_code`。
3. 金额单位全库统一（元或分二选一），并在字段注释注明。

```text
order_amt
pay_amt
refund_amt
discount_amt
tax_amt
freight_amt
currency_code
```

数量 / 计数：

1. 计数用 `_cnt`，商品件数用 `_qty`，禁止混用，也禁止 `num` / `count` 混写。

```text
order_cnt
customer_cnt
sku_qty
item_qty
visit_cnt
```

比率 / 比例：

1. `_rate` 表示 0~1 比率；`_pct` 表示 0~100 百分比。
2. 同一指标不得同时出现 `rate` / `ratio` / `percent` 多种写法。
3. 不可加比率需在分子分母口径中说明，DWS 保留可重算的分子、分母与原子计数。

```text
refund_rate
cancel_rate
click_rate
growth_pct
conversion_rate
```

周期指标：

1. 周期后缀统一放最后：`_1d`、`_7d`、`_30d`、`_mtd`、`_ytd`。
2. 字段周期是统计窗口；表级刷新周期用 `d/h/w/m/y/r/f`，两者不互相替代。

```text
customer_order_cnt_1d
customer_order_cnt_7d
customer_order_amt_30d
active_customer_cnt_1d
gmv_amt_mtd
```

### 3.6 状态、类型、枚举字段规范

1. 状态字段 `xxx_status`，类型字段 `xxx_type`，编码字段 `xxx_code`，层级字段 `xxx_level`。
2. 布尔标记 `is_xxx`（如 `is_first_order`、`is_deleted`）或 `xxx_flag`（如 `risk_flag`）。
3. 枚举值统一大写 + 下划线：`PAID`、`REFUNDED`、`CANCELLED`。
4. 枚举字段必须有 ValueDomain / 字典说明或维表关联；共享码集（≥2 个字段/表复用）沉淀为 2.5 节 ValueDomain，禁止在各层重复内嵌枚举。2.5 值域编码统一 `^[a-z][a-z0-9_]*$`（不再允许连字符），值域来源必填（内嵌枚举 / 引用表）；内嵌枚举 ≤50 条，>50 或非首层字段必须使用引用表（`库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])`），引用表模式枚举值留空。
5. 枚举 code / label / 序号 / 父值 / 别名必须来自真实证据（已发布 ValueDomain、DDL/字段注释明确列出的枚举、用户提供清单或真实数据画像/查询结果），禁止凭模型常识、地名/行业知识或经验编造、自行编号或推断层级；无真实证据不得登记共享值域，应落待确认问题。
6. 禁止裸用 `status`、`type`、`flag`、`code`。

```text
order_status
pay_status
refund_status
order_type
customer_type
pay_channel_code
province_code
member_level
is_first_order
is_deleted
risk_flag
```

### 3.7 维度属性字段规范

维度表字段格式：`{维度实体}_{属性}`。

```text
customer_id
customer_unique_id
customer_name
customer_gender
customer_age
customer_register_date
customer_level
customer_state
seller_id
seller_name
seller_type
seller_city_code
product_id
product_name
product_category_code
```

地理字段：

```text
country_code
province_code
city_code
district_code
region_id
```

组织字段：

```text
company_id
org_id
dept_id
team_id
```

### 3.8 事实表度量字段规范

事实表度量字段格式：`{业务过程}_{度量}_{周期/单位}`。

```text
order_cnt
order_amt
pay_cnt
pay_amt
refund_cnt
refund_amt
buyer_cnt
seller_cnt
shop_order_cnt
sku_sales_qty
sku_sales_amt
```

事实表外键统一使用维度实体 ID：`customer_id`、`buyer_id`、`seller_id`、`shop_id`、`sku_id`、`spu_id`、`order_id`、`pay_id`、`product_id`；禁止 `uid`、`sid`、`oid` 等不统一缩写。

### 3.9 业务域字段示例

客户 / 用户域：

```text
customer_id
customer_unique_id
customer_name
customer_status
customer_type
register_time
first_login_time
last_login_time
last_active_date
is_new_customer
customer_level
```

订单域：

```text
order_id
order_no
order_status
order_type
order_amt
discount_amt
freight_amt
create_time
pay_time
ship_time
finish_time
cancel_time
is_cancelled
```

支付域：

```text
pay_id
pay_no
pay_status
pay_channel_code
pay_amt
pay_time
refund_amt
refund_status
```

营销域：

```text
campaign_id
promotion_id
coupon_id
coupon_code
coupon_type
coupon_amt
is_used
use_time
```

财务域：

```text
currency_code
fx_rate
tax_amt
invoice_amt
settle_amt
settle_date
```

> 已发布历史字段（如 `is_canceled`、`order_purchase_date`、`price`）保持原名不改；新增字段按本章规范（如新增取消标记才用 `is_cancelled`，不得对已发布列改名）。

### 3.10 数仓审计字段规范

统一使用 `dw_` 前缀，避免与业务字段混淆：

```text
dw_create_time
dw_update_time
dw_batch_id
dw_source
dw_is_deleted
dw_version
```

拉链表补充：`start_date`、`end_date`、`is_current`。
临时字段：`tmp_xxx`；禁止下游长期依赖，任务结束应清理或声明明确生命周期；不得进入长期模型。

### 3.11 JSON、数组、扩展字段规范

1. JSON 字段统一 `_json`，数组统一 `_list`，Map 统一 `_map`，扩展统一 `_ext`，原始值统一 `_raw`。
2. JSON 内部 key 同样小写 + 下划线，并维护 schema；禁止无 schema 的 JSON 字段进入长期模型。
3. 共享值域编码：ValueDomain `name` 小写字母/数字/下划线，`valuedomain:{name}`，同标准码集跨层复用同一值域；ODS 原始码集另建值域，通过 `map-code` 清洗规则映射。

```text
ext_json
attr_json
tag_list
image_list
attr_map
order_ext
raw_payload
```

---

## 四、数仓缩写词典

| 缩写 | 含义 |
|---|---|
| amt | amount 金额 |
| cnt | count 计数 |
| qty | quantity 数量/件数 |
| rate | 比率 0~1 |
| pct | 百分比 0~100 |
| id | 标识 |
| no | 业务编号 |
| code | 编码 |
| status | 状态 |
| type | 类型 |
| desc | 描述 |
| src | 来源 |
| ext | 扩展 |
| ccy | 币种 |
| org | 组织 |
| dept | 部门 |
| sku | 最小库存单元 |
| spu | 标准产品单元 |
| gmv | 成交总额 |
| uv | 独立访客 |
| pv | 页面浏览 |
| dau | 日活 |
| mau | 月活 |
| cust | customer（**仅表名维度段**可用，字段名统一 `customer_*`） |

禁止同一含义混用：

```text
amt / amount / money
cnt / count / num
qty / quantity
uid / user_id / customer_id
customer / user / buyer（同一客户实体只能选 customer；buyer 仅表角色外键）
```

---

## 五、字段命名禁止项

1. 禁止裸用：`id`、`name`、`status`、`type`、`date`、`time`、`flag`、`code`。
2. 禁止：`col1`、`field1`、`tmp1`、`test`、`new`、`final`。
3. 禁止拼音混英文：`dingdan_id`、`yonghu_name`。
4. 禁止无单位金额、比率字段（注释必须写单位，金额写币种）。
5. 禁止同一字段多种缩写（`amt` / `amount`、`cnt` / `count` 不可混用）。
6. 禁止字段名体现负责人、集群、数据库类型。
7. 禁止用保留字：`order`、`user`、`group`、`select` 等作为字段名。
8. 禁止布尔字段用 0/1 却命名成 `status`，应使用 `is_xxx` / `xxx_flag`。
9. 禁止 JSON 字段不维护 schema。
10. 禁止临时字段（`tmp_`）进入长期模型或被下游长期依赖。

---

## 六、docs-agent 执行落点与门禁对照

| 规范对象 | docs-agent 落点 | 校验 / 门禁 |
|---|---|---|
| 库名 | `tableMappings[].database`、`sources`、2.3 清洗规则表「源表」列（`cleaningMappings.sourceTable`）、2.2 `sourceTable`/`targetTable`、2.5 `引用表` | 必须是真实库名（如 `olist_dws`），禁止层编码；`database` 非法会被预检拦截 |
| 表名 | `tableMappings[].table`（裸表名）、DDL 产物 `ddl/<engine>/<库名>/<表名>.sql`（库名目录=真实数据库名，如 `ddl/hive/olist_dwd/dwd_olist_order_fact_d.sql`；一表一文件、文件名=表名、文件头带 `-- @entity`/`-- @layer`；旧式 `<table>.ddl.sql` 仅兼容读取） | `table-name-invalid` / `table-name-layer-mismatch` / `table-name-shape` / `table-name-missing-cycle` / `table-name-missing-dimension-or-metric` |
| SQL 任务路径 | `sql/<engine>/<库名>/<target_table>.sql`（`<target_table>`=目标表名，如 `sql/hive/olist_dwd/dwd_olist_order_fact_d.sql`；质检 SQL 落 `sql/<engine>/<业务>_quality/<ruleCode>.sql`（如 `sql/spark/olist_quality/q01_order_pk_unique.sql`）；不再接受旧式 `sql/<engine>/<layer>/...` 与 `sql/<engine>/quality/...`） | 路径库目录必须等于 `@entity` 数据库 / `tableMappings.database`（错库报 `SQL_PATH_MISMATCH`）；库分层、文件名层前缀、`@entity` 表名层前缀、`@layer` 锚点与 `tableMappings.layer` 必须一致（错层报 `SQL_LAYER_MISMATCH` / `E_LAYER_MISMATCH`） |
| 表分层与类型 | `tableMappings[].layer`、DDL `TBLPROPERTIES` | `ddl-table-type-missing/invalid/mismatch`、`ddl-primary-key-missing`、`ddl-business-domain-missing/unregistered`、`ddl-foreign-key-*` |
| 字段名 | 2.2 可下钻维度、2.5 引用字段、2.6 子/父字段、2.7 字段（统一「库.表.列」三段式）；ETL/质检锚点中的列名/输出别名 | 字段必须真实存在于目标表（`tableFields` 列清单）；2.2/2.6/2.7 不接受 canonical ID 或裸列名 |
| 条目编码 | 2.2 指标编码、2.3 清洗规则编码、2.4 质检规则编码、2.5 值域编码 | 统一 `^[a-z][a-z0-9_]*$`，与 `@metric` / `@cleaning` / `@quality` 锚点编码一致 |
| 共享值域编码 | 2.5 `valueDomains[].name` | 小写规范化唯一、`valuedomain:{name}`；值域来源必填（内嵌枚举/引用表）；内嵌枚举 ≤50；非首层字段必须引用表；引用表 DDL 表/列存在性校验 |
| 字段层级 | 2.6 `fieldHierarchies` 子/父字段 | 端点写「库.表.列」，子字段单父、可跨表、无自环/成环、不得重复声明不同父字段 |
| 字段别名 | 2.7 `fieldAliases` 字段端点 | 字段写「库.表.列」，别名同表归一唯一、不得与同表字段 name/别名冲突 |
| 物理表映射 / 物理实现列 | 2.1 物理表映射承载 `tableMappings` 全字段；2.2 时间绑定列、2.3 清洗物理实现列、2.4 质检物理实现列承载指标时间绑定与清洗/质检物理落点 | 规则编码与对应行一一对应（`duplicate-cleaning-mapping` / `duplicate-quality-mapping` / `unknown-cleaning-rule` / `unknown-quality-rule`）；`targetLayer` 不落文档（由 `targetTable` 反查 2.1 物理表映射得到）；目标表/目标字段写裸名（带库/表前缀告警 `noncanonical-table-ref` / `noncanonical-column-ref`） |

提交前执行一次名称走查：

1. 所有表名满足 `{layer}_{domain}_{dimension}_{metricTheme}_{cycle}`，`dwd/dws/ads` 至少 5 段，末段在 `{d,h,w,m,y,r,f}`。
2. 所有表引用的数据库是真实库名，与 `database` 字段一致，无 `dws.` / `dwd.` / `ods.` 层码库名。
3. 新增字段无裸用、无拼音、无保留字、无未登记缩写；已发布字段与 ODS 源字段未改名。
4. 分区字段统一 `dt`（小时级加 `hr`），审计字段 `dw_` 前缀。
5. `tmp_` 表有清理周期、不进入交付链路；无 `bak_` 表。

---

## 七、建表 / 改表评审清单

表命名检查：

1. 是否包含分层前缀，且与 `tableMappings.layer` 一致？
2. 是否包含已注册业务域（如 `olist`）？
3. 是否同时包含维度段与指标主题段（dwd/dws/ads 至少 5 段）？
4. 是否带刷新周期且末段属于 `{d,h,w,m,y,r,f}`（dim 可省）？
5. 是否全小写、下划线分隔、≤64 字符？
6. 是否避免拼音、保留字、无意义编号、负责人/集群/数据库类型？
7. 是否与已有表重名或语义冲突？同一业务含义是否只有一种写法？
8. 库名是否为真实数据库名（`olist_ods/olist_dim/olist_dwd/olist_dws/olist_ads`），分区字段是否为 `dt`（小时加 `hr`）？
9. 临时表是否以 `tmp_` 开头并有清理周期？是否误用 `bak_`？
10. 表注释、字段注释、负责人、生命周期是否完整？DDL 是否带 `primary_key` / `table_type` / `business_domains` / `foreign_key.N`？

字段命名检查：

1. 是否小写 + 下划线、字母开头、≤64 字符？
2. 是否包含业务主体，且不重复表名已表达的前缀？
3. 是否能区分 `_id`、`_no`、`_code`？
4. 金额是否有 `_amt` 和币种/单位说明？
5. 计数是否用 `_cnt`，件数是否用 `_qty`？
6. 比率是否区分 `_rate`（0~1）和 `_pct`（0~100）？
7. 状态 / 类型是否用 `_status` / `_type`？枚举值是否大写 + 下划线并有字典/值域？
8. 布尔是否用 `is_xxx` / `xxx_flag`，而非 `status`？
9. 时间字段是否明确 `_date` / `_time` / `_ts`（并注明时区/单位）？
10. 分区字段是否统一 `dt`（小时 `hr`）？
11. 是否有字段注释、单位、枚举说明？2.2 / 2.3 / 2.4 的备注是否非空且不是「—」？
12. 是否使用了未登记缩写（含 `amount/money/num/count` 等）？
13. 是否与已有字段语义冲突？是否误改已发布字段或 ODS 源字段？
14. 是否避免裸用 `id/name/status/type/date/time/flag/code`？
15. 审计字段是否统一 `dw_` 前缀？拉链字段是否为 `start_date/end_date/is_current`？

---

## 八、一句话模板

```text
库名模板：{layer}_{domain}[_{env}]
表名模板：{layer}_{domain}_{dimension}_{metricTheme}_{cycle}
字段名模板：{业务主体}_{属性或度量}_{限定词/周期/单位}
```

示例：

```text
olist_dws
dws_olist_cust_region_order_delivery_review_d
dwd_olist_cust_region_order_detail_d
dim_olist_customer_d
ads_olist_cust_region_order_delivery_report_d
order_amt_1d
customer_order_cnt_30d
pay_channel_code
is_first_order
first_order_time
dw_batch_id
```

---

## 九、数仓设计文档 2.1–2.7 内容规范（v3 唯一权威口径）

> 与方案文档《数仓设计文档内容规范统一方案》及 `contracts/src/design-doc-model/design-spec.ts` 保持同源；2.1 为说明性章节（后端不解析），2.2–2.7 每节只允许一张表，可选单元格未声明留空，禁止写「—」「-」「无」。2.1~2.7 均为投影托管章节，模型由 Markdown 当次解析得到（不再读写本地 JSON 模型文件）。

### 9.0 2.1 分层、粒度词典与物理表映射（说明性章节）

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

### 9.1 2.2 指标定义（固定 21 列；可选扩展为 23 列）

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

### 9.2 2.3 数据清洗（固定 12 列）

```text
规则编码 | 规则名称 | 业务含义 | 异常处理说明 | 负责人 | 备注 | 源表 | 目标表 | 动作 | 目标 | 版本 | 参数
```

- 规则编码 `^[a-z][a-z0-9_]*$`，与 ETL SQL `-- @cleaning:` 编码一致且双向闭环。
- 业务含义必填（自然语言说明业务目的/作用对象/预期结果，覆盖清洗、转换、过滤）；备注必填。
- 清洗物理实现列（源表/目标表/动作/目标/版本/参数）：源表为「库.表」列表（「、」分隔，可留空）；目标表为不带库前缀的裸表名；动作取封闭词表（`normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom`，缺失报 `cleaning-action-missing`，非法报 `invalid-cleaning-action`）；目标写 `row`（`filter-rows` / `dedupe` 必须为 `row`）或输出列别名（字段级动作，标识符 `[A-Za-z_][A-Za-z0-9_]*`，缺失/非法报 `cleaning-target-missing` / `cleaning-target-invalid`）；版本可留空（默认 `v1`），填写须匹配 `^v\d+(\.\d+)?$`（否则 `cleaning-version-invalid`）；参数为 JSON 对象字符串，可留空（非法报 `cleaning-params-invalid`）。实现由 ETL SQL 锚点承接：`-- @cleaning: <ruleCode> action=<action> version=<vN> target=<outputAlias|row> [params=<JSON>]`（执行顺序由锚点所在语句顺序决定）。
- **2.3 是清洗规则业务字段与物理实现列的唯一权威**（`meaning / exception / owner / remark` + `sourceTable / targetTable / action / target / version / params`）；`targetLayer` 不落文档，解析时由 `targetTable` 反查 2.1 物理表映射得到。

### 9.3 2.4 质检规则（固定 14 列）

```text
规则编码 | 规则名称 | 业务含义 | 严重级别 | 处置动作 | 触发方式 | 验收标准 | metricRef | 负责人 | 备注 | 规则类型 | 目标表 | 目标字段 | 参数
```

- 规则编码 `^[a-z][a-z0-9_]*$`，与质检 SQL 文件名、`-- @quality:` 编码一致。
- 严重级别 `P0/P1/P2`；处置动作取 `reject/quarantine/default-fill/standardize/mark-and-keep/purge-stale/rebuild-partition`；触发方式 `on-load/periodic`；备注必填。
- 验收标准必填，格式 `(abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]`，如 `abnormal_cnt <= 0`、`pass_rate >= 99.9%`。
- `metricRef` 条件必填：`METRIC_CONSISTENCY` 必填；`UPSTREAM_DOWNSTREAM_RECON` 可选；其他规则类型留空；值为 2.2 指标编码且必须存在于 2.2。
- 质检 SQL 落 `sql/{engine}/quality/<ruleCode>.sql`，锚点 `-- @quality: <ruleCode> type=<ruleType> target=<库.表> [fields=<col,...>] [metricRef=<metricCode>]`（只允许 `type/target/fields/metricRef` 四键；`target` 必须出现在 FROM/JOIN；`METRIC_CONSISTENCY` 必填 `metricRef` 且与 2.4 一致；SELECT 恰好输出一列，别名只能是 `abnormal_cnt/abnormal_rate/pass_rate` 且与验收标准指标一致）。
- **2.4 是质检规则业务字段与物理实现列的唯一权威**（`meaning / severity / handling / trigger / acceptance / metricRef / owner / remark` + `ruleType / targetTable / targetField / params`）；规则类型位于 2.4 的「规则类型」列，仍只能经 `operation=design` 的 `qualityMappings[].ruleType` 提交（upsert 条目字段携带 `ruleType/type/qualityType` 报 `E_DESIGN_DOC_FIELD_NOT_ALLOWED`）。
- 质检物理实现列（规则类型/目标表/目标字段/参数）：规则类型取封闭词表（`NOT_NULL` / `PRIMARY_KEY_UNIQUE` / `VALUE_RANGE` / `ROW_COUNT_FLUCTUATION` / `ROW_COUNT_MOM` / `UPSTREAM_DOWNSTREAM_RECON` / `METRIC_CONSISTENCY` / `VALUE_DOMAIN_CONFORM` / `UNIQUE_KEY` / `FOREIGN_KEY` / `REGEX_FORMAT`）；目标表为裸表名；目标字段为裸列名（单字段规则如 `NOT_NULL` / `VALUE_RANGE` 必填）；参数为 JSON 对象字符串（如范围上下界/波动阈值/对账容差），可留空（非法报 `quality-params-invalid`），是检查 SQL 条件阈值的权威来源。

### 9.4 2.5 值域定义（固定 8 列）

```text
值域编码 | 值域名称 | 值类型 | 值域来源 | 枚举值 | 引用表 | 引用字段 | 备注
```

- 值域编码 `^[a-z][a-z0-9_]*$`（资产 ID `valuedomain:{name}`），归一后唯一；值类型 `string/integer/decimal/boolean/date`。
- 值域来源必填（不设默认）：`内嵌枚举` 或 `引用表`。
- 内嵌枚举：枚举值必填，`code=label（序号:n）`，多个用「；」分隔；条目数 ≤ 50（`VALUE_DOMAIN_INLINE_LIMIT = 50`），>50 报 `VALUE_DOMAIN_INLINE_TOO_MANY`；引用表列留空。
- 引用表：`库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])`，`code_col/label_col` 必填，有层级时 `parent_col` 必填；枚举值留空；静态解析只校验表和列存在，不展开枚举值。
- 有层级首层字段按 50 阈值决定内嵌或引用表；其他层级字段（2.6 中存在父字段）必须引用表（`VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE`）；形态 B 单字段值内层级统一引用表并声明 `parent_col`，不混合内嵌/引用表。
- 引用字段写「库.表.列」三段式（至少一个），用于建立 `usesValueDomain`。

### 9.5 2.6 字段层级 / 2.7 字段别名

- 2.6 固定 3 列：`子字段 | 父字段 | 备注`；子/父字段均写「库.表.列」，子字段单父、可跨表、不得自环或成环，同一子字段重复声明不同父字段报错。
- 2.7 固定 3 列：`字段 | 字段别名 | 备注`；字段写「库.表.列」，别名用「、」分隔，单条 2–64 码点、≤20 条、同表归一唯一、不得与同表字段 name 或其他字段别名冲突。

### 9.6 物理实现列约束（并入 2.2 / 2.3 / 2.4）

> 原 2.8 物理实现映射章节已删除：指标时间绑定列并入 2.2 指标定义，清洗物理实现列并入 2.3 数据清洗，质检物理实现列并入 2.4 质检规则；code-agent 直接消费，SQL 锚点（`-- @cleaning` / `-- @quality` / `-- @metric-time`）与对应列一致并由语料预检做交叉校验。

- 2.2 时间绑定列：每个 2.2 指标必须填写（缺失报 `metric-time-binding-missing`）；字段须为列名标识符 `[A-Za-z_][A-Za-z0-9_]*`（preflight 结合来源表列清单校验存在性）；粒度取 `minute/hour/day/week/month/quarter/year`；角色取 `order/pay/ship/refund/snapshot/other`；必选过滤写 `true` / `false`；与 ETL SQL `-- @metric-time` 的 4 键（`field/grain/role/required_filter`）一一对应。
- 2.3 清洗物理实现列：动作/目标/版本/参数是 `-- @cleaning` 锚点的权威来源；源表为「库.表」列表（「、」分隔，可留空）；目标表为不带库前缀的裸表名；动作取封闭词表；目标写 `row`（`filter-rows` / `dedupe` 必须为 `row`）或输出列别名；版本可留空（默认 `v1`）；参数为 JSON 对象字符串。
- 2.4 质检物理实现列：规则类型/目标表/目标字段/参数是 `-- @quality` 锚点与检查 SQL 阈值的权威来源；规则类型取封闭词表；目标表为裸表名；目标字段为裸列名（单字段规则如 `NOT_NULL` / `VALUE_RANGE` 必填）；参数为 JSON 对象字符串。
- **`ruleCode` 是映射唯一键**：一条规则只允许一行（重复报 `duplicate-cleaning-mapping` / `duplicate-quality-mapping`）；映射不再有独立编码（`mapping.code` 已删除）。**`targetLayer` 不落文档**：解析时由 `targetTable` 反查 2.1 物理表映射得到（查不到为空串）。

### 9.7 ETL / 质检 SQL 锚点协议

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

## 十、实现与口径来源

| 文件 | 作用 |
|---|---|
| `dsh-agent/src/plugins/df-docs-mode/index.ts` | `DOCS_SYSTEM_PROMPT`「命名与版本契约」（a~d，仅保留基础命名 / 版本 / 粒度规则；库表字段硬约束不常驻提示词）与提交前自检 |
| `dsh-agent/src/shared/naming-rules.ts` | `DDL_NAMING_RULES`：DDL 阶段按需下发的命名硬约束压缩段（约 1.3K 字符） |
| `dsh-agent/src/plugins/df-protocol-compiler/index.ts` | `compile_listBusinessDomains` 返回值 `namingRules`（生成任何 DDL 前必调；与业务域清单一起下发） |
| `dsh-agent/src/plugins/df-code-mode/index.ts` | DDL 纪律第 17 条：DDL 前调用 `compile_listBusinessDomains` 并遵守 `namingRules` |
| `dsh-agent/src/core/design-doc-model/preflight.ts` | 表名契约、分层 / 周期 / 维度段 / 指标主题段硬校验、DDL 约束检查 |
| `contracts/src/design-doc-model/layers.ts` | 分层标准定义（ods/dwd/dws/ads/dim/dqc/tmp） |
| `theia-ext/src/browser/dataforge/utils/tableConvention.ts` | 表名解析（与后端 `TableNameConventionParser` 对齐，周期 `d/h/w/m/y/r/f`） |
| `theia-ext/src/browser/dataforge/utils/prodDatabaseGuard.ts` | 库名分层前缀与 `_prod` / `_test` / `_gray` 环境后缀口径 |
| `dsh-agent/src/plugins/df-data-mode/schema-baseline-tools.ts` | 当前数据模式允许的真实库集合（`olist_ods/olist_dim/olist_dwd/olist_dws/olist_ads`） |
