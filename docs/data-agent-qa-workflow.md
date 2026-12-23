# 问数全链路工作流程

> 日期：2026-12-14  
> 适用版本：dataforge-new `16add5f` 及之后；dataforge-server `2fe417b` 及之后  
> 范围：数据探索页自然语言问数、本体检索与钉版、受控推理、图核查、指标来源核查、SQL 生成/校验/执行、问数卡展示  
> 关联方案：[问数 SQL 语义信号治理方案](./semantic-signal-governance-plan.md)

## 1. 先给结论

当前“自然语言 → 推理请求”的过程不是由一段确定性 NLU 代码完成的，而是：

1. 大模型阅读 data-agent 系统提示和工具 JSON Schema；
2. 先调用 `data_search_ontology` 获得真实存在的 `assetId`、字段、指标和关系证据；
3. 模型根据问题语义选择封闭的 `intent`，并从检索结果中挑选 `seeds`、`relations`、`depth`、`limit`；
4. agent 插件对参数做白名单、去重、非空、能力、版本和上下限处理；
5. 后端再次校验意图、种子、关系、深度、条数和发布版可读性；
6. Jena 按该发布版图谱执行双向/入边/出边关系查询、类层级或枚举值解析；
7. 模型读取带 `basis`、`explanation`、`unknownSeeds` 的结果，再决定继续检索、补查关系、生成 SQL 或停止计算。

因此，**模型负责“理解和规划”，代码负责“约束和证据边界”，本体负责“可引用的事实”，SQL 守卫与执行引擎负责最终数值路径。**

## 2. 组件与职责

### 2.1 前端与会话

| 组件 | 代码位置 | 职责 |
|---|---|---|
| 数据探索主组件 | `theia-ext/src/browser/data-explore-widget.tsx` | 维护数据源选择框，把 `{id,name,engineType}` 传给 agent hook |
| 问数 Agent 客户端 | `theia-ext/src/browser/dataforge/agent/useAgentExploreClient.ts` | 创建会话、发送 prompt、接收消息/part 事件、维护 busy 和消息列表 |
| 消息投影 | `theia-ext/src/browser/dataforge/agent/projection.ts` | 将网关消息和工具 part 转为前端视图模型 |
| 问数结果解析 | `theia-ext/src/browser/dataforge/components/ai/qa/qaResult.ts` | 从工具结果识别检索、推理、图核查、SQL 校验和执行阶段 |
| 问数卡 | `theia-ext/src/browser/dataforge/components/ai/qa/QaResultCard.tsx` | 展示六段回答、阶段进度、SQL、结果表和数据范围 |
| DSH 适配器 | `theia-ext/src/node/agent/adapters/dsh.ts` | 生成 `turnId`，写会话上下文文件，调用 ACP/DSH |
| 上下文协议 | `theia-ext/src/common/agent/dsh-session-context.ts` | 定义 v3 上下文：会话、轮次、模式、数据源、可选发布版 |
| Agent 网关 | `theia-ext/src/node/agent/gateway.ts` | 接收 `/agent/sessions/:id/prompt`，透传数据源和实验性 `publishVersion` |

### 2.2 data-agent 与后端

| 组件 | 代码位置 | 职责 |
|---|---|---|
| data-agent 插件 | `dsh-agent/src/plugins/df-data-mode/index.ts` | 系统提示、工具注册、钉版、轮次状态、来源门禁、结果信封 |
| 受控图模板 | `dsh-agent/src/plugins/df-data-mode/graph-templates.ts` | 将三种图核查需求编译为固定 SPARQL 模板 |
| 后端网关客户端 | `dsh-agent/src/core/gateway/client.ts` | 调用本体检索、推理、图查询、SQL 校验、意图分析和执行接口 |
| 推理 Controller | `dataforge-server/.../web/controller/reasoning/ReasoningController.java` | `GET /asset-contract/reasoning/capabilities`、`POST /asset-contract/reasoning/inferences` |
| 推理服务 | `dataforge-server/.../reasoning/ReasoningService.java` | 参数校验、上下限、版本解析、图可读检查、结果 VO 和 meta |
| 意图枚举 | `dataforge-server/.../reasoning/ReasoningIntent.java` | 七种封闭意图及方向语义 |
| Jena 引擎 | `dataforge-server/.../reasoning/tdb2/JenaTdb2ReasoningEngine.java` | 按发布版装载 schema/实体/关系/业务 Schema，执行具体意图 |
| SQL AST | `dataforge-server/.../sqlguard/SqlGuardAstAnalyzer.java` | JSqlParser 解析表、列、别名、聚合、排序、JOIN、CTE 等 |
| SQL 意图分析 | `dataforge-server/.../sqlguard/SqlMetricIntentAnalyzer.java` | 目标指标、代理排名、覆盖核查和解析失败的保守分类 |
| SQL 守卫 | `dataforge-server/.../sqlguard/SqlOntologyGuard.java` | 表、字段、JOIN 路径、扇出等本体规则校验 |

## 3. 端到端时序

```mermaid
sequenceDiagram
    participant U as 用户
    participant W as 数据探索页
    participant G as Agent 网关/DSH
    participant A as data-agent + LLM
    participant O as Ontology API
    participant J as Jena/发布图
    participant S as SQL Guard/Intent
    participant E as SQL 执行引擎

    U->>W: 输入自然语言问题
    W->>W: 读取当前数据源 {id,name,engineType}
    W->>G: POST prompt(text, agent=data-agent, taskProfile=analysis, datasource)
    G->>G: 生成 turnId，写 v3 会话上下文
    G->>A: 启动/恢复 DSH 会话并注入 data 模式提示
    A->>O: data_search_ontology(query)
    O-->>A: hits + meta.publishVersion
    A->>O: /assets/published 展开前 20 个命中
    A->>A: 固定 state.pinnedPublishVersion
    opt 需要关系/血缘/影响面/枚举证据
        A->>O: GET reasoning/capabilities
        A->>O: POST reasoning/inferences(intent,seeds,relations,depth,limit)
        O->>J: 在指定 publishVersion 的只读图上执行
        J-->>O: inferences + basis + unknownSeeds
        O-->>A: 关系证据 + meta
    end
    opt 推理不足或需要组合过滤/存在性核查
        A->>O: data_query_graph(审核模板)
        O-->>A: 受控 SPARQL 结果
    end
    opt 怀疑指标缺少来源
        A->>O: data_check_metric_support(targetMetric,missingSources)
        O-->>A: supported / partial / unsupported / unknown
    end
    A->>A: 基于真实表字段生成 SQL
    A->>S: data_validate_sql(sql,datasource,publishVersion)
    S-->>A: ok / parseable / issues / mode / meta
    loop 仅对可修复的校验问题，最多 3 次
        A->>A: 按 issues 修 SQL 后重试
        A->>S: 再次校验
    end
    A->>S: data_run_sql 内置校验 + analyze-intent 门禁
    S-->>A: 校验通过或阻断原因
    A->>E: /development/execution/agent/sql
    E-->>A: columns / rows / executionId / status
    A-->>W: 流式文本、推理与工具 part、最终六段回答
    W->>W: 投影消息、点亮 S0~S9、解析 SQL/结果并渲染问数卡
```

并非每个问题都会调用所有工具。普通单表查询可能只经历“检索 → 校验 → 执行”；多表 JOIN、指标血缘、影响面或枚举歧义才需要推理；来源存在性和组合过滤才需要受控图查询。

## 4. 第 0 步：数据源、会话与轮次上下文

### 4.1 数据源唯一来源

`data-explore-widget.tsx` 从数据源选择框生成：

