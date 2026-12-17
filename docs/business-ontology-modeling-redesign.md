# 业务本体建模改版设计（BusinessModel v2 + Global-First Pipeline）

> 日期：2026-12-17
> 状态：方案已确认，已按独立评审意见修订（待二次校验通过后进入实施）
> 涉及范围：`dsh-agent`（onto-agent）、`theia-ext`（本体建模工作台）、`dataforge-server`（建模校验、记录、物化与下游读取）
> 关键词：业务本体、DDL 语义抽取、全局蓝图、表/列处置台账、关系候选台账、证据链

---

## 0. 已确认决策与范围

### 0.1 已确认决策

1. **模型定义升级为 `business-model/v2`**：拆分为「业务概念层 + 物理映射层 + 证据/问题层」，移除“一表一实体、一列一属性、`naturalKey` 强制等于物理主键、关系成对保存反向副本”等约束；改用**表/列处置台账**保证覆盖率与可追溯性。
2. **DWS/ADS 汇总表显式建模为 `Entity.kind=aggregate`**：表达业务粒度、维度属性和度量属性（含单位/聚合方式/可加性等），不再作为普通业务实体混入，也不直接忽略。
3. **保留全局蓝图人工确认节点**：全局蓝图产出并通过确定性校验后，由前端展示可查看、可调整的蓝图，用户确认后冻结并进入实体细化。
4. **三端同步改造，不做历史兼容**：`dsh-agent`、`theia-ext`、`dataforge-server` 同步切换到 v2 契约；旧 `model-spec/v1` 模型记录、草稿、本地缓存不做迁移，遇到旧版本明确拒绝并提示重建。

### 0.2 范围边界

- 本轮只做**从选定表集合生成新的 v2 模型草稿**；对已生成 v2 模型支持人工编辑与校验/上线，不实现“带现有模型语义的自动增量合并”；重跑会重新生成新草稿（前端在覆盖前提示）。
- **选定表集合 = `DdlContext.tables` 的 `tableAssetId` 集合**。`DdlContext.referencedTables` 仅表示上下文外被引用表，其缺少列/约束信息，本轮**不允许**与其建立关系 binding；指向外部表的声明外键只在关系候选台账中登记并转成 `openQuestions`（category=`relation`），提示用户把目标表加入选定集合后重跑。
- 本轮不接数据采样与画像，不产生观测范围；`ValueDomain.range` 仅来自 DDL 注释或人工确认。
- 不在本模型内重复建设治理侧的 Concept / SemanticBinding / Metric / MetricIntentPolicy 资产；建模草稿产出可供其物化的业务实体、属性、关系、值域、度量语义与证据。
- 不引入独立 BusinessProcess 对象；业务过程通过 `event` 实体、时间/状态属性与关系表达。

---

## 1. 背景与现状诊断

### 1.1 现状输出接近“库表本体”的原因

现有 `onto-agent` 的结果必然接近物理表结构，根因是模型契约、确定性补全和分片流程：

1. **确定性补全保证物理镜像**：`context-completion.ts` 的 `ensureTableEntities` / `ensureAttributeCoverage` / `ensureRelationEvidence` / `ensureInverseRelations` 分别补实体、补属性、补外键关系、补反向关系；`df-onto-mode/index.ts` 的 `stageIssuesOf` 把缺表实体/缺属性/有外键无关系判为阻断错误。
2. **模型定义绑定物理表**：`representedBy` 强绑定承载表；`naturalKey` 强制等于物理主键；派生概念只用 `entityNature/derivationKind/derivationSources` 二等表达并被 `convergeModelSpec` 清理；枚举在属性值域与枚举实体间双轨；关系成对存反向副本；属性缺少单位/聚合/可加性/定义/注意事项/证据承载位；三端契约 `concepts`/`terms` 不一致。
3. **三阶段 + unit 切片产生局部视角**：实体阶段按表分批、属性阶段每 8 实体一批、关系阶段按外键连通分量分批；跨层同主题表被建成多个实体，不同 unit 各自起名、各自划域。
4. **建表语句注释信息大量丢弃**：以真实 olist 快照为例，`customer_id` 与 `customer_unique_id` 的业务身份差异与使用禁忌、`price` 的单位/范围/公式/分摊注意、`olist_order_items` 的业务粒度、`order_status` 的状态值及 NULL 说明、`review_creation_date` 与 `review_answer_timestamp` 的不同时点语义、`payment_value` 不可混用提示等，均未被结构化表达。

### 1.2 设计目标

- 输出业务本体而非表结构镜像：实体是业务对象/过程/参考数据/明细/数据集，表只是物理承载。
- 从 DDL 中尽可能提取：业务定义、业务身份、粒度、枚举与标签、单位/范围、口径与公式、反例与注意事项、时间语义、表角色、表族关系、隐式键关系。
- 大表集下保持全局一致性：统一实体/域/命名、避免重复概念、保证跨层同主题正确归并。
- 所有结论可追溯证据；无法从 DDL 明确推导的内容进入 `openQuestions`，禁止代码或模型编造业务语义。
- 过程自动化但可解释、可人工确认、可失败重试；不做“自动补全出看似完整的镜像模型”。

---

## 2. 总体方案与职责边界

```text
DdlContext（选定表集合/列/注释/约束/normalizedDdl/已有域）
        │
        │  Phase 0：确定性事实抽取（无 LLM）
        ▼
FactBase（表事实、列事实、注释结构化事实、约束/键图、表族聚类、关系候选台账、质量信号）
        │
        │  Phase 1：全局蓝图（LLM，基于紧凑全局目录）
        ▼
ModelBlueprint（业务域、实体目录、表处置、关系骨架、术语、候选关系处置）
        │
        │  确定性蓝图校验 → 前端人工查看/可调整 → 用户确认（冻结 revision）
        ▼
Phase 2：按实体连通组并行细化（LLM 单元任务）
        │   输入：蓝图切片 + 关系两端表/列/约束上下文 + 全局术语 + 本单元结构化事实
        ▼
确定性合并（稳定 ID + 列归属校验 + 冲突检测）
        │
        │  Phase 3：语义校对（LLM，白名单补丁）+ 结构问题回派单元重跑
        ▼
确定性编译与硬校验（I1–I13）→ BusinessModel v2 + 构建报告
```

### 2.1 确定性核心与共享边界

在 `@dataforge/contracts` 新增纯 TS 子路径 `./ontology`（不依赖 Node API、文件系统与网络），作为三端共享契约与确定性核心来源：

```text
contracts/src/ontology/
  types.ts            BusinessModel/Blueprint/Unit/Patch/FactBase/Report 类型
  schema/             JSON Schema（model/blueprint/unit-input/unit-output/patch/report）
  facts/              comment-parser、extractor、family、key-graph、candidates
  blueprint/          validator（B1–B10 等）
  unit/               planner、context-builder、validator
  compile/            merge、patch、validator（I1–I13）、projection
  shared/             code 正则、列名归一化、quote 归一化、关系签名/推导纯函数
```

- **前端（theia-ext）**：作为流水线控制器运行确定性步骤（Phase 0 事实抽取、蓝图校验、单元规划、合并、补丁应用、最终校验），通过现有 `theia-fs-bridge` 读写工作区文件，通过 `AgentClient` 启动受限 dsh 会话执行 LLM 任务。
- **dsh-agent（df-onto-mode）**：复用 `@dataforge/contracts/ontology` 的 schema 与校验器作为任务提交工具校验；不再承载业务建模规则的第二份实现。
- **dataforge-server**：Java 侧按同一契约实现 v2 校验、持久化、物化与下游读取；以共享 JSON fixture + 契约测试与 TS 校验器对齐结果（issue code / ok 一致）。

### 2.2 角色分工

| 角色 | 负责内容 | 不负责内容 |
|---|---|---|
| 确定性代码（contracts） | DDL 事实抽取与索引、表族/键图/relation 候选台账、蓝图校验、单元规划、合并、补丁应用、I1–I13 校验、物化投影计算 | 不推断业务含义，不自动补实体/属性/关系 |
| LLM（蓝图） | 全局业务域、实体归并/拆分、实体命名与定义、表处置、关系骨架、术语表 | 不逐列抄写属性，不跳过表，不自行决定局部范围 |
| LLM（单元细化） | 单实体连通组内的属性语义、角色、值域、单位、度量、caveats、关系细节与绑定 | 不私自定义新实体/域、不改蓝图既有 code/name |
| LLM（语义校对） | 基于全局摘要与校验问题做命名/合并/关系语义修正，提交白名单补丁 | 不修复结构性台账错误、不伪造证据、不直接写模型 |
| 前端 | 蓝图人工查看/编辑/确认、流水线驱动、进度与日志、结果展示与人工编辑 | 不承担业务建模推断 |

---

## 3. BusinessModel v2 模型定义

### 3.1 三层结构

| 层 | 内容 | 说明 |
|---|---|---|
| 业务概念层 | `domains`、`entities`（`attributes`、`identityAttributes`、`grain`、`definition`、`aliases`、`caveats`）、`relations` | 表达业务对象/过程/参考数据/数据集及其语义，不含物理表字段引用 |
| 物理映射层 | `tableMappings`（表处置、物理行粒度、列绑定、忽略列）、`relations[].bindings` | 所有物理资产 id、列名、外键证据只出现在这一层 |
| 证据/问题层 | `evidence[]`（实体/属性/关系/映射均可携带）、`openQuestions[]` | 每条业务结论可追溯到 DDL 约束/注释原文/结构/命名/推断 |

### 3.2 顶层结构

```jsonc
{
  "schemaVersion": "business-model/v2",
  "meta": {
    "modelKey": "mk_example",
    "sourceDigest": "sha256:...",
    "databaseName": "olist_ods",
    "blueprintRevision": 1,
    "generatedAt": "2026-12-17T00:00:00.000Z",
    "stats": {
      "tables": 0, "columns": 0, "ignoredTables": 0, "ignoredColumns": 0,
      "entities": 0, "attributes": 0, "relations": 0, "openQuestions": 0
    },
    "relationLedger": {
      "ignoredCandidates": [],
      "openQuestionCandidates": []
    },
    "tableLedger": {
      "carrierOverrides": []
    }
  },
  "domains": [],
  "entities": [],
  "relations": [],
  "tableMappings": [],
  "openQuestions": []
}
```

> 上例只是空模型骨架（所有数组为空时 `stats` 必须为 0）。`meta.stats` 由确定性编译器写入，**只读计算字段**，定义如下，校验器必须按模型重算并要求完全一致（不一致报 `V2_META_STATS`）：

| 字段 | 计算口径 |
|---|---|
| `tables` | 选定表集合（`DdlContext.tables`）表数 |
| `columns` | 选定表所有列总数（含被忽略列） |
| `ignoredTables` | `tableMappings` 中 `role=ignored` 的表数 |
| `ignoredColumns` | 所有 `carrier`/`aggregate` 表中 `ignoredColumns` 条数之和（不含整表忽略表） |
| `entities` / `relations` / `openQuestions` | 对应数组长度 |
| `attributes` | 所有实体 `attributes` 条数之和 |

`meta.relationLedger` 元素 schema（I13 校验对象）：

```jsonc
{
  "ignoredCandidates": [
    { "candidateId": "fk:...", "reason": "目标表被忽略/重复表族", "note": "可选说明" }
  ],
  "openQuestionCandidates": [
    { "candidateId": "fk:...", "openQuestionId": "oq_1" }
  ]
}
```

- `ignoredCandidates[].candidateId` 与 `openQuestionCandidates[].candidateId` 必须存在于按 3.7 从 `DdlContext` 重算的 `declared_fk` 候选集合。**归属规则唯一口径**：目标表在选定集合内但决定不建关系的候选进入 `ignoredCandidates`（必填 `reason`）；目标表不在选定集合（外部表）的候选进入 `openQuestionCandidates`（必填 `openQuestionId`，对应 openQuestion `target.kind="relation_candidate"` 且 `target.candidateId` 一致、`category="relation"`）。同一 `candidateId` 只能出现在两个列表之一，不得重复。
- `meta.tableLedger.carrierOverrides` 元素 schema：`{ tableAssetId: string, reason: string, evidence: Evidence[] }`；仅用于"确定性汇总候选表被标为 `carrier`"的显式反证（见 I9），`tableAssetId` 必须存在于选定集合、`reason` 非空、`evidence` 非空且 `tableAssetId` 指向本表；同一表最多一条。
- `meta.relationLedger`/`meta.tableLedger` 由编译器生成并随模型记录保存；`report.json` 同步展开。后端校验器按相同算法重算候选集合/汇总候选并逐条核对。

### 3.3 模型对象字段定义

#### Domain

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `code` | string | 是 | `^[a-z][a-z0-9_]*$`，全局唯一 |
| `name` | string | 是 | 展示名 |
| `definition` | string | 否 | 业务域定义 |
| `aliases` | string[] | 否 | 别名/旧称 |

#### Entity

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `code` | string | 是 | `^[a-z][a-z0-9_]*$`，全局唯一 |
| `name` | string | 是 | 业务名称；同域内 canonical name 不得重复 |
| `kind` | enum | 是 | `subject` / `event` / `reference` / `detail` / `aggregate` |
| `domainCode` | string | 是 | 必须引用已声明 Domain |
| `aliases` | string[] | 否 | 同义业务名称 |
| `definition` | string | 否 | 业务定义 |
| `grain` | string | 是 | 业务粒度描述（必填，可从表注释/结构/推断证据得出） |
| `identityAttributes` | string[] | 否 | 业务标识属性 `code` 列表；必须是本实体 `role=key` 属性子集 |
| `attributes` | Attribute[] | 是 | 非空数组；`kind=aggregate` 时必须至少包含一个 `role=measure` 属性 |
| `caveats` | string[] | 否 | 实体级使用注意/反例 |
| `evidence` | Evidence[] | 是 | 至少一条证据 |

`Entity.kind`：`subject`（业务主体/对象）、`event`（业务过程/事件/事实单据）、`reference`（参考数据/码表/分类体系）、`detail`（从属明细/桥接记录）、`aggregate`（汇总/派生数据集，表达粒度与度量）。

#### Attribute

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `code` | string | 是 | `^[a-z][a-z0-9_]*$`，同一实体内唯一 |
| `name` | string | 是 | 中文业务名 |
| `role` | enum | 是 | `key` / `dimension` / `measure` |
| `semanticType` | enum | 是 | 见 3.4 |
| `required` | boolean | 否 | 业务上是否必填（默认 false） |
| `definition` | string | 否 | 业务定义/口径 |
| `aliases` | string[] | 否 | 属性别名/同义词 |
| `unit` | string | 否 | 度量单位，如 `BRL`、`元`、`%`、`天`、`件`；必须由注释证据或人工确认支撑 |
| `aggregation` | enum | 条件必填 | `sum/avg/count/min/max/none/unknown`；`role=measure` 时必填非空（无依据填 `unknown`） |
| `additivity` | enum | 条件必填 | `additive/semi_additive/non_additive/ratio/unknown`；`role=measure` 时必填非空 |
| `valueDomain` | ValueDomain | 否 | 值域，见下 |
| `derived` | boolean | 否 | 是否派生属性（默认 false）；`true` 时允许无字段绑定但必须有 `definition` + `evidence` |
| `caveats` | string[] | 否 | 使用注意/反例/空值说明等 |
| `evidence` | Evidence[] | 是 | 至少一条证据 |

#### Relation

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `code` | string | 是 | `^[a-z][a-z0-9_]*$`，全局唯一 |
| `name` | string | 是 | 业务关系名，如“下单客户” |
| `fromEntity` / `toEntity` | string | 是 | 必须引用已存在实体；**允许相同（自关联）** |
| `fromRole` / `toRole` | string | 自关联必填 | 两端业务角色名，如“订单”“下单客户”；自关联时两者必填且不得相同 |
| `kind` | enum | 是 | `reference` / `composition` / `association` / `classification` / `derived` |
| `cardinality` | enum | 是 | `one_to_one` / `one_to_many` / `many_to_one` / `many_to_many`，方向 from → to |
| `optional` | boolean | 是 | from 行是否可以没有对应 to 行 |
| `definition` | string | 否 | 关系业务说明 |
| `bindings` | Binding[] | 是 | 物理连接证据，可为空数组（需满足 I8/I13） |
| `evidence` | Evidence[] | 是 | 至少一条证据；声明外键 binding 可提供 `ddl_constraint` 证据 |

**关系只保存单向规范表达**，不存 `inverseOf` 与反向副本；展示层/下游按 `fromEntity→toEntity` + `cardinality` 推导反向视图。

`Relation.kind`：`reference`（引用/归属）、`composition`（组成/明细）、`association`（一般业务关联）、`classification`（分类/层级归属）、`derived`（概念派生/聚合关联）。

#### Binding

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `bindingId` | string | 是 | 同一 relation 内唯一，如 `b1`/`b2` |
| `fromTableAssetId` | string | 是 | 源表，必须在选定表集合内 |
| `fromColumns` | string[] | 是 | 源表连接列，非空；保留 DDL 原始列名风格 |
| `fromFieldAssetIds` | string[] | 是 | 与 `fromColumns` 等长、按位置对应，必须匹配该表字段资产 id |
| `toTableAssetId` | string | 是 | 目标表，必须在选定表集合内 |
| `toColumns` | string[] | 是 | 目标列，非空 |
| `toFieldAssetIds` | string[] | 是 | 与 `toColumns` 等长、按位置对应 |
| `type` | enum | 是 | `declared_fk` / `join_key` / `comment_inferred` |
| `constraintName` | string | `declared_fk` 时建议 | 真实约束名；提供时必须匹配上下文约束名 |
| `note` | string | 条件 | `join_key`/`comment_inferred` 时必须说明连接依据 |

说明：
- 所有 binding 必须是**真实物理列连接**；纯概念关系（如 `classification`/`derived`，或缺少物理连接证据的 `association`）使用 `bindings: []`，并在 `evidence` 给出 `ddl_comment`/`business_inference` 依据。不存在“有目标表但列缺省”的 half-binding。
- `bindings[]` 是同一业务关系的**多个物理实现/承载路径（OR 关系）**，不是多个 Join 条件的 AND；每条 binding 自身完整表达一组列对。
- 同一 relation 内 `bindingId` 唯一；`bindings` 为空时 `bindingId` 规则不适用。
- 源表必须映射到 `fromEntity`（`tableMappings.entityCodes` 包含 `fromEntity`），目标表必须映射到 `toEntity`；自关联时两表都需映射到该实体。
- binding 的 `fromTable/fromColumns` 始终对应 `fromEntity` 侧、`toTable/toColumns` 对应 `toEntity` 侧；`declared_fk` 允许外键约束声明在 from 表（正向，如子→父 many_to_one）或 to 表（反向，如父→子 one_to_many），两种方向都视为真实外键证据（反向时 cardinality 取外键基数逆向，optional 不做机械强制）。
- 列匹配比较统一使用 `normalizeColumnName(name) = name.trim().toLowerCase()`；原始列名保留在字段中用于展示/回查。

#### TableMapping

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `tableAssetId` | string | 是 | 表资产 id，必须属于选定表集合 |
| `tableName` | string | 是 | 表名，必须与 `DdlContext` 中该表名一致 |
| `role` | enum | 是 | `carrier` / `aggregate` / `ignored` |
| `entityCodes` | string[] | 条件 | `carrier` 必填非空；`aggregate` 恰好 1 个且实体 `kind=aggregate`；`ignored` 必须为空数组或省略 |
| `rowGrain` | string | 否 | 物理表行粒度说明（如表注释“每单每商品一行”）；与业务实体 `grain` 独立 |
| `ignoredReason` | enum | `role=ignored` 必填 | `temp/backup/log/staging/duplicate/out_of_scope/other` |
| `ignoredNote` | string | `ignoredReason=other` 或人工覆盖时必填 | 忽略说明 |
| `columnBindings` | ColumnBinding[] | 条件必填 | `carrier`/`aggregate` 必填（可为空数组仅当整表无列；通常非空）；`ignored` 必须为空数组或省略 |
| `ignoredColumns` | IgnoredColumn[] | 否 | `carrier`/`aggregate` 中不建模的列及原因；`ignored` 必须为空数组或省略 |
| `evidence` | Evidence[] | 是 | 每条 TableMapping 至少一条；来源 = 蓝图 `tableDispositions[].evidence` + 单元可选补充 `tableEvidence` 合并结果，表映射证据的 `tableAssetId` 必须等于本表 |

