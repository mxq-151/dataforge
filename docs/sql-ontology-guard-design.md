# SQL 本体规则引擎 + data-agent 方案设计

> 状态：契约定稿，待实施（M1 → M4）
> 涉及仓库：`dataforge-server`（后端规则引擎）、`dataforge-new`（data-agent 与前端）
> 目标：用已发布本体的关系证据与属性值域，对分析 SQL 做"生成前检索、执行前校验"的全链路把关
>
> **本文是唯一口径来源**：契约字段在 §4.7 / §4.8 定义一次，错误码与规则码在 §5 定义一次，状态流转在 §6 定义一次，其余章节一律引用，不重复定义。

---

## 1. 背景与动机

本体关系相对 DDL 的增量价值在于"列之间的业务语义"（方向、基数、合法性），可发现纯 DDL 无法发现的 SQL 错误：

| 错误类型 | 例子 | 依赖的本体信息 |
|---|---|---|
| 幻觉连接 | customers 与 sellers 直接 join（本体无关系路径） | 关系图连通性 |
| 同名列错配 | 两表都有 `order_id`，join 错列对 | declared_fk 证据列对 |
| 扇出重复计数 | 对 one_to_many 边直接 SUM 不聚合 | cardinality |
| INNER JOIN 丢行 | 可空外键（该外键列可空）用 INNER JOIN | 外键列可空性 |
| 枚举值非法 | `WHERE order_status='finishd'` 不在值域 | valueDomain.allowedValues |
| 度量误用 | GMV 口径混用 price 与 payment_value | 属性 role 与注释 |

校验只信 `declared_fk` 证据；`business_inference` 关系置信度低，不做硬判定（降级为 warning，见 §4.4.1）。

**职责边界（先读）**：守卫只回答"这条 SQL 在本体语义上是否成立"（R1 关系方向/列对、R2 值域、R3 可空外键、R4 扇出）；**不回答"这个人能不能读/写这张表"**。权限判断（库表/列访问权、读写授权、行过滤/脱敏）全部由 **Ranger** 在引擎侧负责；DDL 准入（超级管理员/运维才能 `CREATE/ALTER/DROP/TRUNCATE`、建表业务域门禁）由**既有执行门禁** `AbstractBaseExecutionStrategy` 负责。三者不重叠、不互相兜底，详见 §4.10。

## 2. 总体架构

```
┌─ 前端 theia-ext ──────────────┐    ┌─ dsh-agent ──────────────────┐
│ 数据探索编辑器 / Agent 会话     │←→ │ df-data-mode 插件（data-agent）│
│ · 单 SELECT 闸口（保留）        │    │ · data_search_ontology       │
│ · issues 面板 / 即时软提示      │    │ · data_validate_sql          │
└──────────────┬────────────────┘    │ · data_run_sql（内置校验）    │
               │                     └──────────────┬───────────────┘
               │        HTTP（瘦客户端）              │
               ▼                                     ▼
┌─ dataforge-server（权威）───────────────────────────────────┐
│ SqlOntologyGuard（新模块 ontology/v2/sqlguard）              │
│ · JSqlParser 4.9 AST + SqlScriptSplitter 逐语句拆分           │
│ · 规则引擎 R1~R4                                             │
│ · 数据源：已发布资产（BusinessRelation.payload.evidence /     │
│   BusinessEntity.attributes[].valueDomain）                  │
│ · POST /api/asset-contract/sql/validate                        │
│ · AbstractBaseExecutionStrategy.checkPermission 内挂 hook    │
└─────────────────────────────────────────────────────────────┘
```

**规则只在后端实现一次**；data-agent 与前端都是校验结果的消费方，不自行实现规则，避免规则漂移。

## 3. 术语与身份口径

### 3.1 发布基线（唯一版本口径）

| 概念 | 定义 | 代码依据 |
|---|---|---|
| `publishVersion` | 全库发布序号，**全局唯一自增**，不按域/数据源分段 | `AssetPublishService.publish`（`publishVersion = last + 1`） |
| 基线 | 最近一次 `status=SUCCESS` 的发布版；`publishVersion` 缺省即取它 | `PublishVersionResolver.latestSuccessVersion` |
| 新版本产生条件 | **仅当发布成功且内容指纹与模式版本都不同于上次成功发布**（`unchanged=false`）才分配新版本 | `AssetPublishService` L105–L113 |
| `unchanged` | 内容指纹与 `schemaRelease` 都与上次成功发布一致 → 复用旧版本号，**不递增** | `PublishOutcome.unchanged` |
| 模型上线 / 审批 | 只改变工作区当前头（`asset_current.asset_state`），**不产生新 `publishVersion`**，对 Guard 无影响 | `AssetReadService`、`AssetPublishService` |
| `stale` | 请求携带的版本低于当前版本 | `PublishVersionResolver.result` |

结论：**"模型上线"不等于"版本递增"**。Guard 的证据缓存只在 `AssetPublishedEvent` / 发布成功（`unchanged=false`）时失效，绝不挂在审批或草稿保存上。

### 3.2 表身份（唯一映射口径）

物理表 → 本体身份的映射**只以 `EntityIdentity.tableId` 为准**：

```
tableId = "table:" + normalize(storageEngine) + "/" + normalize(database) + "/" + normalize(table)
```

- `storageEngine` 是**实际存储类型**（`hive` / `doris` / `mysql` / `clickhouse` / `starrocks` / `postgresql`），取值来自 `DatasourceConfig.storageEngine`；**不是**执行类型（`kyuubi` / `spark` / `flink`）。
- `normalize` = NFC 归一 + `toLowerCase(Locale.ROOT)`，并禁止空段、`/`、`%`、控制字符（`EntityIdentity.normalizeSegment`）。
- `cluster` / `catalog` / `datasourceId` **不进入**稳定 ID。
- 字段身份 = 表身份 + `/` + 列名（`EntityIdentity.fieldId`）；实体通过 `relations.representedBy` 指向表身份（`DdlContextService.entitiesByTable`）。

### 3.3 证据与值域（唯一判定口径）

| 字段 | 位置 | 用于 |
|---|---|---|
| `derivation` | `BusinessRelation.payload.derivation` | 判定关系是否可作硬证据：**仅 `declared_fk` 是硬证据** |
| `evidence[]` | `BusinessRelation.payload.evidence` | `{tableAssetId, constraintName, fromColumns[], toColumns[]}` |
| `cardinality` | `BusinessRelation.payload.cardinality` | `one_to_one` / `one_to_many` / `many_to_one` / `many_to_many`，方向 = **from → to** |
| `optional` | `BusinessRelation.payload.optional` | 兜底可选性；**首选用外键列可空性**（`ColumnMetadata.nullable`） |
| `valueDomain` | `BusinessEntity.payload.attributes[].valueDomain` | `allowedValues[]` / `allowedRange` / `observedRange` / `source` / `confirmed` |
| `valueDomain.source` | 同上 | `manual_confirmed` / `ddl_declared` / `agent_declared` / `data_profile`（`FieldValueDomains`） |
| `role` | `BusinessEntity.payload.attributes[].role` | `natural_key` / `descriptor` / `measure` |
| `sourceFieldId` | `BusinessEntity.payload.attributes[].sourceFieldId` | 属性 → 物理列的唯一锚点 |

---

## 4. 后端设计：SqlOntologyGuard

### 4.1 解析与拆分

| 事项 | 定稿口径 |
|---|---|
| 解析器 | **JSqlParser 4.9**（`com.github.jsqlparser:jsqlparser`，`pom.xml` 已存在，`SqlTableCollector` 已在生产代码中使用） |
| 拆分器 | **复用 `SqlScriptSplitter.split(script)`**，与 `AbstractBaseExecutionStrategy.checkPermission` 同一实现、同一口径（跳过字符串字面量/标识符/注释中的分号，`Span` 带原文偏移） |
| 与 Calcite 的边界 | DDL 检测继续用 `CalciteDdlParser`（`detectDdlStatement`），Guard **不改动、不替换** DDL 链路 |
| 与引擎侧语法校验的边界 | `CodeExecutionService.validateSqlSyntax`（`PREPARE` / `EXPLAIN` / `EXPLAIN SYNTAX`）是**引擎侧**语法校验，当前**没有 HTTP 端点**；Guard 只做 AST 层解析 + 本体规则，**不调用**引擎侧校验，两者不合并 |
| 方言覆盖 | JSqlParser 4.9 可解析 `LATERAL VIEW`；真正解析失败的是 `DISTRIBUTE BY` / `SORT BY` / `CLUSTER BY` / `TRANSFORM` 等 Hive/Spark 私有子句。解析失败不是 bug，按 §4.5 的只读策略降级并给 `W_PARSE_FAILED`。写场景整体跳过守卫（不解析、不归一），由 Ranger 负责鉴权 |

