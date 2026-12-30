# code-agent 编码规范（SQL / Spark / Flink）

**适用范围**：code-agent 在 `sql/`、`spark-app/`、`flink-app/` 下生成的代码与调度代码头。**code-agent 不生成 DDL 语句**（建表由其他流程负责）。

**约束级别**：**必须** = 交付前必须满足；**禁止** = 不得出现；**建议** = 默认遵循、有依据可偏离。

**与其他规范的关系**：本规范补充 code 模式的编码与代码头约束；指标/清洗/质检口径以数仓设计文档 2.2/2.3/2.4 为准，库表字段命名以 `compile_listBusinessDomains` 返回的 `namingRules` 为准，VDS 锚点协议保持不变。

---

## 1. 通用约定

1. **一表一文件**：一个目标表对应一个 ETL SQL 文件；质检 SQL 文件按需（有质检规则时）生成；禁止同表多文件；同文件多语句目标表必须落在 `@entity` 主目标表集合内（否则 `ETL_ENTITY_TARGET_MISMATCH`）。调度侧一个目标表对应一个 ETL 任务（quality 文件可按需作为独立任务）。**不生成 DDL（`CREATE` / `ALTER` / `DROP`）文件**。
2. **落位确定性**：ETL `sql/{engine}/{db}/{table}.sql`、质检 `sql/{engine}/{业务}_quality/{ruleCode}.sql`、`spark-app/src/main/{java|scala}/...`、`flink-app/src/main/{java|scala}/...`；由渲染器决定，LLM 与人工不得手改路径。
3. **引擎一致**：`@引擎` = 目录 `sql/{engine}` / 工程目录 = 目标表 `SourceEntity.payload.engine`；Java/Scala 仅 `spark-app → spark`、`flink-app → flink`。
4. **命名**：库名必须是 `design.tableMappings.database` 中的真实库名（形如 `{layer}_{domain}[_{env}]`，生产库以 `_prod` 结尾，如 `dwd_olist_prod`），禁止用层编码（`dwd`/`dws` 等）当库名；表名/字段名 snake_case，禁止类型/周期后缀（`_fact`/`_dim`/`_di`/`_df`/`_agg`/`_snap`），类型只通过元数据体现；禁止拼音混英文、保留字、无意义编号。
5. **参数化**：业务日期统一 `${dt}`（小时分区可加 `${hr}`），禁止写死日期/时间；文件中每个 `${变量}` 必须在代码头 `@程序参数` 声明且名称完全一致。
6. **口径不改写**：指标业务口径以设计文档 2.2 为准，指标时间语义（`-- @metric-time` 4 键）以 2.2 指标定义的时间绑定列为准；清洗动作/目标/版本/参数以 2.3 数据清洗的物理实现列为准；质检规则类型/目标/参数以 2.4 质检规则的物理实现列为准；跨表 join 键与基数以 2.1 表间关联为准；目标表列清单/主键/分区以目标表 DDL（`code_taskPackage.tableSchemas`）为准。口径缺失或冲突时报告缺口，禁止臆造列、公式、阈值或代理指标。
7. **幂等可重跑**：同一 `${dt}` 重跑结果一致；禁止 `now()` / `current_date()` / `rand()` / `uuid()` 等易变函数进入输出口径（除非设计明确要求且已参数化）。
8. **禁止占位交付**：提交文件中不得保留 `TODO`、`<grain_columns>`、`<output_alias>`、`<abnormal_condition>` 等占位符，不得保留调试语句（如 `LIMIT 10`）或注释掉的死代码。

---

## 2. SQL 规范（Hive / Spark SQL 为主）

### 2.1 文件结构与语句规范

