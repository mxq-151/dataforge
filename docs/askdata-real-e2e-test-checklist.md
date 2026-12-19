# data-agent 问数真实后端端到端测试清单

> 日期：2026-12-20｜来源用例：`dsh-agent/test/smoke/askdata-real-e2e.test.ts`（5 条）
> 被测对象：`df-data-mode`（data-agent）→ dataforge-server 真实接口（`dataforge-allinone:8082`，`publish_version=2`）

## 1. 测试环境与前置条件

- [x] 后端容器 `dataforge-allinone` 运行中，`http://localhost:8082` 可达
- [x] 已完成登录鉴权（`POST /api/system/auth/login`，SM2/SM4；`admin`）
- [x] 发布版 `publish_version=2`；`/ontology/v2/ask-data/index/status` 显示 metric 23 / field 335 / table 31 / rule 39 均为 `READY`，BM25 428 chunks
- [x] 会话上下文数据源：`{ id: 2, name: "kyuubi_datasource", engineType: "hive" }`
- [x] `askdata.ontology-constrained.strict-metric-gate=true`（严格模式）；`askdata.query-slots.require=true`

## 2. 运行方式

```bash
cd dsh-agent
DF_REAL_BACKEND=1 DATAFORGE_AUTH_TOKEN=<token> DATAFORGE_API_HOST=http://localhost:8082 \
  npx vitest run test/smoke/askdata-real-e2e.test.ts
```

- [x] 默认（无 `DF_REAL_BACKEND=1` 或无 token）自动 skip，不访问真实后端
- [x] 实测执行结果：**5 passed / 0 failed**，测试耗时约 8.1s（vitest 总计 8.8s）；最新一次实测 2026-12-20 02:50

## 3. 用例总览

| 编号 | 用例 | 覆盖接口/环节 | 实测结论 |
|---|---|---|---|
| E2E-01 | Q1 图谱检索命中 Tier1 指标并展开候选证据 | `/ask-data/search` → `/assets/published` | 通过 |
| E2E-02 | Q2 按日查询解析时间字段 + Q3 品类查询提升标准维度 | `/ask-data/search` → `/assets/published` | 通过 |
| E2E-03 | Q4 严格模式无精确指标返回 denied | `/ask-data/search` | 通过 |
| E2E-04 | Q6 清洗查询命中规则槽并展开规则证据 | `/ask-data/search` → `/assets/published` | 通过 |
| E2E-05 | 校验失败→重新检索→修正→PASS→真实执行 | `/sql/validate` → `/development/execution/agent/sql` | 通过 |

## 4. 详细测试清单

### E2E-01 Q1：图谱检索命中 Tier1 商品件数并展开真实 payload/relations 证据

- **输入**
  - query：`2018上半年有效订单商品数怎么算`
  - query_slots：`intent=metric_query`；`measure={raw:"有效订单商品数", head:"商品数", object:"商品", grain:"订单商品行", unit:"件", aggregation:"count", canonical_name:"商品件数"}`；`filters=["有效订单","2018上半年"]`；`time={range_text:"2018上半年", start:"2018-01-01", end:"2018-06-30", grain:"none"}`；`dimensions=[]`；`confidence=0.95`
