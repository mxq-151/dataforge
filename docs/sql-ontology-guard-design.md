# SQL 本体规则引擎 + data-agent 方案设计

> 状态：设计定稿，待实施（M1 → M4）
> 涉及仓库：`dataforge-server`（后端规则引擎）、`dataforge-new`（data-agent 与前端）
> 目标：用已发布本体的关系证据与属性值域，对分析 SQL 做"生成前检索、执行前校验"的全链路把关

## 1. 背景与动机

本体关系相对 DDL 的增量价值在于"列之间的业务语义"（方向、基数、合法性），可发现纯 DDL 无法发现的 SQL 错误：

| 错误类型 | 例子 | 依赖的本体信息 |
|---|---|---|
| 幻觉连接 | customers 与 sellers 直接 join（本体无关系路径） | 关系图连通性 |
| 同名列错配 | 两表都有 `order_id`，join 错列对 | declared_fk 证据列对 |
| 扇出重复计数 | 对 one_to_many 边直接 SUM 不聚合 | cardinality |
| INNER JOIN 丢行 | 可空外键（optional=true）用 INNER JOIN | relation.optional |
| 枚举值非法 | `WHERE order_status='finishd'` 不在值域 | valueDomain.allowedValues |
| 度量误用 | GMV 口径混用 price 与 payment_value | 属性 role 与注释 |

校验只信 `declared_fk` 证据；`business_inference` 关系置信度低，不进自动规则，仅检索可见。

## 2. 总体架构

```
┌─ 前端 theia-ext ─────────────┐   ┌─ dsh-agent ─────────────────┐
│ 数据探索编辑器 / Agent 会话    │←→│ df-data-mode 插件（data-agent）│
│ · issues 面板 / 即时软提示     │   │ · data_search_ontology        │
│ · 现有单 SELECT 闸口保留       │   │ · data_run_sql（内置校验）     │
└──────────────┬───────────────┘   │ · data_validate_sql           │
               │            HTTP（瘦客户端）       └──────┬──────┘
               ▼                                         ▼
┌─ dataforge-server（权威）───────────────────────────────────┐
│ SqlOntologyGuard（新模块 ontology/v2/sqlguard）              │
│ · Druid AST 解析 + 规则引擎 R1~R4                            │
│ · 数据源：已发布资产（BusinessRelation.evidence /            │
│   BusinessEntity.attributes[].valueDomain）                  │
│ · POST /api/ontology/v2/sql/validate                        │
│ · CodeExecutionService.executeCode 执行前 hook               │
└─────────────────────────────────────────────────────────────┘
```

**规则只在后端实现一次**；data-agent 与前端都是校验结果的消费方，不自行实现规则，避免规则漂移。

## 3. 后端设计：SqlOntologyGuard

### 3.1 规则集

| 规则 | 级别 | 逻辑 | 数据来源 |
|---|---|---|---|
| R1 join 白名单 | error | ON 条件列对必须命中 declared_fk 证据（含反向）；两端表都在本体但无关系路径 → error；任一表未建模 → 跳过不报 | `BusinessRelation.payload.evidence` |
| R2 枚举字面量 | error | WHERE/HAVING 中列字面量不在该列 `valueDomain.allowedValues` → error | `BusinessEntity.attributes[].valueDomain` |
| R3 可空外键 INNER JOIN | warning | optional=true 的关系被 INNER JOIN → 可能丢行（M4） | relation.optional |
| R4 未聚合扇出 | warning | one_to_many 关系 join 后直接 SELECT/SUM 无 GROUP BY（M4） | relation.cardinality |

硬性约定：

- 解析失败 **fail-open**（返回 warning"未做本体校验"，不阻断）——解析器永远不比业务正确；
- 校验基线默认 **published 版本**，草稿不参与（未评审规则不得影响分析），可选 `publishVersion` 覆盖；
- 缓存按 `publishVersion` 键控，发布新版本自动失效；SQL 解析结果按语句哈希缓存。

### 3.2 解析器选型