- 锚点顺序：`-- @segment header`（`-- @publish`、`-- @entity`、`-- @note`）→ `-- @segment params` → `-- @segment main`；文件最顶部为调度代码头块注释（见第 4 节）。
- `main` 段中每个 ETL 文件允许**单条或多条** `INSERT OVERWRITE / INSERT INTO ... SELECT`（每条仍是单条 SELECT）；`INSERT OVERWRITE` → write_mode=OVERWRITE，`INSERT INTO` → APPEND；同一目标表允许多条 `INSERT INTO`（APPEND），但禁止多条 `INSERT OVERWRITE` 或 `OVERWRITE`/`INSERT INTO` 混用（后端报 `DEPENDENCY_MULTIPLE_PRODUCERS`）；多语句目标表必须位于 `@entity` 主目标表集合内（否则 `ETL_ENTITY_TARGET_MISMATCH`）；同一文件不得包含任何建表/改表 DDL 或 `UPDATE`/`DELETE`/`MERGE`/`TRUNCATE` 写操作。
- **显式列清单**：`INSERT` 的 `SELECT` 必须逐列列出，禁止 `SELECT *` 或 `t.*`；列顺序、列名、类型必须与目标表 DDL（`ddl/<engine>/<库>/<表>.sql` / `code_taskPackage.tableSchemas`）完全一致；表达式必须使用语义化别名 `AS <目标列名>`。
- **分区裁剪**：每个取数分支必须带分区条件（如 `WHERE dt = '${dt}'`；全量快照维表除外，但需设计文档声明口径）。禁止无分区条件的全表扫描。
- **谓词下推**：过滤条件尽量下沉到子查询或 `ON`（左连接中对右表的过滤必须写在 `ON`，写入 `WHERE` 会把左连接变成内连接）；禁止在分区列/关联键上套函数或隐式类型转换（如 `CAST(order_id AS STRING) = ...`、`substr(dt, 1, 6)`）。
- **类型与空值**：除法统一 `NULLIF(分母, 0)`；空值按口径用 `COALESCE` / `CASE` 显式处理；类型不一致必须显式 `CAST`；金额/计数保留精度，避免过早 `ROUND` 后再参与聚合。
- **聚合与排序**：`GROUP BY` 必须列出全部非聚合输出列（禁止依赖隐式分组）；`COUNT(DISTINCT)` 仅在口径明确要求时使用；高基数 `GROUP BY` 不得作为主查询分组（应在明细层预聚合）；大表禁止全局排序，取 TopN 用 `SORT BY ... LIMIT`（Hive）或 `DISTRIBUTE BY ... SORT BY ... LIMIT`，`ORDER BY` 仅允许配合 `LIMIT` 的小结果集（Hive 的 `ORDER BY ... LIMIT` 仍可能单 reducer 全排序）。
- **查询可读性**：复杂逻辑使用 `WITH` CTE 分层（建议 ≤ 3 层、单文件 ≤ 300 行）；表别名使用语义短名；关键字大小写统一；单 SQL 关联表建议 ≤ 5 张，超过或逻辑复杂时必须拆到 DWD/DWS 中间层，不堆在 ADS 作业中。
- **只读边界**：ETL 只允许写 `tableMappings` 声明的目标表；质检 SQL 只允许只读 `SELECT`；禁止 `UPDATE` / `DELETE` / `MERGE` / `TRUNCATE`，禁止任何 `CREATE` / `ALTER` / `DROP`。
- **锚点纪律**：`-- @cleaning`、`-- @metric`、`-- @metric-time`、`-- @metric-use`、`-- @quality` 按现有协议书写，`ruleCode` / `metricCode` / `type` / `action` / `target` / `version` / `params` / `@metric-time` 4 键必须来自设计文档对应章节（2.3 / 2.4 / 2.2 / 2.1 表间关联）；禁止旧 `-- @rule`、`-- @segment dq`、`-- @metric-binding:` 锚点；说明性注释统一 `-- @note`。

### 2.2 Join 规范：MapJoin 与 Broadcast Join

原则：**小维表广播、大表 shuffle、不确定不加 hint**。

| 场景 | Hive SQL | Spark SQL |
|---|---|---|
| 小维表/码表 join 事实表 | `SELECT /*+ MAPJOIN(dim) */ ...` | `SELECT /*+ BROADCAST(dim) */ ...` |
| 多个小维表 | `/*+ MAPJOIN(d1, d2) */`（≤ 3 张且合计阈值内） | `/*+ BROADCAST(d1, d2) */` |
| 大表 × 大表 | 不写广播 hint，走 shuffle join | 不写广播 hint，走 SortMergeJoin + AQE |
| FULL OUTER JOIN | 禁止 `MAPJOIN` | 禁止 `BROADCAST` |
| 大表倾斜 | `/*+ SKEWJOIN(a) */` 或加盐打散 | 开启 AQE 倾斜处理或加盐打散 |

- **强制广播/MapJoin 阈值**：仅用于**明确为维表/码表且单表大小 ≤ 100MB**（Hive 默认 `hive.mapjoin.smalltable.filesize=25MB`，Spark 默认 `spark.sql.autoBroadcastJoinThreshold=10MB`，以集群配置为准；超过 100MB 禁止强制广播）。
- 表大小未知、或事实表之间的关联：**禁止**写广播 hint，交由引擎自动判定或走 shuffle join。
- 多表广播合计大小不得超过约 200MB（默认上限，可按集群下调）；禁止对多个大表同时写广播 hint。
- **关联键**：两侧类型与语义一致；关联键不得套函数（避免无法广播/分区裁剪失效）；避免 NULL 关联键造成空值聚集（按口径过滤或 `COALESCE`）；`ON` 必须写全关联条件，禁止隐式或显式笛卡尔积（`CROSS JOIN` 仅允许小维表且行数可控、经过口径确认）。
- **写法**：hint 紧跟 `SELECT` 之后；Hive 用 `MAPJOIN`，Spark 统一用 `BROADCAST`（不混用方言）；先过滤/裁剪列再 join；维表去重后再 join，避免多对多放大；Spark DataFrame/Dataset 对应 `broadcast(df)`，阈值判定与 SQL 一致。

### 2.3 小文件治理（硬性）