- **检查项**
  - [x] 请求体带 `query_slots`、`top_k=5`、`publish_version=2`，且不含 `keywords`
  - [x] 工具返回 `ok=true`、`publishVersion=2`、`datasource=kyuubi_datasource`、`status=ok`、`retrieval_mode` 以 `graph` 开头（实测 `graph+vector`）
  - [x] `slot_resolution`：`applied=true`、`resolved_metric=metric:olist_m10_item_qty`、`resolved_metric_tier=1`、`ambiguous=false`、`no_exact_metric=false`、`keywords_source=slots`、`unresolved_terms=[]`
  - [x] `slot_resolution.resolved_filters`：`{term:"有效订单", status:"BOUND", predicate_id:"pred_is_valid_order", rule_code:"cln_item_is_valid_order_derive"}`；`unresolved_filters=[]`
  - [x] 新增字段由 `/ask-data/search` 响应直接返回（无需额外接口），data-agent 原样透传至工具结果
  - [x] `slot_resolution.required_predicates`：`pred_is_valid_order`（`scope=row_filter`，`expression` 含 `CASE WHEN ... = 1`）与 `pred_order_purchase_date_derive`（`scope=time_binding`，`DATE_FORMAT(order_purchase_ts, 'yyyy-MM-dd')`）
  - [x] `candidate_metrics[0]`：`asset_id=metric:olist_m10_item_qty`、`asset_type=metric`、`name=商品件数`
  - [x] `evidence` 来自真实 payload：`code=olist_m10_item_qty`、`grain=订单商品行`、`unit=件`、`computation={kind:"agg", fn:"count"}`、`computationBasis="COUNT(t.order_item_id)"`、`sourceTable=dwd_olist_order_item_fact_d`、`timeBinding.eventTimeField=table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date`
  - [x] `evidence` 合并真实 `relations`：`usesCleaning` 含 `cln_status_time_consistency`；`sliceableBy` 含 `product_category_en`；`fromField` 含 `order_item_id`
  - [x] `hits[0]` 为命中指标；`hits` 含度量字段 `table:hive/olist_dws/dws_olist_order_d/valid_item_qty`
  - [x] 候选展开请求：`/assets/published?publishVersion=2&includePayload=true&assetIds=...metric:olist_m10_item_qty...`
  - [x] `instruction` 引导结合 `candidate_metrics` 证据判断，并列出 `required_predicates` 须逐项落实到 SQL

### E2E-02 Q2/Q3：按日查询解析 day 时间字段 + 品类查询提升标准品类维度

- **Q2 输入**
  - query：`按日统计2018上半年有效订单商品数`
  - query_slots：同 E2E-01，仅 `time.grain=day`
  - 问数 Agent 生成的 SQL：
    ```sql
    SELECT DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') AS order_date,
           COUNT(t.order_item_id) AS item_qty
    FROM olist_dwd.dwd_olist_order_item_fact_d t
    WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01'
      AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01'
      AND CASE WHEN t.order_status NOT IN ('canceled', 'unavailable') THEN 1 ELSE 0 END = 1
    GROUP BY DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd')
    ORDER BY order_date
    ```
- **Q2 检查项**
  - [x] 返回 `ok=true`，`resolved_metric=metric:olist_m10_item_qty`
  - [x] `resolved_time_field=table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date`
  - [x] `resolved_filters=[{term:"有效订单", status:"BOUND", predicate_id:"pred_is_valid_order"}]`、`unresolved_filters=[]`
  - [x] `required_predicates` 含 `pred_is_valid_order`（`scope=row_filter`）与 `pred_order_purchase_date_derive`（`scope=time_binding`）
  - [x] `hits` 中存在 `score_detail.graph_role=time_field` 的时间字段命中
  - [x] SQL 校验（metric 模式）：`verdict=CLARIFY`、`metricCompliant=false`；`issues` 含 `TARGET_ATTRIBUTION_UNRESOLVED`（输出 `order_date` 未归属指标）与 `MD_DIMENSION_NOT_SLICEABLE`（`metric:olist_m10_item_qty#sliceableBy` 未声明时间字段 `order_purchase_ts` 可切分）；未执行，需澄清/后端补齐时间维度声明
  - [x] 补充有效订单谓词后复验：校验结论不变（仍 `CLARIFY`，同两项 blocking issue）
