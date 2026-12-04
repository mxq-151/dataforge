# code-agent 代码目录结构与代码头规范

> 适用范围：`code-agent` 生成的全部代码产物（SQL、Spark/Flink 作业、Python 程序）与 `docs-agent` 数仓设计产出的 DDL（ddls/）。  
> 校验实现：`agentkit/agents/code-agent/lib/code-structure.ts`（结构/头注释/依赖图）；  
> 执行点：`code-write`（路径硬校验）、`ddl-write`（docs-agent 数仓设计 DDL）与 `code-check`（头注释 + 依赖图校验）。  
> 状态机提示词已同步（`code-agent.ts` 的「目录结构规范」「代码头块注释规范」两节）。

---

## 1. 目录结构规范

### 1.1 规则表

| 顶层目录 | 内容 | 产出方 | 结构要求 |
|---|---|---|---|
| `ddls/<engine>/…` | DDL 脚本 | **docs-agent 的数仓设计子 agent（data-designer，ddl-write）** | 按**引擎**分目录：`<engine>` 为小写标识（hive、doris、starrocks、clickhouse…，开放扩展） |
| `sqls/<layer>/…` | SQL 脚本 | code-agent | 按**数仓分层**分目录：`<layer> ∈ ods\|dwd\|dws\|ads` |
| `python/<layer>/…` | Python 程序 | code-agent | 同上 |
| `spark-app/src/main/java/{groupId}/{layer}/…` | Spark 作业（Java） | code-agent | 固定前缀 `src/main/{java\|scala}/`，groupId 为包路径（≥1 段，如 `com/dataforge`），**倒数第二段必须是分层** |
| `spark-app/src/main/scala/{groupId}/{layer}/…` | Spark 作业（Scala） | code-agent | 同上 |
| `flink-app/src/main/java/{groupId}/{layer}/…` | Flink 作业（Java） | code-agent | 同上 |
| `flink-app/src/main/scala/{groupId}/{layer}/…` | Flink 作业（Scala） | code-agent | 同上 |

- 代码文件扩展名：`.sql`、`.py`、`.scala`、`.java`、`.kt`——**必须落在上述分层结构**，否则 `code-write` 抛 `E_CODE_PATH`；
- 非代码文件（`build.sbt`、`pom.xml`、`application.conf`、`requirements.txt`、脚本、文档）在对应目录内**自由放置**；
- `{groupId}` 自由段、`{layer}` 与需求文档第 8 章「数仓分层」一致。

### 1.2 示例目录树

```
workspace/
├── ddls/
│   ├── hive/ddl_orders.sql
│   └── doris/ddl_orders_doris.sql   ← docs-agent 数仓设计产出
├── sqls/
│   ├── ods/ods_orders.sql
│   ├── dwd/sales/dwd_orders_daily.sql
│   └── ads/ads_sales_dashboard.sql
├── python/
│   └── ods/sync_orders.py
├── spark-app/
│   ├── pom.xml
│   └── src/main/scala/com/dataforge/dwd/DwdOrdersJob.scala
└── flink-app/
    ├── pom.xml
    └── src/main/java/com/dataforge/dws/FlinkSummaryJob.java
```

反例（会被拒绝）：`sqls/x.sql`（缺分层段）、`sqls/tmp/x.sql`、`python/x.py`、`ddls/orders.sql`（缺引擎段）、`ddls/Hive/x.sql`（引擎段必须小写）、`spark-app/src/main/scala/X.scala`（缺 groupId/分层）、`spark-app/src/main/java/com/dataforge/X.java`（末段不是分层）。

### 1.3 构建工程模板（pom.xml）

spark-app 与 flink-app 的 Maven 工程骨架已提供模板，生成工程时**复制模板并替换占位**：

| 模板 | 路径 | 技术栈 |
|---|---|---|
| Spark | `agentkit/agents/code-agent/templates/spark-app/pom.xml` | Maven + Scala 2.12 + Spark 3.3（spark-core/spark-sql，provided） |
| Flink | `agentkit/agents/code-agent/templates/flink-app/pom.xml` | Maven + Flink 1.17 + Java 11（streaming/clients/table-api-bridge/planner-loader/table-runtime，provided） |

模板要点：
- `groupId/artifactId`、`mainClass`（shade 与 exec 插件的 TODO 占位）改成实际值；
- `spark.version` / `flink.version` / `scala.binary.version` 按集群版本调整；
- 内核依赖 `scope=provided`（集群提供）；连接器（kafka/jdbc 等）按需 `scope=compile` 打进 fat jar；
- 已声明 `exec-maven-plugin`：执行计划提取 harness 用 `mvn -q compile exec:java -Dexec.mainClass=PlanReport` 触发，报告写 `plans/plan-report.json`；
- shade 已配置 ServicesResourceTransformer 与签名文件排除。

---

## 2. 代码头块注释规范

### 2.1 位置与语法

- 写在**文件首个注释块**内（解析器逐行剥注释前缀，遇到第一行代码即停）；
- `@key: value` 形式，同一行可写多个字段（空格 + `@` 分隔）；
- 注释语法按语言：SQL 用 `--`；python 用 `#`；java/scala/kotlin 用 `//` 或 `/* */`。