**根因**：高基数字段分区、shuffle/reducer 数过多、逐条/小批写入、缺少文件合并。

**输出目标**：单个 `dt` 分区文件数原则 **≤ 64**（常规建议 ≤ 16），单文件大小 **128MB ~ 512MB**，禁止出现上千个小文件/分区。

**必须遵守**：

1. **分区键受控**：只允许写设计文档/目标表声明的分区列（默认 `dt`，小时级可加 `hr`）；禁止使用 `user_id`、`order_id`、`product_id`、时间戳等高基数字段做分区；禁止无界动态分区（多分区写入必须显式限制 `hive.exec.max.dynamic.partitions` 或仅按业务常量分区）。
2. **减少写入任务数并合并文件**：
   - Spark SQL（`@segment params` 段设置，仅当前会话生效）：
     ```sql
     SET spark.sql.adaptive.enabled=true;
     SET spark.sql.adaptive.coalescePartitions.enabled=true;
     SET spark.sql.adaptive.advisoryPartitionSizeInBytes=128m;
     SET spark.sql.shuffle.partitions=64;
     ```
     `shuffle.partitions` 按数据量取 8 ~ 200（小作业 8 ~ 32，常规 64，大规模 128 ~ 200），禁止一律保留默认 200 产生大量小文件。
   - Hive SQL（`@segment params` 段设置）：
     ```sql
     SET hive.merge.mapfiles=true;
     SET hive.merge.mapredfiles=true;
     SET hive.merge.size.per.task=256000000;
     SET hive.merge.smallfiles.avgsize=16000000;
     SET hive.exec.reducers.bytes.per.reducer=256000000;
     ```
     同时控制 reducer 数量，避免默认过多 reducer。
   - 动态多分区写入时，Hive 还需开启：
     ```sql
     SET hive.exec.dynamic.partition=true;
     SET hive.exec.dynamic.partition.mode=nonstrict;
     ```
     并限制 `hive.exec.max.dynamic.partitions`；静态单分区写入不得因多分区参数放宽而滥用动态分区。
   - 其他引擎（Doris / StarRocks / ClickHouse 等）：不得套用 Hive/Spark 的 `SET` 参数，按引擎自身批量写入与 compaction 机制执行；禁止单条小批写入。
3. **控制输出文件数**：
   - **静态单分区写入**（`PARTITION (dt = '${dt}')`）：`dt` 是常量，**禁止** `DISTRIBUTE BY dt`（会退化为单 reducer/单文件）；应按受控分桶控制文件数，例如 `DISTRIBUTE BY pmod(abs(hash(coalesce(<高基数键>, ''))), N)`（N 由数据量与目标文件大小反推，常见 16 ~ 64）；数据量很小（≤ 64MB）时可依赖 merge/AQE 收敛。
   - **动态多分区写入**（一次写多个 `dt` 分区）：才使用 `DISTRIBUTE BY dt` 按分区收敛文件；禁止用 `SORT BY` 代替分区/分桶控制文件数。
   - **禁止**大表使用 `ORDER BY`（全局单 reducer）、`repartition(1)`、`COALESCE(1)`；仅当结果集确认 ≤ 10MB 时才允许 `COALESCE(1)` 合并小文件。
   - Spark DataFrame 写出使用 `.partitionBy("dt")`，按数据量与目标文件大小反推 `coalesce(n)` / `repartition(n)`；禁止固定 `coalesce(1)`；Spark 3 在动态分区覆盖/DataFrame 覆盖场景开启 `spark.sql.sources.partitionOverwriteMode=dynamic`（静态 `INSERT OVERWRITE ... PARTITION (dt = '${dt}')` 本身只覆盖该分区）。
4. **空分区与重写控制**：`WHERE` 保证无数据日期不落空目录；禁止每天 `INSERT OVERWRITE` 重写历史分区（按 `${dt}` 仅写当日或设计声明的窗口分区）。
5. **存量小文件治理**：通过独立治理脚本/命令处理（`ALTER TABLE ... CONCATENATE` 仅支持 ORC/RCFile，不支持 Parquet；Parquet/其他引擎使用覆写重写或 `OPTIMIZE`/compaction），不写入每日 ETL 主文件，不在每日调度内全表重刷。

### 2.4 质检 SQL 补充

- 质检 SQL 必须带 `${dt}` 分区过滤、只读；`ruleCode` / `ruleType` / `metricRef` 来自设计 2.4；不得在质检 SQL 中写 `SET`。
- 条件含 `OR` 时必须整体加括号，避免 `AND` 优先级导致全分区扫描：统一写 `WHERE dt = '${dt}' AND (<规则条件>)`；例如 `NOT_NULL` 写为 `WHERE dt = '${dt}' AND (col IS NULL OR TRIM(col) = '')`。
- `PRIMARY_KEY_UNIQUE` 用 `GROUP BY <key_columns> HAVING COUNT(*) > 1`，输出列名允许为 `duplicate_cnt`（与沙箱确定性评估一致）；其余类型统一输出 `COUNT(*) AS abnormal_cnt`。
- 字段比较必须类型匹配（禁止隐式转换全表扫描）；不得使用代理指标或改写规则阈值。
- 当前模板质检 SQL 尚未包含 `${dt}` 过滤，属于待改造项（见第 6 节）。