### 4.2 SQL 中的表与列解析

| 场景 | 处理规则 |
|---|---|
| 表引用收集 | 用 `SqlTableCollector.readTables/statementTables`：覆盖 FROM/JOIN 右侧、括号子查询、派生表、WHERE/HAVING/ON/投影列里的子查询、`UNION` 各分支、`WITH` 定义 |
| **CTE 名剔除** | `SqlTableCollector` 会把 `FROM cte` 也作为 `Table` 返回。Guard 必须先收集 `WithItem` 名字集合，把同名引用**剔除**，否则会被误判为"未建模表" |
| 子查询 / 派生表 | 内层表正常参与规则；外层若只是派生表，不参与 R1 表对判定（只对**物理表**之间建边） |
| 别名 | 用 `Table.getAlias()` 把 SQL 中的 `t1.col` 解析回物理表；未限定的列在**单表**语句中归属该表，在多表语句中归属不明 → **跳过该列的判定**，不猜 |
| 库名缺省 | SQL 未写库前缀时，用执行上下文的主数据源默认库（`DatasourceConfig.databaseName[0]`，与 `CodeExecutionContext.getPrimaryDatasourceDatabaseName` 一致）；仍为空 → 该表"身份不可解析"，跳过 |
| 大小写 | 一律经 `EntityIdentity.normalizeSegment` 后再比较；不区分大小写 |
| 视图 | 视图没有 `SourceEntity` 资产 → 按**未建模表**处理（跳过 R1/R2，给 `R1_JOIN_UNMODELLED_TABLE` warning） |
| 表已下线 | `TableMetadata` 存在但资产当前头 `deleteTag=1` 或不存在 → 按**已下线**处理，等同未建模（跳过 + `W_TABLE_OFFLINE`），不报 error |
| 存储引擎未知 | `DatasourceConfig.storageEngine` 为空 → **不得用 `datasourceType`（kyuubi/spark）顶替**；整个请求降级为 `W_ENGINE_UNKNOWN`，issues 为空 |

### 4.3 证据装载与缓存

| 事项 | 定稿口径 |
|---|---|
| 装载方式 | 走 `GET /api/asset-contract/assets/published`，按 `entityType` 分页（`BusinessRelation`、`BusinessEntity`、`SourceEntity`），`includePayload=true`，**每页 `limit=100`（端点上限 100），按 `offset` 翻页直到 `total` 取完** |
| **禁止** | 禁止按 assetId 逐个调 `/assets/detail`（未钉版本，且 N+1） |
| payload 口径 | published 返回的 `payload` 字段是**内容根** `{payload, relations}`（`AssetReadService.parseProjectionPayload`）；消费方必须与 `/assets/detail` 的 `payload`/`relations` 拆分口径一致后再读 `payload.evidence` / `relations.representedBy` |
| 缓存 key | **`sha256(规范化SQL) + publishVersion + datasource(名称)`**；规范化 SQL = 去注释、折叠空白、统一大小写关键字之外的原文（不做语义改写） |
| 失效 | ①`publishVersion` 变化（全局发布成功且 `unchanged=false`）；②数据源配置变更；③`cache-ttl-seconds` 兜底防脏读（§4.12） |
| 基线装载失败 | 端点 5xx / 超时 → 按 §4.5 场景策略降级，**不得**当成"本体为空"而静默放行所有 join |

### 4.4 规则集

| 规则 | 级别 | 判定逻辑 | 数据来源 |
|---|---|---|---|
| **R1 join 白名单** | error / warning | 见 §4.4.1 | `BusinessRelation`（`derivation=declared_fk` + `evidence`） |
| **R2 枚举字面量** | error / warning | WHERE/HAVING/ON 中列与字符串字面量比较，字面量不在该列 `allowedValues` → error；见 §4.4.2 | `BusinessEntity.attributes[].valueDomain` |
| **R3 可空外键 INNER JOIN** | warning | 关系边被 `INNER JOIN`，且外键列可空 → 可能丢行 | `ColumnMetadata.nullable`（首选）/ `relation.optional`（兜底） |
| **R4 未聚合扇出** | warning | 父表 join 子表（多侧）后，对子表列直接 `SELECT`/`SUM` 且无 `GROUP BY` → 重复计数风险；见 §4.4.3 | `relation.cardinality` + 证据方向 |

#### 4.4.1 R1 证据口径（含方向推导）

**硬证据**必须同时满足：

1. `payload.derivation == "declared_fk"`；
2. `payload.evidence` **非空**；
3. 证据中至少一项的列对能与 SQL 中的 join 列对**逐列匹配**（允许列对左右互换）。

**持有外键的表由证据反推**（不依赖 `fromEntity`/`toEntity` 的命名猜测）：

```
持有 FK 的表 = evidence[i].tableAssetId       // 恒为子表 / 多侧
evidence[i].fromColumns = 该表上的外键列
evidence[i].toColumns   = 被引用表(父表/一侧)的候选键列
```

再用 `relations.representedBy` 把 `fromEntity` / `toEntity` 映射到表身份。**方向以物理证据为准**（`cardinality` 只是声明，冲突时不能让声明覆盖物理事实）：

| 判定 | 结论 | 与 `cardinality` 的一致性要求 |
|---|---|---|
| `fromEntity` 的表包含 `evidence.tableAssetId` | FK 在 from 侧 → **from = 子表 = 多侧（N）**，to = 父表 = 一侧 | `cardinality` 应为 `many_to_one` 或 `one_to_one` |
| `toEntity` 的表包含 `evidence.tableAssetId` | FK 在 to 侧 → **to = 子表 = 多侧（N）**，from = 父表 = 一侧 | `cardinality` 应为 `one_to_many` 或 `one_to_one` |
| 侧别与 `cardinality` 矛盾（如 FK 在 from 侧却声明 `one_to_many`） | 关系不自洽 | 该关系**不作硬证据**，给 `R1_EVIDENCE_AMBIGUOUS` warning，不报 error |
| 两侧都匹配或都不匹配 | 证据自相矛盾 | 同上，warning |

下表及 R3/R4 中统一使用两个派生概念：**子表 = FK 持有表 = 多侧（N）**；**父表 = 被引用表 = 一侧（1）**。

R1 的判定分支（互斥，按顺序命中即停）：

| 条件 | 结果 | 级别 |
|---|---|---|
| 任一参与表未建模/已下线/身份不可解析 | 跳过 R1，给 `R1_JOIN_UNMODELLED_TABLE` | warning |
| 两表间存在 `declared_fk` 关系，且 join 列对命中其 `evidence` | 通过 | — |
| 两表间存在 `declared_fk` 关系，但 join 列对**不命中**任何 `evidence` 列对 | `R1_JOIN_PAIR_MISMATCH`，message 里列出合法列对 | error |
| 两表间只有 `business_inference` / 其它非 `declared_fk` 关系 | `R1_WEAK_RELATION_ONLY`（不进白名单，但**不硬拦**） | warning |
| 两表在本体中都存在，但**没有任何关系** | `R1_NO_RELATION_PATH` | error |
| 证据两侧都匹配/都不匹配（见上表） | `R1_EVIDENCE_AMBIGUOUS` | warning |

#### 4.4.2 R2 值域口径与多属性裁决

- **只对 `valueDomain.source ∈ {ddl_declared, manual_confirmed}` 生效**。`agent_declared`（模型推断）、`data_profile`（画像观测）**不参与**判定，避免误报；`observedRange` 永远不能当业务上限。
- 仅当列与**字符串/数字字面量做等值或 IN 比较**时判定；`LIKE`、函数包裹、与另一列比较、参数占位符一律跳过。
- **同一物理列被多个属性引用**（多个 `attributes[].sourceFieldId` 指向同一 `fieldId`）时，按下列顺序裁决：

| 裁决 | 规则 |
|---|---|
| 1 | `source=manual_confirmed` 优先于 `ddl_declared`；有多个 `manual_confirmed` 取 `assetVersion` 较大者（同发布版内更晚写入） |
| 2 | 同优先级且 `allowedValues` 集合**完全一致** → 正常判定 |
| 3 | 同优先级但集合**不一致** → **不判定**，给 `R2_DOMAIN_AMBIGUOUS` warning（列出候选 assetId），交由建模侧收敛 |
| 4 | 只有 `agent_declared` / `data_profile` → 完全不判定，无提示 |