```ts
{
  id: selected.id,
  name: selected.datasourceName,
  engineType: resolveEngineType(selected.datasourceType)
}
```

`useAgentExploreClient.sendMessage` 将它放入 `client.prompt`。网关 `gateway.ts` 透传 `datasource`，DSH 适配器只在 `mode=data` 时写入上下文。

工具参数不接受 `datasource` 或 `engineType` 覆盖。`requireSessionDatasource` 从会话上下文读取：

- 没有 `name`：返回 `E_SQL_DATASOURCE`，要求先选择数据源；
- 没有 `engineType`：返回 `E_SQL_ENGINE`，不猜执行引擎。

检索本体本身不强制要求已选数据源，但后续 SQL 意图分析、校验和执行需要。

### 4.2 上下文文件

每轮 prompt 生成新的 `turnId`，`writeSessionContext` 写入：

```json
{
  "schemaVersion": 3,
  "acpSessionId": "ses_xxx",
  "dataforgeSessionId": "df-ses_xxx",
  "turnId": "turn_xxx",
  "mode": "data",
  "workspace": "/path/to/session/dir",
  "taskProfile": "analysis",
  "bridgeUrl": "http://127.0.0.1:xxxx",
  "datasource": {
    "id": 2,
    "name": "kyuubi_datasource",
    "engineType": "kyuubi"
  },
  "publishVersion": 20
}
```

`publishVersion` 只有调用方显式固定时才存在；普通问数通常先由首次检索获得，再由插件在会话状态中钉定。

上下文文件只保存非机密路由信息；后端 JWT 等通过本机 Context Bridge 按 DataForge session 和 turn 获取。

### 4.3 agent 内状态

`dataState` 以 `dataforgeSessionId` 为键维护：

- `pinnedPublishVersion`：会话级，跨轮保留；
- `consecutiveRejections`：当前轮连续 SQL 校验失败次数；
- `unsupportedMetrics`：当前轮已确认无来源的目标，新 `turnId` 清空。

版本选择顺序：

```text
上下文锁定的 publishVersion
  > agent 会话状态中的 pinnedPublishVersion
  > 运行时 publishVersion
  > 首次检索请求参数中的版本
```

一旦上下文明确锁版，工具参数里的其他版本不会换版。后端返回的 `meta.publishVersion` 会回写钉版状态；若 `stale=true`，模型必须按提示重新检索。

## 5. 第 1 步：模型理解问题并规划工具

数据探索入口固定：

- `agent = data-agent`
- `taskProfile = analysis`
- `engine = dsh`

`resolveDshAgentMode` 仅在 `analysis + data-agent` 时映射为 `data`。`df-data-mode` 向模型注册系统提示和以下工具：

1. `data_search_ontology`
2. `data_normalize_semantics`
3. `data_recommend_sources`
4. `data_semantic_package`
5. `data_clarification`
6. `data_reason_ontology`
7. `data_query_graph`
8. `data_check_metric_support`
9. `data_validate_sql`
10. `data_run_sql`

系统提示规定的主顺序是：

```text
检索本体
  → 规划表、字段、聚合、JOIN 和口径
  → 必要时推理/图核查/来源核查
  → 生成 SQL
  → data_validate_sql
  → data_run_sql
  → 按固定六段格式回答
```

模型还被要求：

- 只能引用工具返回过的表、字段、指标和关系；
- 推理边不是可直接执行的 SQL，也不证明 JOIN 基数或数值口径；
- 空图结果不能被解释为“业务世界绝对不存在”；
- 不得用含义相近但不等价的其他指标或字段冒充缺失指标；
- 数字必须来自本轮执行结果或可复算汇总；
- 有范围/状态、计数/聚合粒度、主体身份、度量与时间口径歧义时必须声明主/备口径。

**这里没有独立的“问题分类器”把自然语言硬编码映射成推理意图。** 意图选择是模型基于问题语义、工具描述和已检索证据完成的工具调用决策。

## 6. 第 2 步：检索本体，获得可用于推理的种子

### 6.1 检索与详情展开

模型首先生成 `data_search_ontology` 参数，例如：

```json
{
  "query": "订单 客户 order customer join",
  "limit": 10
}
```

插件处理：

- `limit` 默认 10，最大 20；
- 可传 `entityType`；
- 首次请求未指定版本时由后端解析当前发布版；
- 从响应 `meta.publishVersion` 或 `data.publishVersion` 取得版本并钉定；
- 对命中的前 20 个资产调用 `/assets/published` 展开 payload 和 relations；
- 返回 `semanticCoverage`，分别报告 Metric、BusinessTerm、BusinessDomain 是否命中。

### 6.2 为什么推理通常要先检索

`seeds` 应使用完整、真实的 `assetId`，例如：

- `bentity:olist_orders`
- `table:hive/olist_ods/olist_orders/order_id`
- `metric:olist_m06_cancel_rate`
- `table:hive/olist_dwd/dwd_olist_order_fact_d`

模型不能把自然语言中的“订单表”“取消率”直接当成图里的稳定 ID。检索结果负责把业务词转换为已发布资产身份；后端还会做一定的实体编码、物理表和概念解析，但返回 `unknownSeeds` 时不得猜测其存在。

## 7. 第 3 步：自然语言如何转换为具体推理请求

### 7.1 意图选择对照表

| 用户问题/规划需求 | 模型选择的 `intent` | 典型 seeds | 方向与深度 | 备注 |
|---|---|---|---|---|
| “订单和客户表怎么连接？” | `join-path` | `[起点实体, 终点实体]` | 双向，`depth=1` | 仅两表/两实体直连，只使用有已确认 JOIN 明细的关系 |
| “A 到 C 经过哪些表？三表以上怎么连？” | `relation-path` | 已确认实体或表 | 双向，通常 1；必要时 2 | 多表链路应逐段确认，不把 `join-path` 用于多终点 |
| “m17 指标依赖哪些字段、清洗规则或维度？” | `metric-lineage` | `[metric:...]` | 出边，通常 1 或 2 | 返回指标向下游来源的依赖证据 |
| “哪些指标/清洗/质量规则引用了这个字段？” | `impact-analysis` | `[字段或表 assetId]` | 入边，`depth=1`；传递影响可用 2 | 语义是“谁指向种子”，不是“种子依赖谁” |
| “这个类有哪些子类/对应哪张物理表？” | `class-hierarchy` | 业务实体或承载表 | 类层级查询 | 可返回祖先和 `representedBy` |
| “canceled / 已取消 是什么枚举或标准值？” | `value-resolution` | `["canceled"]` 等字面值 | 精确匹配 | 这里的 seeds 是待消歧字面值，不是资产 ID |
| “检查悬空引用、值域或类约束” | `constraint-closure` | 可省略 | 按约束查询 | 更偏治理核查，普通问数通常不用 |

### 7.2 `relations`、`depth`、`limit` 如何生成

模型根据工具 Schema 生成参数：

- `relations`：可选。只有已从检索结果、业务 Schema 或工具描述中确认关系本地名时才传，例如 `fromField`、`usesCleaning`、`on`。空数组表示使用该意图的默认关系集合。
- `depth`：默认 1；只有确实需要传递依赖或多跳影响时才用 2。`join-path` 被提示约束为 1。
- `limit`：模型可按结果规模给出，插件默认 50；后端再按配置收敛。
- `minConfidence`：可选，普通显式关系查询通常不需要。
- `publishVersion`：模型可以不传；会话钉版优先。即使传入其他值，也不会覆盖锁定版本。

参数不是直接透传到 Jena：插件会先做以下处理：