首选 **Alibaba Druid SQL parser**（`SQLStatement` AST，Hive/Spark/MySQL 方言支持最全；若工程已用 Druid 连接池则零新增依赖），备选 JSqlParser。实施前核查 `dataforge-server/pom.xml`。后端已有 DDL 解析基础设施（`DdlConstraintParser`、`TableConstraintDdlParser`）与方言枚举（quality 模块 `DqDialect`）可沿用风格。

### 3.3 API 契约

```
POST /api/ontology/v2/sql/validate
请求：{ sql: string, datasourceId?: number, publishVersion?: number }
响应：{ ok: boolean, parseable: boolean, publishVersion: number,
        issues: [{ code: "R1_JOIN_UNKNOWN_PAIR" | "R2_ENUM_INVALID" | ...,
                   severity: "error" | "warning", rule: string,
                   message: string, sqlSnippet?: string }] }
```

响应带 `publishVersion`，调用方可感知版本错位。

### 3.4 执行入口 hook（已定位）

执行链路（已核实）：

- 统一入口：`CodeExecutionService.executeCode`（`com.bigdata.modules.development.service.execution.CodeExecutionService` L78）
- 分发：`ExecutionStrategyFactory.getStrategy(engineType, codeType)`（L93/L142）
- SQL→Kyuubi：`KyuubiExecutionStrategy`（L182）继承 `AbstractJdbcExecutionStrategy.execute`（L52）

**Hook 位置：`CodeExecutionService.executeCode` 入口处**，条件限定 `codeType == SQL && engineType ∈ {Kyuubi 等 JDBC 族}`。Spark/Flink/Kafka/HBase 脚本不属于纯 SQL，不进 Guard。若数据探索另有更轻的查询入口（不经 CodeExecutionService），Guard 作为单组件在该入口再调一次——组件一处实现，hook 挂多个入口。

## 4. data-agent 设计（瘦客户端）

完全复用 onto-agent 脚手架（`df-onto-mode` 已验证的模式）：

| 层 | 内容 |
|---|---|
| dsh-agent 新插件 `df-data-mode` | 工具：`data_search_ontology`、`data_run_sql`（**内置强制校验**）、`data_validate_sql`（独立自查）；`isDataAgent` + `requiresMode: "data"` 门禁 |
| sdk 三件套 | `sdk/mode.ts`、`sdk/session-context.ts`、`sdk/define-tool.ts` 增加 `data` 模式 |
| 网关客户端 | `core/gateway/client.ts` 增 search 方法（封装 `/ontology/v2/search/resources`）与 validate 方法 |
| theia-ext | `common/agent/tasks.ts` 探索任务路由 → `data-agent`；`dsh-session-context.ts` mode 联合类型加 `'data'`；`engines/dsh-spec.ts` 插件清单；`node/agent/service.ts` CODED_AGENTS；`adapters/dsh.ts` 身份 |
| 系统提示 | 只注入本体目录概览（域/实体名清单）+ 工具说明，不注入全量字段——细节按需检索 |

关键设计：**校验内置于 run，不依赖模型自觉**——`data_run_sql` 每次先调 validate，error 级 issues 直接作为工具结果回灌模型，循环修复后才能执行。

### 4.1 已确认可复用的现有后端能力

| 能力 | 端点/类 | 说明 |
|---|---|---|
| 本体双路召回 | `POST /api/ontology/v2/search/resources`（`ResourceSearchController` → `DualRecallSearchService`） | 全文+向量（PgVector）RRF 融合，入参 `publishVersion/query/entityType/limit/offset/filters`，meta 带 `publishVersion/stale/warnings` |
| 资产展开 | `GET /api/ontology/v2/assets/detail` | 按 assetId 取属性注释/值域/关系证据 |
| 执行 | `CodeExecutionService` → Kyuubi | hook 挂载点 |

## 5. 前后端配合工作流程（核心）

### 流程 A：自然语言探索（主链路，五段式）