### 2.2 四个标准字段（error 级：缺任一即阻断）

| 字段 | 含义 | 取值约定 |
|---|---|---|
| `@datasource` | 用了哪些数据源表 | 逗号分隔的表名（如 `sales.orders, sales.customers`） |
| `@engine` | 用什么引擎执行 | 枚举：`spark \| flink \| hive` |
| `@upstream` | 前置依赖任务/产物 | **工作区相对路径**（逗号分隔多个）；外部调度任务名可不带路径（跳过文件校验） |
| `@params` | 运行参数说明 | `名=含义` 列表（如 `dt=业务日期, hour=小时`） |

### 2.3 示例

SQL（`sqls/dwd/sales/dwd_orders_daily.sql`）：

```sql
-- @datasource: sales.orders, sales.customers
-- @engine: spark
-- @upstream: python/ods/sync_orders.py
-- @params: dt=业务日期
SELECT ...
```

Python（`python/ods/sync_orders.py`）：

```python
# @datasource: sales.orders
# @engine: flink
# @upstream: ods_sync_daily
# @params: dt=业务日期, hour=小时
...
```

Scala（`spark-app/src/main/scala/com/dataforge/dwd/DwdOrdersJob.scala`）：

```scala
/*
 * @datasource: sales.orders
 * @engine: spark
 * @upstream: python/ods/sync_orders.py
 * @params: dt=业务日期
 */
```

---

## 3. @upstream 依赖图校验

| 判定 | 级别 | 说明 |
|---|---|---|
| 声明路径不存在 | `E_UPSTREAM_MISSING`（error） | `@upstream` 中的工作区路径必须有对应文件 |
| 依赖成环（a→b→a，含自引用） | `E_UPSTREAM_CYCLE`（error） | 调度死锁；报错列出完整环链 |
| 值不含路径（外部调度任务名） | 跳过 | 如 `ods_sync_daily`，无法做文件级校验 |

---

## 4. 校验规则汇总（code-check）

| Issue Code | 级别 | 触发条件 |
|---|---|---|
| `E_CODE_PATH` | error | 路径越界/顶层前缀不在白名单/代码文件未落分层结构（code-write 抛出） |
| `E_CODE_HEADER_MISSING` | error | 代码头缺任一标准字段 |
| `E_CODE_HEADER_ENGINE` | error | `@engine` 不在枚举（spark\|flink\|hive） |
| `E_UPSTREAM_MISSING` | error | `@upstream` 声明的工作区路径不存在 |
| `E_UPSTREAM_CYCLE` | error | 依赖闭包内出现环 |
| `E_FILE_MISSING` / `E_FILE_EMPTY` | error | 校验的文件不存在/为空 |
| `E_SQL_NO_STATEMENT` / `E_SQL_DANGEROUS` | error | SQL 无可识别语句 / 含 DROP DATABASE、TRUNCATE TABLE（内嵌 SQL 同样检查） |
| `E_SQL_TABLE_LEAK` / `W_SQL_TABLE_LEAK` | error / warning | SQL 表引用越出表白名单（交接 expectedTables 后为 error） |
| `E_JOIN_KEY_NOT_IN_ONTOLOGY` / `W_JOIN_PAIR_UNMODELED` | error / warning | JOIN 键对与本体语义 JOIN 证据不匹配 / 表对未建模 |
| `E_PLAN_TABLE_NOT_IN_WHITELIST` / `E_PLAN_JOIN_KEY_NOT_IN_ONTOLOGY` / `W_PLAN_JOIN_PAIR_UNMODELED` | error / warning | 执行计划报告（plans/plan-report.json）越界/键不匹配/未建模 |
| `E_METRIC_NOT_DECLARED` | error | plan.metrics 中出现文档第 5 章没有的指标编码 |
| `E_TABLE_NOT_DECLARED` | error | code-plan 的 tables 越出白名单（expectedTables 已交接时） |

> warning 级不阻断（`ok` 仍为 true），error 级使 `code-check.ok=false`，状态机不推进，进入修复循环。

---

## 5. 与其他校验层的关系

| 层 | 机制 | 针对 |
|---|---|---|
| 结构/头注释（本文档） | 静态：目录 + 头注释 + 依赖图 | 全部代码文件 |
| 文档指纹 | `code-load-doc` sha256 vs `expectedDocHash` | 交接防篡改 |
| 表/字段 | 表白名单（发布版资产 ∪ 文档设计表）+ 指标编码对齐 | SQL 与 plan 声明 |
| 本体 | JOIN 键对 ↔ business-schema 语义 JOIN 证据 | SQL/内嵌 SQL |
| 执行计划 | `code-run-harness` + `code-plan-validate`（Spark logical plan JSON） | DataFrame/Table API（java/scala/python） |

静态提取是快检兜底；执行计划是 DataFrame API 的深检；两者共用同一套白名单与本体证据。

---

## 6. 演进方向

- `@datasource` 与 SQL 实际引用表交叉校验（声明 ≠ 引用时提示）；
- `@upstream` 产物 ↔ `@datasource` 一致性（上游的产出应是下游的数据源）；
- header 接入调度平台元数据（任务名注册表）做外部任务名校验；
- Flink 执行计划校验（`explain()` 文本解析）。