---

## 3. Spark / Flink Java / Scala 工程与分包规范

### 3.1 工程与包名硬约束

- `spark-app/` 与 `flink-app/` 是两个独立 Maven 工程：Spark 任务只放 `spark-app`，Flink 任务只放 `flink-app`；源码目录为 `src/main/java` / `src/main/scala`；配置文件放 `src/main/resources`（禁止放密码、Token、密钥）。
- **所有 Java/Scala 源文件 `package` 必须以 `com.dataforge.<layer>` 开头**（`layer ∈ ods|dwd|dws|dim|ads`），之后允许合法子包；**禁止** `com.dataforge.job.*`、`com.dataforge.common.*`、`com.dataforge.util.*`、`com.example.*`（第三段不是分层，提交调度闸门会直接拦截）。
- 包路径与目录路径一致，文件名与顶层 public 类名一致；遵守工程实际 `pom` 的 source/target 版本（当前仓库无 pom 模板时以工程实际为准），不引入 pom 之外的新依赖（确需新增须先评审）。
- 同一工程可混编 Java/Scala，但同一功能不混写风格；新增代码优先沿用工程现有语言风格。
- **闸门能力边界**：提交调度闸门当前只强制校验 `package` 第三段为合法分层；包内层与路径分层一致、package 与目录一致、入口类唯一性/命名、`main` 唯一性等尚未自动校验（见第 6 节）。
- 说明：`dsh-agent` 的 `LAYERS` 含 `dqc`/`tmp`，但包名闸门只放行 `ods/dwd/dws/dim/ads`；若目标表为 `dqc`/`tmp`，JVM 作业当前会被闸门拦截，需先扩展闸门。

### 3.2 分包规范（按需、默认精简）

以 `com.dataforge.<layer>.<domain>` 为业务域根包。**不预建 `.transform` / `.connector` / `.model` / `.config` / `.udf` 等子包**，默认只需要 2 个包：

| 子包 | 职责 | 允许内容 | 禁止 |
|---|---|---|---|
| `.job` | 调度任务入口 | 每个任务一个含 `main` 的入口类；参数解析、执行编排 | 多个任务入口、无关工具方法 |
| `.util` | **常用工具包** | 时间/日期、JSON、字符串、校验、序列化、集合等纯函数、无状态工具 | 有状态、外部 I/O、业务口径 SQL；每个任务复制一份工具类 |

按需增设（**只有出现复用才建包，避免空包与过早抽象**）：

| 触发条件 | 子包 | 职责 |
|---|---|---|
| ≥ 2 个作业共用同一段数据转换（如金额标准化、有效订单过滤、维度关联/派生字段） | `.transform` | 共享数据转换（Spark Dataset/DataFrame / Flink 算子），无状态、可单测 |
| ≥ 2 个作业共用同一套读写/序列化封装 | `.connector` | 公共 Source/Sink 封装（Kafka/Hive/JDBC/File） |
| 需要独立的 Pojo/case class/事件 schema | `.model` | 数据模型 |
| 需要独立参数/配置类 | `.config` | 参数解析、环境/资源常量（禁止密码、硬编码生产路径或日期） |
| 存在自定义函数且需要复用或有独立复杂度 | `.udf` | UDF/UDAF/UDTF（仅内置函数无法表达时） |

- **常用工具放哪里**：默认放域级 `com.dataforge.<layer>.<domain>.util`；仅在同一层多个域共用时才上提到 `com.dataforge.<layer>.util`。跨层复用优先 `import` 已有工具包，不重复实现；不得新建 `com.dataforge.common.util` 这类第三段非分层的非法包名。工具类必须无状态、线程安全、无 I/O；需要访问外部系统的封装放到 `.connector` 或由参数注入。
- **共享数据转换**：可能被多个作业共用（例如统一的金额/时间标准化、有效订单过滤、维度关联或派生字段），此类逻辑一旦出现 **≥ 2 个作业复用**，必须抽到 `.transform`（或 `.util`）共享包，禁止在各 `job` 中复制粘贴；只有单个作业使用的转换直接写在入口类私有方法或同文件内，不提前抽包。
- 共享转换/工具必须无状态、无隐藏 I/O、可单元测试；需要外部配置时通过参数传入。
- 目录示例（默认最小结构；有复用再扩展）：

```text
spark-app/src/main/scala/com/dataforge/dwd/olist/
  ├── job/OlistOrderDetailDJob.scala       // 入口（含 main）
  ├── transform/OrderCleanTransform.scala  // 可选：≥2 个作业共用时才建
  └── util/DateUtil.scala                  // 常用工具
```