1. `intent` 必须属于七种封闭集合；
2. `seeds` 过滤空串、trim、去重；
3. 除 `constraint-closure` 外，`seeds` 不得为空；
4. `relations` 过滤空串；
5. 先读取 capabilities，确认引擎支持该意图；缓存未包含请求意图时会重新探测一次；
6. `depth` 收敛到 `1..min(2, capabilities.maxDepth)`；
7. `limit` 收敛到 `1..capabilities.maxLimit`，默认 50；
8. `minConfidence` 收敛到 `[0,1]`；
9. 请求体显式携带钉定的 `publishVersion`。

后端还会再次校验：

- 意图存在且当前引擎支持；
- seeds 数量不超过 `max-seeds`，默认 50；
- relations 数量不超过 `max-relations`，默认 20；
- depth 不超过 `max-depth`，默认 2；
- limit 在 `1..max-limit` 内，默认上限 200；
- `publishVersion` 对应发布成功、投影完成且图仍保留；
- 扫描规模不超过 `max-triples`。

### 7.3 请求与响应示例

#### 示例 A：两表 JOIN

用户：

> 订单和客户表应该怎么关联？

模型先检索到订单、客户及相应 BusinessEntity/SourceEntity，再生成：

```json
{
  "publishVersion": 20,
  "intent": "join-path",
  "seeds": [
    "bentity:olist_orders",
    "bentity:olist_customers"
  ],
  "depth": 1,
  "limit": 50
}
```

后端只保留业务 Schema 中 `resolved=true` 且具有双侧表和等值列的 JOIN 关系。返回的推理项包含：

- `subject / predicate / object`
- `subjectType / objectType`
- `confidence`
- `origin / rule`
- `basis`
- `explanation`

`join-path` 的 `explanation` 可包含物理连接条件。模型随后仍需读取字段 payload，并通过 `/sql/validate` 验证生成的 SQL，不能直接把推理说明当成已执行结果。

#### 示例 B：指标血缘

用户：

> m17 差评率是怎么算出来的，依赖哪些清洗规则？

模型应先精确检索并确认 `metric:...m17...` 的完整 assetId，再请求：

```json
{
  "publishVersion": 20,
  "intent": "metric-lineage",
  "seeds": ["metric:<m17 的完整 assetId>"],
  "depth": 2,
  "limit": 100
}
```

具体指标 ID 以检索返回为准，上面仅说明参数形态。后端以出边查询指标依赖。模型再结合 Metric payload 中的 `computationBasis`、`fromField`、清洗规则和字段注释解释口径。

#### 示例 C：影响面方向

用户：

> 哪些已发布指标使用了 `review_score`？

应使用 `impact-analysis`，seed 是字段资产 ID，方向为入边：

```json
{
  "publishVersion": 20,
  "intent": "impact-analysis",
  "seeds": ["table:hive/olist_dwd/dws_olist_order_d/review_score"],
  "depth": 1,
  "limit": 100
}
```

如果查“这个指标依赖谁”，则应使用 `metric-lineage` 的出边方向。二者不能混用。

#### 示例 D：枚举消歧

用户：

> `canceled` 在订单状态里是什么意思？

模型可调用：

```json
{
  "publishVersion": 20,
  "intent": "value-resolution",
  "seeds": ["canceled"],
  "limit": 50
}
```

Jena 依次核查：

1. 业务 Schema 中的枚举个体、编码、标签和别名；
2. `BusinessEntity.attributes[].valueDomain.allowedValues`；
3. 已发布 `Dimension` / `DimensionValueMap` 的物理值和业务值。

精确命中后返回 `enumOf`、`attributeValueOf` 或 `dimensionValueOf`；未命中的字面值进入 `unknownSeeds`，不做模糊猜测。

> 注意：当前 `data_reason_ontology` 的参数描述笼统写成“seeds 为已发布 assetId”，这对 `value-resolution` 并不准确。后端实际把该意图的 seeds 当作待消歧字面值使用。后续可修正工具描述；本文按代码实际行为记录。

### 7.4 后端执行细节

`ReasoningService.infer` 本身不做图算法，它负责版本和参数；`JenaTdb2ReasoningEngine.doInfer` 才执行：

1. 读取发布记录及 `schemaRelease`；
2. 加载发布包词汇表和业务 Schema；
3. 合并发布包关系与业务关系；
4. `join-path` 额外只保留可 JOIN 的业务关系；
5. 加载实体元数据、逻辑关系和业务关系边；
6. 构建包含 schema、实体、关系和业务概念的推理模型；
7. 解析 seeds，记录 `unknownSeeds`；
8. 按意图执行：
   - `relation-path`：双向；
   - `impact-analysis`：入边；
   - `metric-lineage`：出边；
   - `join-path`：双向后装饰 JOIN 物理条件；
   - 其他意图走各自专门逻辑；
9. 按 `minConfidence` 过滤、排序、截断；
10. 返回 `inferences`、`truncated`、`unsupported`、`unknownSeeds`、`scannedTriples`。

`basis` 是证据路径，`explanation` 是面向模型的说明，两者都不能替代 SQL 校验和真实数据执行。

### 7.5 从自然语言到工具调用的逐步示例

以“哪些指标用了 `review_score`，它们的清洗依赖是什么？”为例：

1. **模型识别问题类型**  
   用户不是要计算某个指标，而是要找“引用该字段的指标和清洗依赖”，属于影响面/依赖核查，而不是直接生成聚合 SQL。

2. **模型先检索种子**  
   调用 `data_search_ontology`，query 可包含 `review_score 评价分数`，并从 hits/assets 中确认目标字段的完整 ID，例如：

   ```text
   table:hive/<实际数据库>/<含 review_score 的表>/review_score
   ```

   如果只检索到父表或同名的其他字段，模型必须继续读 payload、表 ID 和注释，不能任选一个同名列作为 seed。

3. **模型选择意图和方向**  
   “谁引用这个字段”是入边查询，因此选择 `impact-analysis`，而不是查出边的 `metric-lineage`。如果还需要某个指标自身的来源，则在获得 Metric ID 后另调 `metric-lineage`。

4. **模型从证据中选择关系**  
   若检索结果已表明关系名，可传 `relations: ["fromField", "usesCleaning"]`；若不确定，则传空数组使用意图默认关系集合，让后端按发布版词表和业务 Schema 解析。不能编造关系名。

5. **模型给出深度和上限**  
   第一层直接依赖用 `depth=1`；若问题明确要求继续追踪清洗版本的上游，可在第一次结果基础上再以新的 seed 发起第二次查询，或在后端允许时使用 `depth=2`。`limit` 用于控制返回规模，不改变“结果可能被截断”的事实。

6. **插件补全受控参数**  
   假设模型原始调用为：

   ```json
   {
     "intent": "impact-analysis",
     "seeds": ["table:hive/<实际数据库>/<含 review_score 的表>/review_score"],
     "depth": 1,
     "limit": 100
   }
   ```

   插件在 capabilities 检查和版本钉定后，实际发给后端的请求会带上：

   ```json
   {
     "publishVersion": 20,
     "intent": "impact-analysis",
     "seeds": ["table:hive/<实际数据库>/<含 review_score 的表>/review_score"],
     "relations": [],
     "depth": 1,
     "limit": 100
   }
   ```

7. **后端返回证据**  
   模型读到的不是一句“有两个指标”，而是若干条推理项。它需要根据 `subject/predicate/object` 判断谁指向谁，根据 `basis` 找到证据资产，并检查 `truncated` 和 `unknownSeeds`。