#### 4.4.3 R3 / R4 方向语义

- 方向恒按 §4.4.1 的物理证据推导：**子表 = FK 持有表 = 多侧（N）**，父表 = 一侧（1）。`cardinality` 的 from→to 只用于交叉校验，不用于决定哪侧是多侧。
- `optional` 判定优先级：`evidence.fromColumns`（FK 列）对应列的 `ColumnMetadata.nullable == 1` → 可选；元数据缺失回退 `relation.optional`；两者都无 → 跳过 R3。
- **R3**：子表与父表之间用 `INNER JOIN` 且 FK 列可空 → 子表中 FK 为 NULL 的行会被丢弃，报 warning。子表处于 `LEFT JOIN` 的保留侧时不报。
- **R4**：从父表 join 到子表（即把多侧引入结果集）后，对子表列做聚合（`SUM`/`COUNT`/`AVG` 等）且无 `GROUP BY` → 重复计数，报 warning。`many_to_many` 不判定（M4 再评估）。

### 4.5 只读 fail 策略与写场景跳过

判定依据是**语句类型**，不是调用方自报的场景，避免被绕过：

| 语句/场景 | 策略 | 理由 |
|---|---|---|
| 全部语句为只读（`SELECT` / `WITH ... SELECT` / `EXPLAIN`）——**探索场景** | **校验 + fail-open**：正常做 R1/R2 判定；解析失败、基线装载失败、Guard 内部异常 → 放行 + `W_*` warning | 探索是只读分析，误拦的代价高于漏放 |
| 含任何写语句（`INSERT` / `UPDATE` / `DELETE` / `MERGE` / `TRUNCATE` / `CREATE` / `ALTER` / `DROP` 等）——**写场景** | **整体跳过守卫**：不解析、不判定、不拦截；返回 `W_WRITE_SKIP` 跳过标记，hook 侧打 WARN 日志。写操作的权限与安全由 **Ranger** 负责鉴权 | 政策变更：写场景不再由本体守卫兜底，避免与引擎/Ranger 权限模型重复且冲突 |
| 调度 / 批量提交入口（`/submit`、`scene=batch`）——**调度场景** | 与语句类型同口径：只读脚本仍校验（fail-open），写脚本仍整体跳过 | `scene` 只作调用方语义标注，不再改变 fail 策略 |

**写场景跳过（非静默）**：

- 判定按整段脚本：只要有一条语句不是只读（首关键字不在只读集合，或正文出现写关键字，如 `FROM src INSERT OVERWRITE ...` 多路插入），整段按写场景跳过。
- 跳过是**显式**的：`validate` 的 `meta.warnings` 带 `W_WRITE_SKIP`（"检测到写语句，已跳过本体校验：写操作由 Ranger 权限控制负责鉴权"）；hook 侧对应 WARN 日志（含 `executionId` / `datasource`）。
- 写场景**不产生任何 issue**（既不产生 `R0`，也不产生 `W_PARSE_FAILED`），`ok=true`、`issues=[]`；`/execute`、`/submit` 都不会因此返回 409。
- Hive 写语法（`INSERT OVERWRITE TABLE`、`INSERT OVERWRITE DIRECTORY`、`FROM ... INSERT ...` 多路插入）既然不解析，就不再需要解析前归一——此前为写场景引入的归一化逻辑已随策略一并删除。
- `scene=batch` 不再把只读解析失败升级为 `R0`；只读脚本在任何 `scene` 下都按同一 fail-open 口径处理。
- 基线装载失败/内部异常：只读场景 fail-open（`W_GUARD_INTERNAL_ERROR`），写场景根本不会进入校验。

与既有 DDL 门禁策略的分工：`AbstractBaseExecutionStrategy` 的 DDL 解析门禁与 `businessDomainGate` 保持不变；本体守卫只负责**只读分析的语义校验**，写操作的鉴权与准入由 Ranger 与引擎侧负责，两者不重叠。

**守卫不做权限判定**：不校验数据源/库表/列的访问权，不校验角色与资产可见性，不读 `SecurityContext` 做准入决策；`submitBy` 仅用于审计日志。因此守卫的 409 只可能由本体一致性 error 触发，固定为下列三种码（另加 `fail-open-readonly=false` 时的 `R0_GUARD_UNAVAILABLE` 兜底）：

| 可触发 409 的码 | 语义 | 不触发 409 的码（warning） |
|---|---|---|
| `R1_NO_RELATION_PATH` | 两表在本体中无关系路径 | `R1_JOIN_UNMODELLED_TABLE` / `R1_WEAK_RELATION_ONLY` / `R1_EVIDENCE_AMBIGUOUS` |
| `R1_JOIN_PAIR_MISMATCH` | join 列对与声明外键不一致 | `R2_DOMAIN_AMBIGUOUS` / `R3_OPTIONAL_FK_INNER_JOIN` / `R4_FANOUT_UNAGGREGATED` |
| `R2_ENUM_INVALID` | 字面量不在属性值域 | `W_PARSE_FAILED` / `W_ENGINE_UNKNOWN` / `W_TABLE_OFFLINE` 等降级码 |

权限类失败**永远不走** 409：未登录是 401（Spring Security），Ranger 拒权/表不可见由引擎返回执行错误，DDL 权限不足由 `AbstractBaseExecutionStrategy` 抛 `SecurityException`（沿用既有通道），三者都不会被包装成 `E_SQL_ONTOLOGY_BLOCKED`。


### 4.6 无发布基线的行为

| 环节 | 行为 |
|---|---|
| `validate` 端点 | HTTP 200 / `code=200`；`data.ok=true`、`data.parseable=true`、`data.publishVersion=null`、`data.issues=[]`；`meta.warnings=[{code:"E_NO_BASELINE", message:"尚无发布版本，未做本体校验"}]` |
| hook | **放行**（不抛异常），只写一条 WARN 日志 |
| 前端 / agent | 展示"尚未发布本体，本次未做本体校验"，不得显示为通过 |
| 判定依据 | `PublishVersionResolver` 在无 SUCCESS 版本时抛 `E_PUBLISH_VERSION_NOT_FOUND`（404）；Guard **捕获该异常**转为上述降级，不向上抛 |

### 4.7 API 契约：`POST /api/asset-contract/sql/validate`

**响应信封**统一为 `Result<T>`（`code` / `message` / `data` / `meta`，`meta` 为 null 时不序列化）：

```
POST /api/asset-contract/sql/validate
请求体:
{
  "sql": "string",                 // 必填，可多语句
  "datasource": "string",          // 必填，数据源名称（与 /execute 的 datasources[] 同源同解析）
  "engineType": "string",          // 可选，数据探索数据源选择框透传的 DatasourceType code（如 hive/kyuubi）
  "datasourceId": 123,             // 可选，仅用于与名称一致性校验；不一致 → 400
  "publishVersion": 42,            // 可选，缺省取最近成功发布
  "scene": "explore"|"batch"       // 可选，缺省由语句类型推断（§4.5）；只允许收紧，不允许放宽
}
```

- `datasource` 与 `engineType` 均来自数据探索的数据源选择框：后端**按名称**解析数据源，`storageEngine` 恒取
  `DatasourceConfig.storageEngine`；`engineType` 仅做一致性校验（命中 `datasourceType` 或 `storageEngine` 均可），
  **不得**用它替代 `storageEngine`（kyuubi/spark 是执行类型，不是存储类型）。
- 缺参错误（`code=400`，HTTP 200）：`sql` 为空 → `"sql 不能为空：请提交需要校验的 SQL 或脚本"`；
  `datasource` 为空 → `"datasource 不能为空：请先在数据探索的数据源选择框中选择一项"`；
  名称解析失败 → `"数据源不存在或未注册：<name>（请确认与数据源选择框中的名称一致）"`；
  `engineType` 与数据源不一致 → 400 并回显 `datasource / datasourceType / storageEngine / engineType`。