- **Q3 输入**
  - query：`2018年上半年销售最多的商品品类，并给出各品类销售量`
  - query_slots：`intent=metric_query`；`measure={raw:"销售量", head:"销售量", object:"商品", grain:"订单商品行", unit:"件", aggregation:"count", canonical_name:"商品件数"}`；`filters=["2018上半年"]`；`time={range_text:"2018上半年", start:"2018-01-01", end:"2018-06-30", grain:"month"}`；`dimensions=["商品品类"]`；`confidence=0.93`
  - 问数 Agent 生成的 SQL：
    ```sql
    SELECT p.product_category_en AS product_category,
           COUNT(t.order_item_id) AS item_qty
    FROM olist_dwd.dwd_olist_order_item_fact_d t
    JOIN olist_dim.dim_olist_product p ON t.product_id = p.product_id
    WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01'
      AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01'
    GROUP BY p.product_category_en
    ORDER BY item_qty DESC
    ```
- **Q3 检查项**
  - [x] 返回 `ok=true`，`resolved_metric=metric:olist_m10_item_qty`
  - [x] `resolved_dimensions=["table:hive/olist_dim/dim_olist_product/product_category_en"]`
  - [x] `resolved_filters=[]`、`unresolved_filters=[]`；`required_predicates` 仅含 `pred_order_purchase_date_derive`（`scope=time_binding`）
  - [x] `hits` 含标准维度字段 `product_category_en`
  - [x] `hits` 不含辅助字段 `product_category_name`（未重复占槽）
  - [x] SQL 校验（metric 模式）：`verdict=PASS`、`metricCompliant=true`；`checks`（structure/metric_definition/cleaning_rule）通过
  - [x] SQL 执行：`SUCCESS`，`columns=["product_category","item_qty"]`，`rows=[]`（fact 表当前无数据）

### E2E-03 Q4：严格模式无精确指标返回 denied，不捏造候选

- **输入**
  - query：`计算2018年上半年各营销渠道的ROI`
  - query_slots：`intent=metric_query`；`measure={raw:"ROI", head:"ROI", object:"营销渠道", aggregation:"ratio"}`；`filters=["2018上半年"]`；`time={range_text:"2018上半年", start:"2018-01-01", end:"2018-06-30", grain:"none"}`；`dimensions=["营销渠道"]`；`confidence=0.95`
- **检查项**
  - [x] 工具返回 `ok=true`、`publishVersion=2`、`status=denied`、`retrieval_mode=none`
  - [x] `deny_reason` 匹配 `^E_ASKDATA_NO_EXACT_METRIC: measure=ROI`
  - [x] `hits=[]`、`candidate_metrics=[]`、`candidate_cleanings=[]`
  - [x] `slot_resolution.no_exact_metric=true`
  - [x] `resolved_filters=[]`、`unresolved_filters=[]`、`required_predicates=[]`
  - [x] `instruction` 含 `E_ASKDATA_NO_EXACT_METRIC` 与「不得用」相近/语义候选替代的口径
  - [x] 无候选时不发起 `/assets/published` payload 展开（由单测同契约断言）
  - [x] **不生成 SQL**：严格模式无精确指标，data-agent 必须向用户说明缺失精确指标并请其确认口径（未调用 `data_validate_sql` / `data_run_sql`）

### E2E-04 Q6：清洗查询命中规则槽并展开真实规则 payload/relations

- **输入**
  - query：`商品金额出现负数怎么清洗`
  - query_slots：`intent=cleaning_query`；`measure={raw:"商品金额", head:"金额", object:"商品", unit:"元", aggregation:"other"}`；`filters=["负数","清洗"]`；`time=null`；`dimensions=[]`；`confidence=0.96`
  - 问数 Agent 生成的 SQL（adhoc 清洗）：
    ```sql
    SELECT i.order_item_id,
           i.price AS raw_price,
           CASE WHEN i.price < 0 OR i.price > 100000
                THEN CAST(NULL AS DECIMAL(12, 2))
                ELSE CAST(ROUND(i.price, 2) AS DECIMAL(12, 2))
           END AS clean_price
    FROM olist_ods.olist_order_items i
    ```