`ColumnBinding`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `column` | string | 物理列名 |
| `fieldAssetId` | string | 物理字段资产 id，必须属于该表 |
| `entityCode` | string | 必须存在于该表 `entityCodes` 与模型实体中 |
| `attributeCode` | string | 必须存在于该实体 `attributes` 中 |

同一业务属性可被多个列绑定（跨层/多表同义列合并）；同一物理列全模型最多绑定一次。

`IgnoredColumn`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `column` | string | 物理列名 |
| `reason` | enum | `technical/audit/partition/pii/redundant/raw_payload/other` |
| `note` | string | `reason=other` 或该列为所属表物理主键时必填 |

#### Evidence

| 字段 | 类型 | 说明 |
|---|---|---|
| `type` | enum | `ddl_constraint` / `ddl_comment` / `ddl_type` / `ddl_structure` / `naming` / `join_key` / `dictionary_table` / `business_inference` / `manual_confirmed` / `data_profile` |
| `quote` | string | 注释原文片段（`ddl_comment` 必须；`naming`/`business_inference`/`manual_confirmed` 用 `note`） |
| `tableAssetId` | string | 来源表（按矩阵要求） |
| `column` | string | 来源列（按矩阵要求） |
| `constraintName` | string | 来源约束名（`ddl_constraint` 必须） |
| `note` | string | 说明/推断依据（按矩阵要求） |
| `confirmedBy` / `confirmedAt` | string | 仅 `manual_confirmed` 必填，由人工编辑保存接口注入（用户标识/ISO 时间），LLM 不可填写 |
| `dataProfile` | object | 仅 `data_profile` 必填：`{profileId, template, sql?, datasourceId?, datasourceName?, databaseName?, tableAssetId?, column?, executionId?, executedAt?, rowCount?, sampleSize?, metrics?}`，记录只读聚合查询与统计指标 |

证据类型必填字段矩阵与校验：

| type | 必填字段 | 校验规则 |
|---|---|---|
| `ddl_constraint` | `tableAssetId`、`constraintName` | 表在选定表集合，约束存在于该表且名称一致 |
| `ddl_comment` | `tableAssetId`、`quote`；列注释还必须带 `column` | `quote` 归一化空白后非空且长度 ≥2，必须是对应表注释/列注释原文的归一化子串（不区分大小写）；`column` 存在且属于该表 |
| `ddl_type` | `tableAssetId`、`column` | 列存在；`note` 可选（说明类型事实）；用于表达类型依据 |
| `ddl_structure` | `tableAssetId`、`note` | 表存在；可带 `column`；`note` 非空 |
| `naming` | `quote` 或 `note` | 至少一个非空；描述命名依据 |
| `join_key` | `tableAssetId`、`column`、`note` | 表列存在；`note` 非空（描述连接键依据；关系级 evidence 可在 note 说明两侧列） |
| `dictionary_table` | `tableAssetId`、`note` | 表存在且映射到 `kind=reference` 实体；`note` 非空 |
| `business_inference` | `note` | `note` 非空（建议说明推断依据）；不得伪装成声明类证据 |
| `manual_confirmed` | `note`、`confirmedBy`、`confirmedAt` | **仅允许人工编辑路径产生**：蓝图/单元/语义校对等 LLM 输出中禁止出现 `manual_confirmed`（工具校验器直接拒绝，`E_MANUAL_EVIDENCE_FORBIDDEN`）；仅前端人工编辑/后端人工保存接口注入 `note` + `confirmedBy`（当前登录用户）+ `confirmedAt`（ISO 时间），LLM 补丁不得用它满足证据要求 |
| `data_profile` | `dataProfile.profileId`、`dataProfile.template`，且 `dataProfile.metrics` 或 `note` 至少一个非空 | **仅允许数据画像阶段（Phase 2.5）写入最终模型**；LLM 蓝图/单元/语义补丁输出中禁止出现（`E_DATA_PROFILE_FORBIDDEN`）；若带 `tableAssetId`/`column`（或 `dataProfile` 内同名字段），表列必须真实且满足载体归属相关性 |

quote 归一化算法（TS/Java 共享同一纯函数规范）：`text.replace(/[\s\u3000]+/g, ' ').trim()` 后做不区分大小写子串匹配。任何空字符串、省略号截断（除非原文真含省略号）、跨对象拼接都不通过。

**证据归属相关性（provenance）校验**：
- 实体 evidence：若带 `tableAssetId`，该表必须映射到本实体（其 `tableMappings.entityCodes` 包含本实体）；列注释 evidence 的 `column` 必须属于该表。
- 属性 evidence：若带 `tableAssetId`/`column`，该列必须绑定到本属性（`columnBindings` 中存在 `(tableAssetId, column, entityCode, attributeCode)`）；`derived=true` 属性可引用本实体映射表范围内的表/列，或使用 `naming`/`business_inference`/`manual_confirmed`。
- 关系 evidence：若带 `tableAssetId`/`constraintName`，该表必须属于某条 binding 的 `fromTableAssetId`/`toTableAssetId` 或关系端点实体的映射表；`declared_fk` 关系至少有一条 `ddl_constraint` evidence 且该约束类型为 FOREIGN_KEY 并匹配某条 binding。
- 表映射 evidence：`tableAssetId` 必须等于本表；`ddl_constraint`/`ddl_comment` 等引用必须来自本表或其列。
- 值域/单位证据规则（I7）只读取该属性自身的 evidence（集合），并受上述归属规则约束；不能借用其他表/列/其他属性的证据通过。
- `comment_inferred` 的语义相关性（quote 是否真的表达归属/引用）无法完全机器判定：校验器强制 quote 真实且 `note` 非空，业务相关性交由单元提示/全局校对/人工确认把关。

#### ValueDomain

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `values` | `{code,label?,description?,terminal?}[]` | 条件 | 枚举值；`code` trim 后非空且在本值域内唯一；与 `range` 互斥 |
| `range` | `{min?,max?,includeMin?,includeMax?,kind}` | 条件 | 数值范围；`min`/`max` 为十进制字符串且至少一个；`min<=max`；`kind: declared \| comment_mentioned`；与 `values` 互斥。无范围信息时省略整个 `range`（不设 `unknown`）。时间范围本轮不结构化（写 definition/caveats） |
| `source` | enum | 是 | `ddl_comment` / `dictionary_table` / `manual_confirmed` |
| `sourceRef` | `{tableAssetId, valueColumn, labelColumn?}` | `source=dictionary_table` 必填 | 表必须在选定表集合且映射到 `kind=reference` 实体；`valueColumn`/`labelColumn` 存在；**`source=dictionary_table` 时 `values`/`range` 必须省略**，模型只存引用，值由下游按字典表解析（建模过程不读取数据样本） |
| `confirmed` | boolean | 否 | 仅 `source=manual_confirmed` 必须为 `true`，且要求有人工编辑路径注入的 `manual_confirmed` evidence（含 `confirmedBy/confirmedAt`）；LLM 输出不得使用此 source |

值域证据绑定规则（I7）：
- 每个值域必须满足：`values` 与 `range` 互斥，且 `source` 为 `ddl_comment`/`manual_confirmed` 时至少提供其中之一；`source=dictionary_table` 时二者必须省略且必须提供 `sourceRef`。
- `source=ddl_comment`：属性自身 evidence 中必须存在 `ddl_comment` 证据；`values` 中每个元素的 `code` 与 `label`（若填写）都分别必须出现在某条该属性的 `ddl_comment.quote` 中（归一化后不区分大小写）；`terminal=true` 时该属性某条 `ddl_comment.quote` 必须包含终态关键词（`取消|不可用|不可售|作废|失败|终态|已关闭|已终止|cancel|unavailable|invalid|failed|closed|terminal`）；`range` 的 `min/max` 字符串必须出现在该属性的 `ddl_comment.quote` 中；`range.kind` 按注释措辞取 `declared`（明确允许/约束）或 `comment_mentioned`（注释提及取值区间）。
- `source=dictionary_table`：按 `sourceRef` 校验字典表与列；不内联 values。
- `source=manual_confirmed`：必须 `confirmed=true` 且属性自身 evidence 中存在人工编辑路径注入的 `manual_confirmed` 证据（`note/confirmedBy/confirmedAt` 非空）；蓝图/单元/语义校对的 LLM 输出禁止使用 `manual_confirmed`（工具校验器拒绝，`E_MANUAL_EVIDENCE_FORBIDDEN`）。
- 不允许 `inferred` 来源；属性的 `unit` 必须由该属性自身 `ddl_comment.quote` 包含单位文本或 `manual_confirmed` 证据支撑，不允许仅凭命名规则推断单位；单位不存在于注释时留空并写 openQuestion，不编造。

#### OpenQuestion

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 是 | 蓝图/人工编辑：`^oq_[0-9]+$`；单元输出可用局部 id `^oq_[a-z0-9_]+$`（如 `oq_grp_order_1`），合并时编译器按 `unitId` 顺序确定性重编号为全局 `oq_<n>` 并级联更新所有引用（ledger/patch/report），单元局部 id 不泄漏到最终模型 |
| `target` | object | 条件 | 结构化目标，见下表；若引用对象存在必须可解析 |
| `question` | string | 是 | 待确认问题 |
| `category` | enum | 是 | `identity/grain/relation/value_domain/semantics/coverage/other` |
| `blocking` | boolean | 是 | 必填无默认；`true` 时阻断 finalize |
| `status` | enum | 是 | `open/resolved/deferred/accepted_risk` |
| `resolution` | string | 条件 | `status=resolved` 必填非空；`status=deferred` 时可填说明；`open` 时禁止填写 |
| `recommendation` | string | 否 | 基于数据画像/推理给出的建议（未解决时展示，不替代人工确认）；若填写必须为非空字符串 |
| `evidence` | Evidence[] | 否 | 问题依据/解决依据（可选；若提供按证据矩阵校验；最终模型中允许 `data_profile`，LLM 输出禁止） |
| `acceptedRisk` | `{reason,acceptedBy?,acceptedAt?}` | `status=accepted_risk` 必填 | 接受风险记录，`reason` 非空；同时要求 `blocking=false` |

OpenQuestion `target` 条件必填矩阵：

| `target.kind` | 必填字段 |
|---|---|
| `entity` | `entityCode` |
| `attribute` | `entityCode`、`attributeCode` |
| `relation` | `relationCode` |
| `table` | `tableAssetId` |
| `column` | `tableAssetId`、`column` |
| `relation_candidate` | `candidateId`（声明外键候选 id，见 3.7） |
| `model` | 无额外字段 |

状态与字段约束：`status=resolved` 必须 `resolution` 非空；`status=deferred` 只允许 `blocking=false`；`status=accepted_risk` 只允许 `blocking=false` 且必须有 `acceptedRisk.reason`；`status=open` 时 `resolution` 必须缺失或为空。

### 3.4 相关枚举

- `AttributeSemanticType`：`identifier / code / name / status / category / time / geo / amount / quantity / rate / score / flag / text / reference / other`（`score` 表示无量纲评分/等级，由数据画像事实判定后写入，不要求 `unit`）。
- `AttributeRole`：`key / dimension / measure`。
- `Aggregation`：`sum / avg / count / min / max / none / unknown`。
- `Additivity`：`additive / semi_additive / non_additive / ratio / unknown`。
- `EntityKind`：`subject / event / reference / detail / aggregate`。
- `RelationKind`：`reference / composition / association / classification / derived`。
- `TableRole`：`carrier / aggregate / ignored`。
- `BindingType`：`declared_fk / join_key / comment_inferred`。
- `TableIgnoredReason`：`temp / backup / log / staging / duplicate / out_of_scope / other`。
- `ColumnIgnoredReason`：`technical / audit / partition / pii / redundant / raw_payload / other`。
- 所有对象编码统一规则：`^[a-z][a-z0-9_]*$`（Domain/Entity/Attribute/Relation）。

### 3.5 字段命名与下游 payload 映射

模型正文使用 `code` 作为对象自身编码；引用字段使用 `domainCode` / `entityCode` / `attributeCode` / `relationCode`。物化为资产 payload 时按下表改名，语义不变：

| BusinessModel v2 字段 | 资产 payload / 下游字段 | 说明 |
|---|---|---|
| `Domain.code` / `name` / `definition` / `aliases` | `domainCode` / `name` / `definition` / `aliases` | `BusinessDomainSaveDTO`/Writer 增加 `definition`/`aliases` |
| `Entity.code` / `kind` / `name` / `domainCode` | `entityCode` / `entityKind` / `name` / `domainCode` | 旧 `naturalKey` 字段废弃，由 `identityAttributes` 取代；旧 `representation` 由 `representedBy` 推导 |
| `Entity.definition` / `aliases` / `grain` / `identityAttributes` / `caveats` / `evidence` | 同名字段 | payload 保留这些字段；其中 `identityAttributes` 保持原字段名；payload 增加 `entityAssetId="bent2:<modelKey>:<entityCode>"`、`domainAssetId="bdom2:<modelKey>:<domainCode>"` |
| `Relation.fromEntity` / `toEntity` | payload 保留业务编码 `fromEntity`/`toEntity`，并新增 `fromEntityAssetId`/`toEntityAssetId` | 业务编码用于展示与模型内解析；命名空间资产 ID（`bent2:<modelKey>:<entityCode>`）用于跨资产引用；`relationAssetId="brel2:<modelKey>:<relationCode>"` |
| `Domain` payload | `domainAssetId="bdom2:<modelKey>:<domainCode>"` | 其余按上表 |
| `Attribute.code` | `attributeCode` | 其余字段同名：`name/role/semanticType/required/definition/aliases/unit/aggregation/additivity/valueDomain/derived/caveats/evidence`；payload 追加 `fieldBindings[]` |
| `Relation.code` / `kind` | `relationCode` / `relationKind` | 其余字段同名：`name/fromEntity/toEntity/fromRole/toRole/cardinality/optional/definition/bindings/evidence`；不输出 `inverseOf`/反向副本 |
| `TableMapping` | 不单独物化为资产 | 按 3.8 投影到 Entity/Attribute/Relation payload 与模型记录；`ignoredTables/ignoredColumns/rowGrain/tableReason` 保留在模型记录与报告 |
| 蓝图 `identityHints` / `reason` / `evidenceSummary` | 不进最终模型 | 均为蓝图/展示辅助字段；最终模型只保存结构化 `identityAttributes`/`evidence`（证据来源见 4.3/4.4） |
| 单元输出 `tableAssetId` 级扁平 `columnBindings`/`ignoredColumns`、`attributes[].entityCode` | 编译后按表映射嵌套/挂回实体 | 编译器按 4.4 合并规则转换，不直接透传单元结构 |

### 3.6 硬不变量（I1–I13）

`dsh-agent`/frontend 编译器与 `dataforge-server` v2 校验器都必须实现以下规则，语义与错误码一致：