```jsonc
// HTTP 200
{
  "code": 200,
  "message": "操作成功",
  "data": {
    "ok": false,                       // 是否无 error 级 issue
    "parseable": true,                 // 至少一条语句被 JSqlParser 成功解析
    "mode": "observe",                 // 生效模式 off | observe | enforce（唯一定义位置，见字段约定）
    "publishVersion": 42,              // 本次判定实际依据的版本；无基线时为 null
    "datasource": "dw_hive_prod",
    "storageEngine": "hive",
    "statements": [
      { "index": 0, "kind": "SELECT", "parseable": true, "ok": false }
    ],
    "issues": [
      {
        "code": "R1_NO_RELATION_PATH",     // 规则码，见 §5.1
        "severity": "error",               // error | warning
        "rule": "R1",
        "statementIndex": 0,
        "message": "orders 与 sellers 在本体中没有关系路径",
        "suggestion": "改走 orders.customer_id → customers.id；或补充本体关系",
        "sqlSnippet": "join sellers s on s.seller_id = o.seller_id",  // ≤120 字符
        "assetIds": ["bentity:orders", "bentity:sellers"],            // 0..n
        "impact": "该连接会产生笛卡尔放大，结果行数与金额指标均不可信"   // 影响说明
      }
    ]
  },
  "meta": {
    "publishVersion": 42,
    "currentPublishVersion": 45,
    "stale": true,
    "warnings": [ { "code": "W_PUBLISH_VERSION_STALE", "message": "…" } ],
    "elapsedMs": 37
  }
}
```

字段约定：

- `data.ok`：**无 `severity=error` 的 issue** 即 true（warning 不影响）。
- `data.statements[].ok`：与 `data.ok` **同一口径**——该语句没有任何 `severity=error` 的 issue 即 true；`observe`/`off` 下 error 已降级为 warning，因此 `data.ok` 与每条 `statements[].ok` 必须同时为 true，不允许出现"整体 ok 但语句 ok=false"。
- `data.statements[].parseable`：单条语句是否被解析成功，与 `ok` 相互独立（只读解析失败是 `parseable=false` + `ok=true` + `W_PARSE_FAILED`）。
- `data.parseable`：与 `ok` **相互独立**。解析失败时 `parseable=false`，`ok` 按 §4.5 场景决定（fail-open 时 `ok=true` 但带 `W_PARSE_FAILED`）。
- `data.issues[]` 字段固定为 `code / severity / rule / statementIndex / message / suggestion / sqlSnippet / assetIds / impact` 九个；级别只由 `severity` 表达，**不存在**额外的 `error` 布尔字段（`SqlGuardIssue.isError()` 仅用于判定，标注 `@JsonIgnore` 不参与序列化）。
- `data.guard`：写场景跳过标记，结构见 §4.8（`{status,reason,statementIndexes?}`）；未跳过时不返回。
- `data.mode`：本次判定的**生效模式**（`off / observe / enforce`），是响应中 mode 的**唯一定义位置**；
  `off`/`observe` 下 error 会被降级为 warning，前端据此展示"未校验/仅观察"徽标。`meta` 不重复放 mode。
- `meta` 沿用 `OntologyMeta` 结构（`publishVersion` / `currentPublishVersion` / `stale` / `warnings` / `elapsedMs`），与 `/search/resources` 完全一致。
- `stale=true` 时调用方**必须**重新检索，不得继续用旧版本结果规划（见 §7.3）。

### 4.8 拒绝通道：`E_SQL_ONTOLOGY_BLOCKED`

hook 拒绝**不是**普通 500，必须是结构化通道（**只承载本体一致性 error，不承载任何权限类失败**）：

| 项 | 口径 |
|---|---|
| 业务码 | `code=409`（与既有 `PublishErrorCode` 冲突类同构，`Result.code` 承载） |
| 错误标识 | `data.errorCode = "E_SQL_ONTOLOGY_BLOCKED"` |
| 触发条件 | `mode=enforce` 且只读脚本存在 error 级本体 issue，码集固定为 `R1_NO_RELATION_PATH` / `R1_JOIN_PAIR_MISMATCH` / `R2_ENUM_INVALID`（另加 `fail-open-readonly=false` 时 `R0_GUARD_UNAVAILABLE` 兜底）；warning-only、写场景、权限类失败均不触发 |
| 结构 | `data.issues` 与 §4.7 的 `issues[]` **完全同构**（同一 Java 类型，序列化字段一致） |
| 附加 | `data.executionId`、`data.publishVersion`、`data.datasource`、`data.statementCount` |
| 不含 | 不返回 payload 原文、不返回他人资产、不返回堆栈、不返回权限判定结果 |

实现要点（已核实的现状约束）：

- `ExecutionStrategy.checkPermission` 返回 `void`，既有失败用 `SecurityException`；Guard **不复用** `SecurityException`，新增 `SqlOntologyBlockedException extends BusinessException`，`getData()` 直接放 issues 载荷。
- `CodeExecutionController` 现在 `catch (BusinessException e) { return Result.error(e.getCode(), e.getMessage()); }`（`/execute` L79、`/submit` L124）——**会丢掉 `getData()`**。必须在该 catch 之前新增 `catch (SqlOntologyBlockedException e)`，返回 `new Result<>(e.getCode(), e.getMessage(), e.getData())`；其余 `BusinessException` 分支保持原样。
- **`CodeExecutionService.executeCode` 必须先于 `catch (BusinessException)` 重新抛出 `SqlOntologyBlockedException`**，且不得把失败结果写入 `resultCache`。否则异常在 service 内就被吞成 `data.success=false` 的普通失败，控制器分支永远收不到 409（`/submit` 的 `checkPermission` 在 `submit` 之前调用，不受影响）。
- `GlobalExceptionHandler.handleBusinessException` 已支持 `data` 透传（`new Result<>(code, message, e.getData())`），可作为该异常逃逸到 MVC 层时的兜底。

**两条路径的呈现方式**：

| 路径 | 端点 | 时序 | 呈现 |
|---|---|---|---|
| 同步 | `POST /development/execution/execute` | `executeCode` → `checkPermission`（L103）→ `execute` | 直接在 `Result` 中返回上述结构；**不执行任何语句**，`resultCache` 不写入 |
| 异步 | `POST /development/execution/submit` | `submitCode` → `checkPermission`（**L155，请求线程**）→ 线程池 `execute` | 在**请求线程内**抛出，HTTP 同步返回同一结构；`executionId` 未提交到线程池，`resultCache` 无该任务 → 前端**不会**出现"任务已提交但查不到结果"的悬空态 |

异步路径的关键点：`checkPermission` 在 `executorService.submit(...)` **之前**调用，此时 `SecurityContext` 可用——因此拦截日志与审计能带上真实 `submitBy`，不需要把校验推迟到工作线程（若推迟，`SecurityContext` 已置空，且拒绝只能通过轮询结果体现）。注意：这里取 `submitBy` **只为日志留痕**，不做任何身份/权限判定（见 §4.10）。

**写场景跳过契约（`guard`）**：

- 写语句（`INSERT` / `UPDATE` / `DELETE` / `MERGE` / `DROP` / `ALTER` / `CREATE` / `TRUNCATE` 等）**一律不返回 409**，也不产生任何 issue；`/execute`、`/submit` 与 `/sql/validate` 的响应 `data` 里固定带同一结构：

```json
{"guard": {"status": "skipped", "reason": "write", "statementIndexes": [0]}}
```

| 字段 | 说明 |
|---|---|
| `status` | 固定 `"skipped"`；未跳过时 `data.guard` 为 `null`（不返回该字段） |
| `reason` | 固定 `"write"`（当前唯一的跳过原因；若未来新增跳过原因，扩展该枚举而不是新增布尔字段） |
| `statementIndexes` | 当前写语句在脚本中的序号（0 起，与 `statements[].index` 同口径）；为空时省略该字段 |

- 唯一数据来源是 `SqlGuardMarker`（Java record），`/sql/validate` 的 `data.guard`、`/execute`、`/submit` 的 `data.guard` 都序列化这同一个类型——**不要**再引入 `writeSkipped` / `skipped` / `guardSkipped` 之类的零散布尔别名。
- 执行结果透传链路：`SqlOntologyGuard.checkExecution` 返回 `SqlGuardMarker` → `AbstractBaseExecutionStrategy.runOntologyGuard` 写入 `CodeExecutionContext.guardMarker` → `CodeExecutionService.executeCode / submitCode` 把 `context.getGuardMarker()` 写到 `CodeExecutionResult.guard`（异步路径在提交回执与最终结果上都写）。
- 跳过时的可观测性：`/sql/validate` 的 `meta.warnings` 含 `W_WRITE_SKIP`；hook 侧输出 WARN 日志（`executionId` / `submitBy` / `datasource` / `statementIndexes`）。

### 4.9 Hook 挂载点（已核实）

执行链路现状：

