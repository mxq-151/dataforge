/**
 * 生成 DDL 时按需下发的库表字段命名硬约束。
 *
 * 不常驻 docs / code 系统提示词（避免提示词膨胀），由 `compile_listBusinessDomains`
 * 在返回已注册业务域清单时一并返回；code-agent 生成任何 DDL 前必须先调用该工具。
 * 完整规范见 docs/docs-agent-warehouse-naming-spec.md。
 */
export const DDL_NAMING_SPEC_PATH = "docs/docs-agent-warehouse-naming-spec.md"

export const DDL_NAMING_RULES = `库表字段命名硬约束（完整规范见 docs/docs-agent-warehouse-naming-spec.md）：
库名 = {layer}_{domain}[_{env}]（env 取 prod/test/gray），必须是真实库名（如 olist_ods/olist_dim/olist_dwd/olist_dws/olist_ads），禁止用 dws/dwd/ods 等层编码当库名；tableMappings.database 与 sources 的库段保持一致。
表：分层仅 ods/dwd/dws/ads/dim/dqc/tmp，不产出 bak_；表名只能小写字母/数字/下划线、≤64 字符；禁止重复层前缀或类型/周期后缀（_dim/_fact/_di/_df/_agg/_snap），表类型 dim/fact/other 只写 DDL TBLPROPERTIES 'table_type'；禁止拼音混英文、保留字（order/user/group/select 等）、无意义名（table1/test/new/final/tmp1）、负责人/部门/集群/引擎/路径名；tmp_ 表必须有清理周期且不被下游长期依赖。
字段：snake_case（^[a-z][a-z0-9_]*$，≤64 字符），以业务主体开头、不重复表名已表达前缀；禁止裸用 id/name/status/type/date/time/flag/code，禁止拼音混英文、单字母、无意义编号、保留字；ODS 源字段与已发布字段不改名。
后缀封闭：金额 _amt（注释写明单位与币种，多币种加 currency_code）、计数 _cnt、件数 _qty、比率 _rate（0~1）/百分比 _pct（0~100）、状态 _status、类型 _type、编码 _code、层级 _level、布尔 is_xxx（或标记 xxx_flag）、日期 _date（yyyyMMdd）、时间 _time、时间戳 _ts（注释秒/毫秒）、时长 _duration、JSON _json、数组 _list、Map _map、扩展 _ext、原始 _raw；周期指标后缀 _1d/_7d/_30d/_mtd/_ytd 置末；同一含义禁止混用 amt/amount/money、cnt/count/num、qty/quantity、uid/user_id；本域客户字段统一 customer_*（buyer_id 仅订单买方角色）。
分区与审计：分区字段全库统一 dt（yyyyMMdd），小时分区 hr（HH）；审计字段统一 dw_ 前缀（dw_create_time、dw_update_time、dw_batch_id、dw_source、dw_is_deleted、dw_version）；拉链表 start_date/end_date/is_current，快照表 snap_date；枚举值大写加下划线（PAID/REFUNDED/CANCELLED）且必须有 ValueDomain 或字典说明。`
