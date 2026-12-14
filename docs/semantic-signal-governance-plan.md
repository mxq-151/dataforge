# 问数 SQL 语义信号治理方案

> 日期：2026-12-14  
> 状态：后端与 data-agent 主闭环、表达式语义层及 dimensions/filters 输出已完成；R11 代码评审通过，真实环境与历史样本回放仍待补证。Theia 治理 UI 与问数卡视觉迁移不在本轮范围。
> 适用范围：DataForge data-agent、`ontology/v2` 已发布本体、SQL 意图分析与无来源指标门禁  
> 实施规格：[spec.md](../.trae/specs/semantic-signal-governance/spec.md) / [tasks.md](../.trae/specs/semantic-signal-governance/tasks.md)  
> 关联文档：[问数全链路工作流程](./data-agent-qa-workflow.md)

## 1. 问题定义

当前无来源指标门禁已从 agent 本地正则迁移到后端 JSqlParser AST，但“品类”“订单状态”“取消值”“退货事件”等业务语义仍主要来自 `SqlMetricIntentAnalyzer` 的物理名称正则。

这带来五个问题：

1. 换一套表名、字段名或业务术语，规则就失效。
2. 仅凭列名无法区分品类维度、订单状态和普通描述字段。
3. 目标 Metric 不存在时，没有已发布定义可以说明“它需要什么来源、禁止什么替代”。
4. 扁平的列名集合无法区分 WHERE 过滤、CASE 分子、分组维度和排名字段，容易把普通取消状态过滤误判为取消率替代。
5. 当前只有 agent 已登记 unsupported 目标时才调用意图分析；模型不登记、跨轮状态被清空或直接调用 validate/run，都可能绕过检查。

目标不是继续补充关键词，而是建立：

```text
用户目标及核查状态
        +
Concept ← SemanticBinding ← 物理字段 / 枚举值
        +
MetricIntentPolicy：目标来源需求、禁用替代与查询形态
        +
AST 查询块 / 字段身份 / 表达式角色
        ↓
allow / block / review 及可审计证据
```

## 2. 现状与约束

### 2.1 可复用能力

| 能力 | 现状 | 使用方式 |
|---|---|---|
| SQL AST | 已有表、列、部分 ColumnRef、聚合、JOIN、过滤值、排序和窗口事实 | 扩展为查询块和表达式角色，不退回整段 SQL 正则 |
| 通用资产存储 | 支持草稿、版本、审批、删除、内容哈希和全局发布 | 承载新一等资产，不重复建设资产生命周期 |
| 发布读面 | 可按 publishVersion 读取发布资产 | 建立版本化语义档案和缓存 |
| BusinessEntity | 属性通过 sourceFieldId 锚定字段，valueDomain 描述允许值 | 保留结构角色和物理值域，移出业务概念 |
| Dimension | 可表达分析维度、层级和切片 | 保留分析维度契约，并关联 Concept |
| Metric | 已有 fromField、切片和血缘相关模型 | 关联目标 Concept，复用来源证据，不重造血缘 |
| data-agent | 已有会话钉版、turnId、unsupportedMetrics 和后端意图接口 | 扩展为多目标状态，并让每次 SQL 携带目标上下文 |

### 2.2 开发阶段决策

用户已确认：

- 没有历史数据迁移负担，不保留旧 DTO、双读双写或旧请求兼容分支。
- 历史 release 文件保持不可变；新模型通过 v1.26 发布，不修改 v1.0–v1.25。
- 采用最精简且职责不重叠的理想模型。
- 本轮优先完成后端与 data-agent 闭环；完整新资产治理 UI 和问数卡片视觉改版随后独立交付。
- 高置信度证据才 block；未知、歧义、未核查和故障进入 review，不猜测。

## 3. 最终本体模型

### 3.1 模型总览