- `/development/execution/execute` → `CodeExecutionService.executeCode`（L78）
- `/development/execution/submit` → `CodeExecutionService.submitCode`（L130）
- 两条路径都经由 `ExecutionStrategyFactory.getStrategy(...)` 后调用 `strategy.checkPermission(context)`
- 6 个策略类继承 `AbstractBaseExecutionStrategy`（`AbstractJdbcExecutionStrategy` → `KyuubiExecutionStrategy`，以及 `Spark` / `Flink` / `Kafka` / `HBase`），**没有任何子类覆写 `checkPermission`**

**定稿：hook 挂在 `AbstractBaseExecutionStrategy.checkPermission` 内部**（`super` 逻辑跑完后、方法返回前），一次挂载即覆盖 `/execute` 与 `/submit` 两条路径及全部 SQL 策略。

进入 Guard 的前置条件（不满足直接 return，不产生任何语义）：

```java
context.getCodeType() == CodeType.SQL
&& context.getPrimaryDatasourceConfig() != null
&& guard 支持的 storageEngine 白名单命中（§4.12）
```

`Spark` / `Flink` / `Kafka` / `HBase` 的非 SQL 代码本就在 `checkPermission` 开头按 `codeType != SQL` 早退；SQL 类型的 Spark/Flink 提交若存储引擎不在白名单，同样不进 Guard。

**若后续发现不经 `CodeExecutionService` 的轻量查询入口**（如数据探索的直连查询），Guard 作为单体组件在该入口再调一次；规则实现只有一处，hook 可多处。

### 4.10 职责边界：守卫 / Ranger / 既有执行门禁

| 维度 | 本体守卫（`ontology/v2/sqlguard`） | Ranger（引擎侧） | 既有执行门禁（`AbstractBaseExecutionStrategy` / Spring Security） |
|---|---|---|---|
| 管什么 | **本体一致性**：关系路径与方向、join 列对、值域、可空外键、扇出（R1–R4） | **权限**：库/表/列读写授权、行过滤与脱敏、列可见性 | **准入与身份**：登录态（401）、DDL 权限（仅超管/运维）、建表业务域门禁、无法解析的 DDL 默认拒绝 |
| 触发形态 | `mode=enforce` 且命中 R1/R2 error → `409 + E_SQL_ONTOLOGY_BLOCKED`；其余 warning 只提示 | 引擎鉴权失败 → 执行报错（如 `Permission denied`），原样回传执行日志 | `SecurityException` / `BusinessException`（沿用既有错误码），不经守卫 |
| 依据 | 已发布本体（`publishVersion`）的 `declared_fk` 证据与 `valueDomain` | Ranger policy（库表/列/角色） | 用户角色、`businessDomainGate`、Calcite DDL 解析结果 |
| 明确不做 | 不判断"用户是否有权访问该数据源/表/列"，不判断角色与资产可见性，不读 `SecurityContext` 做准入决策；`submitBy` 只用于审计日志 | 不判断 SQL 是否合乎本体语义 | 不判断本体语义 |
| 覆盖范围 | 只读 SQL（写场景整体跳过，见 §4.5） | 所有读写请求 | DDL 与身份准入 |

> 结论：守卫**不是权限兜底**。它不因"表不可见/无权访问"拦截，也不因"权限不足"返回 409；反过来，Ranger 也不承担本体语义判断。后续若需要新的准入控制，应加在 Ranger 或执行门禁，而不是 sqlguard。

| 项 | 口径 |
|---|---|
| 鉴权 | 与既有 `/api/asset-contract/**` 一致：`JwtAuthenticationFilter` + `SecurityConfig`；未登录 → `code=401`。不因新增端点放宽任何规则 |
| 数据权限 | 平台侧**不做**前置数据权限（与 `AbstractBaseExecutionStrategy` 注释一致：库表读写/列可见性/脱敏统一由 Ranger 在引擎侧处理）。本端点只做语义校验，不返回任何行数据 |
| 可校验范围 | `datasource` 必须能被 `datasourceConfigService.getDatasourceByName` 解析，否则 `code=400`；不跨数据源借用基线。注意：这是"参数可解析性"校验，不是访问权校验 |
| 泄露边界 | issues 只含：规则码、`severity`、`statementIndex`、message、suggestion、`sqlSnippet`（≤120 字符，**仅回显调用方自己提交的 SQL 片段**）、`assetIds`（本体公开身份）、impact。**不返回**资产 payload 原文、其它租户资产、内部异常堆栈、表结构清单 |
| 枚举值泄露 | `R2_ENUM_INVALID` 的 suggestion 只给"该列允许的取值个数 + 前 3 个值"（`ddl_declared` 视为已公开），`manual_confirmed` 值域默认不展开 |

### 4.11 拦截审计与可观测

**定稿：M1 不新增独立审计表。**

| 通道 | 内容 |
|---|---|
| 结构化日志 | `WARN`，字段固定：`executionId` / `submitBy` / `datasource` / `publishVersion` / `statementIndex` / `ruleCode` / `assetIds` |
| 执行日志流 | 拒绝时向 `executionLogListener` 写一条 `[本体校验] 拒绝执行：R1_NO_RELATION_PATH …`，在既有执行日志面板可见 |
| 既有审计 | `@AuditLog` 已在 `/execute`、`/submit` 上。注意：`AuditLogAspect` 只记录**请求级**结果（控制器内部 catch 后仍回 200），**不会**记录拦截原因——因此不能依赖它做拦截审计 |
| 后续 | 若合规需要"可检索的拦截审计"，在实现阶段决定是复用 `OperationAuditLog`（追加 `errorCode` 字段）还是新建表；本文不预设 |

### 4.12 配置项与灰度

| 配置 key | 默认 | 说明 |
|---|---|---|
| `dataforge.ontology.sqlguard.enabled` | `false` | 总开关（feature flag）。关闭时 hook 与端点均不参与判定，`validate` 返回 `W_GUARD_DISABLED` 的降级结果 |
| `dataforge.ontology.sqlguard.storage-engines` | `hive,doris,mysql,postgresql,clickhouse,starrocks` | 场景白名单：只对这些 `storageEngine` 启用。取值即 `DatasourceType` code |
| `dataforge.ontology.sqlguard.mode` | `off` | `off` / `observe` / `enforce`。`observe` = **warning-only 观察期**：所有 error 级 issue 强制降级为 warning，hook 恒放行，仅在日志与前端徽标中标注 |
| `dataforge.ontology.sqlguard.fail-open-readonly` | `true` | 只读语句 fail-open（§4.5） |
| `dataforge.ontology.sqlguard.cache-ttl-seconds` | `600` | 兜底 TTL（仅防脏读，主失效靠 `publishVersion`） |
| `dataforge.ontology.sqlguard.rule.r3-enabled` | `false` | R3 单规则开关（M4 打开） |
| `dataforge.ontology.sqlguard.rule.r4-enabled` | `false` | R4 单规则开关（M4 打开） |

灰度顺序：`mode=observe` 跑满一个发布周期（确认误报率）→ 探索链路 `enforce` → 写/调度链路 `enforce`。
validate 响应通过 `data.mode` 回显生效模式（`off / observe / enforce`），便于前端与 agent 展示观察期徽标。

---

## 5. 错误码与规则码总表（唯一定义处）

### 5.1 规则码

| 码 | 级别 | 规则 | 含义 / 处置建议 |
|---|---|---|---|
| `R1_JOIN_UNMODELLED_TABLE` | warning | R1 | 参与表未建模/已下线/身份不可解析 → 跳过判定 |
| `R1_JOIN_PAIR_MISMATCH` | error | R1 | 有关系但 join 列对不匹配证据；suggestion 列出合法列对 |
| `R1_NO_RELATION_PATH` | error | R1 | 两表都在本体但无任何关系 |
| `R1_WEAK_RELATION_ONLY` | warning | R1 | 仅有 `business_inference` 等非 `declared_fk` 关系 |
| `R1_EVIDENCE_AMBIGUOUS` | warning | R1 | 证据与 `fromEntity`/`toEntity` 方向自相矛盾，该关系不作硬证据 |
| `R2_ENUM_INVALID` | error | R2 | 字面量不在 `allowedValues` |
| `R2_DOMAIN_AMBIGUOUS` | warning | R2 | 同一物理列多属性值域不一致，放弃判定 |
| `R3_OPTIONAL_FK_INNER_JOIN` | warning | R3 | 可空外键用 INNER JOIN，可能丢行 |
| `R4_FANOUT_UNAGGREGATED` | warning | R4 | one_to_many 多侧直接聚合，重复计数 |

### 5.2 环境 / 降级码（放在 `meta.warnings` 或作为 warning issue）