- **检查项**
  - [x] 工具返回 `ok=true`、`status=ok`
  - [x] `slot_resolution.resolved_metric=null`；`resolved_rule` 指向 `.../cln_amount_invalid_nullify`
  - [x] `candidate_cleanings[0].asset_id` 含 `cln_amount_invalid_nullify`
  - [x] 规则 `evidence`：`ruleCode=cln_amount_invalid_nullify`、`action=handle-outlier`、`phase=handle-outlier`
  - [x] `evidence.rawSql` 含 `CASE WHEN` 与阈值 `100000`（非法值/精度处理逻辑）
  - [x] `resolved_filters=[]`、`unresolved_filters=[]`、`required_predicates=[]`
  - [x] `instruction` 含「未匹配标准指标」与按规则走 adhoc 自定义查询的说明
  - [x] 联调回归：即使语义补充召回返回 `candidate_metrics`，仍按 `resolved_rule` 规则槽优先（见单测「清洗规则主导时规则槽优先」）
  - [x] SQL 校验（adhoc 模式）：仅传 `resolved_rule` 时 `CLARIFY/CL_SCOPE_UNCONFIRMED`（缺少同表规则 `cln_item_freight_invalid`）；按本轮全部 `candidate_cleanings`（3 个规则 asset_id）提交后 `verdict=PASS`
  - [x] SQL 执行：`SUCCESS`，`columns=["order_item_id","raw_price","clean_price"]`，`affectedRows=1000`，首行 `["1","58.90","58.90"]`

### E2E-05 校验失败 → 重新检索 → 按派生规则修正 → PASS → 真实执行 SQL

- **输入**
  - 检索：同 E2E-01（Q1）
  - 问数 Agent 第一轮生成 SQL（校验未通过）：
    ```sql
    SELECT COUNT(t.order_item_id) AS item_qty
    FROM olist_dwd.dwd_olist_order_item_fact_d t
    WHERE t.order_purchase_date >= '2018-01-01' AND t.order_purchase_date < '2018-07-01'
    ```
  - 问数 Agent 第二轮修正 SQL（校验通过并执行；按 `required_predicates` 落实日期派生与有效订单谓词）：
    ```sql
    SELECT COUNT(t.order_item_id) AS item_qty
    FROM olist_dwd.dwd_olist_order_item_fact_d t
    WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01'
      AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01'
      AND CASE WHEN t.order_status NOT IN ('canceled', 'unavailable') THEN 1 ELSE 0 END = 1
    ```
- **检查项（校验失败）**
  - [x] `data_validate_sql` 返回 `ok=false`、`error.code=E_SQL_VALIDATION_FAILED`
  - [x] `data`：`stage=validate`、`passed=false`、`verdict=REVISE`、`round=1`、`nextRound=2`
  - [x] `issues` 含 `CL_DERIVE_MISMATCH`，证据引用 `cln_item_purchase_date_derive`
  - [x] 真实请求体：`publishVersion=2`、`metricAssetIds=["metric:olist_m10_item_qty"]`、`context={sessionId:"df-real-validate", datasource:"kyuubi_datasource"}`、`options={mode:"metric", strict:true, returnPatches:true}`
  - [x] `/sql/validate` 的 `Result<ValidateResponse>` 信封被正确解包
- **检查项（重检与修正）**
  - [x] 校验失败后不重新检索直接再次校验 → `E_RESOLVE_REQUIRED` 拒绝
  - [x] 重新 `data_resolve_metrics` → `round=2`、`resolveAttempt=1`
  - [x] 修正 SQL 再次校验 → `ok=true`、`passed=true`、`verdict=PASS`、`publishVersion=2`
- **检查项（真实执行）**
  - [x] `data_run_sql` 返回 `ok=true`、`stage=execute`、`datasource=kyuubi_datasource`、`engineType=hive`、`publishVersion=2`
  - [x] 执行结果：`success=true`、`columns=["item_qty"]`、`rows=[["0"]]`
  - [x] 执行请求体为 `{ sql: PASS_SQL, datasource: "kyuubi_datasource" }`

## 5. 结论与备注