```
用户输入"各州订单金额分布"
│
① 前端创建 data-agent 会话（dsh 引擎，data 模式）
│   系统提示只注入本体目录概览 + 工具说明
│
② 检索  模型调 data_search_ontology("州 订单 金额")
│   → POST /search/resources（锚定当前 publishVersion）
│   → 命中 customer / order / order_item / payment 摘要
│   → 对 top 命中逐个 GET /assets/detail 展开：
│     customer_state（含值域）、price vs payment_value（口径注释）、
│     orders↔customers 的 declared_fk 证据列对
│
③ 规划  LLM 基于检索结果确定：表/字段/聚合口径/join 路径
│   （price=销售额净额 vs payment_value 含运费——口径选择靠本体注释，
│    纯 schema 给不出；歧义时向用户澄清，不猜）
│
④ 生成+预检  模型调 data_run_sql(sql)
│   → POST /sql/validate
│   ├─ error：规则码+sqlSnippet 回灌模型 → 回 ③ 修复循环
│   └─ 通过：继续
│
⑤ 执行  走现有探索执行链路提交
│   → executeCode hook → Guard 再校验（SQL 哈希缓存命中，近零开销）
│   ├─ error：拒绝执行 + issues（防绕过 agent 直调）
│   └─ 通过 → KyuubiExecutionStrategy → 结果集
│
⑥ 前端渲染结果 + 语义标注（publishVersion、命中规则、口径说明）
```

预检与 hook 双重校验、单一权威：预检管体验（模型快速自修），hook 管兜底（任何绕过 agent/前端的调用方也拦得住）。

### 流程 B：手写 SQL（编辑器）

```
输入 SQL → 点"执行"
① 前端 POST /sql/validate
   ├─ error → issues 面板展示（规则码/片段/建议），不执行
   │         （探索为只读分析场景，error 硬拦；warning 放行）
   └─ 通过 → ② 现有 submitTaskSet → 后端 hook 再把关 → Kyuubi
可选增强：输入停顿 500ms 异步预检，编辑器即时软提示（不阻断）
```

现有单 SELECT 闸口（`DataExploreEditor` L509-L566）保留，本体校验追加在其后。

### 流程 C：本体发布 → 基线刷新

```
模型上线（publishVersion+1）
→ Guard 按 publishVersion 的证据/值域缓存自动失效
→ 下一次 validate / 检索自动使用新基线（草稿不参与校验）
→ 进行中的 agent 会话通过 search 响应 meta.stale 感知版本变化，
   重新检索后再规划，避免"检索 A 版、校验 B 版"错位
```

### 流程 D：其他执行路径复用（后续）

调度任务、数仓编码提交、质检 SQL 的执行入口逐个接入同一 hook——规则一处升级，全链路生效。

### 边界行为约定

| 场景 | 行为 |
|---|---|
| SQL 解析失败 | fail-open：返回 warning"未做本体校验"，不阻断执行 |
| 涉及未建模表 | 跳过 R1，可配提示"该表不在本体覆盖范围" |
| business_inference 关系 | 不进 join 白名单（防误报），仅检索可见 |
| 非 SQL / 多语句 | 由现有前端单 SELECT 闸口先行拦截 |
| 版本错位 | validate/检索响应均带 publishVersion，agent 感知 stale 即重检索 |

## 6. 分期落地

| 阶段 | 内容 | 验收 |
|---|---|---|
| M1 后端 | Druid 依赖确认 → Guard（解析+R1/R2+缓存）→ validate 端点 → executeCode hook | 合成用例：幻觉 join/错枚举被 hook 拒且 issues 可读；合法 SQL 放行；解析失败 fail-open；同 SQL 二次执行缓存命中 |
| M2 data-agent | df-data-mode 插件 + data 模式接入 + OntologyClient 增 search/validate 方法 | E2E：幻觉 join 被 issues 回灌后模型自修成功 |
| M3 前端 | 编辑器接 validate + issues 面板 + 可选软提示 | 手写错误 SQL 被拦且面板可读 |
| M4 增强 | R3/R4 warning 规则、解析失败原因细化、修复建议 | — |

## 7. 遗留开放问题

1. `dataforge-server` 是否已有 Druid 依赖（大概率随连接池存在），否则引入 JSqlParser；
2. 未建模表的跳过提示策略（静默 vs 提示）；
3. 数据探索是否存在不经 `CodeExecutionService` 的轻量查询入口（如有则补挂同一 Guard）；
4. 多数据源方言矩阵（Hive/Spark/MySQL 各启用哪些规则）。