```text
Concept（业务概念 + 术语名称/同义词/定义）
  ↑             ↑               ↑
  │             │               │
SemanticBinding  Dimension       Metric
  │                             │
SourceField / valueCode     MetricIntentPolicy
                                │
                                └── targetConceptId

BusinessEntity.attributes[]
  └── sourceFieldId + role（只描述结构）

valueDomain.allowedValues[]
  └── code + label（只描述物理值域）
```

三类核心新资产：

| 资产 | 稳定 ID | 职责 |
|---|---|---|
| `Concept` | `concept:{namespace}.{code}` | 统一业务概念和术语，不再另设 BusinessTerm |
| `SemanticBinding` | 由 targetFieldId、valueCode、concept 和作用域确定性生成 | 将字段或字段值绑定到 Concept |
| `MetricIntentPolicy` | `metric-policy:{code}` | 定义某指标目标的必要来源、禁用替代和匹配条件 |

### 3.2 Concept 合并 BusinessTerm

BusinessTerm 不再作为独立资产保留。Concept 直接包含：

- `namespace/code/canonicalName/locale/definition`
- `aliases[]`
- `conceptKind`：dimension/state/event/metric/measure/time/entity/other
- `owner/domainCodes/deprecated`
- `broader/equivalent/related` 概念关系

这样避免“术语 → denotation → 概念/指标/维度”的二次指称。名称和同义词服务检索与目标归一化，稳定概念 ID 服务 SQL 匹配。

约束：

- code 创建后不可修改；
- 同义或名称相似不能自动产生 equivalent 关系；
- equivalent/broader 必须显式声明并校验悬空、自引用、重复和必要的环；
- 一个 Metric 最多关联一个目标 Concept。

### 3.3 SemanticBinding 统一字段和值映射

每条绑定至少包含：

```json
{
  "conceptId": "concept:commerce.state.order.cancelled",
  "targetType": "value",
  "targetFieldId": "table:hive/olist_ods/olist_orders/order_status",
  "valueCode": "canceled",
  "entityAssetId": "bentity:olist_orders",
  "attributeCode": "order_status",
  "scope": "bentity:olist_orders",
  "source": "manual_confirmed",
  "confidence": "high",
  "evidence": [
    "olist_orders.order_status allowedValues 包含 canceled，业务人工确认其为订单取消状态"
  ],
  "enforcementLevel": "enforce",
  "enabled": true
}
```

规则：

1. `targetType=field` 时不得有 valueCode；`targetType=value` 时必须有 valueCode。
2. 值绑定的 valueCode 必须属于同一字段已发布的 allowedValues；没有值域时需另有已发布值域证据，否则只能作为 observe 候选。
3. 模型推荐、血缘推断和未审核绑定最高为 observe；只有人工确认、审批并发布的绑定可参与 block。
4. 同一字段/值在同一作用域存在多个有效 enforce 概念时，发布前报告冲突；历史已发布冲突在运行时返回 `ambiguous_semantic_binding`，证据保留各 bindingId、assetVersion、contentHash 和 scope。
5. 物理字段归属必须与 BusinessEntity 的 sourceFieldId、representedBy/derivationSources 一致，禁止跨表随意绑定。
6. 运行时优先使用 BusinessEntity 唯一归属的 scope 消歧；同一物理字段确实属于多个作用域且无法确定唯一含义时 review，不任选一个概念 block。

**DimensionValueMap 删除。** 物理枚举值、维度值到业务概念的映射统一由 SemanticBinding 表达，避免两套值解析。

Dimension 保留，负责：

- 分析维度名称、层级、keyField、rollup 等；
- Metric 可用维度和场景切片；
- 通过 `semanticConcept` 指向统一 Concept。

它不再自己维护另一套 physicalValues/valueMapping。

### 3.4 MetricIntentPolicy

MetricIntentPolicy 是“指标目标的审查策略”，不是运行时用户目标实例。运行时目标由会话 objective 状态表示。

建议结构：

