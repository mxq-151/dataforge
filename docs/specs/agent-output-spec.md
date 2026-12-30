# 各 Agent 输出物规范

本文规定 DataForge 中各 Agent 的**输出物类型、落盘路径、文件格式与门禁要求**，用于保证设计、代码与问数三段产出彼此对齐。Agent 入口与任务对应关系见 [quickstart.md](../tutorials/quickstart.md)，指标口径变更示例见 [优势实证 Demo](../advantages/demo-metric-writeback.md)。

## 总览

| Agent | 工作台入口 | 输出物 | 落地位置 | 门禁 / 发布 |
|---|---|---|---|---|
| docs-agent（数仓设计） | 开发助手 → 数仓设计 | 数仓设计文档、目标表 DDL | `docs/<域>/<域>_数仓设计.md`、`ddl/<engine>/<库名>/<表名>.sql` | `docs_designDoc validate / finalize`；语义规约由用户手动右键「回写语义规约」 |
| code-agent（数据开发） | 开发助手 → 数据开发 | ETL SQL、质检 SQL、Java/Scala 代码 | `sql/{engine}/...`、`spark-app/`、`flink-app/` | 静态 lint + 语料 dry-run + 验证记录 + `vds_commitCodeVersion` |
| data-agent（智能问数） | 数据探索 → 智能问数 | 固定六段问数卡、只读 SQL | 仅对话输出，不落盘业务文件 | `data_run_sql` 内置 SQL 校验门禁 |
| analyze（事后分析） | 工具调用 | 指标集、分析报告、回放 fork 计划 | 仅工具返回，不参与文档/代码 run | 无业务写面 |

---

## 一、docs-agent 输出物

### 1.1 数仓设计文档（唯一持久事实源）

- **路径**：`docs/<域>/<域>_数仓设计.md`，单文档，禁止在 `docs/` 下创建第二份设计文档；先由 `docs_scaffold kind=design` 生成骨架。
- **结构**：固定两部分、章节编号 `1.1~1.7` 与 `2.1~2.7`，不得增删或改号；模型按需从 Markdown 解析，不落 JSON 模型副本，人改与 AI 按模块审查 / 按行修订走同一路径。

| 部分 | 章节 | 内容与格式 |
|---|---|---|
| 1. 分析需求 | 1.1~1.7 | 业务语言、面向业务方；禁止物理分层、物理表名、引擎、字段类型、SQL、字段级实现或资产 ID。1.4 使用方式、1.5 验收标准、1.7 待确认问题索引由 `docs_designDoc` 写入 / 投影；1.1 业务背景与目标、1.2 数据现状与数据探索、1.3 业务域与主题划分、1.6 时效、口径与假设自由叙述；不再建指标/清洗/质检表格 |
| 2. 数仓设计 | 2.1 | 数仓分层 + 「物理表映射」表（映射编码 \| 交付对象 \| 分层 \| 物理表（库.表）\| 粒度 \| 引擎 \| 物化指标 \| 来源；dws/ads 的 sources 必填）+ 「表间关联」表（关联编码 \| 左表 \| 左字段 \| 右表 \| 右字段 \| 基数 \| 备注；基数 1:1/1:N/N:1/N:M）；可选粒度词典块；说明性章节，后端不解析 |
| | 2.2 | 指标定义：单表固定 21 列（指标编码、指标名称、指标别名、业务域/主题、业务定义、单位、统计粒度、来源表、目标表、可加性、指标方向、舍入精度、可下钻维度、下钻路径、负责人、备注、时间字段、时间粒度、时间角色、必选过滤、时间备注）；仅存在多来源 `sourceSpec` 或窗口派生指标时在表尾追加「派生方式、窗口规格」两列扩为 23 列；时间绑定列与 `-- @metric-time` 4 键一一对应 |
| | 2.3 | 数据清洗：单表固定 12 列（规则编码、规则名称、业务含义、异常处理说明、负责人、备注、源表、目标表、动作、目标、版本、参数）；后 6 列为清洗物理实现列，动作/目标/版本/参数是 `-- @cleaning` 锚点的权威来源 |
| | 2.4 | 质检规则：单表固定 14 列（规则编码、规则名称、业务含义、严重级别、处置动作、触发方式、验收标准、metricRef、负责人、备注、规则类型、目标表、目标字段、参数）；后 4 列为质检物理实现列，规则类型与 `-- @quality type=` 一致，参数是检查 SQL 条件阈值的权威来源 |
| | 2.5 | 值域定义：单表固定 8 列（值域编码、值域名称、值类型、值域来源、枚举值、引用表、引用字段、备注） |
| | 2.6 / 2.7 | 字段层级（子字段、父字段、备注）、字段别名（字段、字段别名、备注）；字段引用统一「库.表.列」三段式 |