- Flink 工程同构：`flink-app/src/main/{java|scala}/com/dataforge/<layer>/<domain>/{job,util,...}`，其余子包按需增设。

### 3.3 一个类一个任务（硬性）

- **一个调度任务 = 一个入口类（含 `main`）**。禁止一个入口类承载多个独立调度任务，也禁止一个调度任务拆成多个带 `main` 的入口类；辅助类/共享类（`.transform` / `.util` 等）不得声明任务入口 `main`。
- **入口类必须包含合法 `package`（与目录一致）与 `main` 方法，且类名与文件名一致**。
- **入口类命名**：目标表名转大驼峰 + `Job`（如 `dwd_olist_order_detail_d` → `OlistOrderDetailDJob`）；类名/文件名必须稳定，因为会进入调度任务名（`{项目编码}_{中段}_{环境}_{类名|SQL文件名}`）。
- 同一业务域下的多张目标表必须各有独立入口类与独立文件，禁止按域+用途命名复用（如一个 `OlistEtl` 覆盖多张表）。
- 入口类只做编排（建议 ≤ 150 行）：读取 `@程序参数` 对应实参 → 构建执行环境 → 调共享转换/算子 → 写出；超过 300 行必须拆分。
- Java 每个文件一个 public 类；Scala 允许 companion object 与 class 同文件，但同一文件不得包含多个入口类。
- **模板差距提示**：当前 `code_scaffold` 的 JVM 模板仍按 `<Domain><Purpose>` 命名且类体为 `public class Main { /* TODO */ }`（无 `package`/`main`），属于待改造项（见第 6 节）；code-agent 交付前必须按本节规范补齐 `package`、`main` 与类/文件命名。

### 3.4 Spark 作业规范（Java / Scala）

- **SparkSession**：`SparkSession.builder().appName(<任务名>)`；作业代码不得硬编码 master/deployMode（如 `local[*]`），由调度任务参数决定（当前 SPARK 任务提交默认 `client`，以平台调度参数为准）；整个作业只创建一个 Session。
- **Join**：小维表用 `broadcast(df)` 或 SQL `/*+ BROADCAST(t) */`，阈值与 2.2 一致（≤ 100MB 强制，未知或大表走 shuffle join，FULL OUTER 禁止广播）；避免事实表之间强制广播。
- **小文件**：写出使用 `.mode(SaveMode.Overwrite).partitionBy("dt")`，按数据量与目标文件大小（128MB ~ 512MB）设置 `coalesce(n)` / `repartition(n)`，单 `dt` 分区文件数 ≤ 64；禁止大表 `coalesce(1)`；动态分区/DataFrame 覆盖开启 `spark.sql.sources.partitionOverwriteMode=dynamic`；禁止 `limit()` 截断 ETL 结果。
- **性能稳定**：开启 AQE 与倾斜 join 处理（`spark.sql.adaptive.enabled`、`spark.sql.adaptive.skewJoin.enabled`）；`spark.sql.shuffle.partitions` 通过配置设置；`persist` 仅在多次复用时使用并及时 `unpersist`；血缘很深时使用 `checkpoint`；禁止 `collect()` 拉大表到 driver（仅小维表或确认 ≤ 10MB 的小结果可广播收集）；优先内置函数与 Dataset API，避免直接使用 RDD API。
- **UDF**：仅内置函数无法表达时使用；优先写入口类私有函数，出现 ≥ 2 个作业复用或有独立复杂度时抽到 `.udf` 包。
- **空值与精度**：Scala 用 `Option` / 模式匹配处理空值，Java 显式判空；字符串统一 UTF-8；金额/计数使用 `Decimal` / `BigDecimal`，禁止浮点误差进入财务口径。
- **日志与异常**：使用 slf4j Logger，禁止 `println` / `printStackTrace`；禁止空 `catch` 吞异常，失败日志必须带目标表、`dt`、阶段上下文并快速失败；禁止用 `System.exit` 作为正常流程退出。
- **幂等**：按 `${dt}` 分区覆盖写，重跑结果一致；业务口径不得依赖 `current_timestamp()`（审计字段可用写入时间）。

### 3.5 Flink 作业规范（Java / Scala）

