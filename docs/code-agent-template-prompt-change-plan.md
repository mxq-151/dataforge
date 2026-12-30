# code-agent 代码模板与提示词修改方案

本方案对应 [code-agent-coding-spec.md](specs/code-agent-coding-spec.md) 第 6 节「落地改造与现状差距（待实现清单）」，覆盖代码模板、系统提示词、以及模板/提示词落地所依赖的配套改动。**本方案只描述修改，不直接改代码。**

## 0. 清单映射总览

| 清单项 | 改动对象 | 优先级 | 方案章节 |
|---|---|---|---|
| 1 JVM 模板落位/类骨架冲突 | `templates.ts`、测试 | P0 | 2.2 |
| 2 代码头生成与提示词接入 | `templates.ts`、`code_scaffold`、`df-code-mode` 提示词、提交流程 | P0 | 2.4 / 3.1 / 4.5 |
| 3 静态 lint 兼容块注释 | `sandbox.ts` | P0 | 4.1 |
| 4 去除 DDL 交付要求 | `df-code-mode` 提示词、工具注册、测试 | P0 | 3.2 |
| 5 `sql/` 与 `sqls/` 目录口径 | `projectLayout.ts`、`name-rules.ts`、调度闸门 | P0 | 4.4 |
| 6 `@程序参数`/`@引擎` 消费链路 | 会话上下文、调度参数、header 解析 | P1 | 2.4 / 4.2 |
| 7 质检模板补分区过滤 | `templates.ts` | P1 | 2.3 |
| 8 Python 代码头生成 | `theia-ext` `fileHeader.ts` | P1 | 4.3 |
| 9 门禁未覆盖校验项 | `parse-code.ts`、`verification.ts`、`store.ts` | P1 | 4.5 |
| 10 `@依赖` 完整任务名 | 模板 header 渲染、依赖推导、提示词 | P1 | 2.4 / 3.1 / 4.6 |

---

## 1. 现有代码入口