| 编号 | 不变量 | 服务端 issue code |
|---|---|---|
| **I1 表台账完备** | `tableMappings` 的 `tableAssetId` 集合必须**恰好等于**选定表集合（`DdlContext.tables`），无遗漏、无多余、无重复；`ignored` 必须有合法 `ignoredReason`，`reason=other` 时必须有 `ignoredNote`；`carrier`/`aggregate` 必须 `entityCodes` 非空；所有 `tableMappings` 的 `tableName` 与上下文一致。 | `V2_TABLE_LEDGER` |
| **I2 列台账完备** | 对每张 `carrier`/`aggregate` 表：表中每个物理列在 `columnBindings` 或 `ignoredColumns` 中**恰好出现一次**，不能遗漏/重复/同时出现；`columnBindings` 的 `(column, fieldAssetId)` 必须与该表真实字段一一对应；`ignoredColumns` 列必须在表中。对 `ignored` 表：整表忽略，不再逐列登记（`columnBindings`/`ignoredColumns` 必须为空或省略）。 | `V2_COLUMN_LEDGER` |
| **I3 绑定一致性** | `columnBindings.entityCode` 必须在对应 `tableMapping.entityCodes` 中；`attributeCode` 必须存在于该实体；同一物理列全模型最多绑定一次；跨表同属性由同一 `(entityCode, attributeCode)` 的多个 binding 表达。 | `V2_BINDING_INTEGRITY` |
| **I4 实体完整性** | 实体编码合法且全局唯一；`domainCode` 已声明；同域内实体 `name` 不重复；每个实体至少出现在一张 `carrier`/`aggregate` 表的 `entityCodes` 中；`grain` 非空；`attributes` 非空；`evidence` 非空；`identityAttributes` 必须是本实体 `role=key` 属性子集。绑定覆盖要求按实体类型区分：**非 `aggregate` 实体**至少有一个属性存在真实 `columnBindings`；**`aggregate` 实体**至少有 1 个 `role=measure` 属性（其绑定可来自 aggregate 表 `columnBindings` 或合法 `derived=true` 属性，见 I9）。 | `V2_ENTITY_INTEGRITY` |
| **I5 属性绑定与主键** | `derived=false` 的属性必须有至少一个 `columnBindings` 绑定；`derived=true` 的属性必须有 `definition` 非空且 `evidence` 非空。对每张映射到实体的 `carrier`/`aggregate` 表：其物理主键列（按约束与列标记合并后的有效主键）**每列**必须：要么在 `columnBindings` 中绑定到某个该表 `entityCodes` 内实体的 `role=key` 属性（共享表时是该列唯一绑定到的实体）；要么在 `ignoredColumns` 中且 `note` 非空（说明代理键/技术原因）。复合主键逐列适用。`role=measure` 必须有 `aggregation` 与 `additivity` 非空枚举值；`role=measure` 时 `semanticType` 必须属于 `amount/quantity/rate/score/other`；`aggregation=unknown` 或 `additivity=unknown` 时必须存在对应的语义 openQuestion（target 指向该属性，category=`semantics`，已 resolved 的问题同样计入已登记说明）。`semanticType` 为 `amount/quantity/rate` 的 measure 若注释未给出单位，必须有语义 openQuestion（category=`semantics`），不得编造 `unit`；`score` 为无量纲评分/等级，不要求 `unit`。为避免把说明性缺口变成阻断，编译阶段会为缺失的语义问题确定性补登 `blocking=false` 的 openQuestion（不编造单位/聚合含义，只显式暴露待确认项）。 | `V2_ATTRIBUTE_BINDING` |
| **I6 证据真实性** | 每个实体、每个属性、每条关系、每条 `tableMappings`（含 `ignored`）必须至少有一条 `evidence`（表映射证据来自蓝图 `tableDispositions[].evidence` 与单元可选 `tableEvidence` 合并；`ignored` 表除 `evidence` 外还需满足 I1 的 `ignoredReason/ignoredNote`）。所有 evidence 按 3.3 证据类型矩阵 + 归属相关性规则（provenance）校验：必填字段、表/列/约束真实性、quote 为对应注释原文归一化子串、约束类型/名称匹配、`ddl_type` 列真实、`business_inference`/`manual_confirmed`/`naming` 的 `note` 非空且不得伪装成声明类类型；证据引用表/列必须与载体（实体/属性/关系/表）有归属关系（见 3.3 provenance 规则）；`data_profile` 证据（仅数据画像阶段写入最终模型、LLM 输出禁止）须包含 `dataProfile.profileId/template` 与 `metrics`/`note`，其表/列须真实且满足归属相关性。 | `V2_EVIDENCE_INVALID` / `E_DATA_PROFILE_FORBIDDEN` |
| **I7 值域合法性** | 按 3.3 ValueDomain 规则校验：`values`/`range` 互斥；`ddl_comment`/`manual_confirmed` 至少提供 `values` 或 `range`；`dictionary_table` 必须省略二者且提供合法 `sourceRef`；`code` 非空唯一；`range` 边界十进制字符串、至少一边、`min<=max`、`includeMin/includeMax` 为布尔、`kind ∈ {declared,comment_mentioned}`；`source=ddl_comment` 时每个 value 的 `code`/`label`（若填写）与 `range` 边界必须出现在该属性自身 `ddl_comment.quote` 中，`terminal=true` 需 quote 含终态关键词；`source=dictionary_table` 时 `sourceRef` 表在上下文、映射到 `kind=reference` 实体、`valueColumn`/`labelColumn` 存在；`source=manual_confirmed` 时 `confirmed=true` 且属性自身存在 `manual_confirmed` evidence；属性的 `unit` 必须由该属性自身 `ddl_comment.quote` 包含或 `manual_confirmed` 支撑。 | `V2_VALUE_DOMAIN_INVALID` |
| **I8 关系完整性与推导一致性** | 端点实体存在；关系编码/名称合法且编码唯一；`fromEntity===toEntity` 允许但 `fromRole/toRole` 必须非空且不同；关系中含 `declared_fk` binding 时必须至少有一条 `ddl_constraint` evidence 匹配其中一条 binding 的真实外键约束（type=FOREIGN_KEY）；`bindings` 每条字段完整、表在选定表集合、列与 `fieldAssetIds` 按位置对应且真实存在；binding 源表 `entityCodes` 必须包含 `fromEntity`，目标表必须包含 `toEntity`；`declared_fk` 按 3.7 算法匹配真实外键约束并按算法校验 `cardinality`/`optional`；`join_key` 目标列必须被目标表 PK/唯一键覆盖且必须有 `join_key`/`ddl_comment` 证据 + `note`；`comment_inferred` 必须有 `ddl_comment.quote` 或 `business_inference.note` + `note`；无 binding 的关系必须有证据（`business_inference`/`ddl_comment`/`manual_confirmed`）并在 `definition` 或 evidence note 说明业务依据；`kind` 与 binding 允许类型合法（见 3.7）；同一关系内 `bindingId` 唯一。 | `V2_RELATION_INVALID` |
| **I9 聚合实体规则** | `kind=aggregate` 的实体：`grain` 非空；至少一个 `role=measure` 属性；由一张或多张 `role=aggregate` 的表映射且每张 `entityCodes` 只含该 aggregate 实体；其属性绑定只能来自 `role=aggregate` 表的 `columnBindings` 或合法 `derived=true` 属性；度量属性满足 I5 的 aggregation/additivity 要求。**汇总候选谓词（共享确定性规则，Phase 0/后端一致）**：`isTransient(table)` = 表名 `^(tmp|stg)_` 或含 `_(bak|backup|copy|test)(_|$)` 或表注释含 `临时|备份|测试`；`isAggregateCandidate(table)` = `!isTransient(table)` 且（表名小写 `^(dws|ads)_` 或后缀 `_(agg|sum|stat)$` 或表注释含 `汇总|统计|日报|月报|聚合表`）。`isAggregateCandidate=true` 的表在最终模型中必须 `role=aggregate`，或 `role=carrier` 且出现在 `meta.tableLedger.carrierOverrides`（本表一条，`reason` 非空，`evidence` 非空且引用本表）；不得为 `ignored`。`kind=aggregate` 且所有 measure 均为 `derived=true` 时，每个 measure 必须有 `definition` + `evidence`，并至少保留一个属性绑定或显式 openQuestion 说明无法直接绑定列（允许但不鼓励，不强制真实 columnBindings）。 | `V2_AGGREGATE_INVALID` |
| **I10 单一规范关系** | 模型顶层与关系对象中不得出现 `inverseOf`/反向副本；关系仅按 `from→to` 存储；去重签名见 3.7；展示与下游按 cardinality 推导反向视图。 | `V2_RELATION_DUPLICATE` |
| **I11 开放问题状态** | `openQuestions` 的 `id` 唯一且符合格式；按 OpenQuestion 状态-字段矩阵与 target 矩阵校验；`blocking=true` 的问题在 finalize 前必须 `status=resolved`；`deferred`/`accepted_risk` 仅允许 `blocking=false`；`recommendation` 若填写必须非空字符串；`target` 引用的对象若存在必须可解析；`evidence` 若提供按证据矩阵校验（最终模型允许 `data_profile`）；`relationLedger.openQuestionCandidates` 中的 `openQuestionId` 必须存在且 `target` 为 `relation_candidate`/candidateId 一致；I5/aggregate 要求的 openQuestion 若存在则不能处于 `resolved` 但缺 `resolution`。 | `V2_OPEN_QUESTION_BLOCKING` |
| **I12 版本与元信息严格** | `schemaVersion` 必须严格等于 `business-model/v2`；`meta.modelKey` 必须等于当前记录/接口传入的 `modelKey`；`meta.sourceDigest` 必须等于 `DdlContext.digest`（`tableJson.digest`）；`meta.blueprintRevision` 必须为正整数（后端校验存在性与类型，与工作区确认蓝图 revision 的一致性由 TS 编译器/前端校验）；旧版本模型不做读取兼容与自动迁移。蓝图 `schemaVersion=blueprint/v2` 由 B1/蓝图 validator 校验，不属于后端 model+context 校验职责。 | `V2_SCHEMA_VERSION` |
| **I13 关系候选覆盖** | Phase 0 `relationCandidates` 中每条 `declared_fk` 候选（目标表在选定集合内）必须被至少一条关系的 binding 覆盖（按表/列/约束匹配）或在模型 `meta.relationLedger.ignoredCandidates` 中显式列出并给出 `reason`；外部目标表（不在选定集合）的声明外键候选必须记录在 `meta.relationLedger.openQuestionCandidates`（含 `candidateId` 与 `openQuestionId`）且对应 `openQuestions` 存在（category=`relation`），不得静默丢弃。 | `V2_RELATION_COVERAGE` |

### 3.7 关系推导算法、签名与候选台账

#### 声明外键 binding 校验与机械推导

对 `binding.type=declared_fk`（先按正向匹配 fromTable 的外键；不匹配时再按反向匹配 toTable 的外键引用 fromTable，此时列对按关系方向对应 `toColumns -> fromColumns`）：

1. 在 `fromTable.constraints` 中查找外键约束：`norm(refTable)` 非空或 `norm(type/name)` 含 `FOREIGN_KEY` 或 `FOREIGN KEY`；约束 `columns` 按顺序归一化后等于 `fromColumns`；若提供 `constraintName` 则必须与约束 `name` 归一化后相等。存在多条匹配时优先按 `constraintName` 精确匹配，其次按列序列匹配；仍歧义则校验失败。反向匹配时在 `toTable.constraints` 中查找引用 `fromTable` 的外键，约束列对应 `toColumns`、引用列对应 `fromColumns`。
2. 解析约束目标表：`refTable` 取最后一个 `.` 之后、去引号、trim、小写归一后必须等于 `toTable.tableName` 归一化值；约束 `refColumns` 为空时默认取约束 `columns` 同位置列名；按顺序归一化后必须等于 `toColumns`；`toFieldAssetIds` 必须与 `toColumns` 在 `toTable.columns` 中逐位匹配。
3. 机械基数：正向时在 `fromTable` 的有效主键 + UNIQUE 约束集合中，若存在与 `fromColumns` 列集合相同（忽略顺序、复合键长度相同）的候选键 → `one_to_one`，否则 `many_to_one`；反向时按 `toTable` 外键列的候选键判定其外键基数，再将关系方向逆转为 `one_to_one` 或 `one_to_many`。
4. 机械可空性：正向时 `fromColumns` 中任一列在元数据 `nullable=true` 且不属于 `fromTable` 有效主键 → `optional=true`，否则 `false`（主键列优先以约束为准）；反向（父→子）时 DDL 无法保证父行必有子行，不做 optional 机械强制（由模型按业务声明）。
5. 关系级一致性：
   - 只有一条 `declared_fk` binding：关系 `cardinality` 必须等于机械推导值；正向时 `optional` 也必须等于机械推导值（反向时仅强制 cardinality）；
   - 多条 `declared_fk` binding：若全部推导一致，关系必须等于该值；若推导不一致，关系字段必须取保守值（`cardinality=many_to_one` 且 `optional=true`），并在 `definition` 或 `evidence.note` 说明差异原因，否则校验失败；
   - 同时含其他类型 binding 时：`declared_fk` binding 自身仍按机械值校验；关系级字段按该 binding 的机械值或保守值并需 evidence 说明。

#### 非声明 binding 规则

- `join_key`：连接列真实存在；源表/目标表归属端点实体；目标列集合必须被目标表有效主键或 UNIQUE 约束覆盖（复合键可）；必须有 `join_key`（或 `ddl_comment`）证据与 `note`；`cardinality`/`optional` 由模型声明并需在 `definition`/evidence 说明，不做机械强制。
- `comment_inferred`：连接列真实存在；必须有 `ddl_comment` evidence（quote 提及归属/引用关系）或 `business_inference` note；校验器只验证 quote 真实与 note 非空；语义相关性由模型/校对/人工确认负责。
- 无 binding：仅允许 `classification` / `derived` 关系或明确说明无可信物理连接的关系；必须有至少一条 `business_inference` / `ddl_comment` / `manual_confirmed` 证据，并在 `definition` 或 evidence note 说明依据。
- `kind` 与 binding 类型允许矩阵：`reference`/`composition`/`association` 允许 `declared_fk/join_key/comment_inferred/空`；`classification` 允许 `join_key/comment_inferred/空`；`derived` 通常为空，也可带 `join_key/comment_inferred`。

#### 关系去重签名

- 单条关系有 bindings 时：`signature = fromEntity|toEntity|kind|sorted(bindingKey)`，其中 `bindingKey = fromTableAssetId:fromCols(normalized,|)-toTableAssetId:toCols(normalized,|):type`；同一关系内多条 binding 排序拼接。
- bindings 为空时：`signature = fromEntity|toEntity|kind|fromRole|toRole`（`fromRole`/`toRole` 缺失按空串；同两端同 kind 且同角色不允许重复，不同角色可共存）。
- 模型内同 signature 不得重复（I10）；蓝图阶段用 `code` 唯一 + `(fromEntity,toEntity,kind,fromRole,toRole)` 不得重复，最终签名由编译校验落实；两套规则一致（空 binding 的最终签名即蓝图去重键）。

#### 关系候选台账（Phase 0 → 蓝图 → 最终）

Phase 0 的 `relationCandidates[]` **只生成 `declared_fk` 候选**（用于 I13 覆盖台账）；隐式同名稳定列、表族主键传播、注释归属提示等放入独立的 advisory `relationshipHints[]`（`kind: "join_key" | "comment_inferred"`，**不参与 I13/ledger**，供蓝图与 owner 单元参考）。**候选生成规范（TS/Java 共享纯函数与 golden fixture）**：

- 归一化：`normTable(name)` = 取最后一个 `.` 之后、去引号、trim、小写；`normCol(name)` = 去引号、trim、小写；`normName(name)` = 去引号、trim、小写。
- 外键约束判定：`constraint.refTable` 非空，或 `constraint.type`/`constraint.name` 归一化后含 `FOREIGN_KEY`/`FOREIGN KEY`；**所有满足该判定的约束都生成 `declared_fk` 候选，不按 `confidence` 过滤**（`confidence` 保留在候选 `constraintConfidence` 字段供参考；后端实际值可为 `verified/declared/unknown`，`unknown` 缺省也纳入声明外键覆盖）。隐式关系提示另置于 `relationshipHints[]`（同名稳定列要求目标端有 PK/唯一键，`kind=join_key`；注释归属提示 `kind=comment_inferred`），其结构与排序规则在 W1 schema 中定义，不影响 I13。
- `fromColumns` = 约束 `columns` trim 原值；`refColumns` = 约束 `refColumns` 非空则取之，否则取 `columns`；归一序列用于匹配与 id。
- 目标表解析：按 `normTable(refTable)` 在 `DdlContext.tables` 中查表（表名 `normTable(tableName)` 相等）；找到则填 `toTableAssetId` 与 `toFieldAssetIds`（按 `toColumns` 在目标列中查找；找不到则 `toFieldAssetIds` 为空并在 evidence/openQuestion 标注）；找不到目标在选定集合则为外部目标，`toTableAssetId=null`、`toFieldAssetIds=[]`。
- `candidateId`（确定性、无随机/哈希库依赖）：
  `fk:<encodeURIComponent(fromTableAssetId)>:<encodeURIComponent(normCols.join(','))>-><encodeURIComponent(normTable(refTable))>:<encodeURIComponent(normRefCols.join(','))>:<encodeURIComponent(normName(constraintName) || '-')>`
  （`normCols` 为按原顺序归一化后的列名列表；`encodeURIComponent` 的 TS/Java 等价实现纳入共享规范与 golden fixture；与真实后端 `DdlContext` 生成的 golden fixture 对拍）。同一 `(fromTable, fromCols, refTable, refCols, constraintName)` 只产生一个候选。
- 机械推导 `derivedCardinality`/`derivedOptional` 按上述 1–4 算法计算（目标不在选定集合或找不到列时仍按表名与列名推导，但标记 `resolvableToTable=false`）。

Phase 0 生成的候选字段：

```jsonc
{
  "candidateId": "fk:table%3A...%2Folist_order_items:order_id->olist_orders:order_id:FOREIGN_KEY%3Aorder_id",
  "kind": "declared_fk",
  "fromTableAssetId": "table:.../olist_order_items",
  "fromColumns": ["order_id"],
  "fromFieldAssetIds": ["..."],
  "toTableAssetId": "table:.../olist_orders", // 目标不在选定集合时为 null
  "toRefTableName": "olist_orders",
  "toColumns": ["order_id"],
  "toFieldAssetIds": ["..."],
  "constraintName": "FOREIGN_KEY:order_id",
  "constraintConfidence": "declared", // verified | declared | unknown，仅记录
  "derivedCardinality": "many_to_one",
  "derivedOptional": false,
  "resolvableToTable": true,
  "evidenceSummary": "声明外键 ..."
}
```

- 蓝图每条实体关系通过可选的 `candidateIds` 声明它覆盖的 `declared_fk` 候选（可合并跨层表族重复的同一实体关系候选，此时 `bindings` 会有多条；纯概念/join_key/comment_inferred 关系可省略 `candidateIds` 或为空数组）；未覆盖的声明外键候选进入蓝图 `ignoredRelationCandidates`，外部目标候选进入 `openQuestions`（target=`relation_candidate`）。
- **I13 匹配规则**：只有 `binding.type=declared_fk` 的 binding 可覆盖 `declared_fk` 候选；正向匹配条件为 `binding.fromTableAssetId = candidate.fromTableAssetId`、`binding.toTableAssetId = candidate.toTableAssetId`、`binding.fromColumns` 归一化有序等于 `candidate.fromColumns`、`binding.toColumns` 归一化有序等于 `candidate.toColumns`；反向匹配条件为 `binding.fromTableAssetId = candidate.toTableAssetId`、`binding.toTableAssetId = candidate.fromTableAssetId` 且列对互换；若 binding 提供 `constraintName` 则归一化后相等。一个候选被多条 binding 覆盖时只要求至少一条匹配；同候选可对应多条跨层 binding（同一关系多 binding）。
- 最终模型 I13 校验：所有目标在选定集合内的 `declared_fk` 候选必须被某条关系 binding 匹配覆盖或出现在 `meta.relationLedger.ignoredCandidates`；外部目标候选必须出现在 `meta.relationLedger.openQuestionCandidates` 且对应 openQuestion target 为 `relation_candidate`（`category="relation"`）。后端按同一候选生成规范从 `DdlContext` 重算并与台账逐条核对；`report.json` 展开台账。
- `relationshipHints[]` 仅作为 advisory 提示传入蓝图目录与单元输入；不强制全部建关系，未采纳的高置信提示可写入 openQuestions，避免误导。

### 3.8 下游物化投影（dataforge-server）

`BusinessModel v2` 是建模记录的事实源；上线物化按如下投影：

- **BusinessDomain**：`domains[]` → 业务域资产（字段按 3.5 映射）。
- **BusinessEntity**：
  - 实体字段（`entityCode/name/entityKind/domainCode/definition/aliases/grain/identityAttributes/caveats/evidence`）；
  - `attributes[]`：每个属性 payload 补充 `fieldBindings[]`（由 `tableMappings.columnBindings` 反查得到，`{tableAssetId, column, fieldAssetId}`）、`semanticType/unit/aggregation/additivity/derived/definition/aliases/caveats/evidence/valueDomain`；
  - `representedBy[]`：由 `tableMappings` 中 `entityCodes` 包含该实体的表推导（`carrier`/`aggregate` 表）；
  - `tableMappingsSummary`（可选最小信息：role/rowGrain）便于审计，不改变语义。
- **BusinessRelation**：单条规范关系 + `bindings[]`（含 `fromTableAssetId/fromColumns/fromFieldAssetIds/toTableAssetId/toColumns/toFieldAssetIds/type/constraintName/note`） + `evidence`；下游按 `fromEntity→toEntity` 与 `cardinality` 直接使用，不生成反向重复资产。
- **忽略表/忽略列**：不物化为实体/属性；保留在建模记录与构建报告中供台账审计。
- **值域与度量语义**：后端 `FieldValueDomains` 与属性 payload 按 v2 schema 改造（`values/range(kind/includeMin/includeMax)/source/sourceRef/confirmed`；`unit` 位于属性顶层，不再放在 valueDomain）。
- **v2 资产命名空间与清理**：v2 资产 ID 按 modelKey 命名空间隔离：`bent2:<modelKey>:<entityCode>`、`brel2:<modelKey>:<relationCode>`、`bdom2:<modelKey>:<domainCode>`（payload 内保留 `entityCode/relationCode/domainCode` 业务编码，同时提供 `*AssetId` 命名空间资产 ID；`fromEntity/toEntity` 保留实体编码并新增 `fromEntityAssetId/toEntityAssetId`，详见 3.5）。`ModelingApplyService.applySpec`/`BusinessWriteService`/Writer 调用链需显式传入 `modelKey`（或 DTO 携带 `modelKey`/`assetId`），由 Writer 生成/校验 `bent2/brel2/bdom2` 前缀，不得再使用 v1 `bent:/brelation:/bdomain:` 前缀。
- **发布清理**：每次 v2 发布对比同 `modelKey` 上一 v2 版本的 `assetMapJson`（assetMap 记录 `schemaVersion=business-model/v2` 与 `modelKey`），对已从模型移除的实体/关系执行删除或 deprecated/tombstone（仅限本命名空间资产，按现有资产生命周期能力实现；不得影响其他模型或 v1 资产）。**禁止继承旧 v1 记录的 assetMap 或复用 v1 资产 hash 跳过逻辑**。v1 资产（`bent:`/`brelation:`/`bdomain:`）保留只读、v2 读取路径按前缀/命名空间忽略 v1 资产；开发环境升级时由运维清理旧 v1 发布基线。
- **归档与重叠**：建模记录增加生命周期状态 `modelStatus: draft | online | archived`（或等价字段）：`archived` 记录只读、禁止编辑/校验/发布，且其命名空间资产在执行归档时统一 tombstone/deprecated（从下游 v2 活跃读取/发布目录排除，但保留历史数据）。`POST /api/ontology/v2/modeling/models/{modelKey}/archive` 执行归档（权限同 publish；已 online 模型归档后释放其物理表占用）。"活跃 v2 模型" 定义 = `modelStatus=online` 且未 archived；`overlaps` 与发布前重叠检查只考虑活跃 v2 模型（draft 不阻断发布，发布时任选一个成功，另一个后续被阻断需归档前者）。**禁止继承旧 v1 记录的 assetMap 或复用 v1 资产 hash 跳过逻辑**。
- **关系台账落盘**：编译结果在 `meta.relationLedger`/`meta.tableLedger` 中保留 `ignoredCandidates`/`openQuestionCandidates`/`carrierOverrides`，并在 `report.json` 完整展开；物化资产不要求包含该台账，但建模记录保留以便审计与后端校验。