| 码 | 触发 |
|---|---|
| `E_NO_BASELINE` | 无成功发布版本（§4.6） |
| `W_PUBLISH_VERSION_STALE` | 显式版本落后于当前版本（复用既有码） |
| `W_PARSE_FAILED` | JSqlParser 解析失败（附行号/偏移） |
| `W_ENGINE_UNKNOWN` | `storageEngine` 为空，无法定位身份 |
| `W_TABLE_OFFLINE` | 表资产已墓碑 |
| `W_GUARD_INTERNAL_ERROR` | Guard 内部异常/基线装载失败，只读场景 fail-open 降级 |
| `W_GUARD_DISABLED` | 总开关关闭 |
| `W_RULE_DISABLED` | 单规则开关关闭（R3/R4） |
| `W_WRITE_SKIP` | 检测到写语句，整体跳过本体校验（写操作由 Ranger 权限控制负责鉴权） |
| `R0_GUARD_UNAVAILABLE` | 仅当 `fail-open-readonly=false` 且只读校验内部异常时使用的兜底 error；写场景不再产生该码 |

### 5.3 业务错误码

| 场景 | HTTP | `code` | 附加 |
|---|---|---|---|
| 参数非法（缺 `sql` / 缺 `datasource` / `datasource` 解析失败 / `datasource` 与 `datasourceId` 不一致 / `engineType` 与数据源不一致） | 200 | 400 | `message` 指明字段与可选值 |
| 未登录 | 200 | 401 | 沿用既有 |
| 显式 `publishVersion` 不存在或非 SUCCESS | 200 | 404 | `E_PUBLISH_VERSION_NOT_FOUND`（复用） |
| **hook 拒绝**（仅只读脚本命中本体一致性 error：`R1_NO_RELATION_PATH` / `R1_JOIN_PAIR_MISMATCH` / `R2_ENUM_INVALID`，`mode=enforce`；`fail-open-readonly=false` 时另有 `R0_GUARD_UNAVAILABLE` 兜底） | 200 | 409 | `data.errorCode=E_SQL_ONTOLOGY_BLOCKED` + `data.issues`；写场景、权限类失败（401 / Ranger 拒权 / DDL `SecurityException`）都不会走到该分支 |
| 校验服务自身故障（NPE 等未捕获） | — | — | 不应出现；由 Guard 内部兜底转 `W_GUARD_INTERNAL_ERROR` |

> 既有语义：项目统一 **HTTP 200 + 业务码**（`GlobalExceptionHandler` 对 `BusinessException` 显式 `@ResponseStatus(OK)`），Guard 全部沿用，不引入非 2xx。

### 5.4 非 2xx 与不可用时的闭环

| 调用方看到 | 只读（探索） | 写（编码/调度） |
|---|---|---|
| HTTP 非 2xx / 超时 | 视为"未做本体校验"，放行 + 前端黄色提示 | 拒绝执行 + 明确提示"校验服务不可用" |
| `code=200` `ok=true` | 放行 | 放行 |
| `code=200` `ok=false` | 有 error 级 issue → 硬拦（探索场景 error 也拦） | 硬拦 |
| `code=400/404` | 提示参数/版本问题，不执行 | 同 |

---

## 6. 状态流转

### 6.1 校验态（单次 validate 调用）

```
        ┌──────────┐  sql 为空/参数错
        │  INIT    ├──────────────────────────────► BAD_REQUEST (code=400)
        └────┬─────┘
             │ 脚本分类（语句类型）
   ┌─────────┴───────────────────────┐
   │                                 │
   ▼                                 ▼
只读脚本                        含写语句（写场景）
   │ 拆分 + 解析                    │ 整体跳过：不解析、不判定
   ├── PARSED ──► 规则判定 ──► PASSED / BLOCKED（enforce 下 409）
   ├── PARSE_FAILED ──► DEGRADED (ok=true, W_PARSE_FAILED, hook 放行)
   └── 无基线 ────► NO_BASELINE (ok=true, E_NO_BASELINE, hook 放行)
                                    └──► SKIPPED (ok=true, issues=[], W_WRITE_SKIP, hook 放行；鉴权由 Ranger 负责)
```

### 6.2 执行态（一次提交）

```
IDLE ──提交──► VALIDATING ──┬─ PASSED/DEGRADED/NO_BASELINE ──► SUBMITTED ──► RUNNING ──► SUCCEEDED / FAILED
                            └─ BLOCKED ──────────────────────► REJECTED（不进入 SUBMITTED，无 executionId 入队）
                                                                  │
                                             前端展示 issues 面板 ◄┘
```

`REJECTED` 是终态，**不产生可轮询的执行记录**（这解决了"异步提交却查不到结果"的悬空态）。

### 6.3 版本态（会话内）

```
PINNED(N) ──search/validate 返回 meta.stale=true──► STALE(N) ──重新检索并取新版本──► PINNED(M)
```

规则：

- 会话内所有读（search / published / validate）**必须携带同一个 N**；
- `stale=true` 只表示"有更新版本"，**不自动切换**（服务端不钉定、不拒绝跨版本，见 `PublishVersionResolver` 注释）；
- 切换时机由调用方决定：agent 在 `stale` 时先重新检索再规划（§8.3）；前端在下次执行前重新 validate。

---

## 7. 检索与详情：统一钉版本

### 7.1 现状与问题

| 端点 | 现状 | 问题 |
|---|---|---|
| `POST /asset-contract/search/resources` | 接受 `publishVersion`，`Result<SearchResult>` + `meta` | 正确，可钉 |
| `GET /asset-contract/assets/detail?assetId=` | **只接受 `assetId`**，读 `asset_current` 当前头 | 可能读到草稿/新版本 → **跨版本混读** |
| `GET /asset-contract/assets/published` | 接受 `publishVersion` + `includePayload`，但 `entityType` **必填** | 缺少"按 assetId 集合取"的能力 |

### 7.2 定稿方案

1. **分析读面一律走 `/assets/published`**：`/assets/detail` 仅限工作台编辑场景（读当前头），**dsh-agent 与数据探索前端禁止调用 `/assets/detail`**。
2. `/assets/published` 增加可选参数 `assetIds`（逗号分隔，≤50）：
   - 传 `assetIds` 时 `entityType` 改为**可选**，按 ID 精确读取（忽略 `offset`/`limit`）；
   - `includePayload` 在**两个分支上口径一致**：`false` 时不回表取内容、`payload=null`；`true` 时返回内容根。实现复用 `AssetReadService.publishedContentsByIds`（按 500 分批，不会混入当前头或后续草稿），ID 分支通过 `includePayload` 控制是否加载 `asset_payload` 列。
3. `publishVersion` **显式传递**：agent 首次读取当前版本后，会话内所有请求显式携带 N；缺省行为（取最近成功发布）只用于"首次探测"。
4. **返回结构统一**：`/assets/published` 的 `payload` 字段是**内容根** `{payload, relations}`，而 `/assets/detail` 已经把 `payload` / `relations` 拆成两个字段。消费方必须按同一口径解析（`payload.payload` → 业务 payload，`payload.relations` → 关系），网关客户端 `normalizeEntity` 已做兼容，**新增的检索/校验路径必须复用该归一化函数**，不得另写一套。

### 7.3 禁止事项

- 禁止"检索引擎 A 版、详情读当前头"的混合读取；
- 禁止不传 `publishVersion` 的详情读取出现在分析链路；
- 禁止用 `/assets`（`scope=latest`）清单来展开 payload（列表不加载 payload，且是工作区头）。

---

## 8. data-agent 设计（瘦客户端）

完全复用 onto-agent 脚手架（`df-onto-mode` 已在生产使用）。

| 层 | 内容 |
|---|---|
| dsh-agent 新插件 `df-data-mode` | 工具：`data_search_ontology`、`data_run_sql`（**内置强制校验**）、`data_validate_sql`（独立自查）；`isDataAgent` + `requiresMode: "data"` |
| sdk | `mode.ts` 增 `isDataAgent`；`define-tool.ts` 的 `requiresMode` 联合类型增 `"data"`；`session-context.ts` 的合法 mode 数组增 `"data"` |
| 网关客户端 | `core/gateway/client.ts` 增 `searchResources()` 与 `validateSql()`，并新增 `requestEnvelope()` 暴露 `meta` |
| 系统提示 | 只注入本体目录概览（域/实体名清单）+ 工具说明，不注入全量字段——细节按需检索 |

### 8.1 关键设计：校验内置于 run

`data_run_sql` 每次先调 validate：