- 模板渲染：[templates.ts](file:///Users/mxq/Desktop/dataforge-new/dsh-agent/src/core/code/templates.ts#L80-L329)
  - 路径渲染 `resolveFile`（L80-95）
  - ETL SQL 骨架 `renderMainSql`（L151-210）
  - 质检 SQL 骨架 `renderQualityCheckSql` / `renderDqSql`（L212-295）
  - 总装 `renderSkeleton`（L298-329）
- 工具与提示词：[index.ts](file:///Users/mxq/Desktop/dataforge-new/dsh-agent/src/plugins/df-code-mode/index.ts#L24-L61)
- 沙箱静态 lint：[sandbox.ts](file:///Users/mxq/Desktop/dataforge-new/dsh-agent/src/core/code/sandbox.ts#L104-L158)
- 代码头（theia-ext UI 侧）：[fileHeader.ts](file:///Users/mxq/Desktop/dataforge-new/theia-ext/src/browser/dataforge/utils/fileHeader.ts#L16-L51)
- 调度闸门与命名：[projectLayout.ts](file:///Users/mxq/Desktop/dataforge-new/theia-ext/src/browser/dataforge/services/projectLayout.ts#L15-L19)、[name-rules.ts](file:///Users/mxq/Desktop/dataforge-new/theia-ext/src/browser/dataforge/schedule/name-rules.ts#L9-L14)

---

## 2. 代码模板修改方案（`dsh-agent/src/core/code/templates.ts`）

### 2.1 `SkeletonInput` 与渲染入口扩展

在 `SkeletonInput` 增加调度代码头可选输入（均为确定性值，由 `code_scaffold` 传入，LLM 不选）：

```ts
export interface SkeletonInput {
  templateId: string
  baseline: number
  targetTable: string
  database?: string
  layer?: string
  // 新增：调度代码头字段
  /** @备注；缺省由 targetTable/layer/purpose 生成 */
  remark?: string
  /** @数据源：调度系统已注册数据源名称；缺省写「无」并返回 warning */
  datasource?: string
  /** @依赖：已解析的上游完整任务名；空数组写「无」 */
  dependencies?: string[]
  /** @程序参数：如 ["--dt ${dt}"]；缺省从模板变量派生（所有模板固定含 dt） */
  programArgs?: string[]
  // 原有 metric/cleaning/qualityRules 不变
}
```

新增纯函数（供模板与门禁复用）：

```ts
/** 表名 → 入口类名：去库前缀与层前缀，转大驼峰，追加 Job */
export function jvmEntryClassName(tableId: string): string {
  const bare = tableId.includes(".") ? tableId.slice(tableId.lastIndexOf(".") + 1) : tableId
  const body = bare.replace(/^(ods|dwd|dws|dim|ads)_/i, "")
  return body.split("_").filter(Boolean).map(capitalize).join("") + "Job"
}
// 例：dwd_olist_order_detail_d → OlistOrderDetailDJob

/** 渲染 v2 调度代码头（5 字段、固定顺序、无 @数仓） */
export function renderSchedulingHeader(
  input: { remark: string; engine: string; dependencies?: string[]; programArgs?: string[]; datasource?: string },
  language: "sql" | "java" | "scala" | "python",
): string[]
```

渲染规则：

- 字段顺序固定：`@备注` → `@引擎` → `@依赖` → `@程序参数` → `@数据源`；
- SQL / Java / Scala 使用块注释：

```sql
/*
 * @备注: 目标表 dwd_olist_prod.dwd_olist_order_detail_d：DWD 明细加工（口径来源：设计文档 2.2/2.3/2.4）
 * @引擎: hive
 * @依赖: 无
 * @程序参数: --dt ${dt}
 * @数据源: 无
 */
```

- Python 不得使用 `/* */`：模板对 `.py` 输出 `# @字段: ...` 行注释头（与 theia-ext `LINE_HEADER_PATTERN` 兼容，Python 规范另行约定）；
- 字段值清理：去换行/回车/控制字符，避免 `|` 或其他破坏解析的字符；缺值统一写「无」；
- `renderSkeleton` 最顶部先输出代码头，**紧接**原有 `@segment header` 锚点段，保证 VDS `parseCode` 行注释锚点解析不受影响。

### 2.2 JVM 模板落位与类骨架（清单项 1）

**当前问题**：`resolveFile` 生成 `com/dataforge/{layer}/{Domain}{Purpose}.{java|scala}`（同一层+域+用途多表冲突）；骨架类体为 `public class Main { /* TODO */ }`，无 `package`/`main`，类名与文件名不一致。

**目标落位**：

```ts
// spark-app / flink-app 分别对应
`${framework}/src/main/${lang}/com/dataforge/${layer}/${domain}/job/${jvmEntryClassName(tableId)}.${lang}`
```

例：`spark-app/src/main/scala/com/dataforge/dwd/olist/job/OlistOrderDetailDJob.scala`。

**目标骨架**（`renderSkeleton` 的 JVM 分支拆分 Java/Scala）：

Java：

```java
package com.dataforge.dwd.olist.job;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

// TODO 遵循 code-agent-coding-spec：一个入口类一个调度任务
public class OlistOrderDetailDJob {
    private static final Logger LOG = LoggerFactory.getLogger(OlistOrderDetailDJob.class);

    public static void main(String[] args) throws Exception {
        // TODO 解析 @程序参数（--dt ${dt} / --env ${env}）、构建 SparkSession/Flink 环境、执行转换并写出
    }
}
```

Scala：

```scala
package com.dataforge.dwd.olist.job

import org.slf4j.LoggerFactory

object OlistOrderDetailDJob {
  private val LOG = LoggerFactory.getLogger(getClass)

  def main(args: Array[String]): Unit = {
    // TODO 解析 @程序参数、构建执行环境、执行转换并写出
  }
}
```

- 去掉 `public class Main` 占位；
- `package`、类名/文件名、`main` 三者一致；
- Java/Scala 输出顺序建议：块代码头 → `// @segment header`（含 `@publish/@entity/@note`）→ `// @segment params` → `// @segment main` → `package ...` → 类定义（注释行在 `package` 前合法）；
- 清理现有 `spark-python` / `flink-python` 分支？Python 不在本次规范主体内，保留现有路径，只补 `#` 代码头。

### 2.3 质检 SQL 补 `${dt}` 分区过滤（清单项 7）

**当前问题**：`renderQualityCheckSql` / `renderDqSql` 生成 SQL 无 `${dt}` 过滤；`NOT_NULL` 的 `IS NULL OR ...` 与未来分区条件组合有优先级风险。

**修改规则**：

| 规则类型 | 目标 SQL 骨架（节选） |
|---|---|
| `NOT_NULL` | `WHERE dt = '${dt}' AND (${column} IS NULL OR TRIM(${column}) = '')` |
| `VALUE_RANGE` | `WHERE dt = '${dt}' AND (${column} < <lower_bound> OR ${column} > <upper_bound>)` |
| `PRIMARY_KEY_UNIQUE` | `FROM ${table}` 后加 `WHERE dt = '${dt}'`，保留 `<key_columns>, COUNT(*) AS duplicate_cnt ... GROUP BY <key_columns> HAVING COUNT(*) > 1` |
| `METRIC_CONSISTENCY` | `WHERE t.dt = '${dt}' AND <metric_consistency_condition>`（有别名 `t` 时带 `t.`） |
| `UPSTREAM_DOWNSTREAM_RECON` | `WHERE t.dt = '${dt}' AND <reconcile_condition>` |
| `ROW_COUNT_FLUCTUATION` / `ROW_COUNT_MOM` | `WHERE dt = '${dt}' AND <row_count_condition>` |
| 默认/无规则回退 | `WHERE dt = '${dt}' AND (<abnormal_condition>)`（所有含 `OR` 的条件必须整体加括号） |

- 输出列名：`PRIMARY_KEY_UNIQUE` 保持 `duplicate_cnt`；其余保持 `abnormal_cnt`；
- 校验兼容性：`sandbox.evaluateQualityFixture` 的 `nullCheckColumns` / `numericComparisons` / `groupByColumns` 正则不受 `dt = '${dt}'` 影响；`dt` 出现在 `GROUP BY` 之前可被 `GROUP BY ([\\s\\S]+?)` 正确截取；需回归 DQ 测试。

### 2.4 调度代码头生成与 `code_scaffold` 输入接线（清单项 2/6/10）

在 `code_scaffold.execute` 中组装并传入 `renderSkeleton`：

| 字段 | 取值来源（确定性优先） | 缺失处理 |
|---|---|---|
| `@备注` | 默认 `目标表 ${qualifiedTarget}：${layer 中文标签}${purpose 标签}（口径来源：设计文档 2.2/2.3/2.4）`；可用 `targetMapping` 备注/用途覆盖 | 始终可生成 |
| `@引擎` | `args.engine`；若 `pack.entities.tables` 中目标表有 `payload.engine` 则校验一致，不一致直接报错（新增错误码 `E_ENGINE_MISMATCH`） | 缺失时沿用 `pack.engine`；仍缺失则报错（不允许编造） |
| `@数据源` | 新增 code 模式会话上下文 `datasource.name`（见 4.2）；或 `code_scaffold` 可选入参 `datasource` | 无上下文时渲染「无」并返回 `warnings: ["@数据源 缺失：请在调度系统确认后补全"]`；禁止编造名称 |
| `@程序参数` | 模板内引用到的变量集合（当前固定 `${dt}`，若后续出现 `${hr}` 一并加入），生成 `--dt ${dt}` 形式 | 无变量写「无」 |
| `@依赖` | 用设计 `tableMappings.targetMapping.sources` + `pack.entities.lineage` 推导上游表；扫描工作区现有产物 `@entity` 匹配上游表 → 按调度任务命名规则拼完整任务名；具体见下 | 无法解析的上游不编造：写「无」并加入 `warnings`，由 code-agent 依据可见信息补全或报告缺口 |

**`@依赖` 推导实现建议**（新增纯函数 `deriveDependencies`）：

1. 上游表集合：`targetMapping.sources` ∪ `lineage` 中 `downstreamTable === targetTable` 的 `upstreamTable`；
2. 在工作区扫描 `sql/**/*.sql`、`spark-app`/`flink-app` 源码的 `@entity`，建立「库.表 → 产物」索引（复用 `parseCode` 的 entityAnchors，注意 `@entity` 当前带 `（layer）` 后缀，需同时兼容裸 `db.table`）；
3. 用与 `name-rules.ts` 相同口径拼完整任务名：`{项目编码}_{中段}_{环境}_{类名|SQL文件名}`；`projectCode`、`deployEnv` 从扩展的 code 模式会话上下文读取（见 4.2）；
4. 上下文不足或工作区找不到对应产物时返回 `dependencies: []` + 明确 warning（原因：缺上下文/未找到上游作业），不写占位符、不编造任务名；提示词要求将缺口写入输出报告。

**模板同步改动**：`renderSkeleton` 第一行输出 `renderSchedulingHeader(...)`；`@segment header` 及以下原有锚点保持原位；`@note` 仍由模板生成（不得写旧 `@rule` 等）。

---

## 3. 提示词修改方案（`dsh-agent/src/plugins/df-code-mode/index.ts`）

> 约束：code 模式物理不可读 `docs/*.md`（VDS 白名单），规范要点必须直接进入 `CODE_SYSTEM_PROMPT` 或模板输入，不能只在文档中引用。

### 3.1 推荐的新 `CODE_SYSTEM_PROMPT` 结构

保留现有行级纪律、落位纪律、验证纪律、PTC 纪律，按下面顺序重组/增补：

1. `# 角色`
   - 改为“SQL / Spark / Flink 开发工程师（code-agent）”；明确**不生成 DDL（CREATE/ALTER/DROP）**，建表由其他流程负责。
2. `# 双源职责（设计文档 + ETL SQL）`
   - 保留现有 3 条；删除“物化表达式”等旧协议说明中残留的 DDL 措辞；补充“目标表结构/字段以 `design.tableMappings` 与已发布表 schema 为准，不自行建表”。
3. 新增 `# 代码头规范（v2）`
   - 块注释最顶部，5 字段固定顺序：`@备注` → `@引擎` → `@依赖` → `@程序参数` → `@数据源`；
   - **禁止 `@数仓`**，不生成行注释头作为调度代码头（VDS 锚点除外）；
   - `@引擎` 枚举与落位一致；`@依赖` 用完整任务名 `{项目编码}_{中段}_{环境}_{类名|SQL文件名}`，跨项目带 `{调度项目}.` 前缀，无依赖写 `无`，找不到上游不编造；
   - `@程序参数` 覆盖全文所有 `${变量}`（`--dt ${dt}` 形式），不写死日期；`@数据源` 写已注册精确名称且不含空白，SQL 必填，未知写 `无` 并报告缺口；
   - 在代码头后保留 `-- @segment header` + `@publish/@entity/@note` 等锚点协议；给出 SQL/Java 各一段最小示例。
4. 新增 `# SQL 编码纪律`
   - 单文件单 `INSERT OVERWRITE` 目标表、显式列清单禁 `SELECT *`、列与目标表 schema 对齐、分区条件 `dt = '${dt}'`；
   - Join：小维表（≤100MB）才使用 `MAPJOIN`（Hive）/`BROADCAST`（Spark）；`FULL OUTER` 禁止广播；大表/大小未知不写 hint；无笛卡尔积；关联键不套函数；
   - 小文件：禁止高基数字段分区；Spark `SET spark.sql.adaptive.*` + `shuffle.partitions`；Hive `SET hive.merge.*` + reducer 控制；**静态单分区禁止 `DISTRIBUTE BY dt`，改用 `DISTRIBUTE BY pmod(abs(hash(coalesce(<键>, '')), N)`（N 16~64）**；动态多分区才用 `DISTRIBUTE BY dt`；禁大表 `ORDER BY`/`repartition(1)`/`COALESCE(1)`；单分区 ≤64 文件、单文件 128MB~512MB；
   - 质检 SQL：只读、带 `dt = '${dt}'` 且 OR 条件整体加括号；`abnormal_cnt`（`PRIMARY_KEY_UNIQUE` 用 `duplicate_cnt`）；`ruleCode/type/metricRef` 取设计 2.4；不写 `SET`；
   - 禁止占位符 `TODO`/`<...>`、调试语句、注释死代码。
5. 新增 `# Spark / Flink Java / Scala 规范`
   - package 必须 `com.dataforge.<layer>`（`ods|dwd|dws|dim|ads`）；默认 `.job` + `.util` 两个子包；仅 ≥2 作业共用转换才建 `.transform`，公共 I/O 封装才建 `.connector`，model/config/udf 按需；工具放域级 `com.dataforge.<layer>.<domain>.util`，纯函数无状态；禁止 `com.dataforge.common.*`/`com.dataforge.job.*`；
   - **一个调度任务 = 一个含 `main` 的入口类**；命名 `<TablePascal>Job`，必须含 `package` 且类名与文件名一致；辅助类不得含 `main`；多目标表各建入口类；
   - Spark：小维表 `broadcast(df)`；开 AQE/倾斜处理；控制输出文件大小与数量（同 SQL 目标）；禁止 driver `collect()` 大表；UDF 优先入口私有函数，≥2 作业复用才抽 `.udf`；
   - Flink：checkpoint/state TTL/并行度由参数或配置传入；广播状态仅用于可载入 TM 内存的小维表（不套用 Spark 100MB 阈值）；Sink 幂等、禁止先提交 offset 后写 sink；并行度建议 ≤ topic 分区数；
   - 通用：slf4j、无硬编码路径/密码/日期、幂等可重跑、异常快速失败。
6. `# 落位纪律`
   - 第 14 条路径改为 `sql/{engine}/{layer}/`、`sql/{engine}/quality/`、`{framework}-app/src/main/{lang}/com/dataforge/{layer}/{domain}/job/`；删除 `ddl/{engine}/{layer}/`；
   - 其他保持不变。
7. `# 验证纪律（三绿门）`、`# 行级纪律`、`# PTC 批量纪律`
   - 保留；第 12 条已明确 ETL 文件 dryrun+test、quality 文件 dryrun+dq；
   - 可在第 15 条补充“静态 lint 会跳过 `/* ... */` 代码头块注释（避免头部括号/引号误判）”。
8. **删除原 `# DDL 纪律（目标表未发布时）` 整段**（原第 16~20 条）：
   - 删除 `ddl/{engine}/{layer}/{table}.ddl.sql` 交付要求；
   - 删除 DDL 前调用 `compile_listBusinessDomains` 的强制要求（若命名规范仍需查询，可在 SQL/DDL 之外的场景按需保留，不阻塞交付）；
   - 原第 21 条 `vds_newCodeFile` 说明顺延为第 16 条保留；
   - 第 7 条删除“DDL SQL”字样。
9. 工具描述同步更新
   - `code_scaffold` 描述：补充“确定性输出 v2 块代码头（5 字段，无 `@数仓`）；JVM 模板按目标表落 `com/dataforge/{layer}/{domain}/job/{TablePascal}Job` 并含 `package`+`main`；不生成 DDL”；
   - `code_engineOf` / `sandbox_*` 描述无需改动（静态 lint 行为随代码更新）。

### 3.2 DDL 提示词清理细节（清单项 4）

`CODE_SYSTEM_PROMPT` 中逐项处理：

| 原文位置 | 原文要点 | 处理 |
|---|---|---|
| 第 7 条（L36） | “持久化 ETL/quality/DDL SQL” | 改为“持久化 ETL/quality SQL” |
| 第 14 条（L49） | 路径含 `ddl/{engine}/{layer}/` | 删除 ddl 路径；JVM 路径补 `job/` 与目标表类名规范 |
| 第 16-20 条（L52-57） | 整段 DDL 纪律 | 整段删除，替换为一句“**禁止生成 DDL（CREATE/ALTER/DROP）**；目标表结构由平台/其他流程负责” |
| 第 21 条（L58） | `vds_newCodeFile` 说明 | 顺延保留（不依赖 DDL） |
| 工具注册 | `df-protocol-compiler/index.ts` 中 `ddlTools` 以 `docs-or-code` 注册（L201-202） | 建议改为仅 `docs` 注册 `compile_renderDdl` / `compile_listBusinessDomains`（若 code 模式不再需要）；同步更新相关测试 |

### 3.3 提示词与模板同步示例（建议写入 prompt 的代码头示例）

```sql
/*
 * @备注: 目标表 dwd_olist_prod.dwd_olist_order_detail_d：有效订单明细事实（口径来源：设计文档 2.2/2.3）
 * @引擎: hive
 * @依赖: 无
 * @程序参数: --dt ${dt}
 * @数据源: olist_hive_prod
 */
-- @segment header
-- @publish: 12
-- @entity: dwd_olist_prod.dwd_olist_order_detail_d（dwd）
```

要点：示例里 `@数据源` 用占位示意需替换为真实已注册名称；`@依赖` 无依赖写 `无`，有上游写完整任务名；`@备注` 不使用层编码当库名、表名不带 `_fact` 后缀。

---

## 4. 模板/提示词落地所需配套改动

### 4.1 `sandbox.ts` 静态 lint 跳过块注释（清单项 3）

现状 `staticLint` 逐行用 `--`/`//`/`#` 判断注释，不识别 `/* ... */`；代码头中的 ASCII `(`/`)`/`'` 会被判未闭合。修改：

- 增加块注释状态机：进入 `/*`、直到 `*/` 之间的所有字符不参与引号/括号/模板变量扫描（注意保留行号，与现有 `docLine` 报错一致）；
- 先扫描代码头块到 `*/`（可先 `blankBlockComments` 函数返回等长空白文本），再执行现有逐行扫描；
- 新增测试：带块头且字段含 `(`、`)`、`'` 的文件 `staticLint` 返回空错误；底部未闭合括号仍能报错；`/* ... */` 内括号不报错。

### 4.2 会话上下文与 `@程序参数`/`@引擎`/`@数据源` 消费（清单项 6）

1. 扩展 `contracts/src/agent/dsh-session-context.ts`：
   - `DshSessionContext` 增加可选 `projectCode?: string`、`deployEnv?: 'prod' | 'test' | 'gray'`、`datasource?: DshDatasourceContext`（注释改为 code/data 通用：code 用于代码头数据源，data 用于探索）；
   - 校验逻辑相应放宽/更新（目前 `validate` 对 datasource 已做形状校验，只需允许 code 模式携带）。
2. 修改 `theia-ext/src/node/agent/adapters/session-context-writer.ts`：
   - 写入条件由 `mode === 'data' && input.datasource` 改为 `(mode === 'data' || mode === 'code') && input.datasource`；
   - 从 `input.identity?.projectCode` 写入 `projectCode`，从 `input`/项目配置透传 `deployEnv`（若当前 code 页面暂无部署环境选择，先缺省并允许 scaffold 返回 warning）。
3. `dsh-agent/src/sdk/session-context.ts`：读取新增可选字段；`code_scaffold` 从中取 `datasource/projectCode/deployEnv` 传给 `renderSkeleton` 与 `deriveDependencies`。
4. 调度侧消费（theia-ext）：
   - 新增 `theia-ext/src/browser/dataforge/utils/programArgs.ts`（`fileHeader.ts` 注释已引用但文件不存在），解析 `@程序参数` 为 `{ key, value }[]` 并映射到 `mainArgs`/DS 变量；
   - `schedule/task-node.ts` 的 `buildTaskNode` 根据 `programArgs` 注入 `mainArgs` 或 `localParams`（SQL 任务可映射为 DS 内置时间变量 `$[yyyyMMdd]` 等）；
   - `schedule/gate.ts` / 提交前校验读取 `@引擎` 并与任务目录/工程一致校验。
5. `@程序参数`/`@引擎` 在模板/脚手架中的占位值不表示已自动生效；提示词里明确“平台尚未自动映射，需按任务参数对齐”。

### 4.3 Python 代码头生成（清单项 8）

`theia-ext/src/browser/dataforge/utils/fileHeader.ts`：

- `getSupportedLang` 当前含 `py`，`generateFileHeader` 统一输出 `/* ... */` 对 Python 非法；
- 修改方案 A（推荐）：`SupportedLang` 去掉 `'py'`（Python 不参与 v2 块注释代码头生成），或
- 方案 B：对 `.py` 输出 `# @字段: ` 行注释头（与 `LINE_HEADER_PATTERN` 兼容，`style` 为 `line`），并在校验阶段提示 Python 走独立规范。
- 补一条单测：`generateFileHeader('a.py')` 不再产出 `/*`。

### 4.4 `sql/` 与 `sqls/` 目录口径对齐（清单项 5）

现状：code-agent 产物落 `sql/`；`theia-ext` 提交闸门 `CODE_AREAS = ['sqls','python','spark-app','flink-app']`，`sql/` 被判 `outsideArea`；`name-rules` 中段按 `sqls/` 去掉根目录推导。

修改方案（二选一，推荐 A）：

- **A（推荐，保留现有产物路径）**：`projectLayout.ts` 的 `CODE_AREAS` 增加 `'sql'`（可保留 `'sqls'` 兼容旧项目）；`GATE_REASON.outsideArea` 更新；`name-rules.ts` 的 `scheduleScopeOf` 对 `areaOf` 返回 `sql`/`sqls` 时均按去掉根目录推导；补 `schedule-gate.test.ts` / `workflow-builder.test.ts` 用例（`sql/hive/dwd/x.sql` 可提交、中段为 `hive_dwd`）。
- B：code-agent 统一改用 `sqls/`（需改模板路径、沙箱 `engineOf`、VDS 白名单、`sql/{engine}` 解析等大量位置，不推荐）。
- `ddl/` 因 code-agent 不再生成 DDL，无需加入代码区。

### 4.5 门禁校验项补强（清单项 9）

| 校验项 | 实现位置 | 建议规则/错误码 |
|---|---|---|
| 代码头 v2 | 新增 `dsh-agent/src/core/code/scheduling-header.ts` + `verification.ts` 接入 | 文件顶部块注释存在；5 字段齐全且顺序为 备注/引擎/依赖/程序参数/数据源；**出现 `@数仓` 直接报错**；`@程序参数` 变量集合 ⊇ 文件内所有 `${...}`；`@依赖` 无空白强校验可先 warning |
| DDL 禁止 | `staticLint` 或门禁 | ETL/quality 文件中出现 `CREATE TABLE`/`ALTER TABLE`/`DROP TABLE` 报错（避免误伤 `CREATE TEMPORARY VIEW` 可白名单） |
| package 分层一致 | `schedule/gate.ts` | 已有 `isValidDataForgePackage`；补 `layerOfPackage(packageName) === gate.layer` |
| 入口类/文件 | 调度闸门或 code 门禁 | Java/Scala 文件类名=文件名、`package` 与路径一致、`main` 唯一（`rg`/AST 轻量检查） |
| `SELECT *` / `ORDER BY` | `staticLint`（按方言可做启发式） | ETL/quality 中出现 `SELECT *`、`t.*` 或 `ORDER BY` 无 `LIMIT` 报 warning/error |
| 广播 hint 语法 | `staticLint` | 仅检查 hint 关键词/位置，不强判大小 |
| 列与 schema 对齐 | 后续接入设计模型/已发布表字段 | 用 `tableMappings` + `SourceField` 校验输出列覆盖率（需要模型上下文，可与 VDS gate 联动） |

### 4.6 `@依赖` 完整任务名（清单项 10）

- 模板 header 渲染：`dependencies` 为空写 `无`，非空写完整任务名（见 2.4）；
- `deriveDependencies` 使用与 `name-rules.ts` 相同的命名口径；缺 `projectCode`/`deployEnv` 或工作区找不到上游产物时不编造、返回 warning；
- 调度解析：`workflow-builder.ts` 当前对同目录支持叶子名兜底；保留兼容但规范不允许书写短名；跨项目依赖必须带 `{调度项目}.` 前缀并在解析失败时明确提示。

---

## 5. 测试与验证清单

修改完成后建议按以下顺序验证（dsh-agent + theia-ext）：

1. **dsh-agent 单测/集成**
   - 更新 `dsh-agent/test/integration/code-workflow.test.ts`：
     - skeleton 断言新增块代码头、5 字段顺序、无 `@数仓`（原 L217-234）；
     - 质检 skeleton 断言包含 `dt = '${dt}'`、`abnormal_cnt`/`duplicate_cnt`（原 L265-280）；
     - JVM scaffold 断言路径 `spark-app/.../com/dataforge/dwd/order/job/...Job.java`、包含 `package`/`main`/类名=文件名（原 L511-519 附近新增）；
     - 静态 lint 测试（L778-784）增加块头含 `()`/`'` 不报错用例；
   - 新增 `templates` 单测：`jvmEntryClassName`、`renderSchedulingHeader` 顺序/无 `@数仓`/缺值写「无」、quality dt 过滤与括号；
   - 若有门禁代码头校验：新增缺字段/含 `@数仓`/未声明 `${}` 的 `VDS_COMMIT_GATE_FAILED` 用例。
2. **theia-ext**
   - `schedule-gate.test.ts` 增加 `sql/hive/dwd/x.sql` 可提交用例；
   - `fileHeader` 相关单测（Python 不生成 `/* */`）；
   - `workflow-builder.test.ts` 增加完整任务名依赖解析用例；
   - 若改 `mainArgs` 注入：补单测。
3. **跨模块回归**
   - `npm run test --prefix dsh-agent`（或 dsh-agent 配置的 test 脚本）与 `npm test`（theia-ext）；
   - `npm run lint`、`npm run typecheck:dsh-agent`。

---

## 6. 实施顺序建议

1. **P0 模板与提示词主链路**：`templates.ts`（2.1~2.4）+ `CODE_SYSTEM_PROMPT`（3.1~3.2）+ `sandbox.staticLint`（4.1）→ 更新 code-workflow 测试；
2. **P0 去 DDL 与目录口径**：提示词删 DDL + 工具注册降级 docs（3.2）+ `projectLayout`/`name-rules` 支持 `sql/`（4.4）；
3. **P1 上下文与依赖推导**：session context 扩展（4.2）+ `deriveDependencies` + `@程序参数` 消费（`programArgs.ts`）；
4. **P1 门禁与 Python 头**：代码头/禁用 DDL/包一致性等校验（4.5）+ `fileHeader.ts` Python 处理（4.3）。

> 说明：本方案中的接口名（如 `renderSchedulingHeader`、`jvmEntryClassName`、`deriveDependencies`、`E_ENGINE_MISMATCH`）为建议命名，落地时可按现有代码风格调整；所有规则以 [code-agent-coding-spec.md](specs/code-agent-coding-spec.md) 为准。