- **通用写法约束**：2.2~2.7 每节只允许一张表；可选单元格未声明一律留空，禁止写「—」「-」「无」；2.2 / 2.3 / 2.4 的备注必填；指标编码、规则编码、值域编码统一 `^[a-z][a-z0-9_]*$`，与 SQL 锚点编码一致。
- **门禁**：写入后统一 `docs_designDoc operation=validate`，收尾执行一次 `finalize`；本地 preflight 与后端语料 dry-run 存在阻断级错误时拒绝定稿，基于上一版本快照的「静默改口径」只给告警不阻断。

### 1.2 目标表 DDL

- **路径**：`ddl/<engine>/<库名>/<表名>.sql`。`<engine>` 只取存储引擎 `hive / doris / starrocks / clickhouse / mysql / pg`（Flink/Spark 是计算引擎，不作为 DDL 目录）；库目录取 `tableMappings[].database` / `@entity` 的库名。
- **文件规则**：一表一文件、文件名 = 表名、每文件仅一条 `CREATE TABLE`；文件头必须带 `-- @entity: <库>.<表>` 与 `-- @layer: <层>`；同一张表只写一种引擎，不得跨文件 / 跨引擎重复建表，不得覆盖源表 `*_ods.sql`。
- **引擎结构**：Hive 用 `TBLPROPERTIES` + `PARTITIONED BY (dt STRING)` + `STORED AS PARQUET`；Doris / StarRocks 用键模型 + `PROPERTIES`（`ENGINE=OLAP` + `DISTRIBUTED BY HASH`）；ClickHouse 用 `MergeTree + ORDER BY + COMMENT JSON`；MySQL / PG 用原生 `PRIMARY KEY / FOREIGN KEY` + 表 `COMMENT JSON`（PG 用 `COMMENT ON TABLE ... IS JSON`）。`table_type` 按层取 `dim→dim`、`dwd→fact`、`dws·ads→other`。
- **强制门禁**：2.1 中所有非 ODS 表映射必须在工作区存在对应目标表 DDL（`mapping-table-without-artifact` 为 error）；目标表列清单、主键、分区键以 DDL 为准，`code_taskPackage.tableSchemas` 会返回解析结果。

### 1.3 版本与语义规约边界

- 受管写入追加 VDS 版本快照，保留行级 provenance、user 行保护与回滚能力。
- 语义规约回写由用户在文档右键「回写语义规约」手动触发，提交设计文档 + DDL/SQL 语料快照，后端生成**待审批草稿**；Agent 不自动写入、不执行审批与全局发布。

---

## 二、code-agent 输出物

### 2.1 文件路径（由确定性渲染器决定，Agent 不选路径）