- `data.ok=false` → **不执行**，把 `issues` 作为工具结果回灌模型（`ok=false` + `data.issues`），模型修复后重试；
- `data.ok=true` 且有 warning → 执行，warning 随结果一并回传给模型（让模型在结论里说明口径风险）。

### 8.2 网关客户端改造（已核实的现状约束）

`OntologyClient.request()`（`dsh-agent/src/core/gateway/client.ts` L119–L164）目前**只返回 `env.data`，丢弃 `meta`**，且非 2xx / `code ∉ {0,200}` 一律抛 `ONT_BACKEND_ERROR`。定稿：

| 改造 | 说明 |
|---|---|
| 新增 `private requestEnvelope<T>(...)` | 返回 `{ code, message, data, meta }`，沿用同一套错误归一化 |
| `request<T>()` 保持签名不变 | 内部改为 `(await this.requestEnvelope<T>(p)).data`，既有调用方零改动 |
| 新增 `searchResources(req)` | 走 `requestEnvelope`，返回 `data` + `meta` 两者 |
| 新增 `validateSql(req)` | 同上 |
| 新增 `publishedByIds(ids, publishVersion)` | 调 `/assets/published?assetIds=...`，复用 `normalizeEntity` |
| `assetDetail()` 使用范围收窄 | 保留方法但**仅工作台编辑场景调用**；分析链路禁止（§7.2） |

**meta 的落地路径**：dsh 工具信封固定为 `{ok, data, error}`（`define-tool.ts` 的 `OUTPUT_SCHEMA`），模型看不到 `meta`。因此 `data_search_ontology` / `data_validate_sql` 的 handler **必须把 `meta.publishVersion` / `currentPublishVersion` / `stale` / `warnings` 合并进工具结果的 `data`**，模型才能感知版本错位。

### 8.3 版本一致性

- 会话内维护 `pinnedPublishVersion`：首次 `data_search_ontology` 不带版本，取返回的 `meta.publishVersion` 写入会话态；
- 后续 search / published / validate 全部显式带该值；
- 任一响应 `meta.stale=true` → 先重新检索（仍用旧版本读，读到后再决定是否升版），并在工具结果里显式说明"你的检索基于 N 版，当前已 M 版，请重新检索后再规划"。

### 8.4 修复循环上限

| 项 | 口径 |
|---|---|
| 上限 | **同一会话内连续 3 次** `data_run_sql` 因 error 级 issue 被拒 |
| 计数 | 按 `(会话, 规范化SQL 之外的整体尝试次数)` 计——同一 SQL 重复提交也算一次，避免绕圈 |
| 达到上限 | 第 4 次不再自动重试：工具返回 `ok=false` + `E_REPAIR_LIMIT`，提示"已自动修复 3 次仍未通过，请与用户确认口径/关系后再试"，**交还用户** |
| 重置 | 用户明确回复新的业务需求（新的用户轮次）后清零 |
| 禁止 | 不得通过改写 SQL 只为了绕过 issue 而改变业务含义；提示词明确"不得为了让校验通过而删除 join/过滤条件" |

### 8.5 工具清单

| 工具 | 必填参数 | 行为 |
|---|---|---|
| `data_search_ontology` | `query` | 调 search（钉版本）→ 对 top 命中按 `assetIds` 调 `/assets/published` 展开；返回摘要 + `publishVersion` + `stale` |
| `data_validate_sql` | `sql` | 只校验不执行；返回 issues 全量 |
| `data_run_sql` | `sql` | 先 validate（error 直接回灌）→ 通过后提交执行；结果附 `publishVersion` 与 warning |

---

## 9. 前端设计

### 9.1 注册链（逐处，已核实）

新增 `data` 模式必须**同时**改动以下位置，缺一处就会出现"能建会话但工具被拒"或"插件起不来"：

| # | 文件 | 现状 | 改动 |
|---|---|---|---|
| 1 | `theia-ext/src/common/agent/dsh-session-context.ts` | `DshAgentMode = 'docs' \| 'code' \| 'onto'`（L11）；`resolveDshAgentMode`（L37） | 联合类型加 `'data'`；`resolveDshAgentMode` 增 `taskProfile=analysis && agent=data-agent` → `'data'`；注意 **`analysis` 当前映射到 `'code'`**，改动必须保证既有 code 轮次不受影响 |
| 2 | `dsh-agent/src/sdk/session-context.ts` | 合法性校验硬编码 `!["docs","code","onto"].includes(...)`（L38） | 数组加 `"data"`（**类型来自 #1，但这份数组是第二处真相**） |
| 3 | `dsh-agent/src/sdk/mode.ts` | `isDocsAgent` / `isCodeAgent` / `isOntoAgent`（L25–L58） | 增 `isDataAgent`：`bound.mode === 'data'`，无绑定时按 agent 名 `/(^\|[-_])data([-_]\|$)/` 兜底 |
| 4 | `dsh-agent/src/sdk/define-tool.ts` | `requiresMode?: "docs" \| "code" \| "onto" \| "docs-or-code"`（L19）；`enforceExecutionMode`（L25） | 加 `"data"` 分支 |
| 5 | `theia-ext/src/node/agent/engines/dsh-spec.ts` | `DATAFORGE_DSH_PLUGIN_IDS`（L329） | 在 `df-onto-mode` 之后插入 `'df-data-mode'`。**注意**：`dsh-agent/src/plugins/` 下已有 `df-general-mode` 不在清单内，本次新增前先核对清单与实际目录，避免"构建产物有、启动清单没有" |
| 6 | `scripts/build-dsh-plugins.mjs` | 扫描 `dsh-agent/src/plugins/*/index.ts` → 构建 → 复制到 `resources/dsh-plugins/<id>` | 无需改脚本；但 `build:dsh-plugins` 必须重跑，否则 `resolveDshPlugins` 抛 `E_DSH_PLUGINS_INCOMPLETE` |
| 7 | `theia-ext/src/common/agent/tasks.ts` | `analysis` profile `dshSupport: 'degraded'`、`dataTools: []`（L77–L89） | 新增/升级为 `dataTools: ['data_search_ontology','data_validate_sql','data_run_sql']`、`dshSupport: 'full'`，并写 data 模式的系统提示与 outputContract |
| 8 | `theia-ext/src/node/agent/service.ts` | `CODED_AGENTS = new Set(['docs-agent','code-agent','onto-agent'])`（L305） | 加 `'data-agent'` |
| 9 | `theia-ext/src/adapters/dsh.ts` | agent 身份映射 | 增 `data-agent` 身份 |

### 9.2 编辑器执行流程

```
用户点"执行"
 ① 本地闸口 validateSingleStatement()（DataExploreEditor L511–L566）
    · 去注释 → 按 ; 拆分 → 多 SELECT / 角色限制 / 首关键字检查
    · 不通过 → 直接提示，不发后端请求
 ② 后端 POST /api/asset-contract/sql/validate（带 datasource + publishVersion）
    · ok=false → issues 面板（规则码/片段/建议/影响），不执行
    · parseable=false → 与 ① 的语法错误并列展示，但**来源标注不同**
    · warning → 放行 + 面板黄标
 ③ handleExecute → 现有 TaskExecutionService 提交（/execute 或 /submit）
 ④ 后端 checkPermission hook 再校验一次（SQL 哈希缓存命中，近零开销）
    · 被拒 → 弹窗 + issues 面板（防绕过前端直调）
```

**三层语义必须并列且可区分**（不要合并成一个"校验失败"）：

| 层 | 来源 | 展示位置 |
|---|---|---|
| 角色/单语句闸口 | 前端本地 `validateSingleStatement` | 编辑区下方红色条 |
| 语法（AST） | 后端 `parseable=false` | issues 面板，标 `W_PARSE_FAILED` |
| 本体语义 | 后端规则码 `R1…R4` | issues 面板，按规则码分组 |
| 引擎侧语法 | `validateSqlSyntax`（无 HTTP 端点，暂不接） | 不展示（M4 再评估是否补端点） |

### 9.3 展示规范

- issues 面板字段：规则码（可点击复制）、`statementIndex`、`sqlSnippet`（等宽字体、高亮）、`suggestion`、`impact`、`assetIds`（可点开资产详情抽屉，**抽屉内必须带 `publishVersion`**）；
- 多语句：面板顶部按语句分组，标"第 N 条"；
- `meta.stale=true`：顶部黄条"本体已发布新版本（N → M），本次校验基于 N 版"，提供"重新校验"按钮；
- `mode=observe` 观察期：所有 error 级 issue 显示为**黄色参考建议**，执行按钮不禁用，并加"观察期"徽标。