```json
{
  "targetConceptId": "concept:commerce.metric.return_rate",
  "metricAssetId": null,
  "sourceRequirements": [
    {
      "requirementId": "return_or_refund_fact",
      "required": true,
      "anyOf": [
        "concept:commerce.event.return",
        "concept:commerce.event.refund"
      ]
    }
  ],
  "incompatibleSubstitutes": [
    {
      "conceptId": "concept:commerce.state.order.cancelled",
      "matchAs": ["candidate_measure", "ranking_measure"],
      "requiresAnyQueryShape": ["grouped_breakdown", "ranked"],
      "requiredDimensionConcepts": [
        "concept:commerce.dim.product_category"
      ],
      "reason": "订单取消状态不是退货事实，不能据此计算或排名退货率",
      "evidence": ["业务确认记录"]
    }
  ],
  "coverageProbeConcepts": [
    "concept:commerce.state.order",
    "concept:commerce.time.order"
  ],
  "enforcementMode": "enforce",
  "enabled": true,
  "evidence": ["退货率口径评审记录"]
}
```

`sourceRequirements` 的多个 requirement 之间为 AND，组内 `anyOf` 为 OR。它们只表示必要来源，**不表示命中后就足以计算指标**。

显式 unsupported 目标引用要 block，同样必须存在当前钉版的 enabled+enforce Policy；缺 Policy、disabled 或仅 observe 时返回 `objective_policy_missing` review，不能伪造 policyVersion。维度字段若存在同 scope 多 enforce 概念，也必须先 `ambiguous_semantic_binding`，不能任选一个概念完成替代 block。

目标 Metric 不存在时，Policy 仍可独立存在并生效。目标名称和同义词直接来自 target Concept，不在 Policy 中重复维护。名称、完整 code、local code 或别名命中多个 Concept 时保持 unresolved，不任选命名空间或 Policy；唯一匹配后审计与决策都使用归一后的 Concept。targetRaw 可唯一归一却与显式 targetConceptId 冲突时，objectiveContext 无效，禁止套用另一个目标的 Policy。

## 4. AST 与语义解析

### 4.1 查询块级事实

每个列引用尽量输出：

```text
queryBlockId / parentQueryBlockId
tableId / fieldId / column
CTE 或派生表来源
literal value / operator
structuralRoles
aggregate / distinct / case / window context
resolutionStatus
```

结构角色与候选业务角色分开：

- AST 确定角色：filter、join_key、group_dimension、order_expression、projection、aggregate_argument、window_partition、window_order、having。
- 候选计算角色：candidate_measure、candidate_numerator、ranking_measure 等；证据不足时必须带 candidate 限定。

多表未限定列、复杂 CTE、派生表和别名无法追踪时返回 unresolved，不得按同名字符串猜表。注释和字符串不产生字段语义；坏 SQL 返回 parse_error，不再扫描原始 SQL 关键词冒充语义证据。

表达式事实与候选资格分层维护，禁止在决策层按操作符逐案补丁：

```text
ExpressionFacts:
  form: value_expression | predicate_expression | unknown_expression
  predicateScope: none | where | having | join | case_when | if_condition
                  | cast_predicate | aggregate_predicate | window_order | order | unknown
  polarity: none | positive | negative | non_equality | disjunctive | unknown
  valueSetEvidence: none | concrete_value | concrete_value_set | pattern | range
                     | null_test | non_literal | unknown
  trueBranch/falseBranch: none | one | zero | null | other_constant | unknown
```

`MeasureEligibility` 是 `candidate_measure` / `ranking_measure` 的唯一提升入口：