| 产物 | 路径 | 关键约束 |
|---|---|---|
| ETL SQL | `sql/{engine}/{db}/<目标表名>.sql` | 一目标表一文件；`{db}` 必须与 `@entity` 数据库 / `tableMappings.database` 一致（错库报 `SQL_PATH_MISMATCH`）；表名层前缀、`@entity` 表名层前缀、`@layer` 与 `tableMappings.layer` 一致（错层报 `SQL_LAYER_MISMATCH`）；不再接受旧式 `sql/{engine}/{layer}/` 分层目录 |
| 质检 SQL | `sql/{engine}/{业务}_quality/<ruleCode>.sql` | 文件名 = 规则编码；只读单条 `SELECT`，必须带 `dt = '${dt}'` 过滤且 `OR` 条件整体加括号；恰好输出一列，别名只能是 `abnormal_cnt / abnormal_rate / pass_rate`，与 2.4 验收标准一致 |
| Java / Scala | `{framework}-app/src/main/{lang}/com/dataforge/{layer}/{domain}/job/...` | `spark-app` 对应 `spark`、`flink-app` 对应 `flink`；包名与目录一致 |

- **禁止产物**：不生成 `CREATE / ALTER / DROP` 等 DDL 语句或 `ddl/` 文件；不新增 `sql/{engine}/metrics/*.sql`；禁止旧 `-- @segment dq`、`-- @rule:`、`-- @metric-binding:` 锚点。

### 2.2 文件头与锚点规范

- **代码头（v2）**：文件最顶部的块注释 `/* ... */`，一行一字段 `* @字段: 值`，顺序固定且缺一不可：`@备注 → @引擎 → @依赖 → @程序参数 → @数据源`（无值写「无」，禁止 `@数仓`）。`@引擎` 取 `hive / spark / flink / doris / starrocks / clickhouse / mysql / pg`，与落位目录及工程一致；`@程序参数` 覆盖文件中全部 `${变量}`；`@依赖` 写 `{调度项目名或项目编码}.{完整任务名}`，不得编造或成环。
- **VDS 锚点段**：代码头之后紧接 `-- @segment header`，含 `-- @publish: <n>`（开发基准 = 任务包 baseline 发布快照）、`-- @entity: <db.table>`、独立 `-- @layer: <ods|dim|dwd|dws|ads|dqc|tmp>`、`-- @note: <说明>`。
- **SQL 语义锚点**：
  - `-- @metric: <metricCode>` 列形式及其块内子锚点 `-- @metric-time: ...`（4 键齐全）、`-- @metric-drillable: ...`、`-- @metric-drill-paths: ...` 必须**紧邻**最终 SELECT 输出项，中间不得有空行、注释或其他锚点；
  - `-- @metric-use: <metricCode> column=<outputAlias>` 单独放在绑定输出列正上一行，与 `@metric` 同列互斥；组件形式 `numerator= / denominator=` 放文件头；
  - `-- @cleaning: <ruleCode> action=<封闭动作> version=<vN|vN.M> target=<outputAlias|row> [params=<JSON>]`，`filter-rows / dedupe` 必须 `target=row`；
  - 质检 SQL 用 `-- @quality: <ruleCode> type=<ruleType> target=<db.table> [fields=<col,...>] [metricRef=<metricCode>]`，仅允许这四个键。
- **SQL 正文**：允许单条或多条 `INSERT OVERWRITE / INSERT INTO ... SELECT`（多语句仅限 `@entity` 主目标集合，禁止同目标多条 OVERWRITE 或 OVERWRITE/APPEND 混用）；禁止 DDL 与 `UPDATE / DELETE / MERGE / TRUNCATE`；每个取数分支带分区过滤，除法用 `NULLIF(分母, 0)`；不得覆盖 `provenance=user` 的代码行。
- **设计契约消费**：`@metric-time` 4 键取设计文档 2.2 指标时间绑定列；`@cleaning` 的 action/target/version/params 取 2.3 清洗物理实现列；质检 SQL 条件阈值取 2.4 质检物理实现列的 params；跨表 join 键与基数取 2.1 表间关联；目标表列/主键/分区取目标表 DDL（`code_taskPackage.tableSchemas`）。

### 2.3 门禁与输出报告