---

## 4. 新建模 Agent 流水线

### 4.1 编排原则

- **宿主侧确定性编排**：前端控制器按 Phase 驱动；每次 LLM 调用是输入输出受限的任务，输出经 JSON Schema + 领域校验后落盘。模型不自行决定划分/跳过/合并。
- **状态落盘与隔离**：每次运行使用独立 `runs/<runId>/` 目录（见 §5.1），成功后原子切换 `current.json`；失败保留原 `current` 与现场，不写半成品 `model.json`。
- **无兜底补全**：不保留自动补实体/属性/外键/反向关系的代码路径；缺失或失败写入错误/`openQuestions`，必要时显式失败。
- **蓝图冻结**：确认后的蓝图带 `revision` 与 `status=confirmed`；Phase 2 所有单元记录所基于的 `blueprintRevision`；冻结后不接受结构性蓝图变更（见 4.5）。

### 4.2 Phase 0：确定性事实抽取（FactBase，无 LLM）

输入：`DdlContext`、选定表集合（`context.tables`）。输出 `facts.json`，包含：

| 类别 | 提取内容 | 用途 |
|---|---|---|
| 表事实 | 表名分段解析（`parseTableName` 纯函数迁入 `contracts/src/ontology/facts/table-name.ts`，dsh-agent `table-convention.ts` 仅 re-export）、表注释、`tableKind`、`businessDomains`、列数、PK/唯一键/FK 摘要、无主键/宽表/空表/临时/备份候选、分区/分布式/存储线索（解析 `normalizedDdl`）、注释覆盖率、列集合相似度 | 表角色候选、表族、质量信号 |
| 表注释结构化 | 表定义、表类型提示（事实/维度/明细/汇总/宽表/字典/日志/临时）、粒度句（“每单每商品一行”）、用途句（“GMV 核心”“用于…分析”）、注意事项 | 实体粒度/定义/caveats |
| 列事实与列注释结构化 | 类型、可空、PK/FK、约束、默认值、列序、审计/分区/技术列特征；中文名/业务定义、使用场景、单位/币种、显式枚举及标签（兼容 `取值：a（A）、b（B）`、`1=已创建` 等）、数值范围（区分枚举与范围）、公式/口径句、反例/警示句、归属句、时间语义、空值/样本偏差提示；保留完整 `comment` 原文与可校验 `quote` 片段（不持久化偏移，按归一化子串匹配） | 属性定义/单位/聚合/值域/caveats/关系/业务键 |
| 约束与键图 | 真实外键边、复合主键、唯一键、自关联、外部目标标记；同名稳定列候选（目标端有 PK/唯一键才成立）；表族内主键传播；复合键桥接；跨表键图连通分量 | 关系声明外键台账候选、advisory 关系提示、binding 候选、表族 |
| 命名规则 | 列前后缀（`_id/_code/_at/_date/_amt/_qty/_cnt/_rate/_flag/is_/dt/pt/etl_` 等）、表分层/周期/汇总/临时/版本前后缀 | 表族聚类、候选语义、忽略候选 |
| 表族聚类 | `familyKey`（剥离分层/周期/版本/临时/汇总后缀）+ 共享键 + 列集合相似度；族成员与角色候选 | 跨层同主题归并、识别副本、防重复实体 |
| 关系候选台账 | 按 3.7 生成 `relationCandidates[]`（仅 `declared_fk` 候选：fieldAssetIds、constraintName/Confidence、机械推导、candidateId） | I13 覆盖校验、单元关系 binding 上下文 |
| 关系提示（advisory） | 按 3.7 生成 `relationshipHints[]`（`join_key`/`comment_inferred` 候选：同名稳定列、表族主键传播、注释归属提示） | 蓝图/单元参考，不参与 I13/ledger |
| 质量信号 | 无注释表/列、无主键表、可疑重复表、孤立表、数字类型状态/编码列、字符串类型度量候选、度量/维度比例异常 | 提示/openQuestions |
| 紧凑目录 | 每表一行级 `catalogEntry`（表名、注释摘要、表角色候选、PK/FK 摘要、列数、度量候选、表族归属、域提示） | Phase 1 蓝图输入 |

确定性输出约定：所有数组按稳定键排序（表按 `tableAssetId`；列按表内列序；约束/键按名称与列序列；候选按 `candidateId`）；不含时间戳、随机数等非确定字段（时间戳只放在 `run-state.json` 等运行时文件）。

### 4.3 Phase 1：全局蓝图

#### 蓝图结构（`blueprint.json`）

> 以下示例为**节选示意**（省略部分实体/表/字段，路径以 `...` 表示）；完整可校验 fixture 由 W1 提供，并在 CI 中强制通过 JSON Schema + B1–B10 + I1–I13。

```jsonc
{
  "schemaVersion": "blueprint/v2",
  "revision": 1,
  "status": "draft", // draft | confirmed
  "domains": [{ "code": "trade", "name": "交易域", "definition": "交易过程", "aliases": [] }],
  "entities": [
    {
      "code": "order",
      "name": "订单",
      "kind": "event",
      "domainCode": "trade",
      "definition": "客户下单形成的交易单据",
      "grain": "每行一笔订单",
      "aliases": ["交易订单"],
      "identityHints": [
        { "tableAssetId": "table:.../olist_orders", "column": "order_id", "note": "表注释：订单唯一标识", "evidenceSummary": "ddl_comment" }
      ],
      "caveats": [],
      "evidence": [
        { "type": "ddl_comment", "tableAssetId": "table:.../olist_orders", "quote": "olist_orders 订单主表" }
      ]
    }
  ],
  "tableDispositions": [
    {
      "tableAssetId": "table:.../olist_orders",
      "tableName": "olist_orders",
      "role": "carrier",
      "entityCodes": ["order"],
      "rowGrain": "每行一笔订单",
      "reason": "表注释明确为订单主表",
      "evidence": [
        { "type": "ddl_comment", "tableAssetId": "table:.../olist_orders", "quote": "olist_orders 订单主表" }
      ]
    },
    {
      "tableAssetId": "table:.../tmp_orders_bak",
      "tableName": "tmp_orders_bak",
      "role": "ignored",
      "entityCodes": [],
      "ignoredReason": "temp",
      "ignoredNote": "临时/备份命名",
      "evidence": [
        { "type": "naming", "tableAssetId": "table:.../tmp_orders_bak", "note": "表名 tmp_ 前缀" }
      ]
    }
  ],
  "relations": [
    {
      "code": "order_belongs_to_customer",
      "name": "下单客户",
      "fromEntity": "order",
      "toEntity": "customer",
      "fromRole": "订单",
      "toRole": "下单客户",
      "kind": "reference",
      "cardinalityHint": "many_to_one",
      "optionalHint": false,
      "definition": "每笔订单归属一个下单客户",
      "candidateIds": ["fk:table%3A...%2Folist_orders:customer_id->olist_customers:customer_id:FOREIGN_KEY%3Acustomer_id"]
    }
  ],
  "ignoredRelationCandidates": [
    { "candidateId": "fk:...", "reason": "目标表被忽略/重复表族" }
  ],
  "glossary": [
    { "term": "客户", "canonical": "customer", "aliases": ["用户", "买家"], "definition": "真实购买主体" }
  ],
  "openQuestions": []
}
```

蓝图字段要点：

| 对象 | 字段要求 |
|---|---|
| `entities[]` | 必填 `code/name/kind/domainCode/definition/grain/evidence`；可选 `aliases/caveats/identityHints`。`evidence` 为结构化 Evidence[]（必填至少一条，按 3.3 证据矩阵校验）；`identityHints` 仅作为 Phase 2 识别业务标识线索（不进最终模型）；不设 `tableAssetIds`（由 `tableDispositions` 反推）。 |
| `tableDispositions[]` | 必填 `tableAssetId/tableName/role/evidence`；`carrier`/`aggregate` 必填 `entityCodes`（`aggregate` 恰好 1 个 aggregate 实体）；`ignored` 必填 `ignoredReason`，`other` 时必填 `ignoredNote`；`reason` 为可读说明；`carrier` 且 `isAggregateCandidate=true` 时必须提供 `aggregateOverride: {reason, evidence}`（证据引用本表）。`evidence` 为结构化 Evidence[]（必填至少一条），后续直接作为最终 `TableMapping.evidence` 的基线。 |
| `relations[]` | 必填 `code/name/fromEntity/toEntity/kind`；可选 `fromRole/toRole/cardinalityHint/optionalHint/definition/candidateIds`；`candidateIds` 可缺省或为空数组（纯概念/join_key/comment_inferred 关系），给出时必须引用 Phase 0 `declared_fk` 候选；`relationshipHints` 仅辅助，不写入 `candidateIds`。 |
| `ignoredRelationCandidates[]` | 必填 `candidateId/reason`。 |
| `glossary[]` | 必填 `term/canonical`；可选 `aliases/definition`。 |
| `openQuestions[]` | 使用最终模型 OpenQuestion schema；外部目标关系候选必须用 `target.kind="relation_candidate"` + `target.candidateId` + `category="relation"`。 |

蓝图要点：

- **表归属单一事实源 = `tableDispositions`**：`entities` 不维护承载表列表；蓝图校验由 `tableDispositions` 反推，并保证每个实体至少被一张 `carrier`/`aggregate` 表映射（本轮不支持无承载表的纯抽象实体）。
- `tableDispositions[].role` 与最终 `TableMapping.role` 同名同义；`carrier` 可含多个 `entityCodes`（宽表/多主题共享表），由 Phase 2 单元按实体连通组统一处理（见 4.4）。《共享表提示》：若某实体只由共享表承载，蓝图校验提示该表需有足够可独占列；最终仍由 I4/I3 兜底，不足时返回 `E_BLUEPRINT_AMENDMENT_REQUIRED`。
- `identityHints` 仅作为 Phase 2 识别业务标识线索，不冻结最终 `identityAttributes`（最终由 Phase 2 单元提交并合并校验，见 4.4）。
- 蓝图中的 `reason`/`evidenceSummary`（如保留）仅用于展示，**最终模型证据只能来自结构化 `evidence[]`**；蓝图校验对结构化 evidence 同样执行 3.3 证据矩阵与归属相关性校验。

#### 蓝图确定性校验规则（B1–B10）

| 编号 | 规则 |
|---|---|
| B1 | `schemaVersion=blueprint/v2`；域/实体/关系编码合法且唯一；实体 `name` 同域内不重复；`domainCode` 已声明；`entities[].evidence` 与 `tableDispositions[].evidence` 非空且按 3.3 证据矩阵 + 归属相关性校验通过。 |
| B2 | `tableDispositions` 恰好覆盖选定表集合，无遗漏/重复/多余；`tableName` 与上下文一致。 |
| B3 | `carrier`：`entityCodes` 非空且实体存在；`aggregate`：恰好 1 个实体且 `kind=aggregate`；`ignored`：`entityCodes` 为空、`ignoredReason` 合法、`other` 时 `ignoredNote` 非空。 |
| B4 | 每个实体至少被一张 `carrier`/`aggregate` 表映射；实体 `grain` 非空；`identityHints` 引用的表/列存在于上下文且列属于该表（如提供）；共享表支撑的实体需有足够可独占列的提示（不足时在确认界面提示，不阻断蓝图但最终由 I3/I4 校验）。 |
| B5 | 按 3.6 I9 共享谓词 `isAggregateCandidate(table)`：候选表必须处置为 `aggregate`；若因明确反证标为 `carrier` 必须提供 `aggregateOverride`（`reason` 非空 + 结构化 `evidence` 非空且引用本表），由编译器写入最终 `meta.tableLedger.carrierOverrides`；不得处置为 `ignored`（`isTransient` 表不属于候选，可 ignored）。本规则同样进入最终 I9 校验。 |
| B6 | 关系端点存在；关系 `code/name` 合法；同 `(fromEntity,toEntity,kind,fromRole,toRole)` 不重复；`relations[].candidateIds` 若提供则必须引用 Phase 0 声明外键候选，且同一 `candidateId` 不得被多条关系声明（纯概念/join_key/comment_inferred 关系可省略 `candidateIds` 或为空数组）。 |
| B7 | **声明外键候选覆盖**：Phase 0 中目标表在选定集合内的每条 `declared_fk` 候选必须被某条关系 `candidateIds` 覆盖，或出现在 `ignoredRelationCandidates` 且 `reason` 非空；目标不在选定集合的候选必须在 `openQuestions` 中由 `target.kind="relation_candidate"` + `target.candidateId` 关联（category=`relation`）。 |
| B8 | 与确定性表族聚类偏离（拆分同一表族到多个实体，或合并不同表族为一个实体）必须在对应实体/表处置的 `reason` 或结构化 `evidence` 中给出依据，并在 `report.json` 记录；本规则为蓝图阶段质量规则（不进入最终 I 校验）。 |
| B9 | `ignored` 表的 `evidence` 非空（且 `other` 时 `ignoredNote` 非空）；`ignoredRelationCandidates` 的 `reason` 非空；`openQuestions` 满足最终 schema（id 唯一、target 可解析）。 |
| B10 | 蓝图编辑/确认生命周期：仅 `status=draft` 允许编辑；每次保存（LLM 修复或用户编辑）`revision += 1`；确认时不递增 revision，只冻结当前 revision 并把 `status=confirmed`；解锁修改时：取消活动会话、归档旧 `units/` 到 `runs/<runId>/revisions/<oldRevision>/`、清空单元 attempts 与状态、`status=draft`、`revision += 1`，状态回到 `awaiting_confirmation`，所有 `blueprintRevision !== revision` 的单元结果标记 stale 且不复用。 |

#### 蓝图生成与人工确认

- 蓝图由 LLM 生成（Phase 1 task），失败按 4.6 重试；通过 B1–B10 后进入待确认状态（`run-state` 状态 `awaiting_confirmation`）。LLM 蓝图/分组/合并任务禁止输出 `manual_confirmed` evidence 或 `source=manual_confirmed`（工具校验器拒绝，`E_MANUAL_EVIDENCE_FORBIDDEN`）；人工确认/编辑产生的 manual 证据由前端编辑保存路径注入。
- 前端展示蓝图摘要与编辑表单，允许用户调整：
  - 业务域（名称/定义/别名/新增域）；
  - 实体（合并/拆分/改名/改域/别名/定义/grain/caveats/identityHints/结构化 evidence）；
  - 表处置（role/entityCodes/rowGrain/忽略原因/说明/结构化 evidence）；
  - 关系骨架（新增/删除/改名/fromRole/toRole/kind/cardinalityHint/optionalHint/definition/candidateIds）；
  - 术语表、openQuestions；
  - 用户编辑后的蓝图在前端通过 `@dataforge/contracts/ontology` 的 blueprint validator 同步校验（与 dsh 插件同一实现）；确认操作原子写回 `blueprint.json`（`status=confirmed`，记录 `confirmedAt`/`confirmedBy` 到 `run-state`）。
- 确认前可保存蓝图草稿并恢复，不启动 Phase 2。

#### 大表集蓝图压缩（可执行流程）

- 配置阈值（默认值，可在设置中覆盖）：`blueprintMaxTablesPerCall = 120`、`blueprintMaxTablesPerGroup = 60`、`blueprintMaxCharsPerCall`（token 预算换算）、`unitMaxColumns = 200`。任务状态/attempts 在 `run-state.tasks` 中按 `blueprint`、`blueprint:group:<id>`、`blueprint:merge`、`unit:<unitId>`、`reconcile`、`structuralRerun:<round>` 分别记录。
- 若全部表紧凑目录 + 跨组键图摘要可放入单次全局调用预算：直接执行 **全局蓝图任务**。
- 否则：
  1. 按确定性分组：优先表名解析出的 `domainHint` + `familyKey`，每组不超过 `blueprintMaxTablesPerGroup` 张表；分组不得拆散同一 `familyKey`（若单 family 超过上限，按表族成员继续切成多个同族片并标记 `sameFamilyGroup`）；
  2. 每个分组执行 **分组提案任务**（LLM，输入该组紧凑目录 + 组内键图/候选摘要；输出 `partial=true` 的分组提案：域候选、实体候选、表处置、关系候选、术语候选；使用同一 Blueprint 子集 schema 校验，重试计入该任务 attempts）；
  3. 执行 **全局合并任务**（LLM，输入所有分组提案 + 跨组表族/键图/声明外键候选摘要 + 已有域）；输出单一全局 `blueprint.json`；
  4. 之后走 B1–B10 校验与人工确认。分组提案不是最终蓝图，不以其编码为权威；全局合并负责统一实体/域/名称/关系。
- 若分组或全局合并任务超出预算/失败：按 4.6 重试；仍失败则 `E_BLUEPRINT_INVALID` / `E_TASK_TIMEOUT` 终止并保留现场，不做降级兜底。

### 4.4 Phase 2：按实体连通组细化

#### 单元规划（解决多实体共享表归属）

- 基于确认蓝图中的 `tableDispositions` 构建实体-表二分图：对每张 `carrier`/`aggregate` 表，把其 `entityCodes` 中所有实体连成同一连通分量；**每个连通分量 = 一个主单元（unit group）**。由于表的所有实体都在同一分量，**每张表只归属一个单元**，从根本上避免多实体共享表被多个 unit 重复处理。
- 正常情况下 unit 数量等于实体连通分量数；unit 输入包含该分量涉及的全部实体头（可多个）、全部分量内表及其全部列事实、关系候选与端点上下文、全局术语、蓝图 `candidateIds`、跨表列同义提示。
- **超预算拆分**（unit 的列数 > `unitMaxColumns` 或输入超预算）：
  1. 先按 **表** 拆成子批次（一张表整体归属一个批次，除非单表自身超预算）；
  2. 若单表列数超预算，再按 **列序确定性分块**（每块 ≤ `unitMaxColumns` 列，按表内列顺序切分），生成 `unitId = <groupUnitId>#b<index>`；
  3. 每个批次输入包含 `columnScope`（该批次负责的 `(tableAssetId, column)` 列表，互斥且并集为整组列），输出只能对 `columnScope` 内的列产生 binding/ignoredColumns；每个表/列的全模型归属唯一；
  4. **实体头与标识属性**：每个实体的冻结元数据（code/name/kind/domain/grain/definition/aliases）在批次间不可修改；`caveats` 与实体级 `evidence` 以蓝图 `entities[].evidence` 为基线，**主批次**（确定性规则：含该实体 `identityHints` 列的批次 > 含物理主键列的批次 > 按 `unitId` 字典序最小批次）可补充 `caveats/evidence`，其他批次不得重复提交实体头。`identityAttributes` 可由任意包含该实体标识列的批次提交候选（值必须引用本批次产出或已合并的 `role=key` 属性 code），合并器取候选并集并校验其均为 `role=key`；蓝图 `identityHints` 与物理主键作为线索；若候选冲突（不同 `attributeCode` 指向互斥身份）记冲突并走结构重跑/openQuestion。
  5. 跨批次属性合并：同实体同 `attributeCode` 的多批次属性必须满足语义一致（`role/semanticType/unit/aggregation/additivity/valueDomain/definition/required/derived` 深度相等）；`aliases/caveats/evidence` 做去重并集；`columnBindings` 合并保留多条；任一项语义不一致则记冲突，由结构重跑/失败处理，不自动覆盖。若 `crossTableColumnHints` 中同一业务列在不同批次生成不同 `attributeCode`，合并器记 `ATTRIBUTE_DUPLICATE_CANDIDATE` 冲突并触发一次结构重跑；重跑后仍存在则写入非阻断 openQuestion + `report.json` 待用户/校对处理（Phase 3 不做结构性合并）。