- 未知表达式默认 `UNKNOWN`，不得仅凭 `aggregateArgument` 或 `projectionAggregate` 提升；未识别函数仍保留聚合参数事实，供 `unbound_semantic_field` 审查。
- 只有 `polarity=positive` 且值集合为具体单值/集合的 `=`、`IN` 才可能证明正向分子。`<>`、`!=`、`NOT IN`、NOT、OR/XOR、LIKE、BETWEEN、范围比较、IS NULL 及其 NOT 变体均不具备资格；父级否定/析取向子比较传播，不能被子节点自己的 `=` 覆盖。
- WHERE 正向过滤只有在**同一 queryBlock** 存在聚合以及分组/排序/排名时才提升；子查询不能借用外层 GROUP BY/ORDER BY。CASE、IF 首参数和 CAST 布尔表达式使用各自 predicateScope；聚合内布尔参数与 CASE/IF 的 true 分支分开处理。同一 CASE 的多个 WHEN 是备选/析取关系，统一带 `disjunctive`，不能把其中某一个状态值单独提升为分子；单 WHEN 与等价 OR 写法必须得到一致判定。
- CAST 布尔表达式没有显式的 true=1/false=0 分支证据，不同引擎的转换语义不得由 Java 猜测；`COUNT/SUM(CAST(boolean AS ...))` 均不提升为正向候选，待有明确类型/转换契约后再扩展。
- `COUNT(boolean_predicate)` 统计 true 与 false 的非空行，不是 true 分支计数，即使谓词为正向 `=`/`IN` 也不得作为取消率分子。CASE/IF 还必须记录 true/false 分支常量：`SUM` 只有 true=1、false=0/NULL 才是正向条件计数，`THEN 0 ELSE 1` 的反向映射不得作为 canceled 分子；`COUNT(CASE/IF THEN 1 ELSE NULL)` 因 false 行为 NULL 才等价于 true 行数，而 `COUNT(... ELSE 0)` 统计全部非空行；AVG 等其他聚合不猜测分子。非常量/未知分支不提升，必要时进入 unresolved/unbound review。
- `IN` 的每个字面量都保留为独立值证据，不能用同一 `columnKey` 下最后一个值覆盖前面的值。`COUNT(*)` 这类没有字段参数的聚合通过查询块 `aggregateFunctions` 计入计算信号，不能因没有字段引用而漏判。
- 表达式矩阵固定覆盖 `WHERE / CASE / IF / CAST / COUNT / WINDOW_ORDER` × `= / IN / <> / != / NOT IN / NOT / OR / LIKE / NOT LIKE / BETWEEN / NOT BETWEEN / > / >= / < / <= / IS NULL / IS NOT NULL`。每个用例同时断言 expressionFacts、candidate_measure 和最终决策；新增 SQL 形态必须先进入矩阵，不允许只补一个线上样例。

普通 ORDER BY 投影别名歧义与可能隐藏筛选/度量字段的关键 unresolved/ambiguous 分开记录，避免扩大误杀。

### 4.2 OntologySemanticResolver

Resolver 按 `publishVersion` 批量加载并索引：

- Concept 及关系；
- SemanticBinding；
- BusinessEntity 属性和值域；
- Dimension；
- Metric 与来源引用；
- MetricIntentPolicy。

输出：

- resolved fields/values/dimensions；
- bindingId、conceptId、policyId 和证据；
- unbound、ambiguous、unresolved；
- ruleOrigin：ontology 或显式标记的 legacy weak signal。

版本规则：

1. enforce 请求必须携带会话钉定的 publishVersion。
2. 缓存 key 至少包含 publishVersion，禁止读取“当前最新版”代替。
3. 版本不可读、档案加载失败返回 resolver_unavailable，不能当成空档案。
4. `stale=true` 只提示有新版本，不在历史会话中静默换版。

## 5. 决策规则

### 5.1 统一输出

`decision = allow | block | review`，reason 至少区分：

- `target_metric_reference`
- `incompatible_substitution`
- `coverage_probe`
- `independent_query`
- `objective_unchecked`
- `objective_context_required`
- `ambiguous`
- `unresolved`
- `parse_error`
- `resolver_unavailable`

### 5.2 block 的必要条件

满足以下任一情况，且目标与当前 SQL 明确关联，才可 block：

1. SQL 命中仍生效的 unsupported 目标编码、精确 asset ID 或明确别名；或
2. 不兼容替代判定所需的全部条件均有已解析证据：
   - 当前 objective 有已发布 enforce Policy；
   - 字段/值绑定唯一、已确认且属于该版本；
   - 概念与 substitute 一致；
   - 候选计算/排序角色匹配；
   - 查询形态匹配，例如 grouped_breakdown/ranked；
   - Policy 要求的维度条件满足；
   - 不存在足够证据表明它属于另一个已支持目标的合法查询。