- **入口**：一个 main；`StreamExecutionEnvironment` 的并行度、checkpoint 间隔、state backend、重启策略均由 `@程序参数` / 配置传入，禁止硬编码；生产默认开启 checkpoint（建议间隔 1 ~ 5 分钟）并配置可靠的状态存储路径。
- **时间语义**：显式设置 EventTime 与 Watermark（按乱序容忍度配置）；窗口/状态按事件时间与 `${dt}` 对齐；禁止用系统当前时间做业务口径。
- **状态管理**：Keyed State 必须设置 TTL（防止无限膨胀）；禁止使用非线程安全的静态可变状态。
- **广播状态**：Flink 广播状态仅用于可完整载入 TaskManager 内存的小维表（通常 ≤ 数十 MB，按 `并行度 × TM 内存` 评估），**不套用 Spark 的 100MB 广播阈值**。
- **一致性与幂等**：按语义配置 exactly-once / at-least-once；Sink 必须幂等（Kafka 事务/幂等 producer、Hive/JDBC 按分区覆盖或唯一键 upsert）；禁止先提交 offset 再写 Sink；失败必须可重放。
- **连接配置**：Kafka bootstrap、topic、group.id、认证信息等来自配置（`.config` 或参数）/ 环境变量，禁止硬编码；消费并行度建议 ≤ topic 分区数（超出分区数的子任务会空闲，关注重平衡）；反压与超时参数显式配置。
- **资源与日志**：slf4j Logger，禁止 `println`；显式关闭客户端连接；热点 key 通过加盐 / `rebalance()` 或两阶段聚合打散；HDFS 写出按 checkpoint 间隔与文件大小滚动，避免每个 checkpoint 产生大量小文件。

### 3.6 通用编码规范

- 注释只解释非显然逻辑；禁止提交注释掉的死代码、调试代码、TODO/FIXME 占位。
- 无魔法数字与硬编码路径：库名、表名、阈值、topic、路径走配置或设计模型；密码/Token 不得进入代码仓库。
- 时间处理使用线程安全 API（`DateTimeFormatter`），时间口径以设计文档 2.2 时间绑定列与分区参数为准。
- 只改必要范围：不顺手重构无关类、不改公共接口签名；新增公共 API 必须说明调用方。

---

## 4. 代码头规范（v2，已去除 `@数仓`）

### 4.1 格式要求

- 代码头必须是文件**最顶部**的**块注释** `/* ... */`（SQL / Java / Scala 统一），一行一个字段 `* @字段: 值`；Python 不在本规范范围，不得使用 `/* ... */`（Python 应使用 `#` 行注释头）。不再使用行注释 `-- @xxx:` 作为调度代码头（VDS 锚点段除外，见 4.3）。
- 字段顺序固定，缺一不可（无值写 `无`）：**`@备注` → `@引擎` → `@依赖` → `@程序参数` → `@数据源`**。
- **`@数仓` 已从代码头移除**：不得再生成、填写；历史文件中的 `@数仓: ...` 行迁移时直接删除（解析器忽略未知字段）。
- 兼容期说明：旧行注释代码头仍会被解析器识别为 `style: 'line'`，校验阶段应提示迁移到块注释头。

### 4.2 字段定义

| 字段 | 必填 | 取值规则 | 示例 |
|---|---|---|---|
| `@备注` | 是 | 单行说明目标表、用途与口径来源；不含换行/控制字符；不得以 `@` 或注释符开头 | `目标表 dwd_olist_prod.dwd_olist_order_detail_d：有效订单明细事实（口径来源：设计文档 2.2/2.3）` |
| `@引擎` | 是 | 封闭枚举：`hive` / `spark` / `flink` / `doris` / `starrocks` / `clickhouse` / `mysql` / `pg`；必须与落位目录 `sql/{engine}`、工程目录、目标表 `SourceEntity.payload.engine` 一致；`spark-app→spark`、`flink-app→flink`；提交调度闸门（`schedule/gate.ts`）与提交门禁会校验与落位目录/工程一致 | `hive` |
| `@依赖` | 是 | 前置任务列表，格式 `{调度项目名或项目编码}.{完整任务名}`，逗号分隔；无依赖写 `无`。完整任务名按 `{项目编码}_{中段}_{环境}_{类名或SQL文件名}`；缺部署环境上下文时按 `{项目编码}.{作业名}` 输出（调度提交时按所选部署环境解析为完整任务名）；跨项目必须带 `{调度项目}.` 前缀；依赖必须真实存在且无环；优先由上游表来源（`tableMappings.sources` / 血缘）推导，`code_scaffold` 的骨架与返回值 `dependencies` 为权威结果 | `olist_project.olist_ods_daily_prod_ods_olist_order_sync` |
| `@程序参数` | 是 | 运行期参数声明，`--key value` 列表；时间类参数写 `--dt ${dt}`，变量名与 SQL/代码引用完全一致；所有 `${变量}` 必须声明，禁止声明未使用的 `${变量}`；固定常量参数可写（如 `--mode overwrite`）；禁止写死业务日期；无参数写 `无`。提交调度时平台将 `--dt ${dt}` / `--hr ${hr}` 映射为调度内置时间变量（`$[yyyyMMdd]` / `$[HH]`）并写入 Spark/Flink `mainArgs` 或 SQL `localParams`；无法映射的变量保留 `${变量}` 并给出提示，需在调度任务参数中人工对齐 | `--dt ${dt} --env ${env}` |
| `@数据源` | SQL 必填；Java/Scala 无外部直连写 `无` | 调度系统中已注册的**数据源名称**（与 DS 数据源 name 完全一致），不能写类型/ID/连接串；**名称不得包含空白字符**（调度侧按非空白串匹配）；SQL 任务必须能据此自动选中数据源 | `olist_hive_prod` |