8. **模型决定下一步**  
   - 若需要指标计算口径：用得到的 Metric ID 再检索/读取详情或调用 `metric-lineage`；
   - 若需要确认清洗规则：读取对应 CleaningRule/CleaningVersion payload；
   - 若要查实际数据：另行生成 SQL 并走校验、执行；
   - 若结果为空：只能说当前发布版、关系和深度下未命中，不能说业务上绝对没有引用。

这个例子说明：**自然语言并不会被后端直接解析成 `impact-analysis`；是模型完成语义判断，agent 和后端共同把这次判断约束在合法、固定版本、可解释的请求内。**

### 7.6 推理为空或不支持时

- `supported=false`：当前引擎不支持该意图。模型只能使用已有检索证据，不能声称“已完成本体推理”。
- `unknownSeeds`：至少一个种子不在图中或无法解析。模型应回到检索获取完整 ID，不能继续猜测。
- `inferences=[]` 且无 unknown：只表示当前发布版、指定关系和深度下未推出结果，不等于业务上绝对不存在。
- `truncated=true`：结果达到上限，模型不能把返回集合当成完整影响面。
- 解析失败、图不可读、扫描超限等异常：按后端错误处理，不自动改读其他发布版。

## 8. 第 4 步：受控图查询补充核查

当推理空结果、存在 unknownSeeds，或需要组合过滤、反向依赖计数、来源存在性核查时，模型可调用 `data_query_graph`。

它不接受任意 SPARQL，只接受三个审核模板：

| 模板 | 用途 | 主要输入 |
|---|---|---|
| `join-edges-between` | 复核两个实体之间已声明的关系 | 恰好两个 seeds：起点、终点 |
| `source-existence-check` | 按关键词和实体类型核查来源是否存在 | keywords、entityTypes、可选 limit |
| `reverse-dependency-count` | 统计哪些类型/关系指向目标 | 目标 seeds、relations |

插件强制：

- 使用会话钉定版本；
- 默认 limit 50，最大 200；
- 默认超时 15 秒，范围 1~60 秒；
- 经 `sparqlSafeEnvelope` 检查只允许 `SELECT/ASK`；
- 禁止写操作、`SERVICE`、危险的 `FROM` 等；
- 空结果返回 `emptyNotice`，提醒不能直接断言业务不存在。

图查询结果是发布图事实，不是 Hive 数值，也不能替代字段 payload 和实际 SQL。

## 9. 第 5 步：指标来源核查与无来源门禁

### 9.1 何时调用

当用户询问退货率、ROI、毛利率、库存周转等可能缺少来源的指标，且检索未精确命中 Metric 时，模型应调用：

```json
{
  "targetMetric": "退货率",
  "missingSources": ["退货", "退款", "return", "refund"]
}
```

返回决策：

| decision | 含义 | 是否登记当前轮门禁 |
|---|---|---|
| `supported` | 精确命中目标 Metric | 否，并移除同名旧缺口 |
| `partial` | 未精确命中，但有名称/ID 强相关候选 | 否；模型必须读取候选详情，不能直接宣称可算 |
| `unsupported` | 无精确指标且无强相关来源 | 是，写入 `state.unsupportedMetrics` |
| `unknown` | 核查失败或信息不足 | 否；不得当成“已确认无来源” |

### 9.2 SQL 意图分析

登记 unsupported 后，当前轮每次只读 `data_validate_sql` / `data_run_sql` 都会调用：

```http
POST /asset-contract/sql/analyze-intent
```

请求包含：

```json
{
  "sql": "待检查 SQL",
  "targetMetrics": ["退货率"],
  "purpose": "source-coverage-probe",
  "datasource": "kyuubi_datasource"
}
```

`purpose` 只在覆盖核查时显式传入。后端基于 AST 返回：

- `decision: allow / block / parse_error`
- `reason`
- tables、columns、aliases
- groupBy、ordered、ranked
- aggregates、windowFunctions、joins
- proxySignals
- statements 解析状态

插件处置：

- `block`：返回 `UNSUPPORTED_METRIC`，附带目标、缺失来源和语义证据，不进入校验/执行；
- `parse_error`：返回 `SQL_INTENT_REVIEW_REQUIRED`，不假装 SQL 安全；
- 服务不可用：返回 `SQL_INTENT_ANALYSIS_UNAVAILABLE`，失败关闭；
- `allow`：继续正常 SQL 守卫。

写语句由 agent 的写场景判定绕过该门禁和本体守卫，交由 Ranger 鉴权；这里的意图分析不负责写权限。

### 9.3 当前边界

门禁只自动针对当前轮已登记的 unsupported 目标。`partial` 不会自动封禁，因为候选可能是取消率等相邻指标，需要模型读取详情后判断是否适用于原问题。

“用户是否已明确改问另一个指标”目前主要由提示词和轮次状态约束，尚未形成独立、结构化的目标切换协议。这正是[语义信号治理方案](./semantic-signal-governance-plan.md)需要补齐的部分。

## 10. 第 6 步：SQL 生成、本体校验与修复

模型根据已确认的表、字段、指标口径、JOIN 和时间条件生成 SQL。硬约束包括：

- 不编造表、字段、关系或枚举值；
- 不为通过校验而删除 JOIN、过滤条件或改变业务含义；
- 多表关系不清时先推理或图核查；
- 口径歧义时优先在一条 SQL 中用条件聚合给出主/备口径，或同轮执行两次；
- 数据源和引擎只取会话上下文。

`data_validate_sql` 调用：

```http
POST /asset-contract/sql/validate
```

请求主要字段：

```json
{
  "sql": "...",
  "datasource": "kyuubi_datasource",
  "datasourceId": 2,
  "publishVersion": 20,
  "scene": "explore"
}
```

返回：

- `ok`、`parseable`、`mode`
- `statements`
- `issues[]`：规则码、严重级别、语句序号、消息、修复建议、SQL 片段、资产 ID、影响
- `publishVersion`、`stale`、`warnings`

`data_run_sql` 在执行前还会再做一次校验。若 `data.ok=false`：

- 不执行；
- 增加当前轮连续拒绝次数；
- 将 issues 和下一步动作返回模型；
- 达到 3 次后返回 `E_REPAIR_LIMIT`，要求停止自动重试并交还用户确认口径/关系。

成功执行后计数清零。后端若在实际执行接口再次返回 409/`E_SQL_ONTOLOGY_BLOCKED`，agent 仍按阻断处理并保留执行 ID 与 issues。

## 11. 第 7 步：SQL 执行与结果回传

校验通过后，agent 调用 Agent 专用同步执行接口：

```text
POST /development/execution/agent/sql
```

提交 JSON：

- `sql = 当前已校验通过的 SQL`
- `datasource = 会话数据源名称`

服务端按数据源自动解析执行引擎并同步返回执行结果。执行结果中的 columns、rows、executionId、status、errorMessage 会原样放入工具 data，并附带：

- `validation.performed/ok/source/issueCount`
- `publishVersion`
- `datasource`
- `engineType`
- warnings / versionNotice

如果执行状态为 FAILED 或 `success=false`，不计入本体规则修复次数，而是把真实错误交给模型判断。

模型最终必须使用固定六段：

```text
## 结论
## 口径
## SQL
## 数据范围
## 假设与限制
## 可继续追问
```

每个数字必须能在执行结果或可复算汇总中找到；比较级、最高级、合计、占比和率值需要按结果行复核。

## 12. 第 8 步：前端阶段展示与问数卡

`useAgentExploreClient` 通过网关事件维护：

- `message.created/updated`
- `part.delta/updated`
- `session.status`
- `permission.*`
- `engine.error`

工具调用 part 经 `projection.ts` 转为视图消息。`qaResult.ts` 根据工具名和状态计算 S0~S9：