---

## 10. 端到端流程

### 流程 A：自然语言探索（主链路）

```
用户输入"各州订单金额分布"
│
① 前端创建 data-agent 会话（dsh 引擎，data 模式）
│   系统提示只注入本体目录概览 + 工具说明
│
② 检索  模型调 data_search_ontology("州 订单 金额")
│   → POST /search/resources（首次不带版本，取 meta.publishVersion=N 并钉住）
│   → 命中 customer / order / order_item / payment 摘要
│   → GET /assets/published?assetIds=...&publishVersion=N&includePayload=true 展开
│
③ 规划  LLM 基于检索结果确定表/字段/聚合口径/join 路径
│   （price=销售额净额 vs payment_value 含运费——口径靠注释，纯 schema 给不出；
│    歧义时向用户澄清，不猜）
│
④ 生成+预检  data_run_sql(sql)
│   → POST /sql/validate（带 N）
│   ├─ error：issues 回灌 → 回 ③ 修复（≤3 次，超限交还用户）
│   └─ 通过：继续
│
⑤ 执行  → /execute 或 /submit → checkPermission hook 再校验（缓存命中）
│   ├─ 拒绝：409 + E_SQL_ONTOLOGY_BLOCKED + issues
│   └─ 通过 → KyuubiExecutionStrategy → 结果集
│
⑥ 前端渲染结果 + 语义标注（publishVersion、命中规则、口径说明）
```

预检与 hook 双重校验、单一权威：预检管体验，hook 管兜底（任何绕过 agent/前端的调用方也拦得住）。

### 流程 B：手写 SQL（编辑器）

见 §9.2。

### 流程 C：本体发布 → 基线刷新

```
建模工作台审批 + 点"发布"
 → 发布成功且 unchanged=false → publishVersion+1（**只有这条路径产生新版本**）
 → AssetPublishedEvent → Guard 证据缓存按新版本装载
 → 进行中的会话：下一次 search/validate 返回 meta.stale=true
 → agent 重新检索并升版；前端提示"重新校验"
unchanged=true → 版本号不变，缓存不失效
```

### 流程 D：其他执行路径复用（后续）

调度任务、数仓编码提交、质检 SQL 逐个接入同一 `checkPermission` hook——规则一处升级，全链路生效。这些入口的**只读** SQL 按 §4.5 校验并 fail-open；写 SQL 由守卫整体跳过（`W_WRITE_SKIP`），准入与授权交由 Ranger。

---

## 11. 边界行为矩阵（统一表）

| 场景 | 行为 |
|---|---|
| SQL 解析失败（只读，任意 `scene`） | fail-open：`ok=true` + `W_PARSE_FAILED`，hook 放行 |
| 含写语句（`INSERT`/`UPDATE`/`DELETE`/`MERGE`/`DROP`/`ALTER`/`CREATE`/`TRUNCATE` 等） | 整体跳过守卫：`ok=true` + `issues=[]` + `W_WRITE_SKIP`，hook 放行；不解析、不判定、不产生 `R0`；鉴权由 Ranger 负责 |
| Hive 写语法（`INSERT OVERWRITE TABLE` / `INSERT OVERWRITE DIRECTORY` / `FROM ... INSERT ...` 多路插入） | 均属写场景，直接跳过；不再需要解析前归一 |
| 涉及未建模/已下线表 | 跳过 R1，`R1_JOIN_UNMODELLED_TABLE` warning（不阻断） |
| 无发布基线 | `parseable=true` + `E_NO_BASELINE` warning，`issues=[]`，hook 放行（§4.6） |
| `business_inference` 关系 | 不作硬证据，`R1_WEAK_RELATION_ONLY` warning，仅检索可见 |
| 多语句（只读） | 后端逐语句校验（`SqlScriptSplitter`）；**任一语句 error → 整批拒绝**，issues 带 `statementIndex`；warning 不阻断整批 |
| 多语句（含写） | 整段按写场景跳过，不再逐语句判定 |
| 全角/引号标识符 | 交给 JSqlParser；解析成功则按标识符取值比较 |
| 列引用歧义（多表未限定列） | 跳过该列的 R2 判定，不猜 |
| 版本错位 | `meta.stale=true`，调用方重新检索 |
| 校验服务不可用 | 只读放行 + 提示（`W_GUARD_INTERNAL_ERROR`）；写场景不进入守卫 |
| 总开关关闭 | `W_GUARD_DISABLED` 降级，行为等同"未做本体校验" |

---

## 12. 分期落地

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M1 后端** | `SqlOntologyGuard`（JSqlParser 解析 + `SqlScriptSplitter` 逐语句 + 表身份映射 + R1/R2 + 缓存）→ `/sql/validate` 端点 → `checkPermission` hook → `E_SQL_ONTOLOGY_BLOCKED` 通道 | ① 幻觉 join 在 `/execute` 与 `/submit` 两条路径都被拒且 `data.issues` 可读；② 合法 SQL 放行；③ 只读解析失败 fail-open；④ 同 SQL 二次执行缓存命中；⑤ 无基线时放行且 `E_NO_BASELINE`；⑥ 多语句任一 error 整批拒绝；⑦ 含写语句整体跳过（`W_WRITE_SKIP`，不返回 409）；⑧ 职责边界：warning-only 不拦、权限类失败（401 / Ranger 拒权 / DDL `SecurityException`）不产生 `E_SQL_ONTOLOGY_BLOCKED`，守卫内不存在数据源/库表/列访问权与角色判定 |
| **M2 data-agent** | `df-data-mode` 插件 + 3 处 sdk 改造 + `requestEnvelope` + 3 个工具 + 修复循环上限 | ① `meta` 能被工具 handler 合并进结果；② 幻觉 join 被 issues 回灌后模型自修成功；③ 连续 3 次失败后交还用户；④ `stale` 触发重新检索 |
| **M3 前端** | 注册链 9 处改动落地 + 编辑器接 validate + issues 面板 + 三层语义并列展示 | ① `build:dsh-plugins` 后 11 个插件齐全、会话可建；② `requiresMode:"data"` 生效（code 会话调 `data_run_sql` 报 `E_TOOL_FORBIDDEN`）；③ 手写错误 SQL 被拦且面板可读；④ 与本地闸口错误可区分 |
| **M4 增强** | R3/R4 warning 规则、`validateSqlSyntax` 是否补端点、修复建议模板化、`many_to_many` 判定 | — |

---

## 13. 仍留待实现阶段决定的事项

1. ~~**`/assets/published` 加 `assetIds` 的实现形态**~~：已定稿为给现有 GET 加参数（`entityType` 变可选），见 §7.2。
2. **拦截审计是否落库**：本文定 M1 只落日志与执行日志流；若合规要求可检索审计，需决定复用 `OperationAuditLog`（加 `errorCode`）还是新建表。
3. **`mode=observe` 观察期的退出标准**：误报率阈值、样本量、由谁判定——需要与本体侧在灰度时共同确定。
4. **`data` 模式与既有 `analysis` profile 的关系**：`analysis` 目前映射到 `code` 模式且 `dshSupport: degraded`。是"新建 data 模式并把 analysis 迁过去"，还是"code 模式下按 profile 放行 data 工具"，会影响 §9.1 的 #1/#7/#8 改动范围。
5. **JSqlParser 对 Hive/Spark 私有语法的解析覆盖率**：需用真实生产 SQL 采样评估 `W_PARSE_FAILED` 比例；写场景已整体跳过守卫，不受解析覆盖率影响；只读场景若 `W_PARSE_FAILED` 过高，可按语句族（如含 `DISTRIBUTE BY` / `SORT BY` / `CLUSTER BY` / `TRANSFORM`）补充方言解析，但默认仍是 fail-open 放行。
6. **R2 与 `manual_confirmed` 值域的可见性**：本文规定默认不展开前 3 个值以外的人工值域；若业务要求完整可读，需产品确认。
7. **R4 的聚合识别边界**（`COUNT(DISTINCT)`、窗口函数、`QUALIFY`）——M4 实现时以真实用例回头收敛。
8. **多数据源语句**：`CodeExecutionRequest.datasources` 是列表，Guard 目前只按主数据源绑定基线与库；跨库 join 是否要按表逐个解析数据源，待定。
9. **职责边界已定稿（不再是待定项）**：守卫不做任何权限判定；权限统一交 Ranger，DDL 准入归既有执行门禁（§4.10）。若后续出现"某表对本用户不可见"类需求，应落在 Ranger/查询层，禁止加进 sqlguard。