- 写盘前做静态规范校验（锚点位置、`@metric-time` 4 键、清洗版本、`@quality`、无 DDL、单引号与括号配平），失败直接拒绝写盘。
- 代码提交门禁要求绑定当前内容 hash 的验证记录（静态 lint / 语料 dry-run / 沙箱执行或质检），沙箱降级为 `verified=false` 时必须标注「未验证」，不得当作通过。
- 缺口与警告（如 `@数据源`、`@依赖` 未知）必须如实写入输出报告，由平台回流 OpenQuestion，不得虚构。

---

## 三、data-agent 输出物

- **形态**：不落盘业务文件，输出对话中的**固定六段 Markdown 问数卡**，标题原样、顺序不变，某段无内容也写「无」。

| 段落 | 规范要求 |
|---|---|
| `## 结论` | 第一行先给「口径选择：...」声明（如有主/备口径），随后用业务语言直接回答并给出关键数值；不写 SQL、字段名、内部错误码、工具名或重试过程 |
| `## 口径` | 说明业务口径、来源表/字段、过滤条件、**publishVersion**、实际使用的数据层，以及是否命中标准指标定义 |
| `## SQL` | 完整可执行只读 SQL；若校验后返回优化后 SQL，以优化后的 SQL 为准 |
| `## 数据范围` | 时间范围、过滤条件、行数（可含 publishVersion） |
| `## 假设与限制` | 假设、非阻断告警与风险，用业务语言概括 |
| `## 可继续追问` | 2~3 条自然的后续追问建议 |

- **生成过程约束**：按最小业务关键词检索语义规约资源并按需补查表上下文；在满足需求且证据完整时按 **ADS → DWS → DIM → DWD → ODS** 优先级选层，使用更低层必须给出「降层证明」；对每个限定词建立「限定词 → 表上下文证据 → SQL 落点」核对，禁止照抄 ETL SQL。
- **执行门禁**：只读 SQL 先经语义规约校验，仅 `PASS` / `PASS_WITH_WARNINGS` 才执行；未通过时按建议修改后重校验，最多 3 轮；结论中的每个数字都必须来自本轮成功执行的结果行或可复算汇总。

---

## 四、analyze 事后分析输出物

以工具返回形式提供，不参与文档 / 代码 run，也不写业务文件：

| 工具 | 输出 |
|---|---|
| `analyzer_metrics` | 版本 / patch / 语义规约写入 / 人工干预 / 事件分布指标集 |
| `analyzer_report` | 指标集 + 原始事件流（run 维度摘要） |
| `analyzer_fork` | 基于会话重放的 fork 计划 + A/B 指标对比 |

---

## 五、跨 Agent 输出物一致性对照

| 业务对象 | docs-agent | code-agent | data-agent |
|---|---|---|---|
| 指标 | 2.2 指标定义（业务定义、单位、粒度、可加性、来源/目标表） | ETL SQL `-- @metric` / `@metric-time` / `@metric-use` | 表上下文 `metrics[]` 与问数卡「口径」段 |
| 清洗规则 | 2.3 规则定义（含物理实现列） | ETL SQL `-- @cleaning` 锚点与过滤/派生实现 | 问数 SQL 中显式落实的清洗条件 |
| 质检规则 | 2.4 规则定义（含物理实现列） | `sql/{engine}/{业务}_quality/<ruleCode>.sql` 与 `-- @quality` | 表上下文 `quality_sql[]` 与 SQL 校验约束 |
| 物理表 | 2.1 物理表映射 + `ddl/<engine>/<库名>/<表名>.sql` | `sql/{engine}/{db}/<目标表名>.sql` 的 `@entity` / `@layer` | 按分层优先级选表与表上下文 `fields / constraints` |

三者以**设计文档为单一事实源**：文档定口径、代码落口径、问数用口径，任一处变更须按 [优势实证 Demo](../advantages/demo-metric-writeback.md) 的流程回写语义规约并审批发布，避免口径漂移。