| 阶段 | 含义 | 主要识别依据 |
|---|---|---|
| S0 | 钉版预检 | `data_search_ontology` 返回 publishVersion，并结合数据源上下文 |
| S1 | 候选召回 | 检索工具完成 |
| S2 | 指标锁定 | Metric 命中或指标核查 |
| S3 | 语义补全 | `data_reason_ontology`、`data_query_graph` |
| S4 | 查询计划 | 规划/推理状态 |
| S5 | SQL 生成 | validate/run 的入参 SQL |
| S6 | 校验 | `data_validate_sql` 或 run 内置 validation |
| S7 | 执行 | `data_run_sql` 执行状态与结果 |
| S8 | 解释 | 最终解释阶段 |
| S9 | 交付 | 最终回答完成 |

工具中文名和图标由：

- `tool-presentation.ts`
- `ToolIcon.tsx`

维护，例如：

- `data_query_graph` → “图查询核查”
- `data_check_metric_support` → “指标来源核查”

`QaResultCard` 从最后一次成功的 `data_run_sql` 输出提取 SQL、columns 和 rows，渲染结果表、CSV 导出、数据范围和六段 Markdown。

## 13. 一次典型问数的完整轨迹

以“2018 年上半年各品类 GMV 排名”为例：

1. 前端发送问题，携带 `kyuubi_datasource`。
2. DSH 写入 `turnId` 和数据源上下文。
3. 模型检索 GMV、订单明细、商品、品类及时间字段。
4. 首次响应返回 `publishVersion=20`，agent 钉版。
5. 若不确定订单明细到商品的连接，模型调用 `join-path`：
   - seeds 为订单明细实体和商品实体；
   - depth=1；
   - 后端只返回已确认主外键 JOIN 及物理条件。
6. 若需确认品类枚举或翻译关系，再调用 `value-resolution` 或受控图模板。
7. 模型读取 Metric `olist_m01_gmv` 的 payload，确认金额口径和来源字段。
8. 生成带 `order_purchase_timestamp` 半开时间区间的 SQL。
9. `data_validate_sql` 携带 v20 和数据源校验；失败则按 issues 修复。
10. `data_run_sql` 再校验并执行，返回真实 rows。
11. 模型按结果排序，生成六段回答，列出 SQL、口径、版本和 warning。

若同一问题改成“各品类退货率”，且检索与来源核查均确认无来源：

1. `data_check_metric_support` 返回 unsupported；
2. 模型应停止生成退货率数值和排名；
3. 若它仍尝试用 `order_status='canceled' + product_category + GROUP BY + ORDER BY`，后端 AST 返回代理排名 block；
4. 纯 `COUNT/DISTINCT/MIN/MAX` 或状态覆盖核查可按 `source-coverage-probe` 执行；
5. 最终回答必须说明缺失的是退货/退款事实，而不是把取消率换个名称输出。

## 14. 可观测与排障要点

排查一次问数时，建议按以下顺序取证：

1. **用户原始问题与当前轮次**：确认是否发生指标切换。
2. **会话上下文**：`dataforgeSessionId`、`turnId`、`datasource`、锁定的 `publishVersion`。
3. **检索请求与响应**：query、entityType、hits、semanticCoverage、meta。
4. **推理请求**：intent、seeds、relations、depth、limit、publishVersion。
5. **推理响应**：inferences、basis、unknownSeeds、unsupported、truncated。
6. **图查询模板与参数**：不要只看最终自然语言解释。
7. **指标核查结果**：supported/partial/unsupported/unknown 及候选资产。
8. **SQL 意图分析**：decision、reason、columns、aliases、proxySignals。
9. **SQL 校验 issues**：规则码、statementIndex、assetIds、suggestion。
10. **执行证据**：executionId、status、columns、rows、errorMessage。
11. **最终回答**：数字是否能对应到真实执行结果，版本和 warning 是否保留。

真实会话可从 Agent 网关查询：

```text
GET http://127.0.0.1:4098/agent/sessions?engine=dsh
GET http://127.0.0.1:4098/agent/sessions/{sessionId}/messages?limit=100
```

## 15. 当前限制与后续方向

1. **自然语言到推理意图依赖模型**：提示词和 Schema 能降低误选，但不能保证每次规划最优；需要靠真实会话评测持续改进。
2. **种子质量取决于检索**：检索漏召回会导致 unknownSeeds 或错误实体，不能靠后端模糊猜测兜底。
3. **推理不证明数值口径和 JOIN 基数**：最终仍需 payload、SQL 守卫和真实执行。
4. **业务语义信号仍含硬编码**：品类、取消/退货等概念尚未完全由本体显式绑定，治理方案见[语义信号治理方案](./semantic-signal-governance-plan.md)。
5. **目标切换缺少结构化协议**：用户明确改问独立指标时，需要更可靠的会话目标状态，而不是只信任模型声明。
6. **覆盖核查规则仍需细化**：要区分合理的行数/键基数/时间范围统计与借覆盖核查输出指标或品类分布。
7. **工具描述存在个别不一致**：`value-resolution` 的 seeds 实际是字面值，后续应修正 Schema 说明。

## 16. 闭环会话对接（v1.27，2026-12-15）

对照 `dataforge-server/docs/nl2sql-semantic-query-closed-loop.md`，data-agent 已从“把本地 objectiveContext 直接交给 analyze-intent”改为服务端权威会话/目标/计划闭环：

### 16.1 自动会话与绑定（`df-data-mode/closure.ts`）

tools 在每次 `data_validate_sql`/`data_run_sql` 的 `analyze-intent` 之前懒加载同步闭环绑定：

1. `POST /asset-contract/sqlguard/sessions`：每个 turn 创建服务端查询会话（固定 `turnId/publishVersion/datasource`，`sessionId` 取 DataForge 会话 ID），后续同一 turn 复用 `sessionContextId`；换 turn、换版或换数据源会重建。
2. `POST /sessions/{contextId}/objectives` + `/objectives/{id}/transitions`：把本地跨轮目标按用户原话证据登记为 candidate，并按本地核查状态（`definition_found/unchecked/partial/unknown/unsupported/suspended/source_complete`）沿服务端状态机同步修订；挂起目标先推进到挂起前状态再置 `suspended`，保留 `gateStatus` 供显式引用检查。
3. 用户确认证据：在进入 `source_complete` 以及确认计划前，使用已通过 `verifyUserEvidence` 校验的用户原话生成确定性 `confirmationId`，调用 `/objectives/{id}/confirmations` 写入服务端 `user_confirmed` 记录；Agent 不自行编造确认记录或修改用户原话。
4. 计划：按目标生成最小 semanticPlan（objectiveId/objectiveRevision/publishVersion/metric + 用户原话 origin + 证据引用），`POST /plans/{contextId}` 创建 draft，再用上述确认记录 `POST /plans/{contextId}/{planId}/{version}/confirmations` 绑定精确 `planHash` 确认；同一目标修订复用已确认计划。
5. 请求透传：`analyze-intent` 携带 `sessionContextId`、`attemptId`、单目标顶层 `objectiveRevision/planId/planVersion/planHash` 或多目标 `objectiveBindings[]`；执行 `/development/execution/execute` 携带同一会话/目标/计划/`attemptId/sqlHash/turnId/publishVersion`。多语句/多目标按后端聚合分析语义不携带顶层目标/计划字段，避免 `plan_hash_mismatch`。
6. `general_query`：先把历史目标同步到服务端（含 suspended），再 `POST /sessions/{contextId}/mode` 切换到 `general_query`；不绑定目标/计划。
7. 覆盖探查：`data_run_sql(purpose=source-coverage-probe)` 在通用校验通过后调用 `POST /sqlguard/probes/{contextId}` 登记 probeId，并把同一绑定与 `probeId` 交给执行服务自动回写终态。
8. 后端 `objectives 会话没有目标` 等冲突映射为 `OBJECTIVE_CONTEXT_REQUIRED` 失败关闭；闭环同步失败返回 `SQL_INTENT_ANALYSIS_UNAVAILABLE`，不降级执行。