不得仅凭“目标需要退货、SQL 出现取消状态、SQL 有 GROUP BY”三个扁平信号 block。

### 5.3 review 的必要条件

以下情况若 SQL 可能服务受限目标，返回 review：

- 目标尚未核查、仅 definition_found/partial/unknown，或 SQL 存在任意聚合/排名信号；`definition_found` 不等于来源完整；
- 非谓词计算字段/聚合参数在发布目录中没有语义绑定（`unbound_semantic_field`），或关键 unresolved/ambiguous 与计算/排名并存；`source_complete` 只代表 fromField 存在，不豁免结构未知；
- 目标上下文缺失、仍 active 的 unsupported 目标被错误放进 general 模式，或 objectiveId 与用户目标无法对应；
- 空 `sqlObjectiveIds` 按全部 active 目标处理，不因调用方未列 ID 而漏掉缺 Policy/unknown 等高风险审查；
- 关键字段 unresolved/ambiguous 且存在计算/排名信号；普通投影别名歧义不扩大为关键风险；
- SQL 解析失败，无论 objectives 还是 general_query 均不能借“独立查询”放行；
- 语义档案不可用，无法完成必要判断；
- 概念存在，但 JOIN、粒度或表达式证据不足。

review 表示“无法确认 SQL 能安全回答当前目标”，不表示已证明代理替代。

### 5.4 allow 的边界

不属于 block/review 的 SQL 可 allow，并继续常规 SQL 本体守卫和只读校验：

- 与历史 unsupported 目标无关的 GMV、AOV、客户分布等独立问题；
- 明确 general_query 的普通探索；
- 不产生目标比率、替代指标或匹配输出形态的覆盖核查；
- 已完成当前阶段来源核查的新目标查询。

单一 `WHERE order_status='canceled'` 只有 weak signal；没有候选指标表达式、目标别名或匹配查询形态时不得 block。

`purpose=source-coverage-probe` 只限制 SQL 形态，不改变用户目标，也不能为品类代理排名放行。

## 6. 会话目标与每次 SQL 必检

### 6.1 运行时目标记录

每个 objective 保存：

```text
objectiveId
targetRaw / targetConceptId / targetAssetId
status: candidate | unchecked | definition_found | source_complete
        | partial | unsupported | unknown | suspended
sourceTurnId + 用户原始消息证据
publishVersion + sourceAssessment
policyId / policyVersion
lastCheckedAt
```

`sourceAssessment` 记录检索词、范围、候选、时间和限制。“未发现”只表示指定版本和检索范围内未发现，不证明业务世界不存在。

精确命中 Metric 后还必须读取其 `fromField`（关系或 payload）并按同一 publishVersion 核查来源字段是否存在：全部存在才推进 `source_complete`，缺失为 `partial`，读取失败为 `unknown`。没有 fromField、仅命中定义或仅找到名称/ID 强相关候选，都不得标记来源完整。

### 6.1.1 审计响应

`analyze-intent` 响应固定保留 `ruleOrigin`、`publishVersion`、`objectiveId`、`policyId/policyVersion`、`missingRequirements`、`errors` 和 `semanticEvidence`。block/review 的字段证据包含 queryBlockId、fieldId、valueCode、bindingId/version/contentHash、scope、conceptId、匹配角色及维度证据；columnRefs 同时返回 expressionFacts（范围、极性、值集合和分支常量），便于解释为何具备或不具备候选资格。缺少 Policy 时明确返回“当前发布版缺少目标 MetricIntentPolicy”，不得用最新版策略补齐。

除决策证据外，响应固定返回独立的 `dimensions[]` 与 `filters[]`：