- **调度批次合并（成本/时延控制）**：在保持每张表/每列只归属一个单元的前提下，规划器会把多个**完整的单批次单元**（如 olist 9 张表各为一个单批次分量）按列预算合并为同一个 LLM 单元任务（`ug_batch_XX`）；已拆分的超宽单元不参与合并。合并只减少 LLM 调用次数，不改变表/列唯一归属、实体头/标识属性与关系 owner 规则。实现默认 `maxColumnsPerUnit=200`，允许通过选项调整。
- **关系 owner 规则**：每条关系由 `fromEntity` 所属 unit 负责细化 `name/fromRole/toRole/kind/cardinality/optional/definition/bindings/evidence`。`relationCandidates` 已提供声明外键所需的两端表/列/fieldAssetIds/constraintName/机械推导 cardinality/optional，因此带 `candidateIds` 的 owner 关系直接用候选构造 binding + `ddl_constraint` 证据，不再重复传输整表上下文；仅有 `relationEndpoints` 的关系（无声明外键候选的 `join_key`/`comment_inferred`/`classification`/`derived`/用户新增）才按 `relation.code` 附带双方实体头与端点表（主键/身份提示/外键列与约束）。其他 unit 不提交 binding 建议（不设 `relationBindingSuggestions`）。
- 单元输入体积控制：实体级证据沿用蓝图基线不重复下发；列注释以原始 `comment` 下发（`commentFacts` 已在 Phase 0/蓝图使用），避免 tool result 溢出到模型不可读的 spill 文件。
- **跨表列同义提示**：输入提供 `crossTableColumnHints`（确定性列出同一 unit 内多表同名列、表族传播列、命名归一后相同列），提示同一业务属性应合并为一个 `attributeCode` 并绑定多列；unit 必须遵循语义一致合并原则，不能机械按同名强合。
- **删除 `relationBindingSuggestions`**：同一张表只归属一个单元，且 owner 拥有双端上下文，binding 一律由 owner 单元产出，避免跨单元建议的归属/证据/合并歧义。

#### 单元输入（`units/<unitId>/input.json`）

> 以下为节选示意（只展示 order_status 与 etl_time 两列及一条关系；真实输入中 `columnScope` 与 `tables[].columns` 必须完全对应，所有列均在 `columnScope` 内；完整 fixture 由 W1 提供）。

```jsonc
{
  "runId": "run_20261217_1",
  "blueprintRevision": 1,
  "unitId": "grp_order",
  "batchIndex": 1,
  "batchCount": 1,
  "entities": [
    {
      "code": "order", "name": "订单", "kind": "event", "domainCode": "trade",
      "definition": "客户下单形成的交易单据", "grain": "每行一笔订单", "aliases": ["交易订单"],
      "identityHints": [{ "tableAssetId": "table:.../olist_orders", "column": "order_id", "note": "表注释：订单唯一标识", "evidenceSummary": "ddl_comment" }],
      "caveats": [],
      "evidence": [{ "type": "ddl_comment", "tableAssetId": "table:.../olist_orders", "quote": "olist_orders 订单主表" }],
      "isPrimaryBatchFor": ["order"]
    }
  ],
  "columnScope": [
    { "tableAssetId": "table:.../olist_orders", "columns": ["order_status", "etl_time"] }
  ],
  "tables": [
    {
      "tableAssetId": "table:.../olist_orders",
      "tableName": "olist_orders",
      "tableComment": "olist_orders 订单主表",
      "role": "carrier",
      "rowGrain": "每行一笔订单",
      "constraints": [
        { "type": "PRIMARY_KEY", "name": "PRIMARY_KEY:order_id", "columns": ["order_id"] },
        { "type": "FOREIGN_KEY", "name": "FOREIGN_KEY:customer_id", "columns": ["customer_id"], "refTable": "olist_customers", "refColumns": ["customer_id"] }
      ],
      "columns": [
        {
          "fieldAssetId": "table:.../olist_orders/order_status",
          "name": "order_status",
          "type": "string",
          "nullable": false,
          "primaryKey": false,
          "comment": "订单状态。取值：delivered（已送达）、shipped（已发货）、canceled（已取消）、unavailable（不可售）、invoiced（已开票）、processing（处理中）、created（已创建）、approved（已批准）；未送达订单的配送时间字段常为 NULL",
          "commentFacts": {
            "title": "订单状态",
            "definition": "订单状态",
            "values": [{ "code": "delivered", "label": "已送达", "terminal": false }, { "code": "canceled", "label": "已取消", "terminal": true }],
            "range": null,
            "unit": null,
            "caveats": ["未送达订单的配送时间字段常为 NULL"],
            "identityHints": [],
            "formulaHints": [],
            "timeHints": []
          }
        },
        {
          "fieldAssetId": "table:.../olist_orders/etl_time",
          "name": "etl_time",
          "type": "timestamp",
          "nullable": true,
          "primaryKey": false,
          "comment": null,
          "commentFacts": null
        }
      ]
    }
  ],
  "relationCandidates": [
    {
      "candidateId": "fk:table%3A...%2Folist_orders:customer_id->olist_customers:customer_id:FOREIGN_KEY%3Acustomer_id",
      "kind": "declared_fk",
      "fromTableAssetId": "table:.../olist_orders",
      "fromColumns": ["customer_id"],
      "fromFieldAssetIds": ["table:.../olist_orders/customer_id"],
      "toTableAssetId": "table:.../olist_customers",
      "toColumns": ["customer_id"],
      "toFieldAssetIds": ["table:.../olist_customers/customer_id"],
      "constraintName": "FOREIGN_KEY:customer_id",
      "derivedCardinality": "many_to_one",
      "derivedOptional": false,
      "resolvableToTable": true
    }
  ],
  "relationEndpoints": [
    {
      "relationCode": "order_belongs_to_customer",
      "fromEntity": "order",
      "toEntity": "customer",
      "candidateIds": ["fk:table%3A...%2Folist_orders:customer_id->olist_customers:customer_id:FOREIGN_KEY%3Acustomer_id"],
      "fromTables": [
        { "tableAssetId": "table:.../olist_orders", "tableName": "olist_orders", "tableComment": "olist_orders 订单主表", "columns": [{ "name": "customer_id", "fieldAssetId": "table:.../olist_orders/customer_id", "comment": "下单客户标识；一单一号（非自然人）", "primaryKey": false }], "constraints": [{ "type": "FOREIGN_KEY", "name": "FOREIGN_KEY:customer_id", "columns": ["customer_id"], "refTable": "olist_customers", "refColumns": ["customer_id"] }] }
      ],
      "toEntityHeader": { "code": "customer", "name": "客户", "kind": "subject", "grain": "每个真实客户一行" },
      "toTables": [
        { "tableAssetId": "table:.../olist_customers", "tableName": "olist_customers", "tableComment": "olist_customers 客户维度表", "columns": [{ "name": "customer_id", "fieldAssetId": "table:.../olist_customers/customer_id", "comment": "客户订单ID。系统为每一笔订单分配的标识；同一真人每次下单都会生成新的 customer_id，因此不能用于统计自然人数量", "primaryKey": true }], "constraints": [{ "type": "PRIMARY_KEY", "name": "PRIMARY_KEY:customer_id", "columns": ["customer_id"] }] }
      ]
    }
  ],
  "crossTableColumnHints": [
    { "normalizedColumn": "order_status", "columns": [{ "tableAssetId": "...", "column": "order_status", "fieldAssetId": "..." }] }
  ],
  "glossary": [{ "term": "客户", "canonical": "customer", "aliases": ["用户", "买家"] }],
  "blueprintSlice": { "relations": [ /* 本 unit 为 owner 的关系骨架 */ ] },
  "instruction": "可选用户补充建模目标/约束"
}
```

#### 单元输出（`units/<unitId>/output.json`）

> 以下为对应上方输入的节选示意（只展示 order_status 的边界与 etl_time 忽略；真实输出需覆盖整个 `columnScope`；`tableEvidence`/`openQuestions` 等字段见 schema）。

```jsonc
{
  "runId": "run_20261217_1",
  "blueprintRevision": 1,
  "unitId": "grp_order",
  "entities": [
    {
      "code": "order",
      "identityAttributes": ["order_id"],
      "caveats": [],
      "evidence": [{ "type": "ddl_comment", "tableAssetId": "table:.../olist_orders", "quote": "olist_orders 订单主表" }]
    }
  ],
  "attributes": [
    {
      "entityCode": "order",
      "code": "order_status",
      "name": "订单状态",
      "role": "dimension",
      "semanticType": "status",
      "required": true,
      "definition": "订单当前所处状态",
      "aliases": [],
      "unit": null,
      "aggregation": null,
      "additivity": null,
      "derived": false,
      "valueDomain": {
        "values": [
          { "code": "delivered", "label": "已送达" },
          { "code": "shipped", "label": "已发货" },
          { "code": "canceled", "label": "已取消", "terminal": true },
          { "code": "unavailable", "label": "不可售", "terminal": true },
          { "code": "invoiced", "label": "已开票" },
          { "code": "processing", "label": "处理中" },
          { "code": "created", "label": "已创建" },
          { "code": "approved", "label": "已批准" }
        ],
        "source": "ddl_comment"
      },
      "caveats": ["未送达订单的配送时间字段常为 NULL"],
      "evidence": [{
        "type": "ddl_comment",
        "tableAssetId": "table:.../olist_orders",
        "column": "order_status",
        "quote": "订单状态。取值：delivered（已送达）、shipped（已发货）、canceled（已取消）、unavailable（不可售）、invoiced（已开票）、processing（处理中）、created（已创建）、approved（已批准）；未送达订单的配送时间字段常为 NULL"
      }]
    }
  ],
  "columnBindings": [
    { "tableAssetId": "table:.../olist_orders", "column": "order_status", "fieldAssetId": "table:.../olist_orders/order_status", "entityCode": "order", "attributeCode": "order_status" }
  ],
  "ignoredColumns": [
    { "tableAssetId": "table:.../olist_orders", "column": "etl_time", "reason": "audit", "note": "同步审计字段" }
  ],
  "relations": [
    {
      "code": "order_belongs_to_customer",
      "name": "下单客户",
      "fromEntity": "order",
      "toEntity": "customer",
      "fromRole": "订单",
      "toRole": "下单客户",
      "kind": "reference",
      "cardinality": "many_to_one",
      "optional": false,
      "definition": "每笔订单归属一个下单客户",
      "bindings": [
        {
          "bindingId": "b1",
          "fromTableAssetId": "table:.../olist_orders",
          "fromColumns": ["customer_id"],
          "fromFieldAssetIds": ["table:.../olist_orders/customer_id"],
          "toTableAssetId": "table:.../olist_customers",
          "toColumns": ["customer_id"],
          "toFieldAssetIds": ["table:.../olist_customers/customer_id"],
          "type": "declared_fk",
          "constraintName": "FOREIGN_KEY:customer_id"
        }
      ],
      "evidence": [{ "type": "ddl_constraint", "tableAssetId": "table:.../olist_orders", "constraintName": "FOREIGN_KEY:customer_id" }]
    }
  ],
  "tableEvidence": [],
  "blueprintAmendments": [],
  "openQuestions": []
}
```

> 上述示例为节选片段：真实提交中，本 unit 范围内每个列都必须有 binding 或 ignoredColumns 结论；示例中省略的其他列在真实输出中不可省略。

#### 单元输出规则与局部校验

1. 只能为本 unit 涉及的实体提交属性/实体元数据；`attributes` 为带 `entityCode` 的扁平列表，合并时挂回对应实体的 `attributes`；只能提交本 unit 作为 owner 的关系；不能新增蓝图外实体/域/关系 `code`，不能改冻结实体头字段。只有主批次可提交 `entities[]` 的元数据补充（`caveats/evidence`），其他批次提交的 `entities[]` 必须为空或仅保留 `code`；`identityAttributes` 候选可由包含标识列的批次提交（见 4.4 规划）。
2. 本 unit 负责的每个物理列必须在 `columnBindings` 或 `ignoredColumns` 中恰好出现一次（跨批次按 `columnScope` 划分）。
3. 工具层（`onto_submitUnit`）即时校验：schema、columnScope 列覆盖、I2（局部）、I3、I5、I6、I7、I8（binding/端点归属/签名/机械推导本地部分）、I10 局部去重、以及本 unit owner 关系覆盖其 `candidateIds` 的 I13 局部检查；**LLM 输出禁止 `manual_confirmed` evidence / `source=manual_confirmed`（直接拒绝，`E_MANUAL_EVIDENCE_FORBIDDEN`）**；提交时附带 `candidateIds` 覆盖状态提示，全局 I1/I4/I9/I11/I12/I13 完整性由合并/最终校验负责。`evidence` 只能引用输入上下文中真实存在的表/列/约束与原文 quote，并满足 3.3 归属相关性。
4. `tableEvidence` 为可选补充（`[{tableAssetId, evidence: Evidence[]}]`），仅可补充本 unit 负责表的 TableMapping 证据（与蓝图 `tableDispositions[].evidence` 合并，不替代）。
5. `blueprintAmendments` 仅记录建议（`add_entity/rename_entity/merge_entities/split_entity/set_domain/assign_table/ignore_table/add_relation/remove_relation` + `reason` + `evidence`），不直接修改蓝图；结构性建议进入 `report.json`/openQuestions，若最终需要结构性变更由最终校验返回 `E_BLUEPRINT_AMENDMENT_REQUIRED`。
6. **写入权**：`onto_submitUnit` 校验通过后只原子写 `runs/<runId>/units/<unitId>/output.json`，返回 `{accepted: true, outputDigest, validation}`；**控制器是 `status.json` 与 `run-state.json` 的唯一写者**，由控制器校验任务键后更新状态与 attempts。校验失败返回结构化错误（不写 output，允许同会话修正）。

#### 单元→最终模型字段转换

- 单元输出 `attributes[].entityCode` 用于挂回对应实体的 `attributes[]`（去掉顶层 `entityCode`，保留 `code/name/...`）；`columnBindings`/`ignoredColumns` 的 `tableAssetId` 用于按表归组到最终 `tableMappings`（最终嵌套对象不再带 `tableAssetId`，但有 `entityCodes`/`columnBindings`/`ignoredColumns`）。
- 实体头（name/kind/domain/definition/grain/aliases）来自确认蓝图；单元仅补充 `identityAttributes/caveats/evidence`（受批次/主批次规则约束）；`tableMappings.evidence` = 蓝图 `tableDispositions[].evidence` ∪ 单元 `tableEvidence`；`rowGrain` 取蓝图 `tableDispositions[].rowGrain`。
- `relations[]` 由 owner 单元输出，合并覆盖蓝图关系骨架中的语义字段（`name/fromRole/toRole/kind/cardinality/optional/definition`）；蓝图仅提供 `cardinalityHint/optionalHint` 供参考，最终以 owner 输出并通过 I8 校验为准。

#### 确定性合并与冲突处理

- 合并键：实体 `code`；属性 `(entityCode, code)`；列绑定 `(tableAssetId, normalizedColumn)`；忽略列 `(tableAssetId, normalizedColumn)`；关系 `code`（bindings 按 `bindingId`/签名归并）；openQuestions 按单元局部 id（编译器按 `unitId` 顺序确定性重编号为全局 `oq_<n>` 并级联更新所有引用）。
- 合并校验：全局每列唯一归属；cross-batch 同属性语义一致（按 4.4 规则合并 `aliases/caveats/evidence`，冲突不覆盖）；关系端点/证据完整；同一 `candidateId` 只被一条关系覆盖或列入 ignored；`identityAttributes` 并集均为 `role=key`。
- 冲突写入 `conflicts[]`（结构化：类型、涉及对象、原因），不自动覆盖；结构/证据类冲突进入结构重跑；语义类冲突进入 Phase 3（白名单语义补丁或 openQuestion）。

### 4.5 Phase 3：语义校对、结构重跑与最终编译

#### Phase 3 执行顺序（固定循环）

```text
合并 units → 预校验（I1–I13）→ Phase 2.5 数据画像（可选，只读聚合查询优先解决事实型 openQuestion，失败降级）
→ 分类问题：
  ├─ 结构/证据问题（I1–I10、I13）：定位 owner unit → 结构重跑（≤1 轮）→ 重新合并 → 再预校验
  ├─ 语义/一致性问题（命名/别名/定义/角色/关系语义/冲突）：语义校对（≤2 attempts）→ 应用白名单补丁 → 再校验
  └─ 无问题或仅剩 non-blocking openQuestions → 最终编译
若补丁应用或重跑后仍存在阻断错误 → E_MODEL_INVALID / E_BLUEPRINT_AMENDMENT_REQUIRED
```

- 任何改变实体集合、实体/属性/关系编码、表归属、列归属、binding 集合的修改都属于**结构性变更**，不在 Phase 3 补丁能力内：必须返回用户修改蓝图（新 revision → 失效并重跑受影响 unit）或由最终校验返回 `E_BLUEPRINT_AMENDMENT_REQUIRED`。
- 语义校对补丁只能调整不改变标识和结构的语义元数据/开放问题；若补丁导致 I1–I13 失败则整份补丁拒绝。

#### 语义校对（LLM，白名单补丁）

输入：模型摘要（域/实体/属性角色与语义/单位/值域概况/关系清单/表映射与忽略统计/openQuestions）、确定性校验问题清单、合并冲突清单、`blueprintAmendments` 列表、涉及问题的 facts 摘要。输出 `reconciliation.patch.json`：

```jsonc
{
  "runId": "run_20261217_1",
  "blueprintRevision": 1,
  "patchVersion": 1,
  "operations": [
    {
      "op": "set_aliases",
      "target": { "kind": "entity", "entityCode": "order" },
      "aliases": ["交易订单"],
      "evidence": [{ "type": "ddl_comment", "tableAssetId": "table:.../olist_orders", "quote": "olist_orders 订单主表" }]
    },
    {
      "op": "update_relation_metadata",
      "relationCode": "order_belongs_to_customer",
      "fromRole": "订单",
      "toRole": "下单客户",
      "evidence": [{ "type": "ddl_constraint", "tableAssetId": "table:.../olist_orders", "constraintName": "FOREIGN_KEY:customer_id" }]
    },
    {
      "op": "resolve_open_question",
      "openQuestionId": "oq_1",
      "resolution": "依据订单表注释确认粒度为每单一行",
      "evidence": [{ "type": "ddl_comment", "tableAssetId": "table:.../olist_orders", "quote": "olist_orders 订单主表" }]
    }
  ]
}
```

白名单操作（正式 discriminated union schema 在 W1 定义）：

| op | 允许修改 | 必填/校验 |
|---|---|---|
| `set_name` / `set_aliases` / `set_definition` / `set_caveats` / `set_grain` | 目标对象的展示名/别名/定义/注意事项/实体粒度 | `target` 指向已存在对象；必须带与该对象归属相关的 `evidence`（按 3.3 provenance 规则）；`grain` 变更需 evidence |
| `update_relation_metadata` | 关系的 `name/fromRole/toRole/kind/cardinality/optional/definition` | `relationCode` 存在；**不得修改 `bindings`/`code`/端点实体**；带 evidence/definition；应用后 I8 重校验（`declared_fk` 机械推导不可违反） |
| `resolve_open_question` / `accept_open_question_risk` / `add_open_question` | openQuestions 状态、resolution、acceptedRisk、新增问题 | 按 I11 状态-字段矩阵校验；`accept_open_question_risk` 要求原 `blocking=false` 或同时置 `blocking=false` 并填 `acceptedRisk.reason`；`resolve` 必填 `resolution` + 相关 evidence |
| `apply_metadata_amendment` | 仅接受单元/蓝图 `blueprintAmendments` 中的**元数据类**建议（`set_name`/`set_aliases`/`set_definition`/`set_caveats`/`set_grain`，对象必须存在于当前模型） | amendment 必须带 `reason` + `evidence` 且对象归属校验通过；任何结构性 amendment 拒绝应用并触发 `E_BLUEPRINT_AMENDMENT_REQUIRED` |