### 16.2 网关客户端新增

`src/core/gateway/client.ts` 已增加会话/目标/转移/确认/模式、计划创建/查询/确认、澄清创建/列表/详情/回答、`semantic/normalize`、来源推荐 `semantic/source-recommendations`、最小语义包 `semantic/packages`、探查登记/结果回传、统计 overview/gaps 与执行审计查询的类型与方法；`SqlMetricIntentRequestVO` 与执行请求补充闭环字段。

### 16.3 服务端兼容调整

- `SqlIntentAnalysisService`：`metric.*` 的 `unverifiable` 是 AST 无法证明 Metric 概念/版本的已知边界，不再单独把计划查询降级为 `plan_unverifiable`（mismatched/missing 与其他计划项 unverifiable 仍 review）；`purpose=source-coverage-probe` 跳过业务计划维度/指标比较（仍校验计划绑定已确认），使覆盖探查可执行。
- 对应后端回归：`ProbePlanCompatibilityTest`。

### 16.4 语义归一与来源推荐工具（本轮补充）

`df-data-mode` 已把两项目录级能力注册为 data-agent 工具，均使用会话钉定版本，并在有数据源上下文时复用/幂等创建本轮服务端查询会话（`sessionContextId` 供服务端恢复 active 目标与校验版本/数据源一致性，后续 `data_validate_sql`/`data_run_sql` 复用同一会话）：

- `data_normalize_semantics` → `POST /asset-contract/semantic/normalize`：只读轻量归一，把 `text`/`terms` 匹配为 Concept、Metric、维度、SemanticBinding、业务域/实体 scope、枚举字面量与资源候选；返回 `ambiguities`、`unknownTerms`、`resourceCandidates`、`complete`，并合并 `meta` 的 `publishVersion`/`currentPublishVersion`/`stale`/warnings。`stale=true` 时返回 `versionNotice` 要求重新检索；`complete=false`、存在歧义或未识别术语时附 `incompleteNotice`/`ambiguityNotice`/`unknownNotice`，明确不得按返回顺序任选或声称全部识别。不创建目标、计划或草稿。
- `data_recommend_sources` → `POST /asset-contract/semantic/source-recommendations`：按 `targetConceptId`/`metricId`（也可由 `objectiveId` 或唯一 active 目标推导）与可选 `dimensionConceptIds`/`timeConceptIds`/`filterConceptIds`/`scope` 获取固定版本确定性来源排序，透传 `recommendations`（含 coverageStatus/blockingReasons/warnings/assetVersion/contentHash）、`ambiguities`、`complete`/`truncated`；`ambiguities`/`blockingReasons`/`complete=false` 附 `ambiguityNotice`/`incompleteNotice`，`truncated=true` 附 `truncationNotice`，均明确不得静默选择 rank=1。推荐不表示 `source_complete`，不替代 SQL 预检的逐语句来源组与 Policy 校验。服务端 `SemanticPackageController` 已为其补充 `meta`（`publishVersion/currentPublishVersion/stale/warnings`），工具按 `stale` 输出 `versionNotice`。
- `data_semantic_package` → `POST /asset-contract/semantic/packages`：按本会话目标与已确认语义计划生成固定版本裁剪的最小语义包（Concept/Metric/绑定、来源推荐、必需过滤/维度/时间语义/join 路径、Policy、值映射、证据引用、歧义与按需推理审计）。工具先经闭环同步确保本轮会话/目标/确认计划存在，再自动绑定 `sessionContextId` 与单目标已确认计划的 `planId/planVersion/planHash`（模型参数不接受 planId/planHash）；支持 `objectiveIds`（省略取当前 active 目标）、`includeReasoning`、`reasoningIntents`（join-path/value-resolution/class-hierarchy/metric-lineage/impact-analysis）、`maxPerSection`、`depth`、`limit`。`confirmed=false`/`planValid=false` 返回 `planNotice`（仅草稿参考，不能作为执行依据），`truncated=true` 返回 `truncationNotice`，存在歧义返回 `ambiguityNotice`，推理未执行返回 `reasoningNotice`；无 active 目标或未在数据源上下文时失败关闭。
- 三个工具在 `theia-ext` 中分别展示为「语义归一」「来源推荐」「最小语义包」，并已补充图标映射；Prompt 在规划步骤引导按需调用及上述歧义/截断/阻塞约束。

### 16.5 多轮澄清与 review/clarify 跨轮恢复（本轮补充）

`df-data-mode` 注册 `data_clarification` 工具（`clarification-tools.ts`），对接后端 `POST/GET /asset-contract/sqlguard/sessions/{contextId}/clarifications`、`GET /clarifications/{id}`、`POST /clarifications/{id}/answers`：

- `action=create`：校验 `sourceType`（normalization/intent/plan/probe/fanout）、`questionCode`、非空且 id 唯一的 `options`（≤20），自动经闭环同步确保本轮会话/目标/确认计划存在，派生目标的 `objectiveId/objectiveRevision` 与已确认计划的 `planId/planVersion/planHash`（模型不能自报这些字段），生成确定性幂等键创建服务端问题；结果保存到跨 turn 的 `pendingClarifications` 并返回解析后的候选与 `nextAction`（不得替用户选择或把第一项当默认答案）。
- `action=list`：按当前会话与待回答澄清所属历史会话查询服务端问题（默认 `status=open`），合并服务端状态并清理已回答/失效的本地待回答项。
- `action=answer`：支持显式 `clarificationId + optionIds/freeText`，也支持跨轮恢复——省略 `clarificationId` 时在上一轮待回答澄清中按用户本轮回复与候选 `id/label/title/name/valueCode/code` 做确定性匹配；单选命中多个候选或跨多个问题命中时返回 `E_CLARIFICATION_AMBIGUOUS`，不自动选择；未命中任何候选且只有一个待回答问题时，将用户原文作为 `freeText` 提交。提交时自动带 `expectedObjectiveRevision/expectedPlanHash` 与内容幂等键，单选目标 Concept 候选设置 `createNewObjectiveRevision=true`。
- 回答成功后会解析服务端 `answerJson`：同步 `appliedConceptId/appliedAssetId/appliedMetricId` 到本地目标（目标变化时重置为 `unchecked`、清空旧核查档案并删除当前会话后端目标绑定，确保下次闭环同步生成新修订）、在 `planChangeRequired` 时清空旧计划绑定、重新激活对应目标并给出需重新归一/确认计划/校验 SQL 的 `nextAction`；`freeText` 回答标记 `requiresRenormalization=true` 并要求调用 `data_normalize_semantics` 重新归一；目标修订变化时把同目标其他待回答澄清标为失效。过期/取消/已回答/stale 错误会清理本地待回答项并失败关闭。
- `review/clarify` 接入：`sql-guard` 的 review 响应补充 `effectiveAction`、`analysisId`、`clarificationRequired` 与 `nextAction=clarify`（对歧义/未解析/目标未核查/计划或来源问题等可澄清 review）；Prompt 要求此时调用 `data_clarification(action=create, sourceType="intent", sourceAnalysisId=analysisId, ...)` 保存候选并向用户展示，下一轮先调用 `data_clarification(action=answer)` 恢复并应用答案后再重新规划/校验。`theia-ext` 展示名为「澄清问题」。