- `dimensions` 覆盖 `group_dimension`、`window_partition`、`window_order`；`filters` 覆盖 WHERE、HAVING、JOIN ON 的字段谓词。CASE/IF 内部条件只保留在 `columnRefs.expressionFacts`，不冒充行级过滤；`HAVING COUNT(*) > 1` 等无字段参数的表达式谓词以 `semanticStatus=expression_only` 输出，不伪造 fieldId/Concept。
- 每条记录包含 queryBlockId、columnKey、原始列/限定名、tableId/fieldId、candidateTableIds、role、operator、valueCode/rawLiteral、expressionFacts、resolutionStatus、unresolvedReason、semanticStatus、concepts、完整 bindings 和 scopes。IN 的每个字面值、同一字段的多个条件及不同查询块分别保留，不按字段合并覆盖；rawLiteral 保留 `1.0` 等原始写法。外层 OR 的 `polarity=disjunctive` 与叶节点 `leafPolarity=positive/negative` 同时返回，避免丢失 NOT。
- `semanticStatus` 区分 `resolved`（有唯一作用域候选或多个同 Concept 候选）、`unbound`（字段/值缺少 enforce 绑定）、`value_unmapped`（字段存在值级绑定但该值未映射）、`ambiguous`（同 scope 多 Concept 或跨 scope 无法唯一消歧）、`unresolved`（物理来源无法解析）和 `expression_only`。所有候选 Binding 均保留版本、contentHash 与 scope，不任选概念。
- 该输出是同一钉版目录的只读语义投影，**不新增 Metric 可用维度、过滤合法性或必要过滤硬门禁，也不改变既有 allow/block/review**。未绑定/未映射字段是否在既有计算字段审查中被 review，仍由原决策路径决定；后续若要按 Metric 支持维度或过滤条件治理，应另立策略规则与验收矩阵。

显式目标引用使用同一钉版 Concept 的 code、canonicalName/name、`status=approved` 别名，以及 agent 已核实并随 objectiveContext 发送的 `targetNames`，再合并 targetRaw/targetAssetId；不扫描其他重名 Concept，也不把普通 `userMessageEvidence` 当目标名称。

### 6.2 生命周期

- 目标跨 turn 保留；继续追问时重新激活，不因 turnId 变化全部清空。
- 用户明确改问时，旧目标对当前轮 suspended，新目标重新核查。
- 多目标问题分别维护 active IDs，SQL 可关联一个或多个目标。
- 无关问题必须由当前轮明确、单一的用户原话证明；含旧目标原文、已持久化正式名称/别名、Concept/Asset 标识、旧目标证据、疑问、否定、转折、顺承指代（如“继续/刚才/这个”）或多目标上下文时，不接受模型片段自动登记 general_query，而应澄清。
- add/switch/continue 除 evidenceText 是真实原话外，还必须能由**本次 evidenceText 的肯定片段**支持目标：目标原文、稳定编码，或同一钉版 Concept/Metric 的正式名称/别名；同一条消息的其他分句不能替无关片段背书，“不看/除了/无需”等排除语境不能用于登记目标。普通用户 evidence 只证明说过这句话，不能充当目标名称；首次核实的名称/别名持久化后供后续 continue 使用，核对失败时不修改 active 集合。
- objectives 模式至少需要一个 active 目标；只剩 suspended 历史目标时必须先 continue 或显式登记 general_query，`sqlObjectiveIds` 也只能引用 active 目标。
- general_query 仍携带全部历史目标，状态为 `suspended`，并用 `gateStatus` 保留 suspended 前的 unsupported/unknown/partial 等门禁状态；任何 active 目标与 general 并存都判上下文无效。普通独立 SQL 不继承旧策略，但显式引用旧 unsupported 目标仍按有效 Policy block，显式引用旧未核查目标则 objective_unchecked review。
- 同一轮追加用户消息时，最新直接消息是切换/general 登记的当前证据；较早的同轮原话仍可作为补充目标证据。
- 重新核查 unknown 不覆盖已有 unsupported 证据。
- 模型可以抽取候选目标，但必须提供用户消息证据；仅凭 purpose、objectiveId 或准备执行的 SQL 不能证明用户改问。
- “那这个呢”无法唯一确定时，要求澄清，不自动切换。