`blueprintAmendments` 元素 schema（单元输出/蓝图编辑建议共用）：

```jsonc
{
  "id": "ba_1",
  "op": "set_metadata", // set_metadata | add_entity | merge_entity | split_entity | reassign_table | ignore_table | add_relation | remove_relation
  "target": { "kind": "entity", "entityCode": "order" },
  "payload": { "field": "caveats", "value": ["..."] },
  "reason": "依据表注释/关系证据",
  "evidence": [{ "type": "ddl_comment", "tableAssetId": "table:.../olist_orders", "quote": "olist_orders 订单主表" }]
}
```

- 补丁应用规则：按 `operations` 顺序执行；先全部校验再一次性原子提交；相同 `patchVersion`/内容重复应用幂等（no-op）；任一操作失败则丢弃整份 patch 并记错误。LLM 不能直接写 `model.json`，补丁不得使用 `manual_confirmed` 作为证据（工具校验器拒绝）。
- **补丁失败降级**：若语义校对补丁因证据/格式问题整体拒绝，但确定性合并结果本身已通过 I1–I13（无阻断错误/冲突），控制器保留确定性合并模型继续最终编译并记录 warn 日志；仅当基模型存在阻断问题时 `E_MODEL_INVALID`。
- **关系 kind 与 binding**：`declared_fk` 只是物理外键证据，`classification`/`derived` 等关系同样允许 `declared_fk` binding（由端点实体归属与外键约束匹配保证正确性）；不再按关系 kind 禁止。
- 不允许在 Phase 3 中进行 `rename_*` / `merge_entities` / 修改 `bindings` 等结构或标识变更；这些必须通过蓝图确认节点新 revision 重跑或结果页人工编辑（人工编辑走 v2 校验与后端校验）。

#### 结构/证据问题回派（替代“补丁修结构”）

合并后预校验若 I1–I10、I13 存在结构/证据问题（漏列、重复绑定、证据不实、值域无来源、关系 binding 缺失、聚合规则违反等）：

1. 控制器按问题定位 owner unit（表/实体/关系 `fromEntity` 所属单元），把结构化错误回派给对应 unit 重新生成（结构重跑 attempt，带原输入 + 错误清单 + 已有 accepted output 作参考，但必须重新提交完整 unit 输出）；
2. 结构重跑最多 `MAX_STRUCTURAL_RERUN_ROUNDS = 1`（可配置）；每个受影响 unit 在结构重跑中最多额外 1 次 attempt（不与初始 3 attempts 冲突，总计最多 4 次）；
3. 重跑后重新合并 + 预校验；仍失败则 `E_MODEL_INVALID`，不生成 `model.json`；
4. 若问题根因是蓝图结构（如需要拆分/合并实体、改表归属），返回 `E_BLUEPRINT_AMENDMENT_REQUIRED`，前端引导用户回到蓝图确认节点修改（B10 的解锁流程：revision 递增、归档旧单元、重跑受影响/全部单元）。

#### 最终编译

1. 编译 `BusinessModel v2`：确认蓝图（confirmed revision）+ 各 unit accepted 输出 + 已应用语义补丁；
2. 执行 I1–I13（含 `meta.stats`、`meta.relationLedger`、`meta.tableLedger` 重算一致性；将蓝图 `aggregateOverride` 写入 `meta.tableLedger.carrierOverrides`）；`blocking=true` 且未 resolved 的 openQuestions 视为阻断；
3. 生成 `model.json`、`report.json`（统计、忽略表/列清单、证据覆盖统计、关系候选覆盖台账、未解决问题、校验结果、重试与调用计数）；
4. 全部校验通过后：原子更新 `current.json` 指向本次 run；失败则保留原 `current`，不覆盖 `model.json`。

### 4.6 状态机、重试、超时、幂等与错误码

#### 运行状态（`runs/<runId>/run-state.json`）

```jsonc
{
  "runId": "run_20261217_1",
  "modelKey": "mk_xxx",
  "ddlDigest": "sha256:...",
  "status": "facts_ready", // facts_running|facts_ready|blueprint_running|awaiting_confirmation|blueprint_confirmed|units_running|merging|reconciling|validating|succeeded|failed|cancelled
  "blueprintRevision": 1,
  "createdAt": "...",
  "updatedAt": "...",
  "attempts": { "blueprint": 1, "unit:grp_order": 1, "reconcile": 1, "structuralRerun": 0 },
  "errors": [],
  "lastError": null,
  "tasks": {
    "blueprint": { "sessionId": "...", "taskDigest": "...", "inputDigest": "...", "outputDigest": "...", "attempts": 1, "status": "accepted", "startedAt": "...", "endedAt": "..." },
    "blueprint:group:g1": { "sessionId": "...", "taskDigest": "...", "inputDigest": "...", "outputDigest": "...", "attempts": 2, "status": "accepted" },
    "blueprint:merge": { "sessionId": "...", "taskDigest": "...", "inputDigest": "...", "outputDigest": "...", "attempts": 1, "status": "accepted" },
    "unit:grp_order": { "sessionId": "...", "taskDigest": "...", "inputDigest": "...", "outputDigest": "...", "attempts": 1, "status": "accepted" },
    "reconcile": { "sessionId": "...", "taskDigest": "...", "inputDigest": "...", "outputDigest": "...", "attempts": 1, "status": "accepted" },
    "structuralRerun:1": { "affected": ["unit:grp_order"], "status": "completed" }
  }
}
```

统一错误对象 schema（`errors[]` 与 `lastError` 同构）：`{ code: string, message: string, stage: string, taskId?: string, unitId?: string, retryable: boolean, detail?: unknown }`；`lastError` 为最近一次错误对象或 `null`；恢复重试使用 `lastError.stage` + `lastError.taskId` 定位任务。

统一 `taskId` 规则与 `task.json` schema：

| taskId | 说明 | task.json 关键字段 |
|---|---|---|
| `blueprint` | 单次全局蓝图任务 | `taskId, taskType="blueprint", runId, blueprintRevision, inputDigest` |
| `blueprint:group:<groupId>` | 大表集分组提案任务 | 同上 + `groupId` |
| `blueprint:merge` | 全局合并任务 | 同上 |
| `unit:<unitId>` | 单元细化任务 | `taskId, taskType="unit", runId, blueprintRevision, unitId, inputDigest` |
| `reconcile` | 语义校对任务 | `taskId, taskType="reconcile", runId, blueprintRevision, inputDigest` |
| `structuralRerun:<round>` | 结构重跑轮次（内部触发受影响 unit 的 `unit:<unitId>` 新 attempt） | `taskId, taskType="structuralRerun", runId, blueprintRevision, round, affectedUnitIds` |

`taskDigest = sha256(canonicalJson({ runId, taskId, inputDigest }))`；提交键统一为 **`(runId, taskId, inputDigest)`**（taskId 已包含 unitId/group 等维度）。

状态转移表：

| 当前状态 | 事件 | 下一状态 | 副作用 |
|---|---|---|---|
| `facts_running` | facts 完成 | `facts_ready` | 写 `facts.json` |
| `facts_ready` | 启动蓝图任务 | `blueprint_running` | 创建 blueprint task 记录 |
| `blueprint_running` | 通过 B1–B10（或分组/合并完成并通过） | `awaiting_confirmation` | 写 `blueprint.json`（draft）、冻结待确认 |
| `awaiting_confirmation` | 用户编辑保存 | `awaiting_confirmation` | revision += 1，重跑蓝图校验 |
| `awaiting_confirmation` | 用户确认 | `blueprint_confirmed` | status=confirmed、revision 冻结、记录 confirmedAt/By |
| `blueprint_confirmed` | 规划并启动单元 | `units_running` | 写各 unit `input.json/task.json/status.json` |
| `units_running` | 全部 unit accepted | `merging` | 执行确定性合并 |
| `merging` | 合并完成 | `validating`（预校验） | 生成候选合并模型 + conflicts |
| `validating` | 仅语义问题/冲突 | `reconciling` | 启动语义校对任务 |
| `validating` | 结构/证据问题 | `units_running`（结构重跑） | 结构重跑轮 +1、受影响 unit 新 attempt |
| `reconciling` | 补丁应用成功 | `validating`（复校验） | 重新执行 I1–I13 |
| `validating` | 全部通过且无阻断 openQuestion | `succeeded` | 写 `model.json`/`report.json`，原子切换 `current.json` |
| 任意活动状态 | 重试耗尽/不可恢复失败 | `failed` | 写 `errors`/`lastError`，保留现场，不切换 current |
| 任意活动状态 | 用户取消 | `cancelled` | interrupt 活动会话，保留 artifacts |
| `failed` | 恢复重试 | 回到失败前对应状态（按 `lastError.stage`） | 仅重试失败任务，已 accepted 且 inputDigest 一致产物复用 |
| `blueprint_confirmed` / 后续阶段 | 用户解锁蓝图 | `awaiting_confirmation` | 按 B10 归档旧 units、清理 attempts/status、revision += 1、取消活动会话 |

#### 输入摘要与幂等键

- `inputDigest = sha256(canonicalJson({ taskType, schemaVersion, runId, blueprintRevision, unitId?, columnScope?, input }))`；`canonicalJson` 规定：对象键按字典序递归排序、数组保持业务顺序、去除空白差异、不包含 `createdAt/updatedAt/sessionId` 等运行时字段。TS 实现作为共享纯函数（`contracts/src/ontology/shared/digest.ts`），Java 校验器/恢复路径按同一规范实现并有 golden fixture。
- 工具提交键 `(runId, taskId, inputDigest)`；`onto_submitX` 校验会话绑定 `task.json` 的 taskId/blueprintRevision/inputDigest 与键一致；任一不匹配返回 `E_STALE_SUBMISSION`；相同 `outputDigest` 重复提交幂等返回成功；已被 accepted 的 output 不允许被不同内容覆盖（返回错误）。

#### 单元状态（`runs/<runId>/units/<unitId>/status.json`）

```jsonc
{
  "unitId": "grp_order",
  "blueprintRevision": 1,
  "inputDigest": "sha256:...",
  "outputDigest": "sha256:...",
  "state": "pending", // pending | running | accepted | failed | stale
  "attempts": 1,
  "errors": [],
  "sessionIds": ["..."],
  "startedAt": "...",
  "endedAt": "..."
}
```

#### 重试与超时

- **工具层校验与控制器层校验职责**：`onto_submitBlueprint` 执行 schema + B1–B10（含证据校验）；`onto_submitUnit` 执行 schema + columnScope 覆盖 + I2（局部）/I3/I5/I6/I7/I8（本地）/I10（局部）/I13 局部候选覆盖提示；`onto_submitReconciliation` 执行 patch schema + 白名单操作校验。任一失败在工具内返回结构化错误（不落正式 output），允许模型在同一会话内修正，单会话最多 3 次提交（超过返回 `E_TOOL_SUBMIT_LIMIT`，该 attempt 失败）。控制器不重复做同类校验，但在会话结束后校验 accepted output 的 `outputDigest` 与状态。
- 统一术语：**attempt（尝试） = 一次 dsh 会话调用**；单会话内工具拒绝不另计 attempt；会话超时/中断/取消或结束时未 accepted 记一次失败 attempt。
- 默认上限（配置可覆盖）：蓝图主任务/分组提案任务/全局合并任务各 3 attempts（1 初始 + 2 重试）；单元任务 3 attempts/单元；语义校对 2 attempts；结构重跑最多 `MAX_STRUCTURAL_RERUN_ROUNDS = 1` 轮，每个受影响 unit 在该轮最多 **1 次额外 attempt**（独立于初始 3 attempts，总上限 4）；已 accepted 的 unit 若被结构重跑再次成功，新的输出替换沿用同一 `unitId` 并更新 `outputDigest`。
- 超时：`taskTimeoutMs` 按任务类型配置（蓝图/分组/合并/单元/校对可分别设置）；超时由控制器 `interrupt` 当前会话并记 `E_TASK_TIMEOUT`；失败/超时保留工作区状态，支持从 `failed` 按 `lastError.stage` 恢复重试；未被修改且 `inputDigest`/`blueprintRevision` 一致的已 accepted 产物复用。
- 并发与单写者：控制器是 `run-state.json`/`status.json` 的唯一写者（单写者锁/租约）；单元会话并发数默认 2（可配置），各会话只写自己的 `output.json`（tmp+rename）并返回校验回执；任务文件 `task.json` 为不可变输入。
- 取消：用户取消时控制器中断所有活动会话，状态置 `cancelled`，保留已落盘 artifacts。

#### 错误码与 issue code

| 错误码 | 含义 | 是否保留现场 | 备注 |
|---|---|---|---|
| `E_BLUEPRINT_INVALID` | 蓝图 schema/B1–B10 校验在重试后仍失败（含分组/合并任务输出不合法） | 是 | 不进入确认/细化 |
| `E_BLUEPRINT_NOT_CONFIRMED` | 未确认蓝图试图启动 Phase 2 | 是 | 控制器防护 |
| `E_BLUEPRINT_AMENDMENT_REQUIRED` | 发现需要结构性蓝图修订 | 是 | 前端引导返回蓝图修改 |
| `E_UNIT_FAILED` | 单元任务重试耗尽/局部校验不可修复 | 是 | 列出失败 unitId 与错误 |
| `E_TOOL_SUBMIT_LIMIT` | 单会话工具提交超过 3 次 | 是 | 该 attempt 失败，可重试新会话 |
| `E_MANUAL_EVIDENCE_FORBIDDEN` | LLM 任务输出包含 `manual_confirmed` evidence / source | 是 | 工具校验器直接拒绝；仅人工编辑保存路径可注入 |
| `E_BLUEPRINT_GROUP_FAILED` | 分组提案任务重试耗尽 | 是 | 保留 facts/分组输入 |
| `E_MODEL_INVALID` | 最终 I1–I13 校验失败（结构重跑后仍失败） | 是 | 不写 `model.json`/不切换 current |
| `E_TASK_TIMEOUT` | 会话任务超时 | 是 | 支持恢复重试 |
| `E_STALE_SUBMISSION` | 陈旧/不匹配的提交 | 是 | 工具返回，不落盘 |
| `E_RUN_CANCELLED` | 用户取消 | 是 | 保留已完成 artifacts |
| `E_MODEL_SCHEMA_UNSUPPORTED` | 读取/保存/校验/发布 v1 或未知 schemaVersion | 是 | 前后端与 agent 统一；提示重建 |
| `E_BACKEND_UNAVAILABLE` | 后端接口不可用 | 是 | 可重试 |

服务端校验 issue code 对应 I1–I13 见 3.6；`ModelValidationVO.ok` 定义为 `errors == 0 && conflicts == 0`，`errors` 与 `conflict` 均阻断发布。

### 4.7 避免局部视角的机制汇总

1. **全局事实先行**：表族聚类、跨表键图、关系候选台账由确定性代码对整个选定表集合计算。
2. **单一全局蓝图**：实体编码/名称/类型/业务域/粒度、表处置、关系骨架、术语表只在蓝图定义一次；人工确认后冻结。
3. **单元按实体连通组切分，表归属唯一**：多实体共享表只归属一个单元；单元携带关系两端表/列/约束/注释上下文与全局术语。
4. **稳定 ID + 确定性合并 + 冲突集中裁决**：单元不能私造实体/域/改名；重复与冲突结构化暴露，不局部覆盖。
5. **全局语义校对 + 结构回派重跑**：语义一致性问题集中校对；结构/证据问题回派 owner unit 重跑而非 LLM 补丁。
6. **确定性门禁**：表台账、列台账、关系候选台账、引用与证据校验由代码执行，避免漏表/漏列/漏关系/重复/孤岛。

### 4.8 实施记录（已落地细节）

- 共享核心位于 `contracts/src/ontology/`（`@dataforge/contracts/ontology`），前端控制器与 dsh-agent 插件共用同一套事实抽取、蓝图校验、单元校验、合并编译、补丁应用与最终校验实现；后端 `BusinessModelV2Validator` 与之对齐。
- olist_ods 9 表端到端验证（真实 LLM `deepseek-flash`，预算熔断开启）：9 表 → 9 实体、56 属性（52 物理属性 + 4 业务派生属性）、9 关系（7 声明外键 + 2 邮编非外键业务关联）、5 业务域、5 非阻断开放问题；9 张表处置覆盖、52 列全部绑定/忽略；后端 v2 校验通过；单轮耗时约 102 秒，估算成本约 0.373 元（满足 ≤5 分钟 / ≤1 元约束）。
- **Token 消耗优化（已落地）**：
  1. 任务输入直接内联到用户提示词，取消 `onto_getTaskInput` 往返，减少一次完整 system/tools/上下文请求，同时规避大工具结果 spill；
  2. `enableReconciliation='auto'`：确定性编译无阻断/冲突/修订建议时跳过语义校对调用（本次 olist 仅 2 次 LLM 会话：蓝图 + 单元）；
  3. 压缩系统提示与输出契约，要求 `evidence.quote` 使用最短连续原文片段、definition 用简洁业务定义、省略空字段；
  4. dsh 插件对信封字段、openQuestions 的 target.kind/status/blocking、identityHints 缺失 tableAssetId、数值范围边界进行确定性归一化，避免模型因格式问题二次提交整份大 payload；
  5. 度量缺单位/unknown 的语义 openQuestion 由编译器统一补登（单元阶段不再要求 LLM 为说明性缺口追加问题），语义补丁无效时回退到合法的确定性合并模型。
  - 相比初版 E2E（183 秒 / 0.715 元），最终降至约 **102 秒 / 0.373 元**（成本约 -48%，耗时约 -44%）。
- **业务本体抽象收敛（已落地）**：
  1. `derivedAttributeHints`：Phase 0 从时间字段组合（下单→签收履约时长、是否按时送达、评价响应时长）与注释公式（`SUM(price + freight_value)` → 含运费商品GMV）确定性识别业务派生属性线索，单元/编译器强制落地为 `derived=true` 属性（不占列绑定，带推理/注释证据）；
  2. `identityHints` 正向过滤：编译器优先采用标明“稳定唯一标识/正确口径”的业务身份，过滤“非自然人/一单一号/不能用于统计自然人数”的行标识（olist `customer` 的 `identityAttributes` 收敛为仅 `customer_unique_id`）；
  3. 非外键业务关系：Phase 0 识别共享语义后缀列（如 `*_zip_code_prefix`）并生成 `relationshipHints`，蓝图/单元可据此建模，缺失时编译器确定性补充 `association + comment_inferred` 关系（客户/卖家邮编→地理参考，many_to_many，注明需按邮编去重）；
  4. 小分量单元按列预算合并为调度批次（降低调用数）、`declared_fk` 支持正向/反向（父→子可引用子表外键）、`classification` 允许 `declared_fk`、度量缺单位/unknown 由编译器补登非阻断 openQuestion。
- **图视图恢复（已落地）**：
  - 恢复原 `ModelingCanvas.tsx` / `ontologyEdgeRouting.ts` 与画布样式，新增 `modelingGraphAdapter.ts` 把 BusinessModel v2 投影为只读画布视图（实体类型映射、值域枚举展示、承载表、单向关系）并实现中心发散环布局；
  - 工作台默认「图视图」（可切「明细视图」）：9 节点/9 连线渲染正常、节点可拖拽并持久化到 layout、支持 hover/选中高亮、领域图例与中心概念标识；双击节点/连线或点击铅笔打开模型 JSON 编辑；E2E 新增画布高度/节点尺寸/节点与连线数量断言。