### 16.6 尚未对接/下一步

- 前端/宿主尚未提供独立的“查看并确认计划”交互；当前以已验证的用户原话作为确认证据自动完成目标与最小计划确认，后续可替换为显式用户确认步骤。
- 真实后端联调尚未执行（需要登录 token 与包含 v1.27 闭环迁移的 dataforge-server 实例）。

## 17. 本体图谱约束检索对接（2026-12-19）

对接后端 `dataforge-server/docs/askdata-ontology-constrained-retrieval-plan.md`（query_slots 契约 + 本体图谱约束检索）及 `QaAgentController` 下线：

### 17.1 接口与工具变化

| 步骤 | 工具 | 后端接口 | 说明 |
|---|---|---|---|
| 第 1 步 | `data_query_hints(keywords?)` | `POST /api/asset-contract/ask-data/query-hints` | 从用户问题提取 1~16 个关键词，获取业务语义词典命中的规范业务词 `related_words` 与 warnings（仅业务词典词条及同义扩展，不含字段/表/指标/规则名或字段注释）。 |
| 第 2 步 | 模型筛选（无接口） | — | 结合问题语义从 `related_words` 筛选真正相关的业务词，剔除无关/过宽词，保留必要用户原词与限定词，按语义填入第 3 步 `query_slots` 的 `measure/filters/dimensions/time`。 |
| 第 3 步 | `data_resolve_metrics(query_slots, top_k?)` | `POST /api/asset-contract/ask-data/search` | 请求体仅 `{query_slots, top_k?, publish_version?}`（不再传 `query`/`keywords`）；`query_slots` 必填（§4.2：`schema_version/measure/filters/time/dimensions/confidence`，不含 `intent`）；服务端只从槽位派生 `keywords.effective`（`source=slots|none`）；请求带钉定 `publish_version`，缺省 `top_k=5`（1–5）。响应为 `askdata-search/v2`：`publish_version/outcome/retrieval/resolution/keywords/warnings/hits/asset_definitions`；检索响应不返回 `physical_plans`（物理计划由第 5 步 `table-context` 的 `metrics[].plans_on_table` 提供）；data-agent 额外输出 `related_tables`（从指标/规则/字段定义、asset_id 与 `hits[].chain` 提取并去重的关联表），并整理 `candidate_metrics[].evidence` / `candidate_cleanings[].evidence`。 |
| 第 4 步 | 模型筛选（无接口） | — | 逐个阅读第 3 步返回的指标/清洗规则/字段 `definition`（caliber/definition/computation/time_binding/source_table/from_fields/uses_cleaning/sliceable_by；rule 的 `definition.sql` 与 resolution 绑定；字段 field_name/type/comment/enum_values/constraints/aliases 及所属表），按用户需求筛选资产并确认定义；歧义展示候选请用户选择，无候选澄清。 |
| 第 5 步 | `data_table_context(tableAssetIds)` | `POST /api/asset-contract/ask-data/table-context` | 将选定资产关联的表从定义/asset_id/chain/`related_tables` 中提取并去重后读取完整表本体：表元数据与 `layer`、`fields` 字段定义、`metrics` 指标定义与 `plans_on_table`、`cleaning_rules`、`quality_rules`、`lineage`（上下游/血缘边/字段级血缘）；单次 1~10 张、同一轮最多 3 次；`missing_table_ids` 不得当作可用表。 |
| 第 6 步 | 模型判断（无接口） | — | 按完整表本体从聚合维度（`plans_on_table.allowed_group_by`）、过滤条件（`query_applicable_filters`/`materialized_filters`/字段枚举约束）、指标定义（来源表/字段/计算式/时间绑定）、清洗规则（`target_field_ids`/`raw_sql`/版本顺序）、字段来源（`fields`/主外键/`lineage`）及质检规则判断表是否满足需求；遵循 ADS→DWS→DIM→DWD→ODS 优先级与「降层证明」选层。 |
| 第 7 步 | `data_validate_sql(...)` | `POST /api/asset-contract/sql/validate` | 基于完整表本体与选定资产定义生成只读 SQL 并校验；`Result<ValidateResponse>` 信封（`{code:200,data}`）；失败体 `{code,message,details}` 映射为 `E_SQL_VALIDATION_FAILED` 与受控诊断；不通过先按 `issues`/`suggestion.patch` 修正 SQL 后重新校验（保留本轮候选与表本体），需换资产/表/口径则回第 1~5 步或请用户判断是否改口径。 |
| 第 8 步 | `data_run_sql(sql)` | `POST /api/development/execution/agent/sql` | 仅允许执行本轮已通过 `data_validate_sql`（PASS/PASS_WITH_WARNINGS）的同一 SQL。 |

### 17.2 严格模式与槽位解析消费

- `query_slots` 缺失/非法时本地 `E_ARGS` 拒绝且不发请求；`confidence`、`time.start/end`、数组上限等按 §4.2/§4.3 校验；`keywords` 不接受（固定由槽位派生，`keywords.source=slots`）。
- 响应新结构原样消费：`outcome{status,code,message}`、`retrieval{mode?,lanes}`、`resolution{applied,graph,metric,rule,time_field,dimensions,measure_fields,filters,predicates,unresolved_terms}`、`keywords{effective,source}`、`warnings`、`hits[]`（`source/role/score/keyword?/anchors/chain/edges`）、`asset_definitions`、以及 data-agent 整理的 `related_tables`；表本体读取响应 `tables/fields/metrics/plans_on_table/cleaning_rules/quality_rules/lineage/missing_table_ids` 原样消费；旧 `status/deny_reason/retrieval_mode/slot_resolution/score_detail/lane_stats` 不再使用。
- 严格模式（服务端 `strict-metric-gate=true`）：`outcome.status=denied` 且 `outcome.code=E_ASKDATA_NO_EXACT_METRIC` 时返回 `ok:true` 但候选/命中为空，`instruction` 要求向用户说明缺少精确指标，不得用语义/向量或相近指标替代；`outcome.status=indexing` 同样禁止生成 SQL 并提示稍后重试。
- `resolution.metric.status=AMBIGUOUS` → `instruction` 要求展示 `resolution.metric.candidates` 请用户选择；`NO_EXACT` → 明确说明无精确指标；`resolution.unresolved_terms` → 澄清或调整 `query_slots`。
- 候选判断以 `candidate_metrics[].evidence/chain`（evidence 来自 `asset_definitions`，字段为 `caliber/definition/computation/computation_basis/time_binding/source_table/uses_cleaning/from_fields/sliceable_by/grain/unit`）与 `asset_definitions`（table/field 类型、注释、枚举值、约束、主外键）为准；优先 `resolution.metric.asset_id` 与 `resolution.dimensions/resolution.time_field/resolution.measure_fields`；无标准指标但命中规则时走 adhoc（全部 `candidate_cleanings[].asset_id`），规则证据为 `evidence.sql`，并声明「未匹配标准指标，本次为按清洗规则校验的自定义查询」。
- 过滤词与必需谓词：`resolution.filters[]`（`{term,status:BOUND|UNRESOLVED,metric_asset_id?,predicate_id?,rule_asset_id?,rule_code?,evidence_refs?}`，UNRESOLVED 项对应原 `unresolved_filters` + warning `W_ASKDATA_FILTER_UNRESOLVED`）；`resolution.predicates[]`（原 `required_predicates`，`scope=row_filter|time_binding`）。`resolution.rule.asset_id` 为规则槽优先，即使语义补充返回了 `candidate_metrics`，`instruction`/提示词仍要求按 `candidate_cleanings` 走 adhoc。
- 轮次门禁：同一轮最多 3 次 `data_resolve_metrics`（调整 `query_slots` 重试）与 3 次 `data_table_context`（按 `related_tables` 重试）；校验失败进入下一轮并重置两类调用次数，但保留本轮候选与表本体快照，允许按 `issues`/`suggestion.patch` 修正 SQL 后重新校验；成功检索会清空旧表本体快照与 `validation`；整个流程最多 3 轮，耗尽返回 `E_REPAIR_LIMIT`。
- 提示词与检索 `instruction` 硬性要求：生成 SQL 前，必须对用户问题与 `query_slots.filters/dimensions/time` 中的**每个业务限定词**逐项核对本轮 `resolution.filters / resolution.predicates` 与 `asset_definitions` 中的对应规则（口径/过滤依赖/清洗派生/时间绑定）；找到规则必须显式落实到 SQL，**不得假设整表已预先过滤或省略限定词**；evidence 未提供对应规则时必须先澄清或补查表字段元数据，不得编造规则或放行无依据 SQL。
- 测试：`dsh-agent/test/unit/data-mode.test.ts`、`dsh-agent/test/unit/review-r1-regressions.test.ts` 覆盖新检索/denied/歧义/规则优先/`asset_definitions` 证据展开/Result 解包/受控错误与轮次熔断；`dsh-agent/test/smoke/askdata-real-e2e.test.ts` 为真实后端端到端用例（`DF_REAL_BACKEND=1` + `DATAFORGE_AUTH_TOKEN` 时执行，默认 skip），断言已同步至 askdata-search/v2（`outcome/resolution/asset_definitions`，不再请求 `/assets/published`）。`dist/plugins` 与 `resources/dsh-plugins/df-data-mode` 已重建。