补充：

- 依赖只描述真实上游任务：DWD 依赖 ODS 同步任务，DWS/ADS 依赖 DWD/DWS；不得自依赖或成环。
- `@程序参数` 声明的变量必须覆盖全文所有 `${...}`（含 `${dt}`、`${hr}`、`${env}` 等）；不得出现未声明变量，也不得声明未使用的 `${变量}`。SQL 中的 `${dt}` 由调度侧变量替换；Java/Scala 的 `--dt ${dt}` 表示同名运行参数，由 `main` 解析实参获取。
- **任务类型以落位/扩展名闸门为准**：`.sql → SQL`、`spark-app → SPARK`、`flink-app → FLINK`；`@引擎` 不参与任务类型判定，但会在提交调度闸门校验与落位目录/工程一致；`@数据源` 用于调度弹窗自动选源。

### 4.3 与 VDS 锚点共存

调度代码头（块注释）在最前，其后紧接 VDS 锚点行注释，保持现有协议：

```sql
/*
 * @备注: 目标表 dwd_olist_prod.dwd_olist_order_detail_d：有效订单明细事实（口径来源：设计文档 2.2/2.3）
 * @引擎: hive
 * @依赖: olist_project.olist_ods_daily_prod_ods_olist_order_sync
 * @程序参数: --dt ${dt}
 * @数据源: olist_hive_prod
 */
-- @segment header
-- @publish: 12
-- @entity: dwd_olist_prod.dwd_olist_order_detail_d（dwd）
-- @note: 订单明细事实加工（清洗锚点见 main 段）
-- @segment params
SET hive.merge.mapfiles=true;
-- @segment main
INSERT OVERWRITE TABLE dwd_olist_prod.dwd_olist_order_detail_d PARTITION (dt = '${dt}')
SELECT ...
FROM ...
WHERE dt = '${dt}'
DISTRIBUTE BY pmod(abs(hash(coalesce(order_id, ''))), 16);
```

Java / Scala 示例：

```java
/*
 * @备注: 目标表 dws_olist_prod.dws_olist_trade_d：交易域日汇总
 * @引擎: spark
 * @依赖: olist_project.olist_dwd_olist_prod_OlistOrderDetailDJob
 * @程序参数: --dt ${dt} --env ${env}
 * @数据源: 无
 */
// @segment header
// @publish: 12
// @entity: dws_olist_prod.dws_olist_trade_d（dws）
```

一致性硬要求：

- `@引擎`、代码路径、目标表引擎三者一致；
- `@publish` 等于会话钉定发布版本；`@entity` 的库.表与层码等于 `design.tableMappings`；
- `@程序参数` 覆盖文件中全部 `${变量}`；`@依赖` 指向的任务存在且无环；`@数据源` 与调度系统数据源名称一致且无空白字符。

---

## 5. 提交前自查清单

| 类别 | 检查项（全部满足才可提交） |
|---|---|
| 代码头 | 块注释在最顶部（Python 不适用此规范）；5 字段齐全且顺序正确；**无 `@数仓`**；无行注释头替代块头 |
| 调度属性 | `@引擎`/路径/表引擎一致；`@数据源` 为已注册精确名称且无空白（SQL 必填）；`@依赖` 无环且指向真实上游完整任务名；`@程序参数` 覆盖全部 `${}` 且无多余变量声明，调度任务参数已人工对应 |
| 文件结构 | 一表一 ETL SQL（质检 SQL 按需）；**不生成任何 DDL 语句/文件**；允许单文件多语句 `INSERT OVERWRITE`/`INSERT INTO`（同目标多 APPEND 允许，多 OVERWRITE 或混用禁止；多语句目标须在 `@entity` 内）；显式列清单无 `SELECT *`；分区过滤 `dt = '${dt}'` |
| Join | 仅小维表（≤ 100MB）使用 `MAPJOIN` / `BROADCAST`；大表或大小未知不写广播 hint；`FULL OUTER` 不广播；关联键同类型且无函数包裹；无笛卡尔积 |
| 小文件 | Spark 开 AQE + 合理 `shuffle.partitions`；Hive 开 merge 参数并控制 reducer；静态单分区用 `pmod(abs(hash(...)), N)` 控文件数、动态多分区才用 `DISTRIBUTE BY dt`；无大表 `ORDER BY` 无 LIMIT、无 `repartition(1)` / `COALESCE(1)`；单分区文件数 ≤ 64、单文件 128MB ~ 512MB |
| 质检 SQL | 只读、带 `dt = '${dt}'` 过滤且 OR 条件整体加括号；输出 `abnormal_cnt`（`PRIMARY_KEY_UNIQUE` 允许 `duplicate_cnt`）；`ruleCode/type/metricRef` 与设计 2.4 一致；无 `SET` |
| Java / Scala | package 以 `com.dataforge.<layer>` 开头；默认 `.job` + `.util`（域级），共享转换/连接器/模型等按复用需要增包（不预建空包）；工具在 `.util` 且纯函数无状态；一个入口类一个 `main`/一个调度任务，命名 `<TablePascal>Job`，含 `package` 且类名与文件名一致；辅助类无 `main`；无硬编码路径/密码/日期；Logger 日志；幂等可重跑 |
| 占位与口径 | 无 TODO / `<...>` 占位符、无调试语句、无注释死代码；口径/清洗/质检/指标编码全部来自设计文档，无臆造 |