### 4.9 数据画像：OpenQuestion 数据优先解决（Phase 2.5）

在确定性合并/首次校验之后、语义校对之前，控制器对 `status=open` 的开放问题优先用真实数据回答（失败自动降级，不影响主流程）。

#### 查询规划 `contracts/src/ontology/profile/planner.ts`

- 输入：当前 `BusinessModel`、`DdlContext`、`FactBase`、`maxQueries`（默认 12，可通过 `maxProfileQueries` 配置）、方言配置（按数据源 `datasourceType` 推导引号与 `DATEDIFF` 支持）。
- 目标解析：优先使用 `OpenQuestion.target`；缺失或为 `model` 时按问题文本匹配属性 code/name、实体 code/name、列名做确定性推断。
- 意图分类：`value_domain` / `duration`（取整/节假日/自然日/空值/负值）/ `duplicate`（grain/identity/唯一/重复）/ `aggregation`（聚合/口径/是否按/去重/均分等）/ `unit`（单位/量纲）/ `relation`（关联/覆盖）。
- 只读聚合模板（仅返回统计指标，不返回原始明细行；仅 `SELECT`，标识符严格白名单+按方言加引号，单条失败不影响其他查询）：
  - `numeric_profile`：`row_count/non_null_count/distinct_count/min_value/max_value/avg_value/negative_count/zero_count`；
  - `value_profile` / `time_profile`：`row_count/non_null_count/distinct_count/min_value/max_value`；
  - `key_profile`：按单键或复合键分组统计 `row_count/distinct_key_count/duplicate_group_count/duplicate_row_count/max_duplicate_count`；
  - `duration_days` / `duration_hours`：派生属性按来源时间列计算 `incomplete_pair_count/negative_*_count/min/max/avg`（`DATEDIFF` 或小时差/3600，方言不支持则跳过）；
  - `relation_profile`：按关系 binding 两侧去重键做 LEFT JOIN，统计 `child_distinct_key_count/unmatched_key_count`；
  - `geo_profile`（问题涉及坐标/离散/空间时）：邮编去重数与经纬度 min/max/avg。
- 同一模板+表列/键/关系的查询自动共享并合并 `questionIds`；超过 `maxQueries` 的问题记入 `skipped`；生成结果写入 `data-profile-plan.json`。

#### 查询执行 `services/dataProfileRunner.ts`（前端渲染进程）

- 通过 `fetchAllDataSources` 按 `context.datasourceId` 解析数据源名与类型，`getEngineTypeByDatasourceType` 推导引擎；
- 逐条调用平台执行接口 `executeCode`（`codeType=sql`，`datasources=[datasourceName]`），若 `status=RUNNING` 则 `pollUntilComplete`；解析 `columns/rows`（或 `resultData`）首行指标为数值/文本；
- 每条查询独立超时（默认 20 秒）、并发默认 2；无数据源、无权限、SQL 失败或超时均返回 `{ok:false,error}` 并降级，不阻断建模。

#### 结果处置 `contracts/src/ontology/profile/resolver.ts`

- 成功查询结果生成 `data_profile` 证据（`profileId/template/sql/datasource/table/column/executionId/executedAt/rowCount/metrics`）写入问题与目标对象（属性/实体/关系；属性证据按绑定列过滤，避免越界归属）。
- **事实型问题自动 `resolved` 并更新模型**：
  1. 度量单位/量纲问题：数值分布为离散、无负值、取值有界且语义为评分/等级时，更新属性 `semanticType=score`、无量纲（清空 `unit`），附加 `data_profile` 证据与 caveat；
  2. 派生时长问题：依据空值/负值/最小-最大-均值给出默认自然日取整口径（`DATEDIFF` 整天、空值不参与、负值过滤、聚合建议 avg/non_additive），写 caveat 与证据；
  3. 重复/粒度/唯一性问题：键画像证实重复时明确“键非唯一、默认按该键去重（DISTINCT）后关联/汇总”，无重复时确认唯一粒度；`identity` 类可补充 `identityAttributes`；
  4. 关系覆盖问题：`unmatched_key_count=0` 确认覆盖完整（目标键重复时提示默认去重关联）；存在未匹配时保留 open 并建议确认 `optional`/清洗；
  5. 值域/观测范围问题：记录观测 min~max/distinct/空值率并关闭事实部分（提示业务枚举完整性仍可复核）。
- **口径型问题保留人工确认**：聚合/可加性/是否按订单去重、关系去重策略、无法由数据判定的单位等保持 `status=open`，写入 `recommendation`（含统计指标与建议口径）与 `data_profile` 证据；`open` 状态禁止填 `resolution` 的约束不变。
- 对同分类、同意图、同 target（无 target 时问题文本 bigram 相似度 ≥0.65）的重复问题进行合并：保留首条 id，合并证据/建议/解决说明；若被合并问题被 `relationLedger.openQuestionCandidates` 引用则级联替换；不合并不同 `relation_candidate`；重算 `meta.stats`。
- 所有查询均失败时不修改模型（严格降级）；回写后的模型重新执行 `validateModel`（允许 `data_profile`），若校验不通过或阻断错误增加则回退画像前模型。

#### 控制器、工作台与后端

- `ontologyModelingAgent.ts` 支持 `enableDataProfile`（默认 `auto`）、`maxProfileQueries`、`dataProfileTimeoutMs`、`dataProfileConcurrency`；Phase 2.5 写 `data-profile-plan.json`、`data-profile.json`，run-state 增加 `profiling` 状态，日志输出查询成功/解决/剩余问题数，`report.json` 增加 `dataProfile` 摘要；
- 语义校对以画像后的模型为基模型，补丁应用后仍保留 `data_profile` 证据；
- 工作台开放问题表展示状态/解决说明、`recommendation` 与 `data_profile` 模板摘要；属性语义类型展示“评分”；
- 后端 `BusinessModelV2Validator` 同步支持 `score` 语义类型（measure 允许 `amount/quantity/rate/score/other`，`score` 不要求 unit）、`data_profile` 证据校验与 `openQuestion.recommendation` 校验。
- 验证记录（olist_ods 9 表真实 E2E）：最新一轮耗时约 99 秒、估算成本约 0.356 元（满足 ≤5 分钟 / ≤1 元）；开放问题 3 个全部带 `data_profile` 证据（1 个事实型自动 `resolved`、2 个口径型附 `recommendation`），评分语义 `score` 1 个，后端 v2 校验通过。

---

## 5. 工作区、工具与端到端契约

### 5.1 工作区协议（run 隔离）

```text
<workspace>/.vds/onto/
  current.json                    当前生效运行指针 { pointerSchemaVersion: "onto-workspace/v1", runId, modelKey, committedAt }
  runs/
    <runId>/
      run.json                    本轮输入（modelKey、ddlDigest、databaseName、instruction、selectedTableIds、createdAt）
      facts.json                  Phase 0 FactBase
      blueprint.input.json        蓝图/分组/合并任务输入
      blueprint.output.json       LLM 原始蓝图提交
      blueprint.json              Phase 1 确认蓝图（revision/status）
      run-state.json              控制器状态机/attempts/errors/tasks
      revisions/<oldRevision>/... 解锁蓝图时的旧 units/blueprint 归档
      units/<unitId>/input.json
      units/<unitId>/task.json    不可变任务上下文（runId/taskType/unitId/blueprintRevision/inputDigest）
      units/<unitId>/output.json
      units/<unitId>/status.json
      data-profile-plan.json      Phase 2.5 只读聚合查询计划
      data-profile.json           Phase 2.5 查询结果/数据画像摘要（失败也记录，不阻断）
      reconciliation.patch.json   Phase 3 补丁
      model.json                  最终 BusinessModel v2（仅校验通过后存在）
      report.json                 构建报告（含校验结果/统计/台账/重试计数）
  archive/                        历史 run（保留最近 N 份，默认 N=5，可配置）
```

- **每次运行目录独立**：不清理或覆写旧 run；成功编译且校验通过后，控制器先用 tmp+rename 完整写入 `model.json`/`report.json`，再原子更新 `current.json`。失败 run 只留存在自己的目录，`current.json` 仍指向旧成功 run；前端读取 `current.json` → `runs/<runId>/model.json`，不会读到半成品。依赖 `theia-fs-bridge` 提供原子 `rename`（W1 需确认/补充 bridge 能力；若不支持 fsync，至少保证 tmp 写完整 + rename）。
- **`current.json` 语义**：`pointerSchemaVersion` 为指针文件格式版本 `onto-workspace/v1`；模型版本在 `runs/<runId>/model.json` 的 `schemaVersion`。`current.json` 只指向 Agent 生成成功的 run；**人工编辑不修改 run 的不可变 `model.json`**，而是写入后端建模记录草稿与本地 v2 草稿；页面打开时：若后端草稿存在且已编辑，以草稿作为可编辑模型，同时可读取最新 run 的 `report.json`/蓝图做参考；重新生成 Agent 时新建 run，完成后通过用户确认覆盖后端草稿（覆盖前提示）。
- **每单元会话使用不可变任务文件**：`units/<unitId>/input.json` 与 `task.json`（含 runId/unitId/blueprintRevision/inputDigest）；不共享可变的 `run.json` 作为多会话入口。插件提交工具按当前会话绑定任务校验键；**控制器是 `run-state.json`/`status.json` 的唯一写者**，插件只写 `output.json`（原子写）并返回 `{accepted, outputDigest, validation}`。
- **旧结果隔离**：`runId` 每次新建；新 run 不复用旧 run 的 unit/blueprint/model 文件；旧成功 run 在 `archive/` 保留可回溯（默认保留 5 份）。
- **前端读取**：`ontologyModelingAgent.ts` 删除旧 `${modelKey}.model.json` 读取协议，改为读取 `current.json` → `runs/<runId>/model.json`；草稿保存/人工编辑走现有后端记录保存接口。

### 5.2 `dsh-agent` 插件与任务工具

- preset `dataforge-onto` / 身份 `onto-agent` 保留；工具链替换为任务提交工具（每个会话只允许调用对应工具）：

| 工具 | 作用 |
|---|---|
| `onto_submitBlueprint` | 提交 Phase 1 全局蓝图或分组提案/全局合并结果；执行 schema + B1–B10（含证据/候选台账校验）；按会话 task.json 校验任务键与 blueprintRevision；通过后只写 `output` 对应产物（由控制器决定落盘与状态），返回 `{accepted, outputDigest, validation}` |
| `onto_submitUnit` | 提交 Phase 2 单元输出；执行 schema、columnScope 覆盖、I2（局部）/I3/I5/I6/I7/I8（本地）/I10（局部）/I13 局部提示；通过后只原子写 `units/<unitId>/output.json`，返回 `{accepted, outputDigest, validation}` |
| `onto_submitReconciliation` | 提交 Phase 3 补丁；执行 patch schema 与白名单操作校验（含证据/级联禁止项）；通过后只原子写 `reconciliation.patch.json`，返回 `{accepted, outputDigest, validation}`，由控制器应用 |

- 确定性模块统一从 `@dataforge/contracts/ontology` 引入，不在 dsh-agent 维护第二份规则。模块文件调整：
  - **删除/替换**：`dsh-agent/src/core/onto/` 下的 `context-completion.ts`、`semantic-seeds.ts`、`stages.ts`、`stage-context.ts`、`merge.ts`、`modeling-contract.ts`、`semantic-signals.ts`、`existing.ts`、`quality-audit.ts`、`validate.ts`、`model-spec.ts`、`run-context.ts`、`model-store.ts`、`ddl-evidence.ts`、`semantic-signals.ts`；
  - **保留/复用**：`dsh-agent/src/core/onto/table-convention.ts` 的 `parseTableName` 等纯函数**迁入 `contracts/src/ontology/facts/table-name.ts`**，dsh-agent 只保留 re-export wrapper（避免 contracts 反向依赖 dsh-agent）；`context-source.ts` 保留 DdlContext 懒加载适配新 run 输入；
  - 新增 `dsh-agent/src/plugins/df-onto-mode/index.ts` 任务级提示与 3 个提交工具、以及任务上下文/会话绑定辅助。
- 系统提示按任务类型分离（蓝图、分组提案、全局合并、单元细化、语义校对），明确禁止模型自行划分/跳过/编造证据；每类任务输出必须符合 contracts JSON Schema。

### 5.3 `theia-ext` 前端改动

- **共享依赖**：使用 `@dataforge/contracts/ontology` 的类型、schema、确定性校验器/合并器/编译器（纯 TS 可运行于渲染进程），不直接 import dsh-agent Node 模块；workspace 读写通过 `theia-fs-bridge`。
- **API 层** `api/ontologyModeling.ts`：以 BusinessModel v2 / Blueprint v2 类型替换旧 `ModelSpec`；`BusinessOntologyRecord` 增加 `schemaVersion` 展示字段；记录 `ontologyJson` 类型为 v2；旧类型删除。
- **控制器** `services/ontologyModelingAgent.ts`：
  - 新建 run：写 `runs/<runId>/run.json` → 执行 Phase 0 facts（contracts）→ 启动蓝图任务会话 → 校验蓝图 → 进入 `awaiting_confirmation`；合并首次校验后执行 Phase 2.5 数据画像（规划→只读执行→处置，写 `data-profile-plan.json`/`data-profile.json`，失败降级）；
  - 蓝图确认：接收前端确认/编辑结果 → contracts validator 校验 → 原子写 blueprint（confirmed）→ 规划单元 → 并发（默认 2，配置可调）启动单元会话 → 合并 → 数据画像（Phase 2.5）→ 语义校对会话 → 补丁应用 → 最终校验 → 写 `model.json`/`report.json` → 原子切换 `current.json`；
  - 历史遗留读取 `readFinalResult` 改为读 `current.json`；日志/进度按 Phase/Unit 事件回传；失败展示错误码与可重试步骤；支持取消与从状态恢复（`run-state.status` 与 `lastError.stage`）。
  - 人工编辑保存：写入后端草稿（`saveDraft`，v2）与本地草稿；不覆写 runs/<runId>/model.json；重新生成前提示将重建草稿。人工确认值域/单位/定义时由前端编辑保存路径注入 `manual_confirmed` 证据（`confirmedBy` 当前登录用户、`confirmedAt` 当前时间），LLM 任务输出不得生成 manual 证据。
- **模型工具层** `ontologyModelSpec.ts`：删除 `convergeModelSpec`、`modelFromContext`、`entityFromTable`、`addMissingEntitiesFromContext`、旧 `terms`/`entityNature`/`derivationKind`/`enumIndividuals` 逻辑；提供 v2 归一化、编码、布局（布局 key 使用实体 `code`）、表台账/证据索引辅助。
- **工作台 UI**：
  - 新增蓝图确认视图/编辑表单（字段覆盖 4.3 人工确认允许编辑的全部蓝图字段），校验错误即时展示；
  - `ModelingWorkspace.tsx` 删除旧三阶段 `completedStagesOf`/`nextStageIndex`/自动按表补实体（`draftFromTables` 等）逻辑与文案；阶段进度改为 Phase/Unit 进度；
  - `ModelingInspector/ModelingEditModal/ModelingRelationTable/ModelingReportView` 适配 v2：实体/属性（role/semanticType/unit/aggregation/additivity/valueDomain/caveats/evidence）、单一规范关系、表映射与忽略列/关系候选台账/开放问题/证据展示；
  - 本地草稿 key 升级为 `ontology-modeling:v2:draft:`；旧 v1 草稿不读取、不迁移（可提示失效）；蓝图确认状态与运行状态以 run 文件为准，刷新可恢复。
- `scripts/e2e-onto-agent.mjs`：更新为 Phase 0 → 蓝图确认（含一次编辑/确认）→ 细化 → 数据画像 → 校对 → 保存/校验流程，断言新 UI 与 v2 模型字段，以及 `data_profile` 证据/已解决开放问题/后端校验通过。

### 5.4 `dataforge-server` 后端改动

后端现网存在大量硬依赖 v1 的写入/校验/投影/下游读取代码，需整体适配（不做旧数据兼容）：

| 模块 | 改造内容 |
|---|---|
| `BusinessOntologyRecord` / `BusinessOntologyRecordService` | 记录增加 `schemaVersion` 读取视图与 `modelStatus: draft \| online \| archived`；逐接口矩阵见下方；新增 `archive` 接口；v2 新建模型使用独立 `modelKey` 方案（`bm2_<tableMd5>`，不与旧 `mk_` 冲突），同表集合旧 v1 记录不覆盖、仅提示重建；`saveDraft` 不继承跨 schema/v1 的 `assetMapJson`；`validate/publish` 调用 v2 校验器时显式传入 `modelKey` 与 `contextJson(record.tableJson)`；`ok` 口径修正为 `errors==0 && conflicts==0`；v1 记录的 assetMap/草稿数据永不写入 v2 记录。 |
| `ModelValidationService`（重写） | 签名扩展为 `validate(String modelKey, JsonNode spec, JsonNode contextJson, Long actor)`（同步 `ModelValidationPort`/调用方），用于 I12 比对 `meta.modelKey` 与当前记录 key，并校验 `meta.sourceDigest == context.digest`、`meta.blueprintRevision` 为正整数；实现 I1–I13 与 `meta.stats`/`meta.relationLedger`/`meta.tableLedger` 重算、证据矩阵+归属相关性、关系推导算法、候选台账覆盖；issue code 对应 3.6；支持 `score` 语义类型（measure 允许 `amount/quantity/rate/score/other`）、`data_profile` 证据与 `openQuestion.recommendation` 校验；删除旧 V1–V13 中绑定 v1 契约的规则；发布前必须调用同一校验并通过（`ok` 同时计入 error 与 conflict）。 |
| DTO 层 | `BusinessEntitySaveDTO`、`BusinessEntityAttributeDTO`、`BusinessDomainSaveDTO`、`BusinessRelationSaveDTO`、`BusinessRelationEvidenceDTO` 升级为 v2 payload：实体新增 `entityKind/definition/aliases/grain/identityAttributes/caveats/evidence`；属性新增 `semanticType/unit/aggregation/additivity/derived/definition/aliases/caveats/evidence/fieldBindings[]`；关系新增 `relationKind/fromRole/toRole/definition/bindings[]/evidence`；**Domain 新增 `definition/aliases` 并同步 `BusinessDomainWriter`**；`naturalKey` 字段废弃，不再由 v2 payload 输出/读取（下游改读 `identityAttributes`/`fieldBindings`）。 |
| `ModelingApplyService` / `BusinessWriteService` | `applySpec` 增加 `modelKey` 参数（及 `archive` 清理入口）；支持派生属性与 `fieldBindings[]`、多实体承载表（重写 `existingIndex`/`codeByTableConflict` 一表一实体假设）；`ATTRIBUTE_ROLES` 改 v2 词表；关系写入单条规范关系 + bindings，不写 `inverseOf`；忽略表/列不物化；按 3.8 命名空间资产 ID（`bent2/brel2/bdom2:<modelKey>:<code>`）与 assetMap 新增/更新/删除/归档清理，禁止触碰 v1 或其他模型资产；发布流程：校验 → 活跃 v2 重叠检查 → 事务内/分阶段原子写入并切换 assetMap（部分失败回滚，不遗留半套资产）→ 清理本命名空间移除资产；重复发布同内容返回 changed=false 幂等；`archive` 触发本命名空间资产 tombstone/deprecated 并更新 modelStatus=archived。 |
| `BusinessEntityRelationWriter` / `BusinessDomainWriter` | `validateEntity`/`validateRelation`/`relationPayload` 改为 v2 校验与 payload：接收 `modelKey` 并生成/校验 `bent2/brel2/bdom2` 前缀资产 ID，校验 payload 的 `*AssetId` 与业务编码一致；允许派生属性无 `sourceFieldId`、校验 `fieldBindings` 表列归属与实体映射、校验 v2 枚举/值域/证据/绑定；移除旧 `sourceFieldId` 必填/`inverseOf` 成对/旧 role/naturalKey 词表校验；Domain 增加 `definition/aliases` 与 `domainAssetId`。 |
| `FieldValueDomains` / `BusinessEntityContractValidator` | 按 v2 ValueDomain 重写（`values/range(kind/includeMin/includeMax)/source(ddl_comment/dictionary_table/manual_confirmed)/sourceRef/confirmed`）；`unit` 移到属性顶层，**payload 中移除 valueDomain.unit 旧字段**；移除旧 `ddl_declared/agent_declared/data_profile` 与旧 allowedValues/allowedRange/observedRange 硬约束；契约校验读取 `fieldBindings` 与 v2 枚举。 |
| 校验/投影/公理/推理链 | `BusinessAxiomValidator`（移除/改写 `inverseOf` 成对强制与端点互换，改为单关系方向语义校验）、`NestedReferenceValidator`（改 `fieldBindings`/单关系）、`BusinessSchemaBuilder`（sourceFieldId→fieldBindings、naturalKey→identityAttributes、移除 inverseOf）、`PublishProjectionService`（OWL 不再依赖 `inverseOf`，按方向/基数投影或派生）、`SemanticModelValidator`、`ClasspathSnapshotConstraintValidator`、`QaReleaseCatalogBuilder`、`MetricResolver`、`JenaTdb2ReasoningEngine`（`df:representedBy`/字段绑定适配），以及 SQL 本体守卫/意图分析读取路径（**W8 启动前必须产出实际消费类清单**，逐个适配 `fieldBindings[]`、单关系 cardinality、v2 语义字段；已知审计点包括上述类与 data-agent 问数目录构建器）。 |
| 词表与 release | 新增 ontology release 版本（在 `src/main/resources/ontology/release/` 新增目录），定义 v2 vocabulary：`entityKinds(subject/event/reference/detail/aggregate)`、`attributeRoles(key/dimension/measure)`、`semanticTypes`、`aggregations`、`additivities`、`relationKinds`、`evidenceTypes`、`tableRoles`、`ignoredReasons` 等；更新 `ontology.ttl` 与 server fallback 词表；v2 校验/写入不再使用 v1 词表值。 |
| `DdlContextService` / `TableContextController` | 接口契约不变（选定表集合仍为 `tables`）；文档同步说明外部 `referencedTables` 不用于关系绑定；此服务无需 DDL/元数据抽取改造。 |