### 17.3 真实后端端到端验证（2026-12-19，`dataforge-allinone` :8082，publish_version=2）

- 登录 `POST /api/system/auth/login`（SM2/SM4 加密，admin/123456）后实测：
  - `/api/asset-contract/ask-data/search`：`query_slots` 必填生效（缺省 400 `E_ASKDATA_INVALID_QUERY_SLOTS`）；6 条夹具 Q1/Q2/Q3/Q6 命中（Q1/Q2/Q3 指标 `metric:olist_m10_item_qty` Tier1；Q2 `resolved_time_field=.../order_purchase_date`；Q3 `resolved_dimensions=[.../product_category_en]`；Q6 `resolved_rule=.../cln_amount_invalid_nullify`），Q4/Q5 返回 `denied + E_ASKDATA_NO_EXACT_METRIC`；`keywords_source=slots`、`effective_keywords` 由槽位派生。
  - `/api/asset-contract/assets/published?...&publishVersion=2&includePayload=true`：返回 `{assetId, entityType, payload:{payload,relations}}`，归一化后 `payload`/`relations` 正确展开（指标 `usesCleaning/sliceableBy/fromField`）。
  - `/api/asset-contract/sql/validate`：返回 `{code:200,data:{verdict,checks,issues,...}}` 信封；未按派生规则日期表达式过滤的 SQL 返回 `REVISE`（`CL_DERIVE_MISMATCH`，expected `date_format(order_purchase_ts,'yyyy-MM-dd')`），按派生规则改写后 `PASS`。
  - `/api/development/execution/agent/sql`：校验通过后真实执行返回 `status=SUCCESS`、`columns=["item_qty"]`、`rows=[["0"]]`（当前 Hive 表无数据，执行链路正常）。
- 真实 E2E 用例 `test/smoke/askdata-real-e2e.test.ts` 5 passed（检索证据展开 / Q2 时间 / Q3 标准维度 / Q4 denied / Q6 规则槽 / 校验失败→重检→PASS→执行）；真实联调发现并修复：`relations` 合并进 `evidence`、清洗规则主导时规则槽优先。

### 17.4 响应契约 v2 适配（2026-12-20）

- 后端 `/api/asset-contract/ask-data/search` 响应按 `dataforge-server/docs/askdata-search-response-contract-revision.md` 替换为 `askdata-search/v2`：顶层分区为 `publish_version/query/outcome/retrieval/resolution/keywords/warnings/hits/asset_definitions`；`score_detail`、`retrieval_mode`、`lane_stats`、`slot_resolution` 及旧字段全部退役，无兼容层。
- data-agent 适配落点：`dsh-agent/src/core/gateway/client.ts` 更新响应 VO 与错误体 `trace_id`；`resolve-tools.ts` 消费 `outcome/retrieval/resolution/keywords/hits` 新结构，`candidate_metrics/candidate_cleanings` 证据改取响应 `asset_definitions`（不再请求 `/assets/published`），`instruction` 按新字段名生成；`state.ts` 快照改存 `outcome`；`index.ts` 系统提示词同步新字段契约；单元/回归/E2E 测试同步更新；`dist/plugins` 与 `resources/dsh-plugins/df-data-mode` 已重建。

### 17.5 业务术语提示方案演进（2026-12-20）

- 初始实现曾提供 `GET /api/asset-contract/ask-data/business-terms` 并在 data-agent 初始化时全量注入九类业务术语（3.5~4.2k 字符、响应 9.1KB），术语量大且与当前问题相关性低。
- 现已按「按问题检索相关术语」方案改为 `POST /api/asset-contract/ask-data/query-hints`（§17.6）：`business-terms` 接口、`AskDataBusinessTerms/Service`、`AskDataAssetDefinitionService.metricDefinitions`、dsh-agent `business-terms.ts` 与初始化注入逻辑已全部删除；dsh-agent 改为精简常驻提示 + 步骤 0 调用 `data_query_hints(keywords)`。

### 17.6 query-hints 多关键词递进检索相关词汇接口（2026-12-20，2026-12-23 契约变更）

**接口**：`POST /api/asset-contract/ask-data/query-hints`，请求 `{keywords（必填，1~16 个，单个 ≤64 字符，trim/去空/去重）, publish_version?}`；返回 `{version, publish_version, related_words（字符串数组，最多 100 个）, warnings}`。服务端按「整词匹配 → 单字匹配 → 向量相关检索」三层递进匹配发布版本体，返回检索前的规范词汇（指标名称/清洗规则名称/字段列名）；不调用模型，不返回意图候选、术语匹配明细或建议槽位。关键词为空/超量/超长返回 400 `E_ASKDATA_INVALID_KEYWORDS`；无命中时 `related_words=[]` 并附 `W_ASKDATA_QUERY_HINTS_NO_TERM_MATCH`；scope 拒绝/无发布版/图谱失败时降级返回空词汇并附 warnings。

**data-agent 对接**：`hint-tools.ts` 的 `data_query_hints(keywords)` 在本地校验并归一关键词（必须是字符串数组，trim、去空、去重，1~16 个，单个 ≤64 code points，不合法返回 `E_ARGS` 且不发请求），转发 `{keywords, publish_version}`（`publish_version` 取会话钉定版本并回写），返回 `related_words`、`warnings` 与下一步约束：`related_words` 仅作生成 `query_slots` 的参考；为空或带 `W_ASKDATA_QUERY_HINTS_NO_TERM_MATCH` 时保留用户原词、不得猜测或编造，继续调用 `data_resolve_metrics`。`client.ts` 更新 `AskDataQueryHintsRequestVO/ResponseVO` 并删除旧术语/意图/槽位 VO；`index.ts` 步骤 0 提示词改为先提取关键词再调用；单测 `gateway-query-hints.test.ts`、`data-hints.test.ts` 与真实 E2E `data_query_hints` 用例同步更新；`dsh-agent/dist` 与 `resources/dsh-plugins` 已重建。