- [x] 5 条真实后端端到端用例全部通过（5/5，2026-12-20 02:50 实测 8.1s），覆盖「检索 → 候选证据展开 → 严格拒绝 → 规则槽 → 校验失败重检 → 校验通过 → 真实执行」全链路
- [x] 后端 `/ask-data/search` 已扩展返回 `slot_resolution.resolved_filters / unresolved_filters / required_predicates`，并部署到 `dataforge-allinone:8082`；真实验证 Q1/Q2 绑定「有效订单 → `cln_item_is_valid_order_derive`」且返回 `pred_is_valid_order` 与 `pred_order_purchase_date_derive`，Q3 仅时间派生，Q4/Q5 denied 与 Q6 cleaning 均为空
- [x] 本轮真实联调发现并已回归：候选 `evidence` 需合并 `relations`（`usesCleaning`/`sliceableBy`/`fromField`）；`resolved_rule` 非空时规则槽优先；Q1 修正 SQL 按 `required_predicates` 显式加入有效订单 `CASE WHEN` 过滤
- [x] 单元/回归套件：`dsh-agent` 284 passed / 10 skipped（含 `data-mode.test.ts`、`review-r1-regressions.test.ts`）；后端 askdata 相关单测 79 passed（含 `AskDataOntologyConstrainedRetrievalTest` 29 passed）
- 备注：真实执行 Q1 `rows=[["0"]]`、Q3 `rows=[]` 是因为当前容器 Hive fact 表无数据；Q6 查询 `olist_ods.olist_order_items` 返回 `affectedRows=1000`，执行链路正常
- 备注（Q2）：按日分组 SQL 被 `/sql/validate` 判 `CLARIFY`（`TARGET_ATTRIBUTION_UNRESOLVED` + `MD_DIMENSION_NOT_SLICEABLE`）；当前 `metric:olist_m10_item_qty` 的 `sliceableBy` 未声明时间字段，需澄清或由后端/本体补充时间维度切分声明后再执行
- 复核命令：`DF_REAL_BACKEND=1 DATAFORGE_AUTH_TOKEN=<token> DATAFORGE_API_HOST=http://localhost:8082 npx vitest run test/smoke/askdata-real-e2e.test.ts`

## 6. 问数 Agent 生成的 SQL 汇总（全部测试问题）

| 问题 | 对应用例 | 是否生成 SQL | 校验结论 | 执行结果 |
|---|---|---|---|---|
| Q1 `2018上半年有效订单商品数怎么算` | E2E-01 / E2E-05 | 生成（首轮 + 修正） | 首轮 `REVISE`（`CL_DERIVE_MISMATCH`）→ 修正后 `PASS` | `SUCCESS`，`columns=["item_qty"]`，`rows=[["0"]]` |
| Q2 `按日统计2018上半年有效订单商品数` | E2E-02 | 生成 | `CLARIFY`（`TARGET_ATTRIBUTION_UNRESOLVED`、`MD_DIMENSION_NOT_SLICEABLE`） | 未执行（需用户澄清或补充时间维度切分声明） |
| Q3 `2018年上半年销售最多的商品品类，并给出各品类销售量` | E2E-02 | 生成 | `PASS` | `SUCCESS`，`columns=["product_category","item_qty"]`，`rows=[]` |
| Q4 `计算2018年上半年各营销渠道的ROI` | E2E-03 | 不生成 | 严格模式 `denied + E_ASKDATA_NO_EXACT_METRIC: measure=ROI` | 未执行（需向用户说明缺失精确指标） |
| Q6 `商品金额出现负数怎么清洗` | E2E-04 | 生成（adhoc） | `PASS`（需提交本轮全部 3 个 `candidate_cleanings`） | `SUCCESS`，`columns=["order_item_id","raw_price","clean_price"]`，`affectedRows=1000` |

### 6.1 Q1：有效订单商品数（metric 模式，两轮）

第一轮生成 SQL（校验 `REVISE`）：