> 说明：可由确定性检查落地的项（代码头字段与变量声明、禁止 `@数仓`、包名与入口类唯一性、`SELECT *`、`ORDER BY` 无 `LIMIT`、分区键、广播 hint 语法、列与目标表 schema 对齐等）建议后续接入提交门禁自动校验；其余由 code-agent 生成时遵守并由三绿门样例执行共同保证。

---

## 6. 落地改造与现状差距（待实现清单）

以下为规范落地前需要同步改造的代码/模板/提示词差距，按优先级排列：

1. **JVM 模板改造（P0）**：当前 `templates.ts` 的 Spark/Flink 落位为 `{framework}-app/src/main/{lang}/com/dataforge/{layer}/{Domain}{Purpose}.{java|scala}`，类体为 `public class Main { /* TODO */ }` 且无 `package`/`main`；同一层+域+用途的多张表会映射到同一文件并因已存在而跳过。需改为按目标表命名 `com/dataforge/{layer}/{domain}/job/{TablePascal}Job.{java|scala}`，生成合法 `package`、类名与文件名一致、含 `main` 入口。
2. **代码头接入 code-agent（P0）**：`code_scaffold`/`renderSkeleton` 尚未在文件顶部输出 5 字段块注释头；`CODE_SYSTEM_PROMPT` 未包含第 4 节代码头要求；VDS 提交门禁不解析/不校验代码头。需在模板最顶部生成块头、在 code 提示词补充摘要，并将代码头校验接入提交门禁（或明确由平台调度侧校验）。
3. **静态 lint 兼容块注释（P0）**：`sandbox.ts` 的 `staticLint` 按行做引号/括号配平，不识别 `/* ... */`；块头字段值中的 ASCII 括号或单引号会被误判为未闭合，导致 dry-run 失败。块头落地前需让 `staticLint` 跳过 `/* ... */` 区块（或规范字段值禁止 ASCII 引号/括号，但建议改 lint）。
4. **去除 DDL 交付要求（P0）**：code-agent 不再生成 DDL；需清理 `code` 提示词中的 DDL 纪律、模板/落位中的 `ddl/` 目录约定，以及提交门禁/清单中针对 DDL 的检查项。
5. **目录口径对齐（P0）**：code-agent 工作区与模板使用 `sql/{engine}/...`，而 theia-ext 调度闸门 `CODE_AREAS` 目前只认 `sqls/`、`python/`、`spark-app/`、`flink-app/`，且 `name-rules` 中段按 `sqls/` 推导；`sql/` 会被判 `outsideArea` 无法提交调度。需在闸门增补 `sql` 代码区或统一目录口径，并同步命名中段规则。
6. **`@程序参数` / `@引擎` 消费链路（P1）**：`parseFileHeader` 解析出的 `programArgs`、`engine` 目前无消费方（注释提到的 `programArgs.ts` 不存在）；调度 `mainArgs` 为表单手填，任务类型由扩展名+目录决定。需实现 `@程序参数` → `mainArgs` / 内置时间变量映射，并把 `@引擎` 纳入一致性校验。
7. **质检模板补充分区过滤（P1）**：`templates.ts` 生成的质检 SQL 目前无 `${dt}` 过滤，且 `PRIMARY_KEY_UNIQUE` 输出 `duplicate_cnt`；需补 `${dt}` 过滤并确保 OR 条件整体加括号；允许输出列名按类型区分（`abnormal_cnt` / `duplicate_cnt`）。
8. **Python 代码头生成（P1）**：`theia-ext` 的 `getSupportedLang` 包含 `.py`，`generateFileHeader` 统一输出 `/* ... */`，对 Python 非法；应排除 `.py` 或改为 `#` 行注释头。
9. **闸门未覆盖校验项（P1）**：`package` 层与路径层一致、`package` 与目录一致、入口类唯一/命名、`main` 唯一、类名与文件名一致、`@程序参数` 覆盖全部 `${}`、`SELECT *`、禁用 `ORDER BY`、分区键合法性、广播 hint 语法等目前均未自动校验，建议后续接入提交门禁。
10. **`@依赖` 完整任务名（P1）**：调度侧当前支持同目录叶子名兜底，但规范统一要求完整任务名 `{项目编码}_{中段}_{环境}_{类名或SQL文件名}`；跨项目必须带 `{调度项目}.` 前缀，草稿与提交校验应按完整名匹配。