**记录接口 v1/v2 行为矩阵**：

| 接口 | 遇到 v1 记录（`schemaVersion != business-model/v2`） | v2 新建/重建路径 |
|---|---|---|
| `list` | 返回记录并带 `schemaVersion="model-spec/v1"`/`legacy=true`，前端只读展示、禁用编辑/校验/上线 | 同时返回 v2 记录（`bm2_` modelKey） |
| `get` | 返回记录（含 `schemaVersion`）+ 前端只读提示；不抛错以便展示 | 正常返回 v2 |
| `overlaps` | 忽略 v1 记录（不参与重叠/合并） | 仅检查活跃 v2 模型；只返回可合并的重叠 v2 模型清单 |
| `open`（按 tableMd5 命中 v1） | 返回 `E_MODEL_SCHEMA_UNSUPPORTED` + `legacyModelKey` 提示；不修改 v1 记录 | 新增显式创建路径：`POST /api/ontology/v2/modeling/models/open` 额外参数 `createV2=true`（或新增 `POST /models`）以同 `tableJson` 创建 `modelKey="bm2_<tableMd5>"` 的 v2 记录；同表集合再次打开 v2 记录直接返回该 v2 记录 |
| `saveDraft` | `E_MODEL_SCHEMA_UNSUPPORTED` | 正常保存 v2 草稿；人工编辑路径注入 `manual_confirmed` 证据（`confirmedBy/confirmedAt`）；不继承 v1 assetMap/内容 |
| `validate` | `E_MODEL_SCHEMA_UNSUPPORTED` | 执行 v2 I1–I13 校验（入参 `modelKey`；人工编辑保存可含 manual 证据，LLM 工具输出禁止 manual 证据） |
| `publish` | `E_MODEL_SCHEMA_UNSUPPORTED` | 校验 + 活跃 v2 重叠检查 + 原子物化/清理 + 更新 assetMap |
| `archive`（新增 `POST /models/{modelKey}/archive`） | 拒绝（v1 只读） | 仅允许 v2 `online` 记录归档：置 `modelStatus=archived`、tombstone/deprecate 本命名空间资产、释放表占用；归档后记录只读，可被 `get/list` 读取，不参与 `overlaps`/发布重叠检查与下游活跃读取 |

**资产命名空间与版本并存**：v2 物化资产 ID 按 3.8 使用 `bent2:<modelKey>:<entityCode>` / `brel2:...` / `bdom2:...`，与 v1 `bent:`/`brelation:`/`bdomain:` 完全隔离；v2 发布/清理只操作自身命名空间与 assetMap，不读取/修改/删除 v1 资产或其他 v2 模型资产。下游 v2 读取路径只消费 v2 命名空间资产（并可按发布版读取），v1 资产保留只读；开发环境升级时通过运维清理旧 v1 发布基线（不在代码内自动删除）。同一物理表的重叠 v2 模型发布前必须归档/下线其他模型（overlaps 检查阻断）。

---

## 6. Olist 快照示例：DDL 事实 → v2 模型表达

| DDL 事实（真实快照） | 旧模型结果 | 新模型表达 |
|---|---|---|
| `customer_id` 一单一号、不能统计自然人；`customer_unique_id` 是稳定唯一标识/复购率与 CLV 正确口径 | 两个普通描述属性 | `customer` 实体 `identityAttributes=["customer_unique_id"]`；`customer_id` 带 caveat 与 `ddl_comment` 证据；`identityHints` 来自注释 |
| `olist_order_items` 表注释“每单每商品一行；GMV 核心” | grain 被改写为“每一行由 PK 标识” | `order_item` 实体 `grain="每单每商品一行"` + `TableMapping.rowGrain` 保留注释粒度 + 证据 |
| `price` 注释含“商品价格（度量）”、单位 BRL、注释范围 0.85~6735（`kind=comment_mentioned`）、公式 `SUM(price)` / `SUM(price + freight_value)`、分摊说明 | 仅名称 + 机械 measure | `role=measure`、`semanticType=amount`、`unit=BRL`（注释 quote 含 BRL）、`aggregation=sum`、`additivity=additive`、`definition`、`caveats`、`valueDomain.range(kind=comment_mentioned)`，完整证据 |
| `payment_type` 注释：取值 credit_card/boleto/voucher/debit_card/not_defined 及中文标签、用途“支付偏好与转化分析” | 值列表+标签，丢弃用途 | `valueDomain.values`（含 label）+ 属性 `definition`/`caveats` 保留用途语义与证据 |
| `order_status` 注释：8 个状态值+标签+“未送达订单的配送时间字段常为 NULL” | 值列表，丢弃说明 | `semanticType=status`、值域含 `terminal` 标记、caveats 保留 NULL 说明、证据 quote 完整 |
| `order_purchase_timestamp` / `order_approved_at` / `order_delivered_customer_date` / `order_estimated_delivery_date` | 普通时间描述属性 | 时间维度属性保留业务定义（下单/支付批准/客户签收/预计送达）与证据 |
| `olist_customers` 维度表、`olist_orders` 订单主表、`olist_order_items` 明细事实表、`olist_order_payments` 支付事实表 | 按 tableKind/命名粗略分类 | 实体 kind=subject/event/detail/event + table role 明确；关系带 `fromRole/toRole`、`kind`、binding 证据 |
| `olist_geolocation` 无唯一键、每邮编坐标点一行、经纬度/城市/州 | 无主键实体、字段全属性 | `subject`/`reference` 实体，`grain` 保留“每邮编坐标点一行”，州/城市标 `semanticType=geo`，不强行 `identityAttributes` |
| ods/dwd 同主题表、dws 汇总表、tmp 备份表（若存在） | 每表一实体；汇总表普通实体；tmp 被建模 | ods/dwd 同实体多 carrier 映射；dws 映射 `kind=aggregate`（grain+度量）；tmp 表 `role=ignored`；同主题表在实体连通组内一次处理 |

---

## 7. 实施拆分

| 工作包 | 内容 | 依赖 |
|---|---|---|
| **W1 共享契约与 Schema** | `@dataforge/contracts/ontology`：types、JSON Schema（model/blueprint/unit-input/unit-output/patch/facts/report/run-state/status/task/error）、共享纯函数（code 正则、列名/quote 归一化、关系签名/推导、candidateId 生成、isAggregateCandidate 谓词、inputDigest canonical JSON）；共享完整可校验 fixture 与 TS/Java 对拍用例规范（CI 强制 fixture 通过 schema+I1–I13+B1–B10） | 无 |
| **W2 事实抽取器** | `contracts/src/ontology/facts/*`：注释结构化解析、表族聚类、键图、关系候选台账、质量信号、紧凑目录；确定性排序约定；单测覆盖真实注释样例 | W1 |
| **W3 蓝图引擎与确认** | 蓝图校验 B1–B10、分组提案/全局合并流程、蓝图编辑/确认/解锁 revision 生命周期、前端蓝图确认视图与表单（复用 contracts validator） | W1, W2 |
| **W4 单元细化与合并** | 实体连通组单元规划、超预算表/列批次拆分、关系两端上下文组装、单元局部校验、`onto_submitUnit` 工具与提示词、确定性合并/冲突/关系候选覆盖 | W2, W3 |
| **W5 校对、重试与编译** | 状态机 `run-state`/`status` 持久化、语义校对补丁白名单与确定性应用、结构问题回派重跑、I1–I13 最终校验、报告生成、run 隔离与 `current.json` 原子切换 | W4 |
| **W6 前端工作台适配** | API v2 类型、控制器流水线、workspace 协议（current.json/runs）、蓝图确认 UI、画布/检查器/报告/关系表/编辑弹窗 v2 化、表/列/关系台账与证据/开放问题展示、旧逻辑删除与草稿 key 升级 | W1, W3, W5 |
| **W7 后端记录与校验适配** | 记录 schemaVersion/modelStatus/归档接口/v1 接口矩阵/v2 新建 `bm2_` modelKey 路径、`ModelValidationService.validate(modelKey,...)` v2（I1–I13 + ledger/tableLedger 重算）、DTO/Writer（含 Domain `definition/aliases`、`identityAttributes`/`fieldBindings`、命名空间 assetId、`manual_confirmed` 人工路径注入）适配、`ModelingApplyService.applySpec(modelKey,...)` 命名空间物化/原子发布/清理/归档/重叠阻断、`FieldValueDomains` 改造、词表 release 与 fallback | W1 |
| **W8 后端下游链路适配** | 输出实际消费类清单并适配 `BusinessAxiomValidator`/`NestedReferenceValidator`/`BusinessSchemaBuilder`/`PublishProjectionService`/`SemanticModelValidator`/`ClasspathSnapshotConstraintValidator`/`QaReleaseCatalogBuilder`/`MetricResolver`/`JenaTdb2ReasoningEngine`/SQL 守卫与意图分析读取 v2 payload（fieldBindings、identityAttributes、单关系、v2 ValueDomain、命名空间资产 ID、active 模型过滤） | W7 |
| **W9 测试与验收** | 单元/集成/契约对拍/真实快照/大表集 fixture/e2e 脚本更新；负例、并发、恢复、旧记录拒绝等验收 | W2–W8 |

---

## 8. 测试与验收标准

### 8.1 单元/集成测试

- **事实抽取**：覆盖真实 olist 注释样例——身份/反例（`customer_id` vs `customer_unique_id`）、枚举及标签（`payment_type`、`order_status`）、单位和范围/公式（`price`、`freight_value`）、粒度句（`olist_order_items`）、归属句（`该笔支付所属订单`）、时间语义、`state` 地理歧义、无主键表（`olist_geolocation`）；断言结构化结果与原文 quote 可回查（完整原文，不能有省略号）。
- **表族/键图/候选台账**：ods/dwd 同主题表聚类；跨层同主题关系候选合并；dws 汇总候选识别；同名稳定列候选仅在目标端 PK/唯一键时成立；复合键/自关联/外部目标候选；重复运行 facts 深度相等（确定性排序、无时间戳）。
- **校验器（TS/Java 对拍）**：I1–I13 全量正反用例，包含：漏表/漏列/重复绑定/忽略无理由（I1–I3）；空壳实体/全列忽略/重复域内名称（I4）；非派生无绑定、派生缺证据、主键忽略无 note、复合主键、measure 缺 aggregation/additivity/unknown openQuestion（I5）；空 quote、省略号 quote、错误列、错误约束、伪装证据类型（I6）；值域 code/label/范围在 quote 中不成立、dictionary_table sourceRef 非 reference 表、manual_confirmed 无 confirmed（I7）；关系列错/表归属错/复合 FK/多绑定 cardinality 一致与冲突/自关联/join_key 无唯一键/无 binding 无证据/重复签名（I8/I10）；aggregate 规则（I9）；blocking openQuestions/acceptedRisk（I11）；schemaVersion（I12）；声明外键候选未覆盖（I13）；meta.stats 不一致。
- **流水线与状态**：蓝图失败重试、分组提案/全局合并、蓝图编辑确认/解锁 revision 失效、单元并发提交/重复提交幂等/陈旧提交、超时/取消/恢复、结构问题回派重跑一次、语义补丁白名单/原子/幂等/拒绝结构性 amendment、失败不覆盖 current。
- **多实体共享表/宽表拆分**：共享表只归属一个单元，列台账恰好一次；超宽表单表按列块拆分、columnScope 互斥并集、跨批次同属性一致合并/冲突；identityAttributes 仅主批次提交。
- **关系上下文与候选台账**：跨 unit 关系 owner 输入包含双方表/列/字段 id/约束/注释（包括非 candidate 关系）；I13 覆盖校验；后端按规范重算 candidateId 与台账（非法/重复/未知 candidateId、缺失 openQuestion、ignored/openQuestion 互斥）与 TS 校验器一致。
- **完整 fixture 自校验**：W1 提供的每个 JSON fixture（model/blueprint/unit-input/unit-output/patch/run-state/status/facts）必须通过自身 JSON Schema；模型/蓝图 fixture 必须通过 B1–B10 与 I1–I13（CI 强制）。
- **证据归属相关性**：实体证据引用非本实体承载表、属性证据借用其他属性/列、关系证据引用无关约束/表、值域证据缺少 code/label/边界引用均被拒绝。
- **I13/开放问题与冻结**：OpenQuestion 局部 id 并行冲突重编号与引用级联；Phase 3 拒绝结构性操作/`bindings` 修改；蓝图解锁归档与 attempt 清理。
- **数据画像**：规划器仅生成只读聚合 SELECT、受 `maxQueries` 限制、共享同列查询、标识符安全引用；事实型问题（评分单位→`score`、派生时长默认口径、键重复/唯一性、关系覆盖、观测范围）自动 `resolved` 并更新模型/证据/caveat；口径型问题保留 `open` 并附 `recommendation`+`data_profile` 证据；重复问题合并且 ledger 引用级联；查询失败严格降级模型不变；LLM 输出含 `data_profile` 被拒绝（`E_DATA_PROFILE_FORBIDDEN`）。
- **共享表与 aggregate 边界**：多实体共享表一个单元处理、列归属唯一；只由共享表承载的实体不足可独占列时的提示/失败；aggregate 仅派生 measure 场景；汇总候选被忽略/carrier 的证据校验。
- **后端隔离/发布/归档**：v1/v2 资产命名空间隔离（互不读写/删除）；v2 重复发布幂等与移除资产清理；重叠 v2 模型发布阻断、archive 后释放占用并可再发布；记录接口 v1/v2 行为矩阵（list/get/overlaps/open createV2/saveDraft/validate/publish/archive）；`manual_confirmed` 仅人工保存路径可写入、LLM 工具输出被拒。
- **I13/汇总候选台账与真实后端枚举**：使用真实 `DdlContext`（含 `confidence=verified/declared/unknown`）生成 golden fixture；confidence 不影响 `declared_fk` 候选生成；内部候选 → ignored/openQuestion 归属互斥；`isAggregateCandidate` 谓词与 `carrierOverrides` 校验。
- **状态机与任务幂等**：统一 error schema（stage/taskId/retryable）、`lastError` 恢复、`taskId` 规则、`(runId,taskId,inputDigest)` 幂等、分组/合并/单元重复与陈旧提交、工具提交超限。

### 8.2 场景验收

1. **Olist 快照（9 表）**：主体事实符合第 6 节；表/列/声明外键候选台账 100% 覆盖；度量单位/聚合/证据完整；`customer_unique_id` 业务身份与 `customer_id` caveat 保留；无重复实体/关系；开放问题优先经真实只读聚合查询处置（事实型自动解决并写入 `data_profile` 证据，口径型附数据建议保留确认），查询失败可降级，整体仍满足单轮 ≤5 分钟 / ≤1 元。
2. **跨层与汇总 fixture（ods/dwd/dws + tmp 表）**：ods/dwd 同实体多 carrier；dws 为 `kind=aggregate`（grain、measure、aggregation/additivity）；tmp 为 `ignored`；汇总候选未被忽略；无重复概念/关系。
3. **大表集 fixture（≥200 表、多域）**：分组提案 + 全局合并产出单一全局蓝图；同域重名/重复实体为 0；关系端点闭合；声明外键候选覆盖完整；表/列台账完备；重复运行 facts 一致、mock LLM 下流程与产物确定性一致。
4. **证据/值域/开放问题负例**：任何伪造 quote、枚举值、范围、单位、约束名被拒绝；blocking 未解决阻断 finalize；accepted_risk 记录完整。
5. **三端契约**：共享 fixture 在 TS 校验器与 Java 校验器产生相同 `ok` 与 issue code 集合；v2 模型保存/校验/发布/上线成功；SQL 守卫/语义解析/QA catalog/Metric resolver/推理引擎读取 v2 payload 通过 smoke；旧 v1 记录在 open/validate/saveDraft/publish 均返回 `E_MODEL_SCHEMA_UNSUPPORTED`，可基于同表集合新建 v2 记录，旧 v1 资产不被 v2 发布清理/覆盖，v2 再次发布可清理自身移除资产。
6. **前端验收**：蓝图确认节点可查看/编辑/校验/确认；未确认不能进入细化；Phase/Unit 进度、日志、表/列/关系台账、忽略列、证据、openQuestions 可见；刷新可恢复当前 run；人工编辑后保存/校验/上线链路通过；旧 v1 本地草稿/记录被明确拒绝/提示。

---

## 9. 非目标与后续扩展

- 不迁移旧 v1 模型记录、本地草稿、已发布 v1 资产 payload；不提供双读/双写兼容。
- 不做原始明细行抽样/落库；数据画像仅执行受限的只读聚合统计查询用于开放问题处置，不替代业务口径的人工确认，也不自动把观测统计写入 `ValueDomain`（值域仍以注释/字典/人工确认为来源）。
- 不在模型内重复维护 Concept/SemanticBinding/Metric/MetricIntentPolicy；后续由治理层基于 v2 产物物化。
- 不实现跨模型合并与自动增量更新已有 v2 模型；重跑全量重建。
- 不引入独立 BusinessProcess 对象；不结构化时间范围；不建立外部 referencedTables 的关系 binding（仅记录 openQuestion 并提示补充选定表）。
- 抽象/无承载表概念实体暂不支持；如后续需要，扩展 I4 并定义其属性/证据/映射规则。