```sql
SELECT COUNT(t.order_item_id) AS item_qty
FROM olist_dwd.dwd_olist_order_item_fact_d t
WHERE t.order_purchase_date >= '2018-01-01' AND t.order_purchase_date < '2018-07-01'
```

- 口径依据：指标 `metric:olist_m10_item_qty`（`商品件数`）的 `computationBasis=COUNT(t.order_item_id)`、`sourceTable=dwd_olist_order_item_fact_d`、`grain=订单商品行`、`unit=件`；时间范围按 `[2018-01-01, 2018-07-01)` 半开区间。
- 校验结果：`verdict=REVISE`，`issues[0].code=CL_DERIVE_MISMATCH`；证据规则 `cln_item_purchase_date_derive` 要求日期字段派生表达式为 `date_format(order_purchase_ts, 'yyyy-MM-dd')`，不能直接引用 `t.order_purchase_date`。

第二轮修正 SQL（校验 `PASS` 并真实执行）：

```sql
SELECT COUNT(t.order_item_id) AS item_qty
FROM olist_dwd.dwd_olist_order_item_fact_d t
WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01'
  AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01'
  AND CASE WHEN t.order_status NOT IN ('canceled', 'unavailable') THEN 1 ELSE 0 END = 1
```

- 修正点：按派生清洗规则 `cln_item_purchase_date_derive` 将时间过滤条件从 `t.order_purchase_date` 改为 `DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd')`，保持半开区间与聚合口径不变；并按 `slot_resolution.required_predicates[pred_is_valid_order]` 显式落实有效订单过滤（`CASE WHEN t.order_status NOT IN ('canceled','unavailable') THEN 1 ELSE 0 END = 1`）。
- 校验结果：`verdict=PASS`、`metricCompliant=true`、`publishVersion=2`；`checks` 三项（`structure`/`metric_definition`/`cleaning_rule`）全部通过。
- 执行结果：`SUCCESS`、`columns=["item_qty"]`、`rows=[["0"]]`。

```json
{
  "sql": "SELECT COUNT(t.order_item_id) AS item_qty FROM olist_dwd.dwd_olist_order_item_fact_d t WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01' AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01' AND CASE WHEN t.order_status NOT IN ('canceled', 'unavailable') THEN 1 ELSE 0 END = 1",
  "datasource": "kyuubi_datasource",
  "columns": ["item_qty"],
  "rows": [["0"]],
  "status": "SUCCESS"
}
```

### 6.2 Q2：按日统计有效订单商品数（metric 模式）

问数 Agent 生成 SQL：

```sql
SELECT DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') AS order_date,
       COUNT(t.order_item_id) AS item_qty
FROM olist_dwd.dwd_olist_order_item_fact_d t
WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01'
  AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01'
  AND CASE WHEN t.order_status NOT IN ('canceled', 'unavailable') THEN 1 ELSE 0 END = 1
GROUP BY DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd')
ORDER BY order_date
```

- 口径依据：同 Q1 的 `metric:olist_m10_item_qty`；按检索命中时间字段 `order_purchase_date` 的 day 粒度，用派生规则 `DATE_FORMAT(order_purchase_ts, 'yyyy-MM-dd')` 生成日维度；按 `required_predicates` 显式落实有效订单过滤。
- 校验结果：`verdict=CLARIFY`、`metricCompliant=false`、`validationMode=metric`
  - `checks`：`structure=pass`、`metric_definition=fail`（`MD_DIMENSION_NOT_SLICEABLE`）、`cleaning_rule=not_applicable`
  - `issues`：
    - `TARGET_ATTRIBUTION_UNRESOLVED`：输出 `order_date` 未归属到选中指标 `metric:olist_m10_item_qty`
    - `MD_DIMENSION_NOT_SLICEABLE`：按未声明的维度字段 `field:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_ts` 分组；`m10` 的 `sliceableBy` 仅含 `product_category_en`、`seller_id`、`customer_state`、`customer_city`