### 6.3 关闭“未登记缺口即放行”旁路

data-agent 的 validate_sql 和 run_sql 每次都发送 objectiveContext 并调用意图接口：

- 有 active/candidate objectives：携带目标及核查状态；
- 普通探索：显式 `general_query`；
- 缺少上下文：`objective_context_required`，不得静默跳过；
- 没有 unsupported 目标不等于无需分析，仍需检查未核查目标、显式旧目标引用和上下文完整性。

后端是最终决策方，agent 本地状态只负责提供目标证据，不能自行声明 independent 后绕过。

## 7. 分阶段实施

详细任务和验收映射见 [tasks.md](../.trae/specs/semantic-signal-governance/tasks.md)。

1. **元模型与资产闭环**：v1.26、Concept/Binding/Policy、校验、审批、发布、按版本读取；移除旧术语和值映射双轨。
2. **AST 与 Resolver**：查询块/角色、版本化语义档案、unknown/ambiguous/unavailable。
3. **决策接口与 agent**：强制钉版和 objectiveContext、多目标状态、每次 SQL 必检、工具错误证据。
4. **样本与验证**：olist 最小配置、真实接口/会话验证、第二领域配置化泛化、既有问数回归。
5. **后续独立切片**：Binding/Policy 完整治理 UI、问数卡证据可视化增强、完整指标计算契约。

## 8. 核心验收场景

1. 取消状态作为候选计算事实，与品类分组/排名及退货率目标同时满足：block，并给出完整证据。
2. 同样的 canceled 只出现在普通过滤中：不得仅据此认定为代理比率。
3. 退货率目标跨轮继续：原 unsupported 不随新 turn 消失。
4. 用户明确改问取消率：新目标核查，旧目标对当前轮 suspended。
5. 同问退货率和取消率：分别评估，不用取消率数值冒充退货率。
6. 同会话改问 GMV、AOV、客户分布、卖家或评价指标：不受旧退货率策略误伤。
7. 未调用 metric_support、state 无 unsupported、直接 validate/run：仍有 objectiveContext 和意图检查，不能跳过。
8. 伪造 purpose/objectiveId：不能单独完成目标切换。
9. 未绑定、同名字段冲突、多表未限定列、坏 SQL、档案服务故障：分别得到 unbound、ambiguous、unresolved、parse_error、resolver_unavailable。
10. 固定 vN、最新 vM：只读取 vN 绑定和策略，缓存不串版。
11. 注释或字符串出现 return/cancel：不产生字段语义证据。
12. 新领域使用 `after_sale_result=returned`：只增加 Concept/Binding/Policy 即可通过同一通用判定，不修改 Java 分类器。
13. 错误 valueCode、跨表 sourceFieldId、未确认推荐、悬空 Concept、重复 enforce 冲突：不能成为有效阻断证据。
14. 回放 Q11–Q13 和独立查询样本：单独报告漏报、误 block、不必要 review、unknown、目标切换、版本隔离和耗时，而不是只看最终答案分数。

## 9. 最终解释方式

阻断时，系统应能回答：

> 当前 objective 是 `metric.return_rate`，核查状态为 unsupported，使用发布版 vN 的 `metric-policy:...`。SQL 的 select-2 查询块将字段 `order_status` 的值 `canceled` 用于候选聚合/排序，并按 `dim.product_category` 分组。该绑定和替代规则均已审核发布，满足策略的全部必要条件，因此不能用该 SQL 回答退货率排名。

无法确认时，系统应说：

> 当前 SQL 的某个多表未限定列无法归属，且该查询可能服务尚未完成核查的目标，因此需要 review。这不是已经证明的代理替代，也不代表相关字段或业务事实不存在。

对未建模字段，系统应明确：

> 当前发布版没有唯一、已确认的概念绑定；该结果只记录语义覆盖缺口，不据此推断业务含义。