- 处理结论：按工作流不得执行 SQL，需向用户澄清或等待后端/本体将时间维度纳入可切分声明后再执行。

### 6.3 Q3：各商品品类销售量（metric 模式）

问数 Agent 生成 SQL：

```sql
SELECT p.product_category_en AS product_category,
       COUNT(t.order_item_id) AS item_qty
FROM olist_dwd.dwd_olist_order_item_fact_d t
JOIN olist_dim.dim_olist_product p ON t.product_id = p.product_id
WHERE DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') >= '2018-01-01'
  AND DATE_FORMAT(t.order_purchase_ts, 'yyyy-MM-dd') < '2018-07-01'
GROUP BY p.product_category_en
ORDER BY item_qty DESC
```

- 口径依据：指标 `metric:olist_m10_item_qty`；维度采用 `resolved_dimensions=[.../product_category_en]`（标准品类口径），通过 `dim_olist_product.product_id` 关联；时间按派生规则 `DATE_FORMAT(order_purchase_ts, 'yyyy-MM-dd')`。
- 校验结果：`verdict=PASS`、`metricCompliant=true`；`checks`：`structure=pass`、`metric_definition=pass`、`cleaning_rule=not_applicable`。
- 执行结果：`SUCCESS`、`columns=["product_category","item_qty"]`、`rows=[]`（fact 表当前无数据）。

### 6.4 Q4：各营销渠道 ROI（严格模式，不生成 SQL）

- 检索结果：`status=denied`、`retrieval_mode=none`、`deny_reason=E_ASKDATA_NO_EXACT_METRIC: measure=ROI`、`hits=[]`、`slot_resolution.no_exact_metric=true`。
- SQL：**问数 Agent 不生成 SQL、不调用校验/执行**；按严格模式口径向用户说明缺少精确指标并请其补充/确认口径，不得用相近指标或语义候选替代。

### 6.5 Q6：商品金额负数清洗（adhoc 清洗模式）

问数 Agent 生成 SQL：

```sql
SELECT i.order_item_id,
       i.price AS raw_price,
       CASE WHEN i.price < 0 OR i.price > 100000
            THEN CAST(NULL AS DECIMAL(12, 2))
            ELSE CAST(ROUND(i.price, 2) AS DECIMAL(12, 2))
       END AS clean_price
FROM olist_ods.olist_order_items i
```

- 依据规则：`cleaning:hive/olist_ods/olist_order_items/rs_olist/v4/cln_amount_invalid_nullify`（`action=handle-outlier`、`phase=handle-outlier`、`executionOrder=10`、`params.bounds=[0,100000]`、`rawSql` 非法值置空并保留 2 位小数）。
- 本轮 `candidate_cleanings`（同表规则槽命中）共 3 个 asset_id：
  - `cleaning:hive/olist_ods/olist_order_items/rs_olist/v4/cln_amount_invalid_nullify`
  - `cleaning:hive/olist_ods/olist_order_payments/rs_olist/v4/cln_payment_value_invalid`
  - `cleaning:hive/olist_ods/olist_order_items/rs_olist/v4/cln_item_freight_invalid`
- 校验结果：
  - 仅传 `resolved_rule`（amount 规则）→ `CLARIFY/CL_SCOPE_UNCONFIRMED`，提示缺少同表规则 `cln_item_freight_invalid`
  - 传本轮全部 3 个 `candidate_cleanings`（adhoc 模式）→ `PASS`；`checks`：`structure=pass`、`metric_definition=not_applicable`、`cleaning_rule=pass`、`business_process=not_applicable`
- 执行结果：`SUCCESS`、`columns=["order_item_id","raw_price","clean_price"]`、`affectedRows=1000`，首行 `["1","58.90","58.90"]`。

> 说明：Q5（`2018年上半年退货率最高的商品品类…`）不在本次 5 条真实用例范围内；严格模式下与 Q4 同样返回 `denied + E_ASKDATA_NO_EXACT_METRIC: measure=退货率`，不生成 SQL。
