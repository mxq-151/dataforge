# 用本体（Ontology）实现数仓需求文档的编写与校验——整体技术方案

> 版本：**v4.1**（2026-11-24）；上一版：v4。变更记录见文末。
> 范围：DataForge 需求文档编写（req-doc）+ 下游数仓开发（dw-dev）输入契约。
> 本文只出方案，不含代码改动。方案定稿后允许按本方案重新实现 req-doc agent。
> 标注约定：**【事实】** 表示已在当前仓库/真实运行产物中核对；**【推断】** 表示设计判断，尚无实现验证。
> 现状实现（9 章 zod schema、R01–R21 手写规则、`chapters/{域码}` 目录、procs 中间产物布局）**不作为本体设计前提**，仅作为「真实数据形态」与「现有问题」的参考数据源。其中 9 章结构与一域一文档按产品需求固定为呈现模板，见 §2.4。

---

## 0. 结论摘要

1. 需求文档的质量问题，本质不是「正文写得不够好」，而是**同一事实在多处各写一套**：指标口径写在第 3 章正文、英文短名写在第 3 章 `delivery` 种子、域码写在第 2/3/4 章、刷新周期写在第 5 章、质量规则映射写在交付映射里。只要这些副本之间没有结构约束，就必然漂移。
2. 因此目标形态是**事实源倒置**：本体实例（实体 + 关系）是唯一事实源；需求文档、交付映射、给 dw-dev 的输入契约、审查报告，全部是同一份实例按不同模板渲染出来的**视图**。指标条数、口径、时间范围在图里只有一个答案。
3. 校验分三档：形状约束（声明式）、图一致性（确定性代码）、语义判断（模型产出挂在实体上的结构化 finding，修复后由第二档复算）。图一致性档能确定性检出的是**存在性、方向、基数、闭包、精确一致**这几类问题（如指标缺源字段、跨域引用、同名指标名冲突）；粒度冲突、单位语义、跨域口径一致性属于语义档，不在图档承诺范围内。
4. 技术路线推荐第三条：**声明式词表 + 约束编译成本地校验器**，实例存储不绑定图数据库。放弃 OWL 推理与通用图查询语言，用「固定关系白名单 + 命名查询 + 构建期物化视图」补偿。
5. 落地方式是**新系统起步**：先跑通「一个域 → 实例 → 视图 → 校验 → 回写」的最小闭环，再按域扩展、再接入后端共享。旧数据只在**数据层**迁移（已确认主题域、指标口径、历史文档），实现层不继承。

---

## 1. 现状作为参考：哪些真实形态可直接复用，哪些问题必须在新系统消除

### 1.1 可直接复用的「真实数据形态」【事实】

这些不是实现约束，而是已经用真实后端（`test_db`）验证过的**数据形状**，新系统的事实层映射可以直接对着它们设计：

| 数据形态 | 真实证据 | 对新系统的意义 |
|---|---|---|
| 库表事实：库名、表名、表注释、列名、列类型、列注释、分区列、主键列 | 真实清查产物中 `test_db` 共 25 张表，4 个主题域；单表最多 34 列（`test_db.catalog_sales`） | 源实体/源字段实体类的字段清单与基数 |
| 主题域划分依据：资产 `topic` / `domainCode` / 表注释关键词聚类，每张表带 `basis` + `reason` | 同一份真实产物：`销售渠道 11 张 / 客户与会员 5 张 / 商品与库存 5 张 / 其他数据 4 张`，每张表都有归属理由 | 主题域实体与「域包含表」关系的确定性来源 |
| 指标口径：业务定义、计算表达式、默认过滤、负责人、刷新说明 | 后端只读接口 `GET /api/metadata/indicators/filter`、`/api/metadata/indicators/{id}` | 外部指标实体（`ExternalIndicator`）的既有语义来源，不重造 |
| 质量摘要：规则数、启用数、最近运行状态、问题规则数 | `GET /api/asset/table/{id}/quality`；真实 `test_db` 中已核查的事实表均返回 `ruleCount=0` | 质量缺口判定（G14）的证据来源；`QualityRule` 本身由 E5 提案 |
| 数据时效/刷新口径：实时/小时/日/周/月五档归一化 | 现值实现把自由文本归一到 5 个枚举 | 时间粒度/时效枚举的候选词表（可配置，见 §3.1.2） |
| 计算口径五项：统计对象与粒度、计数与去重、时间口径、有效性限定、归属与分摊 | 现值实现已把这五项固定为结构化字段 | 度量口径值对象（`MeasureCaliber`）的属性切分依据 |
| 待确认问题的分类与阻断性 | 现值实现已固定 9 类 + `blocking` 布尔 | 待确认问题实体的枚举词表（可配置，见 §3.1.2） |

补充三条**真实形态/接口行为**（会直接影响事实层映射的确定性）：

- 资产检索返回业务错误时 HTTP 仍可能是 200，必须读响应体 `code` 判状态；共享层已按 `unauthenticated / forbidden / not_found / conflict / bad_request / unavailable` 分类（`agentkit/shared/lib/http.ts` 的 `classifyHttpFailure`）。【事实】
- 按库枚举必须走 `POST /api/agent/retrieval/tables`，关键词检索接口不按库名匹配，传库名会 0 命中（`agentkit/req-doc/lib/catalog.ts` 的 `searchTables` 注释与实现）。【事实】
- 主题域聚类用的关键词（`销售`、`退货`、`渠道`…）是**零售行业词表**的一个取值，不是通用常量；词表未命中的表标 `unclassified` 并并入兜底域（固定 `weak`），不得当作正常业务域，见 §3.1.2 与 G13。【事实：现值 `THEME_RULES` 为零售专用词；推断：行业化后按词表版本配置】

### 1.2 现有实现暴露的问题（新系统要消除，而不是照搬）【事实】

下表每一条都能在仓库里指到具体代码位置。它们不是「当前实现的约束」，而是**新系统必须用结构解决掉的问题清单**。旧规则码只用于指认现值实现，不参与本文规则编号：

| # | 问题 | 位置 | 后果 |
|---|---|---|---|
| P1 | 指标不与源字段强绑定。字段引用校验只校验「写了反引号引用的能解析」，一条完全没有字段引用的指标不产生任何错误 | `agentkit/req-doc/lib/field-refs.ts` 的 `scanText`：没有反引号时返回空数组 | 「指标必须有源字段」这条最基本的可落数约束缺位 |
| P2 | 场景覆盖只做**子串包含**，且只提示不阻断 | `agentkit/req-doc/tool/check-logic-graph.ts` 的 A2（`E14A_SCENE_UNUSED`，`severity: "info"`） | 场景写了但没有任何指标服务它，也能定稿 |
| P3 | 跨域同名指标不做口径比对；两个域各自一份文档，同名指标可以各自定义 | 指标唯一性只在单域累加文件 + 目标文档名集合内判重（`submit-metrics-batch` 的 `E08_METRIC_DUPLICATE`） | 「销售额」在 A 域含税、B 域不含税，无人发现 |
| P4 | 维度是自由文本，无法解析到维度实体或真实列 | 第 3 章 `dimensions` 为 `cell()` 文本，仅校验分隔符/箭头（R11） | 「下钻维度=商品」到底指哪一列，不可判定 |
| P5 | 时间口径是自由文本，与交付映射里的 `timeField` 不互相校验 | 口径正文写在 `caliber.timeBasis`，时间字段写在内部 `delivery.timeField`（`agentkit/req-doc/lib/delivery.ts`） | 正文写「按销售日期」、交付映射写「按发货日期」，两边都合法 |
| P6 | 单位不在正文里，只在内部交付种子里；无法比对正文表述与单位 | 第 3 章表头 7 列不含单位；`delivery.unit` 为内部字段 | 正文写「万元」、映射写「元」，金额差 4 个数量级 |
| P7 | 验收项与指标只做正则/后缀猜测 | `check-logic-graph.ts` 的 B1（`「...」` 提取 + `/(率|数|额|量|占比)$/`） | 验收项引用了不存在的指标，只能靠猜 |
| P8 | 待确认问题不挂实体，只挂域 + 章节 | `QuestionSchema` 只有 `question/impact/category/blocking` | 问题修完后无法判断它影响的那条指标是否真的好了 |
| P9 | 「同域只能用本域表 + 共享维表」只写在提示词里，校验器不检查 | 字段引用索引建自**全量** inventory（`buildFieldIndex`），不按域裁剪 | 销售渠道域的指标可以引用客户域的物理表且通过 |
| P10 | 语义审查结论的关闭是人工改状态，没有复算证明 | 审查条目 `status: open/fixed/accepted` 由工具更新 | 「文字被改过」即视为已修复 |
| P11 | 指标提交是整批原子：一条不合格整批退回 | `submit-metrics-batch` 里 `if (rejected.length) return` | 一个域几十条指标要反复整批重提，token 与失败面都被放大 |
| P12 | 章节 JSON 是「按章存的文件」，不是「按实体存的图」 | `chapters/{域码}/secN.json` | 同一个指标的信息分散在 sec3、sec2（维度）、sec4（交付对象）、sec5（时效），靠约定对齐 |

> P1、P9 这两条尤其关键：它们说明**「能解析」不等于「有约束」**。R21 已经把「引用必须解析到真实列」做到了确定性（这是现有实现里最有价值的一块），但没有把「指标必须指向源字段」「只能指向本域可见字段」变成图上的强制边。

---

## 2. 总体架构：三层 + 事实源倒置

### 2.1 三层

```
┌──────────────────────────────────────────────────────────────┐
│ 呈现层（Views）                                               │
│  需求文档（按域/章节模板）│ 交付映射 │ dw-dev 输入契约 │ 审查报告 │
└───────────────▲──────────────────────────────────────────────┘
                │ 查询 + 渲染（确定性，无模型）
┌───────────────┴──────────────────────────────────────────────┐
│ 语义层（Ontology）                                            │
│  词表 + 约束（版本化，多项目共享）                             │
│  实例（每个项目、每次运行的实体与关系；唯一事实源）             │
└───────────────▲──────────────────────────────────────────────┘
                │ 确定性映射（无模型）
┌───────────────┴──────────────────────────────────────────────┐
│ 数据事实层（Evidence）                                        │
│  库/表/列/注释 │ 已有指标 │ 质量摘要 │ 数据预览聚合 │ 用户原文   │
└──────────────────────────────────────────────────────────────┘
```

- **数据事实层**：只读、有界、可降级。采集预算按库规模配置，不再硬编码：`maxTables = min(用户上限, ceil(库表数 × 0.6))`，默认上限 25；`maxHttp = 1 + maxTables + 6`；单次超时 8s。「25 张表 / 32 次 HTTP」是历史实现的默认上限，仅作量级参考，不是通用常量。【事实：现值常量来自 `agentkit/req-doc/lib/inventory.ts`；推断：按规模换算后沿用「预览只落聚合」的边界原则】
- **语义层**：词表与约束是「类」的定义，实例是「这次运行」的断言。两者都带版本；实例里的每条断言都能回指证据条目。
- **呈现层**：文档不是被「写」出来的，而是被「查」出来的。渲染器只接受实例 + 模板，不接受自由文本输入。

### 2.2 事实源倒置：从「文档是主体」到「图是主体」

| 关注点 | 现值实现（参考，不作为前提） | 目标形态 |
|---|---|---|
| 指标条数 | 各域第 3 章表格行数 | 图中 `Metric` 实例计数（按域过滤） |
| 指标口径 | 正文一段文字 + 内部 `delivery` 种子 | `MeasureCaliber` 值对象的五个属性 + `fromField` / `derivedFrom` 边 |
| 指标时间字段 | 口径正文自由文本 + `delivery.timeField` | `Metric --timeField--> SourceField` 一条边，与 `caliber.timeBasis.fieldRefs` 受 G8 约束 |
| 单位 | `delivery.unit`（内部） | `Metric.unit` 单一属性，正文与交接都从它渲染 |
| 刷新周期 | 第 5 章 + 交付映射 `refresh` | `TimeRequirement` 实体，文档与契约同一来源 |
| 待确认问题影响面 | 域 + 章节 | `OpenQuestion --affects--> Entity` 与 `--affectsAttribute--> AttributeAssertion` 显式边 |

**唯一答案原则**的落地方式：所有下游消费方（文档渲染、交付映射、dw-dev G1）只允许通过「视图查询接口」取数，禁止各自从文件里二次推断。任何字段如果出现两处，其中一处必须是由另一处派生的视图字段，并在 schema 里标注 `derivedFrom`。

### 2.3 与现状的关键差异（一句话）

现状是「模型写正文 → 规则检查正文 → 合并成文档」；目标是「事实映射成实例 → 模型只在受限提案点写入实例 → 规则检查图 → 模板渲染出所有交付物」。**文档不再有独立的事实地位**，它是视图，改文档等于改图，改图必须过校验。

### 2.4 产品级固定项（非本体前提）

> 9 章结构、一域一文档、字段引用只出现在第 3/4/7 章，是产品需求固定的**呈现模板**；本体层不建模章号，也不建模「一份文档」这一粒度。模板项变更只影响渲染器，不影响实体与关系。模板与实体的映射见 §6.5。

这条边界的作用是把两类变化分开：需求方调整章节顺序、增删展示列，只改模板；调整指标口径、域划分、验收关系，只改实例。两者不互相牵连，也不需要为了改模板去动本体版本。

---

## 3. 本体模型

### 3.1 实体类

**计数基线（全文以此为准）**：完整清单共 **16 个实体类** = 语义/项目级实体 **13 个** + 运行级实体 **3 个**（`EvidenceArtifact`、`ReviewFinding`、`OpenQuestion`）。配套计数：§3.2 声明关系 **20 条**，§5.2 图规则 **10 条**；最小闭环 MVP（§10.1）取语义实体 **6 个** + 运行级 `EvidenceArtifact` 1 个、关系 **8 条**、图规则 **5 条**。任何一项变动必须同时改本节、§3.2、§5.2、§10.1 与文末变更记录。

| 实体类 | 关键属性 | 主要来源 | 稳定性 |
|---|---|---|---|
| `BusinessGoal` 业务目标 | 目标陈述、使用对象、决策场景、期望价值、来源（user/derived/derived-confirmed）、置信度、证据 | 用户输入 + 模型提案（受候选清单约束） | 实例级 |
| `AnalyticScene` 可分析场景 | 名称、分析目的、期望粒度 | 模型在可用实体清单内提案 | 实例级 |
| `Metric` 指标 | 名称（**项目内**唯一）、业务定义、粒度（引用 `TimeGrain.code`）、单位（引用 `metricUnits.code`）、`filterExpr`（结构化过滤，无过滤也须显式写 `op=true`）、`formula`（仅派生指标必填，占位符模板，按 `derivedFrom` 顺序绑定）、精度、空值处理（引用 `nullHandling.code`）、SLA、负责人、状态；`dedupRule` 是由 `caliber.counting` 渲染的视图字段，不独立存储 | 模型提案 + 确定性校验 | 实例级 |
| `ExternalIndicator` 外部指标 | 外部指标 id、名称、业务定义、计算表达式、默认过滤、负责人、刷新说明、来源接口 | 事实层确定性映射（代码写） | 项目级（可跨 run 复用） |
| `Dimension` 维度 | 名称、短名、类型（引用 `dimensionTypes.code`） | 确定性推导 + 模型命名 | 实例级 |
| `SourceEntity` 源实体（表） | 库名、表名、注释、分层、列数、`columnInventory`（`complete`/`partial`/`unknown`）、`tableKind`（`fact`/`dim`/`other`） | 数据事实层确定性映射 | 项目级（可跨 run 复用） |
| `SourceField` 源字段（列） | 字段 id（不透明）、列名、类型、注释、是否分区、是否主键；`display` 由父表（`hasField` 反向边）+ 列名在渲染时拼出，不落成第二份副本 | 数据事实层确定性映射 | 项目级 |
| `SubjectDomain` 主题域 | 名称、域码、关键词、关键词词表版本、归属依据、`weakReasons[]` | 确定性聚类（`topic`/`domainCode`/注释） | 项目级（需人工确认后 `confirmed`） |
| `TimeRequirement` 数据时效要求 | 刷新周期（引用 `refreshFrequencies.code`）、产出时限、证据 | 模型提案 + 词表约束 | 实例级 |
| `QualityRule` 质量规则 | 类型（枚举）、说明、容忍度、映射到执行侧类型 | 模型提案 + 词表约束 | 实例级 |
| `AcceptanceItem` 验收项 | 陈述、量化门槛 | 模型提案，必须解析到 `Metric` | 实例级 |
| `OpenQuestion` 待确认问题 | 问题、影响、分类（词表）、是否阻断 | 模型提案 + 工具生成的缺口问题 | 运行级（关闭后可回写为项目级共享） |
| `DeliveryObject` 交付对象 | 中文名、英文短名、域码、分层 | 模型命名 + 词表约束 | 实例级 |
| `EvidenceArtifact` 证据条目 | 类型（table/field/indicator/quality/preview/user-input/entity）、引用、摘要 | 数据事实层（`entity` 类来自已有实例） | 运行级 |
| `ReviewFinding` 审查发现 | 规则码、所属实体与属性路径、严重级、证据片段、建议、状态、复算凭据 | 模型 + 校验器 | 运行级 |
| `ArchiveArtifact` 历史文档归档 | 归档类型（doc/snapshot）、来源文档路径、抽取结构摘要、归档时间、本体版本 | 迁移/归档（代码写） | 项目级（跨 run 保留） |

**运行级实体的边界**：`EvidenceArtifact`、`ReviewFinding`、`OpenQuestion` 的生命周期跟一次 run 绑定，而不是跟项目绑定——分别是本次 run 采集的证据、本次审查的产物、本次交付提出且尚未确认的问题（`OpenQuestion` 解决并确认后可回写为项目级共享）。三者都参与实体计数；其中只有 `OpenQuestion` 参与 `affects` / `affectsAttribute` 关系。运行级实体不进入跨 run 复用的共享基线；历史文档归档由项目级 `ArchiveArtifact` 承载，不复用 `EvidenceArtifact`。

**MVP 实体边界**：§10.1 只实现 `SubjectDomain`、`SourceEntity`、`SourceField`、`Metric`、`AnalyticScene`、`BusinessGoal` 六个语义实体，外加运行级 `EvidenceArtifact`——因为 §4.6 要求所有写操作带证据、§3.4 的实例示例已带 `evidence`，证据容器不能缺席。`ReviewFinding` 在 MVP 只作为校验输出的**字段形状**（与 §5.3 定义一致），不落成实例、不做关闭闭环（P5 才落）；`OpenQuestion` 整体留到 P1，MVP 的缺口以 finding 形式输出。P1 补齐其余 6 个语义实体（`ExternalIndicator`、`Dimension`、`TimeRequirement`、`QualityRule`、`AcceptanceItem`、`DeliveryObject`）与 2 个运行级实体后达到 15 个；项目级 `ArchiveArtifact` 随 §10.3 的历史文档迁移落地，达到 16 个的完整清单。

`tableKind` 的取值由事实层按列特征判定：存在数量/金额列 → `fact`；只有键与属性列、无数量/金额 → `dim`；其余 → `other`。判定是确定性的，可由现值 `domain-plan.ts` 的同类逻辑迁移。【推断：迁移后需用 `test_db` 25 张表回归一遍判定结果】

**必填属性（示例口径）**：`BusinessGoal` 必填 `statement`/`audience`/`decisionScene`/`expectedValue`/`source`/`confidence`；`Metric` 必填 `name`/`definition`/`granularity`/`unit`/`filterExpr`/`precision`/`nullHandling`/`sla`/`owner`/`status`（派生指标另需 `formula`）；`AnalyticScene` 必填 `name`/`purpose`/`expectedGranularity` 与至少一条 `usesDimension`；`SourceEntity` 必填 `db`/`name`/`comment`/`tableKind`/`columnCount`/`columnInventory`。`columnInventory` 与现值产物对应：`complete` = `detailStatus=ok` 且列清单未超过落盘上限；`partial` = 列清单被截断或只落了节选；`unknown` = 表详情未取到（现值 `inventory.ts` 的 `detailStatus` 与 `MAX_COLUMNS`）。

`filterExpr` 的形状固定为 `{ op: "and" | "or" | "true", clauses: [{ fieldRef, operator: "=" | ">" | "<" | "in" | "not_null", value?: string }] }`，其中 `fieldRef` 是 `fieldRef.id`。无过滤条件时写 `{ "op": "true", "clauses": [] }`，不得省略。

两种合法形态（空值语义是「无附加过滤」，不是「待补」）：

```json
{ "op": "true", "clauses": [] }
```

```json
{ "op": "and", "clauses": [
  { "fieldRef": "f_5a02", "operator": ">", "value": "0" },
  { "fieldRef": "f_4e11", "operator": "not_null" }
] }
```

第一种是显式断言「该指标不附加任何过滤条件」，不是占位符：只有 `op=true` 时 `clauses` 才允许为空，`op=and` / `op=or` 时 `clauses` 至少 1 条（形状档 `S-METRIC-06`）。第三种形态 `op=or` 与 `and` 同构，只改组合语义。如果过滤条件确实待业务确认，`filterExpr` 保持 `{ "op": "true", "clauses": [] }` 只表示「当前没有可执行谓词」，**必须同时登记** `OpenQuestion`（`category=caliber`、`blocking=true`、`affects` 指向该指标）并把指标状态停在 `draft`；这不是用 `op=true` 混过，因为 §5.5 的阻断问题会禁止它转 `confirmed`。没有登记该问题的 `op=true` 仍视为口径缺失。

实体类的划分原则：**能被校验器判定的放属性，需要跨实体推理的放关系**。例如「粒度」是 `Metric` 的属性（枚举可校验），「指标服务于哪个场景」是关系（基数可校验）。

#### 3.1.1 值对象与词表（不建独立实例）

| 名称 | 形态 | 说明 |
|---|---|---|
| `MeasureCaliber` 度量口径 | 值对象，随 `Metric` 存储，**无独立 id** | 统计对象与粒度、计数与去重、时间口径、有效性限定、归属与分摊；finding 定位到 `Metric#caliber.timeBasis` 这样的属性路径 |
| `FieldRef` 字段引用 | 值对象 `{id, display?}` | 落库只保留 `id`；`display` 仅在外部导入时作为可选校验断言，与「父表 + 列名」渲染值不一致即错误；运行期身份只认 `id`。口径文本用占位符模板，不写 `库.表.列` 字面量，见 §3.3 |
| `AttributeAssertion` 属性断言 | 值对象 `{entityId, path}` | `path` 与 finding 共用同一格式（如 `Metric#caliber.validity`），供 `OpenQuestion --affectsAttribute-->` 指向属性级影响 |
| `TimeGrain` 时间粒度 | **词表**，不建实例节点 | 词表项为 `{code, label, kind}`；`line`/`order` 的 `kind=row`，其余 `kind=time`；`Metric.granularity` 只引用 `code` |

`MeasureCaliber` 定为值对象的理由：它没有独立生命周期，也不被其他实体引用；把它建成实体只会产生「实体没有 id」与「关系表无处安放」的两义性。

**`TimeGrain` 词表项示例**（`kind` 决定它能承担什么角色）：

| `code` | `label` | `kind` | 实例用途 |
|---|---|---|---|
| `hour` | 小时 | `time` | 实时监控类指标的 `Metric.granularity` |
| `day` | 日 | `time` | 「目录渠道退货损失率」按日汇总 |
| `week` | 周 | `time` | 周报口径指标 |
| `month` | 月 | `time` | 月度考核指标 |
| `line` | 明细行 | `row` | 「目录渠道销售额」按台账一行一条，不定时间粒度 |
| `order` | 单据 | `row` | 按订单聚合但不定时间粒度 |

`kind=time` 的 code 才能与 `timeField` 构成「时间粒度 ↔ 时间列粒度」的可兼容断言（相容性本身属语义档，见 §5.3）；`kind=row` 表示「行级 / 单据级」，只允许出现在 `Metric.granularity`，不得作为 `TimeRequirement.refreshFrequency`（后者只取 `refreshFrequencies` 词表）。两套 code 不复用：`TimeGrain.day` 不得写成 `refreshFrequency`，域级刷新必须用 `refreshFrequencies.daily`。

#### 3.1.2 词表即配置

以下词表都是**配置数据**，随本体版本发布，不是散落在代码里的常量。`domainThemeVocabulary` 以 `{versions[], industries:{retail:{keywords[]}}}` 的形式发布，聚类时按 run 钉住的版本取词表：

| 配置项 | 作用 | 当前取值 | 变更影响 |
|---|---|---|---|
| `domainThemeVocabulary` | 主题域聚类关键词，按行业分版本 | `retail`（销售/退货/渠道/目录/门店/网页/电商/订单/交易…） | 只影响域聚类，不改已确认域 |
| `domainFallbackName` | 词表未命中表的兜底域名 | `其他数据` | 兜底域固定标 `weak`，不得作为正常业务域出文档（G13b / `E_WEAK_DOMAIN`） |
| `minDomainTables` | 域最小表数 | 3 | 低于阈值标 `weak`：不阻断采集与提案，但阻止作为正常业务域渲染（见下） |
| `questionCategories` | 待确认问题分类 | 9 类基线：`caliber` / `data-availability` / `data-quality` / `source-attribution` / `scope` / `sla` / `permission-compliance` / `technical` / `other`；新增 `quality-gap`，共 10 类 | 新增类需走词表发布；基线以 `agentkit/req-doc/lib/schema.ts` 的 `QUESTION_CATEGORIES` 为准（已含 `scope`） |
| `qualityRuleTypes` | 质量规则类型 | 7 类 | 标注 `lossy` 的类型须给出 dw 执行侧映射 |
| `refreshFrequencies` | 刷新周期 | `realtime` / `hourly` / `daily` / `weekly` / `monthly`（标签：实时/小时/日/周/月） | 渲染层枚举标签；code 以 `constants.ts` 的 `REFRESH_CODES` 为准 |
| `dimensionTypes` | 维度类型 | `time` / `geography` / `product` / `customer` / `other`（标签：时间/地理/商品/客户/其他） | `Dimension.type` 只允许词表 code；G3 比 `time` 而不是中文字面 |
| `metricUnits` | 指标单位 | `元` / `万元` / `%` / `件` / `次` / `人` / `天`（`{code,label}`，当前 code 与标签同形） | 正文、交付映射、下游契约同一来源 |
| `nullHandling` | 空值处理 | `zero` / `exclude` / `keep_null` | `Metric.nullHandling` 只允许词表 code（与 `delivery.ts` 的校验一致） |
| `weakReasons` | `weak` 域的原因标注（多值） | `min-tables` / `no-fact` / `fallback` | 新增取值需走词表发布；判定条件见下 |

`weakReasons` 是封闭词表，取值、中文含义与判定条件：

| 取值 | 中文含义 | 判定条件 |
|---|---|---|
| `min-tables` | 表数不足 | `contains` 的表数 < `minDomainTables`（当前 3） |
| `no-fact` | 无事实表 | `contains` 内没有任何 `tableKind=fact` 的 `SourceEntity` |
| `fallback` | 兜底域 | 域名等于 `domainFallbackName`（当前「其他数据」），即词表未命中表的聚合域 |

三个值互不排斥，可同时出现（例如兜底域只有 2 张表且都是维表 → `["min-tables","no-fact","fallback"]`）。取值必须来自本表，形状档拒绝未登记的值。`weak` 是「或」关系：命中任一即标 `weak`，并把命中的值写进 `weakReasons[]`。`weak` 域可进入待确认、可保存草稿，但不得作为正常业务域出文档：`onto_render` 对 `weak` 域返回 `E_WEAK_DOMAIN`，只有显式用户覆盖（`allowWeakDomain=true` 且记录确认）才渲染，并在交付物与报告中标注 `weak` / `weakReasons`。`weakReasons` 随域实例存储，G13 按同一张表判定。


### 3.2 必备关系

| 关系 | 起点 → 终点 | 基数 | 强制 | 现有实现状态 |
|---|---|---|---|---|
| 场景支撑目标 | `AnalyticScene --supports--> BusinessGoal` | n:1 | 是 | 现值只有第 2 章场景与第 1 章目标做二元组相似度提示，无显式边【事实：`check-goal-grounding.ts` 的 `sceneMatchesGoal`】 |
| 指标服务场景 | `Metric --serves--> AnalyticScene` | 1..n : 1..n | 是 | 现值是 `metric.scenario` 文本包含场景名，info 级【事实：P2】 |
| 指标指向源字段 | `Metric --fromField--> SourceField` | 1..n | 非派生指标必填 | 现值无强制（P1） |
| 派生指标依赖 | `Metric --derivedFrom--> Metric` | 1..n | 派生指标必填 | 现值把派生指标也写成 `from` 指向指标，类型不自洽 |
| 指标引用外部指标 | `Metric --basedOnExternal--> ExternalIndicator` | 0..n | 否 | 现值 `ExternalIndicator` 只是第 3 章口径的文本来源，无结构边 |
| 归属域（指标/维度/质量规则） | `Metric / Dimension / QualityRule --inDomain--> SubjectDomain` | n:1 | 是 | 现值只有指标有 domain；维度与质量规则无域归属【事实：`E_ARG_DOMAIN_MISMATCH`】 |
| 域包含表 | `SubjectDomain --contains--> SourceEntity` | 1..n | 是 | 现值 `domains.json` 的 `tables[]`，有归属依据【事实】 |
| 域共享表 | `SubjectDomain --shares--> SourceEntity` | 0..n | 否 | `shares` 是**全局共享表注册**：任一域声明即对全部域可见；准入规则见下 |
| 表包含字段 | `SourceEntity --hasField--> SourceField` | 0..n | 否（`columnInventory=complete` 时强制 1..n） | 现值字段清单嵌套在 inventory 的 `columns[]` 里，没有独立的字段身份与归属边 |
| 表引用维度 | `SourceEntity --referencesDimension--> Dimension` | 0..n | 否 | 现值无此概念；G3 的时间维分支依赖它 |
| 域时效要求 | `SubjectDomain --hasTimeRequirement--> TimeRequirement` | 1..n | 是 | 现值第 5 章是自由文本，无实体 |
| 指标使用维度 | `Metric --hasDimension--> Dimension` | 0..n | 否 | 现值 `dimensions` 只存在于指标 JSON，不在关系表 |
| 场景使用维度 | `AnalyticScene --usesDimension--> Dimension` | 1..n | 是 | 现值场景维度只存在于章节 JSON，无目标存在性校验 |
| 待确认问题挂实体 | `OpenQuestion --affects--> Entity` | 1..n | 是 | 现值缺失（P8） |
| 待确认问题挂属性 | `OpenQuestion --affectsAttribute--> AttributeAssertion` | 1..n | 否 | 现值缺失（P8） |
| 验收项覆盖指标 | `AcceptanceItem --covers--> Metric` | 1..n | 是 | 现值正则猜测（P7） |
| 质量规则作用于表/字段 | `QualityRule --on--> SourceEntity / SourceField` | 1..n | 是 | 现值只在第 7 章文本里描述，无结构边 |
| 维度解析到列/表 | `Dimension --resolvesTo--> SourceField / SourceEntity` | 1..n | 是 | 现值缺失（P4） |
| 指标时间字段 | `Metric --timeField--> SourceField` | 1 | 是（派生指标可指向时间维列） | 现值是自由文本（P5） |
| 交付对象对应输出 | `DeliveryObject --materializes--> Metric` | 0..n : 0..n | 否 | 现值靠命名约定 |

**本节共声明 20 条关系**（MVP 实现其中 8 条，见 §10.1）。关系白名单是封闭的：实例里出现未声明的关系名即形状错误，不允许「先写边、后补定义」。

**`contains` 的反向唯一性**：每个 `SourceEntity` 恰有一个 `contains` 父域（形状档 `S-ENTITY-02`）。`shares` 不改变归属，只增加可见性；一张表可以既被某域 `contains`、又进入全局 `shares`，但不能同时被两个域 `contains`。

**`shares` 的准入**：只允许 `tableKind=dim` 且列入 S1 域规划 `sharedDimensionTables` / 用户确认共享清单的表；E1 按清单写入，**模型不得写 `shares`**。现实现 `domain-plan.ts` 的 `sharedDimensionTablesOf` 取全部维表（`domain-plan.test.ts` 期望 9 张），这会让 G9 反例①失效：客户域的 `customer` 也是维表，若自动全量共享，销售渠道域引用它就会被放行。因此迁移时按用户确认清单收窄，`shares` 只保留跨域共用的维表（示例中的 `date_dim`）。

**为什么字段归属用关系 `hasField` 而不是 `SourceField.tableId` 属性**：
1. 「字段属于哪张表」是跨实体事实，属性化会在 `SourceEntity.columnCount` 之外再多一份可漂移的副本（列数对得上、归属对不上）；关系只有一条边，反查即得，不存在两处不一致。
2. 校验器全部按 id 查索引、不解析字符串（§3.3）。G3 的 `*_sk` 分支要问「这个字段所属的表有没有注册时间维」，G9 要问「这个字段在哪张表、该表是否在 `V(D)` 内」，G14 要问「字段级质量规则覆盖的是哪张事实表」——三者都是同一次反向边查询（`SourceField → SourceEntity`）。用关系让三个判定共用一份索引。
3. 若改用属性，形状档必须新增「外键型属性」约束（属性存在 + 目标存在 + 与表的列清单一致），等价于在 schema 里把同一条边重写两遍：**可获得同等可判定性，但没有收益**；而且「表存在但列清单未取到」会被迫在 `tableId` 悬空与字段缺失之间二选一，关系方案用 0..n + `columnInventory=unknown` 干净地保持「表在、字段未知」。

**`SourceField` 实体集与 `fullColumnIndex` 的覆盖关系**：`fullColumnIndex` 覆盖全列，`SourceField` 实体是它的子集。`columnInventory=complete` 时全列建实体；`partial` 时至少覆盖被引用列与关键列；`unknown` 时可以为空。索引可以多于实体，但 `Metric.fromField` / `timeField` / `filterExpr.clauses[].fieldRef` / `caliber.*.fieldRefs` 的目标必须是 `SourceField` 实体，且该实体必须有唯一的 `hasField` 父边；否则 G1/G2 判目标不存在。`columnCount` 只在 `complete` 时要求等于 `count(hasField)`（`S-ENTITY-01`）。

**`basedOnExternal` 的定位**：它不进 MVP（`ExternalIndicator` 排 P1），当前也不被任何图规则使用——G1 仍只认 `fromField` / `derivedFrom`，一个指标即使有 `basedOnExternal` 但没有源字段或依赖指标，照样判为不可落数（引用外部指标不能替代源字段）。这条边唯一的作用是把 §6.2「选择引用外部指标 → 派生 Metric」的链路落成结构，避免 `ExternalIndicator` 成为零关系孤岛；是否升级为强制规则留到 P1 之后按真实缺陷决定。


### 3.3 指标必须带齐的四要素及其与口径的关系

指标四要素（用户已定）：**粒度、时间字段、单位、过滤条件**。它们与 `MeasureCaliber` 五项的对应关系是「四要素是图上的可校验边/属性，五项是业务正文的展开」：

| 四要素 | 类型 | 图上表达 | 与口径五项的对应 | 校验点 |
|---|---|---|---|---|
| 粒度 | 引用词表 | `Metric.granularity` 为 `TimeGrain.code` | 口径「统计对象与粒度」 | 枚举合法；时间字段粒度与 `kind=time` 的 code 相符属语义档 |
| 时间字段 | `FieldRef` | `Metric --timeField--> SourceField` | 口径「时间口径」 | 字段可解析；与 `caliber.timeBasis.fieldRefs` 构成受 G8 约束的一对断言；解析规则见下方顺序 |
| 单位 | 枚举 + 规范 | `Metric.unit ∈ metricUnits.code`（当前 `元` / `万元` / `%` / `件` / `次` / `人` / `天`） | 口径「计数与去重」的结果语义 | 正文、交付映射、下游契约都从同一属性渲染；`%` 类指标的公式语义属语义档 |
| 过滤条件 | 结构化谓词 | `Metric.filterExpr`，字段引用在 `filterExpr.clauses[].fieldRef`；无过滤也必须显式写 `{ "op": "true", "clauses": [] }` | 口径「有效性限定」 | `filterExpr` 必填；每个 `fieldRef` 可解析；不许出现本域不可见字段 |

**口径文本用占位符模板，不写字段字面量**：`MeasureCaliber` 的五个属性统一存为 `{template, fieldRefs}`。`template` 只含 `{ref0}`、`{ref1}`… 占位符；`fieldRefs` 是映射（如 `{ "ref0": "f_7c2a" }`），值为 `fieldRef.id`；渲染时由「父表 + 列名」得到的 display 替换占位符。`template` 中不得出现 `库.表.列` 字面量，`fieldRefs` 也不得包含模板未使用的键。

`Metric.definition` 是业务叙述，`MeasureCaliber` 的 `objectScope` / `counting` / `attribution` 是结构化口径；两者重复时以结构化字段为唯一事实，`definition` 不得引入结构化字段未表达的断言。

**字段引用的身份与展示分离**：字段引用以 `fieldRef.id` 存储。`id` 由事实层分配、不含可解析结构（如 `f_7c2a`），是唯一身份；`display` 为 `库.表.列`，由 `hasField` 父表的库名/表名 + `SourceField` 列名在渲染时拼出，不落成第二份副本。校验按 `id` 查索引，不解析字符串；若实例从外部导入并显式带了 `display`，则该值与渲染值不一致也是错误。

**时间字段的解析顺序**（不把 TPC-DS 的 `date_dim` / `*_sk` 当成通用假设）：

1. 列类型为 `date` / `timestamp` / `datetime`；
2. 或列名匹配 `*_date_sk` / `*_time_sk`，且所属 `SourceEntity`（由 `hasField` 反向边唯一确定，见 §3.2）存在 `referencesDimension` 边，目标 `Dimension.type=time`（`dimensionTypes.code`；“已注册时间维”即存在这样的 `Dimension` 实例，`date_dim` 只是其中一例）；
3. 或命中分区列 `dt` / `date`。

无法按以上顺序判定的列，不得作为 `Metric.timeField`；应登记为待确认，而不是默认「能关联」。

另外两个「口径正文里出现的每个字段都能解析到真实列」的落点：

1. `MeasureCaliber` 的五个属性都是带占位符的模板，渲染时再把 `fieldRefs` 解析出的 `display` 填回正文。
2. 若正文要写「按日汇总」，则该断言必须能落到 `granularity=day`；写「排除退款单」必须能落到 `filterExpr`。**不能在正文里出现图里没有的断言**——这是语义档审查的第一条规则。`caliber.validity` 的过滤断言同样必须能落到 `filterExpr`（待确认的过滤按 §3.1 登记 `category=caliber`、`blocking=true` 的 `OpenQuestion`，不在此列）；二者一致性由语义审查（路径 `Metric#caliber.validity`）承担，结构化谓词为准。

### 3.4 基于真实数据的实例化示例（`test_db`）

以下用的是真实清查结果：库 `test_db`，25 张表，4 个域（`销售渠道` 11 张、`客户与会员` 5 张、`商品与库存` 5 张、`其他数据` 4 张）。表名、表注释、列名均来自真实产物，未编造。

为便于阅读，示例中的字段 id 与真实列的对应关系如下（实际由事实层分配，不要求人类可读）：

| 字段 id | display | 字段 id | display |
|---|---|---|---|
| `f_91c0` | `test_db.catalog_sales.cs_sold_date_sk` | `f_4e11` | `test_db.catalog_returns.cr_returned_date_sk` |
| `f_7c2a` | `test_db.catalog_sales.cs_ext_sales_price` | `f_5a02` | `test_db.catalog_returns.cr_return_amount` |
| `f_18d3` | `test_db.catalog_sales.cs_order_number` | `f_6b90` | `test_db.catalog_returns.cr_order_number` |
| `f_44b7` | `test_db.catalog_sales.cs_item_sk` | `f_2f35` | `test_db.catalog_returns.cr_item_sk` |
| `f_3b77` | `test_db.date_dim.d_date` | `f_7d20` | `test_db.catalog_page.cp_catalog_page_id` |
| `f_8c41` | `test_db.date_dim.d_moy` | `f_2c88` | `test_db.catalog_page.cp_department` |
| `f_9e12` | `test_db.date_dim.d_qoy` | `f_0a58` | `test_db.date_dim.d_year` |

#### 3.4.1 域、表、目标与场景的实例（节选）

```json
{
  "type": "SubjectDomain",
  "id": "domain:test_db/sales_channel",
  "attributes": {
    "name": "销售渠道",
    "code": "sales_channel",
    "status": "draft",
    "keywordVocabularyVersion": "retail@2026-03",
    "weakReasons": []
  },
  "relations": {
    "contains": ["table:test_db/catalog_sales", "table:test_db/catalog_returns", "table:test_db/catalog_page", "table:test_db/store", "table:test_db/store_sales", "table:test_db/store_returns", "table:test_db/web_page", "table:test_db/web_site", "table:test_db/web_sales", "table:test_db/web_returns", "table:test_db/reason"],
    "shares": ["table:test_db/date_dim"],
    "hasTimeRequirement": ["time:test_db/sales_channel/default"]
  },
  "evidence": [{ "kind": "table", "ref": "table:test_db/catalog_sales", "note": "表注释「目录渠道销售事实表」命中 销售/渠道/目录" }]
}
```

`contains` 的这 11 张是完整清单，`V(D)` 的定义依赖它；`hasField` 才是节选。完整清单与 `domains.test.ts` 的 11/5/5/4 断言一致（`TEST_DB_TABLES` 含 `store` / `web_page` / `web_site`）。

`catalog_sales` 的源实体实例同时带 `tableKind`：

```json
{
  "type": "SourceEntity",
  "id": "table:test_db/catalog_sales",
  "attributes": { "db": "test_db", "name": "catalog_sales", "comment": "目录渠道销售事实表", "tableKind": "fact", "columnCount": 34, "columnInventory": "partial" },
  "relations": {
    "referencesDimension": ["dim:test_db/date"],
    "hasField": ["f_91c0", "f_7c2a", "f_18d3", "f_44b7"]
  }
}
```

`hasField` 是 0..n：本表 `columnInventory=partial`，示例只列节选的 4 列（真实 34 列）；只有 `columnInventory=complete` 时才要求 `columnCount == count(hasField)`。有了这条边，`f_7c2a` 属于哪张表不再需要猜：反查即得 `table:test_db/catalog_sales`。

`catalog_returns` 同构：`tableKind=fact`，其 `referencesDimension` 同样指向 `dim:test_db/date`，因此 `cr_returned_date_sk` 可按 G3 的分支②通过。它的 `hasField`（节选）至少包含 `f_4e11`、`f_5a02`、`f_6b90`、`f_2f35`，所以指标 2 的 `fromField` / `timeField` 目标存在；未展开的列不参与本节校验。

| 表 | 注释 | 归属依据（真实） | `tableKind` |
|---|---|---|---|
| `test_db.catalog_sales` | 目录渠道销售事实表 | 注释命中「销售/渠道/目录」 | `fact` |
| `test_db.catalog_returns` | 目录渠道退货事实表 | 注释命中「退货/渠道/目录」 | `fact` |
| `test_db.catalog_page` | 目录页维度表 | 注释命中「目录」 | `dim` |
| `test_db.store` | 门店维度表 | 注释命中「门店」 | `dim` |
| `test_db.web_page` | 网页维度表 | 注释命中「网页」 | `dim` |
| `test_db.web_site` | 网站维度表 | 注释命中「网站」 | `dim` |
| `test_db.store_sales` / `test_db.store_returns` | 门店渠道销售/退货事实表 | 注释命中「门店/销售/退货」 | `fact` |
| `test_db.web_sales` / `test_db.web_returns` | 网络渠道销售/退货事实表 | 注释命中「网络/销售/退货」 | `fact` |
| `test_db.reason` | 退货原因维度表 | 注释命中「退货」 | `dim` |
| `test_db.date_dim` | 日期维度表（真实产物中归入「其他数据」域） | 被多个域共享 | `dim` |

两条与示例直接相关的约束：

- **域码不用序号兜底**。域码优先取用户确认的英文名；无英文名由人工给出；禁止 `domainN` 这类序号码。未确认前域状态为 `draft`，不得进入 `confirmed`（确认守卫见 §5.5）。现值产物里的 `domain1..domain4` 必须在迁移时人工重命名。
- **未命中词表的表仍要归属，但不造正常业务域**。聚类词表未命中的表标 `unclassified`，并入 `domainFallbackName`（默认「其他数据」）兜底域；该域固定标 `weak`，不得作为正常业务域出文档；每张 `unclassified` 表登记一条 `OpenQuestion`（`category=scope`）。不得既不归属任何域又静默丢弃。`date_dim` 属于「其他数据」域，但通过全局 `shares` 注册对全部域可见，因此引用它不违反 G9。

目标与场景实例（供下面的指标引用，满足 G6 的 `supports` 与 `serves`）：

```json
{
  "type": "BusinessGoal",
  "id": "goal:test_db/sales_channel/gmv_growth",
  "attributes": { "statement": "提升目录与门店渠道的成交规模", "audience": "经营分析人员", "decisionScene": "渠道投放与退货治理", "expectedValue": "识别退货损失并定位原因", "source": "derived-confirmed", "confidence": 0.8 },
  "evidence": [{ "kind": "table", "ref": "table:test_db/catalog_sales", "note": "存在销售事实表" }]
}
```

```json
{
  "type": "AnalyticScene",
  "id": "scene:test_db/sales_channel/trend",
  "attributes": { "name": "渠道销售趋势分析", "purpose": "按日观察成交变化", "expectedGranularity": "day" },
  "relations": { "supports": ["goal:test_db/sales_channel/gmv_growth"], "usesDimension": ["dim:test_db/date", "dim:test_db/catalog_page"] },
  "evidence": [
    { "kind": "table", "ref": "table:test_db/catalog_sales", "note": "销售事实表带成交日期键，可支撑按日趋势" },
    { "kind": "table", "ref": "table:test_db.date_dim", "note": "日粒度日期维，支撑 expectedGranularity=day" }
  ]
}
```

```json
{
  "type": "AnalyticScene",
  "id": "scene:test_db/sales_channel/return_reason",
  "attributes": { "name": "渠道退货原因分析", "purpose": "定位退货金额与损失率异常", "expectedGranularity": "day" },
  "relations": { "supports": ["goal:test_db/sales_channel/gmv_growth"], "usesDimension": ["dim:test_db/date"] },
  "evidence": [
    { "kind": "table", "ref": "table:test_db/catalog_returns", "note": "退货事实表带退货金额列，可定位退货金额异常" },
    { "kind": "table", "ref": "table:test_db.reason", "note": "退货原因维度表，支撑原因分析" }
  ]
}
```

#### 3.4.2 指标实例（真实列名）

非派生指标：`fromField` 指向源字段，`timeField` 指向本域事实表的时间列。

```json
{
  "type": "Metric",
  "id": "metric:test_db/sales_channel/catalog_sales_amt",
  "attributes": {
    "name": "目录渠道销售额",
    "definition": "目录渠道在统计期内成交的含税前销售金额合计",
    "granularity": "line",
    "unit": "元",
    "filterExpr": { "op": "and", "clauses": [{ "fieldRef": "f_91c0", "operator": "not_null" }] },
    "precision": 2,
    "nullHandling": "zero",
    "sla": "T+1 08:00 前产出",
    "owner": "销售数据组",
    "status": "draft"
  },
  "relations": {
    "inDomain": "domain:test_db/sales_channel",
    "timeField": "f_91c0",
    "fromField": ["f_7c2a", "f_91c0"],
    "serves": ["scene:test_db/sales_channel/trend", "scene:test_db/sales_channel/return_reason"],
    "hasDimension": ["dim:test_db/date", "dim:test_db/catalog_page"]
  },
  "evidence": [
    { "kind": "field", "ref": "f_7c2a", "note": "成交金额列，来自 E0 列清单" },
    { "kind": "table", "ref": "table:test_db/catalog_sales", "note": "表注释「目录渠道销售事实表」" }
  ],
  "caliber": {
    "objectScope": { "template": "以目录渠道销售明细行为统计对象，粒度为明细行", "fieldRefs": {} },
    "counting": { "template": "对 {ref0} 求和，不去重", "fieldRefs": { "ref0": "f_7c2a" } },
    "timeBasis": { "template": "按 {ref0}（销售日期）汇总；时间维关联由时间字段解析规则处理", "fieldRefs": { "ref0": "f_91c0" } },
    "validity": { "template": "排除 {ref0} 为空的记录", "fieldRefs": { "ref0": "f_91c0" } },
    "attribution": { "template": "全部归属目录渠道，不跨渠道分摊", "fieldRefs": {} }
  }
}
```

```json
{
  "type": "Metric",
  "id": "metric:test_db/sales_channel/catalog_return_amt",
  "attributes": {
    "name": "目录渠道退货金额",
    "definition": "目录渠道在统计期内发生的退货金额合计",
    "granularity": "line",
    "unit": "元",
    "filterExpr": { "op": "true", "clauses": [] },
    "precision": 2,
    "nullHandling": "zero",
    "sla": "T+1 08:00 前产出",
    "owner": "销售数据组",
    "status": "draft"
  },
  "relations": {
    "inDomain": "domain:test_db/sales_channel",
    "timeField": "f_4e11",
    "fromField": ["f_5a02", "f_4e11"],
    "serves": ["scene:test_db/sales_channel/return_reason"]
  },
  "evidence": [
    { "kind": "field", "ref": "f_5a02", "note": "退货金额列，来自 E0 列清单" },
    { "kind": "table", "ref": "table:test_db/catalog_returns", "note": "表注释「目录渠道退货事实表」" }
  ],
  "caliber": {
    "objectScope": { "template": "以目录渠道退货明细行为统计对象", "fieldRefs": {} },
    "counting": { "template": "对 {ref0} 求和，按 {ref1} + {ref2} 去重", "fieldRefs": { "ref0": "f_5a02", "ref1": "f_6b90", "ref2": "f_2f35" } },
    "timeBasis": { "template": "按 {ref0}（退货日期）汇总", "fieldRefs": { "ref0": "f_4e11" } },
    "validity": { "template": "只统计状态为已完成的退货；判定列待确认（见 §3.4.3 的 `OpenQuestion`）", "fieldRefs": {} },
    "attribution": { "template": "归属原销售渠道，不二次分摊", "fieldRefs": {} }
  }
}
```

第三条非派生指标（MVP 的第 3 条，服务同一退货原因场景）：

```json
{
  "type": "Metric",
  "id": "metric:test_db/sales_channel/catalog_return_order_count",
  "attributes": {
    "name": "目录渠道退货单数",
    "definition": "目录渠道在统计期内发生的退货单数",
    "granularity": "order",
    "unit": "件",
    "filterExpr": { "op": "true", "clauses": [] },
    "precision": 0,
    "nullHandling": "zero",
    "sla": "T+1 08:00 前产出",
    "owner": "销售数据组",
    "status": "draft"
  },
  "relations": {
    "inDomain": "domain:test_db/sales_channel",
    "timeField": "f_4e11",
    "fromField": ["f_6b90", "f_4e11"],
    "serves": ["scene:test_db/sales_channel/return_reason"]
  },
  "evidence": [
    { "kind": "field", "ref": "f_6b90", "note": "退货单号列，来自 E0 列清单" },
    { "kind": "table", "ref": "table:test_db/catalog_returns", "note": "表注释「目录渠道退货事实表」" }
  ],
  "caliber": {
    "objectScope": { "template": "以目录渠道退货单为统计对象", "fieldRefs": {} },
    "counting": { "template": "对 {ref0} 按单据去重计数", "fieldRefs": { "ref0": "f_6b90" } },
    "timeBasis": { "template": "按 {ref0}（退货日期）汇总", "fieldRefs": { "ref0": "f_4e11" } },
    "validity": { "template": "不附加额外过滤", "fieldRefs": {} },
    "attribution": { "template": "归属原销售渠道，不二次分摊", "fieldRefs": {} }
  }
}
```

派生指标：只走 `derivedFrom`，不再有 `fromField`；`timeField` 指向共享时间维列 `date_dim.d_date`，在 G9 下合法（`date_dim` 已被本域 `shares`）。`granularity=day` 与 `d_date` 的日粒度一致。

```json
{
  "type": "Metric",
  "id": "metric:test_db/sales_channel/catalog_return_loss_rate",
  "attributes": {
    "name": "目录渠道退货损失率",
    "definition": "目录渠道退货金额占同期销售额的比例",
    "granularity": "day",
    "unit": "%",
    "filterExpr": { "op": "true", "clauses": [] },
    "precision": 2,
    "nullHandling": "exclude",
    "formula": "{ref0} / {ref1}",
    "sla": "T+1 08:00 前产出",
    "owner": "销售数据组",
    "status": "draft"
  },
  "relations": {
    "inDomain": "domain:test_db/sales_channel",
    "timeField": "f_3b77",
    "derivedFrom": ["metric:test_db/sales_channel/catalog_return_amt", "metric:test_db/sales_channel/catalog_sales_amt"],
    "serves": ["scene:test_db/sales_channel/return_reason"],
    "hasDimension": ["dim:test_db/date"]
  },
  "evidence": [
    { "kind": "entity", "ref": "metric:test_db/sales_channel/catalog_return_amt", "note": "分子取自已存在的退货金额指标" },
    { "kind": "entity", "ref": "metric:test_db/sales_channel/catalog_sales_amt", "note": "分母取自已存在的销售金额指标" }
  ],
  "caliber": {
    "objectScope": { "template": "以日粒度的退货金额与销售额为统计对象", "fieldRefs": {} },
    "counting": { "template": "分子为目录渠道退货金额，分母为目录渠道销售额", "fieldRefs": {} },
    "timeBasis": { "template": "按 {ref0} 对齐分子分母到同一日期", "fieldRefs": { "ref0": "f_3b77" } },
    "validity": { "template": "分母为零的日期不计算，保留空值", "fieldRefs": {} },
    "attribution": { "template": "归属目录渠道，不二次分摊", "fieldRefs": {} }
  }
}
```

> 派生指标刻意展示「只依赖指标、不依赖原始列」：`derivedFrom` 按顺序绑定 `formula` 的 `{ref0}`、`{ref1}` 占位符，G1 判定「至少一条 `derivedFrom`、不得同时有 `fromField`、`formula` 占位符数量与 `derivedFrom` 数量一致」；若只写公式、既没有依赖也没有源字段，则判为不可落数。粒度冲突（分子分母粒度不一致）不在图档判定，属语义档 `grain-conflict`。它的 `evidence` 指向所依赖的指标（`kind=entity`），不重新引用原始列——证据不复制。

#### 3.4.3 维度、时效、质量、验收、待确认（节选）

| 实体 | 实例要点 | 校验点 |
|---|---|---|
| `dim:test_db/date` 日期维度 | `type=time`、`inDomain=domain:test_db/sales_channel`，`resolvesTo` 指向 `test_db.date_dim` 的 `d_date`、`d_moy`、`d_qoy`、`d_year` 四列（1..n） | 每个解析目标必须存在；至少一个目标可支撑指标粒度 |
| `dim:test_db/catalog_page` 目录页 | `inDomain=domain:test_db/sales_channel`，`resolvesTo` 指向 `cp_catalog_page_id`、`cp_department` 两列 | 同上 |
| `TimeRequirement` 域级时效 | `refreshFrequency=daily`（引用 `refreshFrequencies.code`）、`deadline=T+1 08:00`；由 `domain:test_db/sales_channel` 的 `hasTimeRequirement` 指向 | 词表 code 合法；每域至少 1 条；与 `Metric.sla` 互不派生 |
| `QualityRule` 主键唯一性 | `type=PRIMARY_KEY_UNIQUE`、`inDomain=domain:test_db/sales_channel`，`on` 指向 `catalog_sales` 及 `cs_order_number` + `cs_item_sk` 两列（1..n） | 规则类型在词表内；每个作用目标存在 |
| `QualityRule` 非空 | `type=NOT_NULL`、`inDomain=domain:test_db/sales_channel`，`on` 指向 `catalog_returns.cr_return_amount` | 同上 |
| 质量缺口登记 | `store_sales`、`store_returns`、`web_sales`、`web_returns` 四张未覆盖事实表的真实质量摘要为 `ruleCount=0`，各登记一条 `OpenQuestion`（`category=quality-gap`，`blocking=false`，`affects` 指向对应 `SourceEntity`） | 事实表无规则覆盖时必须有显式缺口（G14） |
| `AcceptanceItem` 退货损失率可复算 | 与财务月报差异 ≤ 0.5 个百分点；`covers` 指向 `catalog_return_loss_rate` | 覆盖的指标必须存在 |
| `OpenQuestion` 退货状态判定列 | `category=caliber`，`blocking=true`，`affects` 指向 `catalog_return_amt`，并通过 `affectsAttribute` 指向 `{entityId:"metric:test_db/sales_channel/catalog_return_amt", path:"Metric#caliber.validity"}`；指标状态保持 `draft` | 实体级与属性级影响分开表达；属性路径必须在 §5.3 白名单内；该问题阻断指标转 `confirmed` |

```json
{
  "type": "TimeRequirement",
  "id": "time:test_db/sales_channel/default",
  "attributes": { "refreshFrequency": "daily", "deadline": "T+1 08:00" },
  "evidence": [{ "kind": "user-input", "ref": "需求确认-时效", "note": "业务要求 T+1 08:00 前产出" }]
}
```

> 真实数据的一处重要缺口：已核查的 `test_db` 事实表质量摘要均为 `ruleCount=0`。这意味着**质量规则只能由需求侧新建，不能声称「已有质量保障」**。在新系统里，这表现为「表缺少 `QualityRule` 覆盖且无缺口登记」的图一致性告警（G14），而不是靠模型在正文里写一句「已配置质量规则」。

#### 3.4.4 同一份实例的三种视图（差异只在模板）

| 视图 | 取数范围 | 关键差异 |
|---|---|---|
| 需求文档（销售渠道域） | 本域全部实体 + 项目级共享实体（模板定义，不绑定目录名） | 只出现业务语言；字段引用仅在第 3/4/7 章以 `display`（`库.表.列`）渲染 |
| 交付映射 | 指标/交付对象/维度/质量/时效 + 英文短名与域码 | 不出现业务正文；公式、单位、精度、空值处理、去重规则、SLA 全量（`dedupRule` 由 `caliber.counting` 渲染） |
| dw-dev 输入契约 | 交付映射 + 需求编号 + 负责人 + 源码文档指针 | 额外带版本号与本体版本，供 G1 做三方对账 |

第 4 章「加工步骤」与第 6 章「使用方」在模板中是自由文本字段，不由本体实体提供（见 §6.5）。

---

## 4. 模块划分（目标形态，从零实现）

> 每个模块标 **[后端]** / **[本地]** / **[构建期]**。边界原则：**一切高频、需要离线可用的判定放本地；一切跨项目共享的发布、确认、冲突检测放后端。**

### 4.1 M1 本体词表与约束：定义与发布 [后端 + 构建期]

**职责**
- 定义实体类、属性类型、枚举、关系白名单、基数、形状约束、图约束。
- 维护词表即配置项（§3.1.2）：域聚类词表按行业分版本，兜底域名、最小表数、问题分类、质量规则类型、刷新周期均为配置。
- 版本化发布：`ontologyVersion` + 约束包版本，多项目共享。
- 提供变更审查：新增/修改约束必须说明影响面（哪些已确认实例会被判为不合规）。

**输入**：领域专家维护的词表源文件（仓库内 JSON/YAML）。
**输出**：不可变的约束包（`vocabulary.json` + `constraints.json` + 版本号 + **签名**），可被本地拉取并缓存。
**边界**：只定义「什么是合法的」，不含任何项目数据；不执行校验。
**失败模式**：签名或版本与本地缓存不一致时拒绝启动校验（不允许「凑合用旧包」）。

### 4.2 M2 实例存储 [本地草稿 + 后端已确认]

**职责**
- 本地：保存本次 run 的草稿实例、证据引用、revision、实体级状态（`draft` / `checked` / `confirmed`）。
- 后端：保存已确认、可跨项目复用的实例（主题域、指标口径、已解决的待确认问题等）。
- 只提供存储原语：`upsert` / `load` / `snapshot`，写入携带幂等键 `(entityId, entityRevision)` 与 `expectedRevision`。
- 强制写入规则：实体必须有稳定 id；关系目标必须存在；每次写入产生 `entityRevision`；不得物理删除，只能标记失效。

**输入**：实体/关系的 upsert 请求（来自工具面）。
**输出**：按 id 或按域裁剪的子图；revision 历史；只读快照。
**边界**：不做语义判断，**不自行判定某个实例是否「共享」**（共享与否由 M9 编排）；本地存储不依赖任何图数据库。
**失败模式**：本地存储损坏时可以从 revision 重建；`expectedRevision` 不匹配返回 `E_CONFLICT_REVISION`。本地存储须支持单写者事务（SQLite WAL）；JSONL 仅作不可变追加日志，不作为并发写主存。

### 4.3 M3 约束编译器 [构建期 + 本地启动时]

**职责**
- 把声明式约束编译成**固定解释器**可执行的规则 IR 与索引需求（例如「`Metric.fromField` 基数 ≥1」编译成一次反向边计数）。
- 生成运行时需要的索引声明（按域、按字段 id、按名称）。
- 保证同一份约束包在任何机器上编译出**完全相同**的校验行为（确定性、无随机、无网络）。

**输入**：M1 的约束包（含签名）。
**输出**：校验器 IR（规则 id、作用域、目标实体类、失败码、定位路径）与索引清单。
**边界**：只接受白名单 `kind`：`required` / `enum` / `unique` / `cardinality` / `relation-required` / `closure` / `attribute-agreement`；由固定解释器执行，**不在运行期生成可执行代码**。不读取实例；不产生业务文案。
**失败模式**：签名校验失败或编译失败必须阻断（不能跳过某条约束继续跑）。

### 4.4 M4 本地校验器（形状档 + 图档）[本地]

**职责**
- 形状档：必填、类型、枚举、基数、唯一性、格式。
- 图档：字段解析、关系完整性、跨域一致性、断言冲突、域闭包。
- 按规则作用域（§5.4）区分 entity-local、global、run-diff 三类执行时机。
- 输出结构化 finding：规则 id、实体 id、属性路径、证据、严重级、是否阻断。

**输入**：实例子图 + 约束 IR + 全列索引 `fullColumnIndex`（表 → 全列：类型、是否分区、是否主键）。索引有两个同构来源：**P6 之前由 E1 在本地生成**——生成时机是 E1 事实映射阶段，数据来自 E0 采集产物（`POST /api/agent/retrieval/tables` 的按库枚举 + 表详情），与 `SourceEntity` / `SourceField` 同一遍生成、同批落库，因此不会与实例漂移；P6 之后可切换到 M8 语义视图的同名输出。G3 / G9 的字段存在性判定与 G13 的表成员判定都只用这份索引，不依赖后端是否已接入。**run 内索引不可变**：P6 的切换只发生在 run 开始时（与 `semanticViewVersion` 一起钉住），切换时整份替换、不合并本地与 M8 两份索引；`tableKind` 只由 E1 写入，M8 的同名字段只用于一致性校验，冲突时以 E1 为准并返回 `E_VIEW_STALE`。
**输出**：finding 列表；按实体可重算（幂等）。
**边界**：**不调用模型**；不做「内容好不好」的判断；单次校验只读，不改实例。
**失败模式**：索引缺失时必须给出「无法判定」（`unknown`）而不是「通过」；表存在但无权限时返回 `E_UNVERIFIABLE_PERMISSION`，不得报成 `UNKNOWN_TABLE`。

### 4.5 M5 渲染器（文档 / 交付映射 / 下游契约）[本地]

**职责**
- 按域与章节模板查询实例，渲染三类视图。
- 视图字段标注 `derivedFrom`，确保同一事实只有一个来源。
- 渲染后做一次「回读断言」：从渲染结果反解析关键结构（章节齐全、指标表列数、字段引用可解析），失败即拒绝产出。

**输入**：同一只读快照上的实例查询结果 + 视图模板 + 词表（枚举标签）。
**输出**：Markdown 文档、交付映射 JSON、下游契约 JSON；三者带同一 `instanceVersion`。
**边界**：不补全、不推断、不改写实体；模板里没有的实体不下发；第 4/6 章的模板自由文本字段不由实体提供，也不做补全。
**失败模式**：任一视图渲染失败则三份一起失败（不允许文档成功、契约失败）；`weak` 域默认返回 `E_WEAK_DOMAIN`，只有 `allowWeakDomain=true` 且记录用户确认才渲染，并在交付物中标注 `weak` / `weakReasons`。

### 4.6 M6 agent 工具面（实例读写与查询）[本地]

**职责**
- 给模型暴露**受限**的实例操作：读子图、单实体提案、单实体校验、按域查询、渲染、提交。
- 所有写操作都带证据引用；无证据或证据不存在直接拒绝。**唯一豁免是以整份 run 证据快照为证据的确定性生成实体**：`SourceEntity`、`SourceField`、`SubjectDomain`、`ExternalIndicator`，以及迁移期由代码写入的 `ArchiveArtifact`；它们不逐条写 `evidence`。其余实体（目标、场景、指标、时效、质量规则、验收项、待确认问题）无证据一律拒绝。证据类型取 `EvidenceArtifact.type`（table / field / indicator / quality / preview / user-input / entity），`ref` 统一使用实体/字段 id（如 `table:test_db/catalog_sales`、`f_7c2a`），不使用 `库.表.列` 展示字符串。
- 所有返回体做预算裁剪（按条数与字节上限），避免把全量清单灌进上下文。

**建议接口形态**（命名可调整，语义是重点）：

| 工具 | 输入 | 输出 | 说明 |
|---|---|---|---|
| `onto_view` | `runId`, `domain`, `view=outline\|subgraph\|fields` | 裁剪后的实体摘要 | 只给模型「可用实体清单 + 关键列（`displayColumns`）」，不给全量 |
| `onto_propose` | `type`, `payload`, `evidenceRefs` | 单实体形状与 entity-local 规则校验结果 + 临时 id | 逐条提案、逐条校验，不整批 |
| `onto_commit` | `entityIds[]` | 失败实体列表 + global 规则结果（不含交付级闭包） | 批量提交只是传输层批量，判定仍是逐条；只返回失败实体，不回滚已通过项；交付级 `G9` 闭包只在 `onto_render` 判定 |
| `onto_query` | 命名查询（如 `metricsByDomain`、`unresolvedFields`） | 有界结果 | 只允许白名单查询，不开放任意图查询语言 |
| `onto_check` | `entityIds?`, `domain?` | finding 列表 | 复算入口，审查闭环使用 |
| `onto_render` | `domain`, `views[]`, `allowWeakDomain?` | 三类视图与校验结论 | **唯一写盘入口**，内部调 M5 完成落盘；`weak` 域默认返回 `E_WEAK_DOMAIN` |

**边界**：工具面不直接写任意路径；唯一写盘经 `onto_render` 调 M5 完成。
**失败模式**：任何工具返回 `unavailable` 时必须显式降级说明，不允许静默返回空集合。

### 4.7 M7 审查与修复闭环 [本地]

**职责**
- 语义档审查：模型读实体子图 + 证据，产出挂在实体上的 finding。
- 修复：按 finding 定位到实体/属性，走 `onto_propose` 单点修改。
- 复算：关闭 finding 必须重跑对应图档校验并记录结果摘要（不是「文本变了」）；run-diff 产出的 `caliber-change` finding 同样进入闭环，无基线时保持 `unknown`。

**输入**：finding 列表、实体子图、复算结果。
**输出**：关闭/未关闭状态、复算凭据、剩余阻断项。
**边界**：模型不能自行把 finding 标为已修复；只有复算通过才允许关闭。关闭凭据固定为 `{entityId, entityRevision, ruleId, instanceVersion}`。
**失败模式**：复算不可执行（索引缺失）时保持 `open`，并标注原因。

### 4.8 M8 语义视图（后端裁剪的资产视图）[后端]

**职责**
- 把资产目录映射成两层输出：
  - `fullColumnIndex`：表 → 全列（含类型、是否分区、是否主键），供 M4 做字段解析与类型判定；
  - `displayColumns`：每表 ≤8 个关键列，供模型视图（`onto_view`）使用。
- 视图带 `configVersion` / `updatedAt` / `authStatus`，供本地判断是否过期、是否可核实。

**输入**：资产目录（库表元数据、指标、质量摘要）。
**输出**：`fullColumnIndex` + `displayColumns`；每表带 `tableKind` 与 `authStatus: ok | forbidden | not_found`。`shared` 由本地 E1 从全局 `shares` 派生；若 M8 也输出 `shared`，只作缓存提示，必须与本地 `shares` 一致。`tableKind` 的权威由 E1 写入；M8 的同名字段只用于一致性校验，冲突时以 E1 为准并标记视图过期（`E_VIEW_STALE`）。P6 切换发生在 run 开始时，整份替换、不合并。
**边界**：只读；不返回原始数据值；**不提供域归属**（域聚类与 `contains` / `shares` 由 E1 本地确定性生成）。**不把无权限资产隐藏成不存在**：`forbidden` 必须显式返回，M4 据此给 `E_UNVERIFIABLE_PERMISSION`（`unknown`）。`fullColumnIndex` 不是 M8 独有：P6 之前同一结构由 E1 本地从 E0 采集产物生成（§4.4），M8 接入后是它在后端的替代来源，两者必须同构（同字段、同 `tableKind` 判定）。
**失败模式**：视图不可用时本地降级为「仅用缓存 + 用户口述」，并明确标注不可核实的范围；本地 `fullColumnIndex` 已由 E1 生成时，表成员与列存在性判定不受影响，只有 `authStatus` 类判定降级为 `unknown`。

### 4.9 M9 同步、确认与冲突检测 [后端 + 本地客户端]

**职责**
- run 开始时钉住本体版本与语义视图版本。
- 收口时把确认过的实例回写后端；回写幂等键为 `(entityId, entityRevision)`。
- 冲突检测：默认只做**同名 / 同短名精确比对**；同义检测为可选语义任务（模型执行，默认关闭）。
- 同名不同口径时 fork 为项目级并产出冲突清单，不覆盖基线。
- `run-diff` 任务：输入上一共享基线的 `Metric` 快照与本次 `Metric` 快照，输出 `caliber-change` finding；无历史基线时返回 `unknown`，不得判通过。

**输入**：本地已确认实例 + 版本快照 + 上一共享基线快照（run-diff）。
**输出**：回写结果、冲突清单、`caliber-change` finding、`notShared` 标记。
**边界**：只做钉版本、回写编排、冲突检测与 run-diff；不实现存储原语（那是 M2）。冲突检测与 run-diff 是低频动作，不在每次校验里做。
**失败模式**：回写失败不回滚本地结果，但必须显式标记「未同步」。共享后端不可达时，本地草稿仍可读写，标记 `notShared=true`，共享库只读。

### 4.10 模块依赖关系

```
M1 词表/约束 ──► M3 编译器 ──► M4 校验器 ──► M7 审查闭环
      │                          ▲                │
      │                          │                ▼
      └──────────────► M6 工具面 ◄──── M2 实例存储 ◄── M5 渲染器
                                   ▲
                         M8 语义视图 │ M9 同步/冲突
```

关键点：**M5 渲染器只依赖 M2 与 M1，不依赖模型**；**M4 校验器只依赖 M2 与 M3，不依赖网络**。这两条决定了离线可用与结果可复现。

---

## 5. 校验分三档

### 5.1 第一档：形状约束（声明式）

覆盖：必填、类型、枚举、格式（短名/域码/需求编号）、基数（数组长度、关系最小/最大）、唯一性（指标名项目内唯一、短名域内唯一）。

表达方式：词表里的 `constraints.shape[]`，`kind` 限定在 §4.3 的白名单内。示例：

```json
{
  "constraints": [
    { "id": "S-METRIC-01", "target": "Metric", "kind": "required", "path": "unit",
      "message": "指标必须给出单位", "severity": "error" },
    { "id": "S-METRIC-02", "target": "Metric", "kind": "enum", "path": "granularity",
      "valuesRef": "timeGrainVocabulary" },
    { "id": "S-METRIC-03", "target": "Metric", "kind": "unique", "path": "name", "scope": "project" },
    { "id": "S-METRIC-04", "target": "Metric", "kind": "required", "path": "caliber.timeBasis.fieldRefs" },
    { "id": "S-METRIC-05", "target": "Metric", "kind": "required", "path": "filterExpr",
      "message": "指标必须显式声明过滤条件（无过滤写 op=true）", "severity": "error" },
    { "id": "S-METRIC-06", "target": "Metric", "kind": "attribute-agreement",
      "entities": ["Metric.filterExpr.op", "Metric.filterExpr.clauses"],
      "message": "op=true 时 clauses 必须为空；op=and|or 时 clauses 至少 1 条", "severity": "error" },
    { "id": "S-METRIC-07", "target": "Metric", "kind": "enum", "path": "unit",
      "valuesRef": "metricUnits", "severity": "error" },
    { "id": "S-METRIC-08", "target": "Metric", "kind": "enum", "path": "nullHandling",
      "valuesRef": "nullHandling", "severity": "error" },
    { "id": "S-TIME-01", "target": "TimeRequirement", "kind": "enum", "path": "refreshFrequency",
      "valuesRef": "refreshFrequencies", "severity": "error" },
    { "id": "S-ENTITY-01", "target": "SourceEntity", "kind": "attribute-agreement",
      "entities": ["SourceEntity.columnCount", "SourceEntity.hasField"],
      "when": { "columnInventory": "complete" },
      "message": "columnInventory=complete 时 columnCount 必须等于 hasField 计数", "severity": "error" },
    { "id": "S-ENTITY-02", "target": "SourceEntity", "kind": "unique", "path": "contains",
      "scope": "project", "message": "每个 SourceEntity 恰有一个 contains 父域", "severity": "error" },
    { "id": "S-SCENE-01", "target": "AnalyticScene", "kind": "cardinality", "relation": "usesDimension", "min": 1 }
  ]
}
```

`S-METRIC-04` 的 `required` 作用在映射上表示：至少有一个占位符完成绑定，且 `template` 中的占位符与 `fieldRefs` 键一一对应。`S-METRIC-07` / `S-METRIC-08` / `S-TIME-01` 负责枚举取值（`metricUnits` / `nullHandling` / `refreshFrequencies`）；`S-ENTITY-01` / `S-ENTITY-02` 负责 `columnCount` 与 `hasField` 的一致性、以及 `contains` 反向唯一。

这一档的价值不是「更强」，而是**可发布、可版本化、可解释**：规则是数据，不是散落在代码里的 if。`S-METRIC-03` 的作用域是**项目内**（global 规则只在项目内全图比较），不是跨项目全局：跨项目同名指标由 M9 的冲突检测处理（§4.9），不靠这条形状规则。`S-METRIC-02` 只校验 `code` 存在；`line` / `order` 的 `kind=row`，与时间粒度的匹配属语义档。

### 5.2 第二档：图一致性（重点）

这一档是当前手写规则**结构上做不到**的部分。下面每条都给「规则 → 真实可检出的问题 → 现有实现为什么检不出」。**本档共 10 条图规则**：G1、G2、G3、G6、G8、G9、G10、G11、G13、G14（编号沿用总线编号，G4/G5/G7/G12/G15 不在本档，去向见本节末）。

| # | 规则 | 用真实数据能检出的问题 | 现有实现为何检不出 |
|---|---|---|---|
| G1 | 非派生指标至少 1 条 `fromField` 且目标字段存在；派生指标至少 1 条 `derivedFrom`、**不得同时有** `fromField`，且 `formula` 的占位符数量必须等于 `derivedFrom` 数量、按顺序一一绑定 | 「目录渠道退货损失率」只写了公式、既无依赖指标也无源字段，应判为不可落数 | 字段引用校验只校验「写出来的引用」，没写引用就通过（P1） |
| G2 | 口径 `template` 中的每个占位符都能在 `fieldRefs` 中解析到 `SourceField`；`template` 内不得出现未绑定的 `库.表.列` 字面量——**字面量定义为反引号包裹、以 `.` 分隔的三段标识符**（正则 `^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){2}$`）；反引号外命中同样三段式且命中 inventory 的，也按未绑定字面量处理（对应现实现 `field-refs.ts` 的 `E21_FIELD_REF_UNMARKED`）；`fieldRefs` 不得含模板未使用的键；`filterExpr.clauses[].fieldRef` 同样可解析；若实例导入时显式带 `display`，必须与渲染值一致 | 口径写 `test_db.catalog_sales.cs_ext_sales_prise`（拼错）会因未绑定字面量被检出 | 现值 R21 只覆盖第 3/4/7 章文本，且以三段字符串为身份 |
| G3 | `Metric.timeField` 必须存在，且满足：① 列类型为 `date`/`timestamp`/`datetime`；② 列名匹配 `*_date_sk`/`*_time_sk`，且所属 `SourceEntity` 有 `referencesDimension` 指向 `dimensionTypes.code=time` 的 `Dimension`；③ 命中分区列 `dt`/`date` | 指标写 `cr_returned_date_sk` 但表里只有 `cr_returned_time_sk` | 现值时间口径是自由文本，无引用（P5） |
| G6 | `Metric.serves` 非空；每个 `AnalyticScene` 至少被一个指标引用；每个场景至少有一条 `supports` 指向存在的 `BusinessGoal`；每个 `usesDimension` 目标必须存在 | 「目录渠道退货原因分析」写在第 2 章却没有任何指标服务它，或场景没有支撑目标、维度目标不存在 | 现值是子串匹配 + info 级（P2） |
| G8 | 同一 `Metric` 内，`Object.values(caliber.timeBasis.fieldRefs)` 必须恰好等于 `[timeField]` | 口径写「按销售日期」、时间字段却是「发货日期」 | 两处各自合法，无交叉校验（P5） |
| G9 | **一次交付只有一个可见集合**。设该次交付的域为 `D`，`V(D) = contains(D) ∪ shares`（`shares` 按 §3.2 准入）。交付内所有引用源表/源字段或依赖其他指标的实体（`Metric.fromField`、`timeField`、`filterExpr.clauses[].fieldRef`、`caliber.*.fieldRefs` 的 values、`Metric.derivedFrom` 的目标指标、`Dimension.resolvesTo`、`QualityRule.on`）必须**全部**落在同一个 `V(D)` 内（字段目标按 `hasField` 父表折算到表）。归属：`Metric` / `Dimension` / `QualityRule` 均按 `inDomain`；`derivedFrom` 的目标指标还必须与 `D` 同域；不再按「它指向的表属于哪个域」或「它出现在本次交付」反推。任一条引用落在 `V(D)` 外即整次交付失败，不允许把不同引用分别挂到不同域上各自满足 | 正例：`dim:test_db/date` 解析到 `date_dim`，该表在全局 `shares`，销售渠道域与客户与会员域的交付都通过。反例①：`dim:test_db/customer` 解析到客户域表 `customer`（未 `shares`），销售渠道域交付引用它 → 判失败。反例②：同一销售渠道交付里指标 A 引用 `catalog_sales`、指标 B 声明 `inDomain=sales_channel` 却引用 `customer` → 判失败；G9 只能保证同一次渲染内共用 `V(D)`，若 B 确实属于客户域，必须改 `inDomain` 并单独交付，该变更会留 `entityRevision` 并由 M9 `run-diff` 标记，G9 不阻止也不会把它算成同一次交付 | 字段索引是全量的，不按域裁剪（P9）；现值没有「交付」这一判定单位，只有单条文本检查 |
| G10 | 维度必须解析到真实列或已注册维度表：`resolvesTo` 至少 1 个目标，且每个目标要么是 `SourceField`，要么是满足 `tableKind=dim` 且存在 `Dimension --resolvesTo-->` 指向它的 `SourceEntity` | 「商品」维度指向 `test_db.item`，但该表列清单未取到 | 维度是自由文本（P4） |
| G11 | 验收项必须覆盖至少一个存在的指标；被引用的指标必须存在 | 验收项 `covers` 指向不存在的指标 id | 现值靠后缀正则猜（P7） |
| G13 | 拆成两部分。**G13a 硬规则（error）**：`contains` 非空；`contains` 中每张表都存在于本次 run 的 `fullColumnIndex`（P6 前由 E1 本地生成，P6 后可由 M8 提供，见 §4.4）；至少一张 `tableKind=fact`。**G13b weak 标记（不报 error）**：按 §3.1.2 的词表判定 `weak` 与 `weakReasons`，写入域实例并在收口告警；`weak` 域能否渲染由 `onto_render` 的 `E_WEAK_DOMAIN` 闸门决定 | 「其他数据」域只有 4 张维表/工具表，应标 weak 而不是当正常域出文档 | 现值只有数量下限合并，无「无事实表」判定 |
| G14 | 域收口时，`tableKind=fact` 的表必须被 `QualityRule` 覆盖（`on` 指向该表；或指向字段，字段所属表由 `hasField` 反向边确定），或存在显式缺口登记（`category=quality-gap` 的 `OpenQuestion`） | `test_db.catalog_sales` 质量摘要为 0，却没有任何缺口登记 | 现值只在提示词里要求「质量摘要为空是正常的」，没有结构告警 |

**「一次交付」的定义**：一个域的一次 `onto_render(domain, views[])`，本次产出的全部视图共用同一份实例快照与同一个可见集合 `V(domain)`。G9 的判定单位就是它；同一域重复渲染时各自独立判定，不得把上一次交付的可见集合借给下一次。交付单位是渲染，不是提交：`onto_commit` 没有 domain 作用域，不承担交付级闭包，只做逐条与 global 规则。

**本档不包含**：粒度冲突（G4）、单位与公式语义（G5）、跨域同名指标口径一致性（G7），降为第三档语义 finding（§5.3）；G4 中「时间字段存在性」并入 G3；G12 改为确认守卫（§5.5）；G15 跨 run 差异移出本档，改为 M9 的 `run-diff` 任务（§4.9）。

**关键区分**：G2 是「引用可解析」，现有实现已经做对；G1/G3/G6/G8/G9/G10/G11/G13/G14 是「**关系存在性、方向、基数和闭包**」，这才是图一致性真正新增的能力。

**规则表达形式**（示意，不是最终语法）：

```json
{
  "id": "G-METRIC-01",
  "kind": "relation-required",
  "from": "Metric", "relation": "fromField", "to": "SourceField",
  "min": 1,
  "unless": { "relation": "derivedFrom", "min": 1 },
  "message": "指标「{name}」没有任何源字段，无法判定可落数",
  "severity": "error",
  "locate": ["Metric.fromField"]
}
```

```json
{
  "id": "G-DOMAIN-02",
  "kind": "closure",
  "deliveryScoped": true,
  "from": ["Metric", "Dimension", "QualityRule"],
  "visibleSet": { "domain": "$deliveryDomain", "via": ["contains", "shares"], "sharesIsGlobal": true },
  "domainOwnership": { "via": "inDomain" },
  "sameDomain": { "relation": "derivedFrom", "target": "Metric", "by": "inDomain" },
  "to": ["SourceEntity", "SourceField"],
  "mode": "single-visible-set",
  "message": "本次交付引用的 {field} 不在同一可见集合 V({domain}) 内（不允许跨域分别满足）",
  "severity": "error"
}
```

```json
{
  "id": "G-CONSISTENCY-01",
  "kind": "attribute-agreement",
  "entities": ["Metric.timeField", "Metric.caliber.timeBasis.fieldRefs"],
  "mode": "exact-set",
  "message": "指标「{name}」正文时间口径与时间字段不一致：{a} vs {b}",
  "severity": "error",
  "locate": ["Metric.caliber.timeBasis"]
}
```

### 5.3 第三档：语义判断（模型，但结构化）

模型只做图档判不了的判断：目标是否成立、场景是否真的服务目标、口径是否业务上合理、验收门槛是否可度量，以及三个图档排除的子类型：

| 子类型 | 判什么 | 为什么不能确定性判定 |
|---|---|---|
| `grain-conflict` | 派生指标的分子/分母粒度是否一致；正文声称的粒度是否与 `granularity` 相符 | 需要读公式业务含义与依赖链，不是单点属性比较 |
| `unit-semantics` | 单位与表达式语义是否匹配（`%` 是否有分母、金额量级是否合理） | 只读 `formula` 文本，不承诺可解析 AST；单位换算仍需业务判断 |
| `cross-domain-caliber` | 跨域同名指标的口径是否等价 | 需要业务语义等价判断；同名/同短名精确比对由 M9 冲突检测执行 |

`caliber.validity` 文本与 `filterExpr` 的一致性不在图档：由语义审查承担，finding 路径 `Metric#caliber.validity`；图档只校验 `filterExpr` 的形状与字段可解析。

**属性路径白名单**（finding 的 `subject.path` 与 `AttributeAssertion.path` 共用）：

- 实体属性：`<Entity>#<attribute>`；
- 值对象子路径：`<Entity>#caliber.<objectScope|counting|timeBasis|validity|attribution>[.<fieldRefs>[.<占位符>]]`；
- 关系路径：只允许 §3.2 白名单中的关系名。

`AttributeAssertion.path` 必须使用同一格式，例如 `Metric#caliber.validity`，不得写 `caliber.validity`。**不在白名单内的路径视为无效**，不进入闭环。

**强制约束**：

1. 产出必须是 `ReviewFinding` 实体：`ruleId`、`subject{type,id,path}`、`severity`、`evidence`（必须引用实体属性或证据条目，不允许空证据）、`suggestion`、`status=open`。
2. `subject.path` 必须落在上面的路径白名单内。**不在路径白名单内的 finding 视为无效**，不进入闭环。
3. 不允许输出「整篇文档」级别的结论，必须挂到具体实体；挂不上实体的结论视为无效。
4. 修复流程：`finding → onto_propose(实体属性) → onto_check(实体) → 复算通过 → finding 关闭`。
5. **关闭必须带复算凭据**：`{entityId, entityRevision, ruleId, instanceVersion}`。凭据缺失或 revision 不一致的 finding 不允许关闭。
6. 语义档不允许直接修改文档；文档只能由渲染器从实例重出。

一条符合定位白名单的 finding 示例：

```json
{
  "type": "ReviewFinding",
  "id": "finding:run-20261124/014",
  "attributes": {
    "ruleId": "semantic.unit-semantics",
    "subject": { "type": "Metric", "id": "metric:test_db/sales_channel/catalog_return_loss_rate", "path": "Metric#caliber.counting" },
    "severity": "medium",
    "evidence": [{ "kind": "entity", "ref": "metric:test_db/sales_channel/catalog_return_loss_rate#unit", "note": "unit=%" }],
    "suggestion": "在 counting 中写明分子分母及分母为零的处理，使 % 有明确分母",
    "status": "open"
  }
}
```

这一档的设计目标不是「让模型更准」，而是**让模型没有机会绕过结构**：它可以提意见，但不能改事实，也不能自己宣布问题已解决。

### 5.4 规则作用域

`onto_propose` 是逐条校验，但全局唯一、场景覆盖、验收覆盖、域闭包只能看全图；跨 run 差异还需要历史快照。因此规则分三档作用域，另有交付级闭包在渲染时单独执行：

| 作用域 | 规则 | 何时跑 |
|---|---|---|
| entity-local | 单实体形状（不含唯一性）、G1、G2、G3、G8、G10，以及 G9 的逐条引用判定（每条引用是否落在当前交付的 `V(D)` 内） | `onto_propose` |
| global | `S-METRIC-03`、G6、G11、G13、G14 | `onto_commit` / 域收口 |
| delivery | G9 的闭包整体（同一交付内所有引用共用同一个 `V(D)`） | `onto_render`（一次交付） |
| run-diff | G15（`caliber-change`） | M9 版本比对 |

G9 拆成两半执行：逐条引用判定可以在 `onto_propose` 完成，因为 `V(D)` 由 E1 在本地确定性生成并被本次 run 钉住，判定单条指标时不需要遍历全图；「同一次交付的所有引用必须共用一个 `V(D)`」需要看整次交付的引用集合，因此在 `onto_render`（一次交付）复核。`onto_commit` 没有 domain 作用域，不做交付级闭包；G9 也不阻止事后改 `inDomain` 再拆分渲染——这类变更留 `entityRevision`，由 M9 `run-diff` 标记为归属变更。G13 的成员判定只用本地 `fullColumnIndex`（P6 前由 E1 生成，§4.4），不等后端接入。G14 在域收口时执行，扫描该域全部 `tableKind=fact` 表与全部 `QualityRule` / `quality-gap` 的 `OpenQuestion`；G15 的输入是上一共享基线快照与本次实例快照，无历史基线时返回 `unknown`。global 规则失败时只返回失败实体，**不回滚已通过项**。

### 5.5 确认守卫

存在 `blocking=true` 且 `affects` 指向某实体的 `OpenQuestion` 时，该实体禁止从 `checked` 转 `confirmed`，返回 `E_CONFIRM_BLOCKED`。这是一条状态迁移前置条件，不是图规则；解除条件是该问题关闭（或降级为非阻断并记录理由）。

---

## 6. 编写流程

### 6.1 流程与职责边界

| 阶段 | 动作 | 谁做 | 确定性要求 |
|---|---|---|---|
| E0 证据采集 | 拉取域裁剪视图（表、列、注释、已有指标、质量摘要） | 代码 | 只读、有界、可降级 |
| E1 事实映射 | 表→`SourceEntity`（含 `tableKind`、`columnInventory`）、列→`SourceField` 与 `hasField`、外部指标→`ExternalIndicator`、质量摘要证据（`ruleCount`/最近运行状态/问题规则数）、域聚类与 `contains` / `shares`（`shares` 仅取用户确认的共享维表清单）、本地 `fullColumnIndex` | 代码 | **完全确定性，不经模型**；不产出 `QualityRule`；模型不得写 `shares` |
| E2 目标提案 | 在「可用实体清单 + 约束」下产出 2–5 个 `BusinessGoal` 候选，每个必须挂真实证据 | 模型 | 候选数量、证据类型、置信度由代码算 |
| E3 场景提案 | 在目标 + 可用实体下产出 `AnalyticScene`，并声明 `supports` 边 | 模型 | 场景必须能落到至少一个候选指标可服务的实体 |
| E4 指标实例化 | 逐条 `onto_propose(Metric)` → 形状校验 → entity-local 规则 | 模型 + 代码 | **逐条即时校验，不整批拒绝** |
| E5 其余实体 | 维度、质量规则、时效要求、验收项、待确认问题逐条实例化 | 模型 + 代码 | 能确定性推导的直接推导，模型只命名/补语义 |
| E6 图校验 | global 规则 + 域收口 + 跨域检查 | 代码 | 0 token |
| E7 语义审查 | finding 挂实体与属性路径 | 模型 | 产出结构受限 |
| E8 修复复算 | 定位实体 → 修改 → 复算 | 模型触发 + 代码判定 | 关闭必须有凭据 |
| E9 渲染交付 | 三类视图 + 回读断言 | 代码 | 唯一写盘入口 |
| E10 回写共享 | 确认实例回写后端 + 冲突检测 + run-diff | 代码 | 低频；失败可降级 |

### 6.2 「证据到实例」为什么必须是确定性的

现状已经有可证明的确定性环节：主题域聚类是纯函数，每张表带 `basis` + `reason`；候选目标的置信度由工具按证据类型计分，不接受模型自评。【事实：`agentkit/req-doc/lib/domains.ts` 的 `groupInventoryDomains`；`agentkit/req-doc/tool/goal-candidates.ts` 的 `scoreCandidate`】

这里要把确定性说准：域聚类的确定性是**同一词表版本下的确定性**。词表本身随行业配置（§3.1.2），换词表版本会得到不同的划分；同一版本、同一 inventory 才保证同样的域划分与域码。词表未命中的表标 `unclassified`，并入 `domainFallbackName` 兜底域（固定 `weak`），并逐表登记 `OpenQuestion`（`category=scope`）；不得静默丢弃，也不得把兜底域当作正常业务域。

新系统把这条原则扩展到全部事实层：**表、列、注释、已有指标、质量摘要、域划分**这六类事实只能由代码写入实例。已有指标映射为 `ExternalIndicator`（事实，代码写）；模型选择引用某个外部指标后，才派生出一个 `Metric`（语义断言，模型提案），链路落点是 `Metric --basedOnExternal--> ExternalIndicator`（§3.2，不进 MVP、不由图规则强制）。该 `Metric` 仍须满足 G1（`fromField` 或 `derivedFrom`）；`basedOnExternal` 只表来源，**不能替代源字段**。模型能写的只有：目标、场景、指标定义与口径、维度命名、验收表述、待确认问题。

判断标准很简单：**如果一个实体的值可以由证据唯一决定，就不允许模型写；如果同一份证据可以产生多种合理表述，才交给模型。**

### 6.3 场景与目标为什么不能自由写作

自由写作的根本问题是**无法校验**：模型可以写出一个业务上很漂亮、但没有任何数据能支撑的目标。目标形态改为「在候选集合上选择或改写」：

- 候选由代码基于真实证据生成（表、已有指标、质量摘要、用户原文）；
- 每个候选带 `evidence[]`，引用不存在的证据整批拒绝；
- 模型只能选择、合并或改写，不能凭空新增没有证据支撑的候选；
- 用户选择结果决定 `goalSource`（user / derived / derived-confirmed），置信度由代码计算且不因用户授权而抬高。

### 6.4 指标为什么要逐条校验

现状是整批原子：一条指标不合格，整批退回重提（P11）。后果是「一个错误放大成 N 条重做」，并且模型很容易在重提时改动已经通过的条目。

目标形态：`onto_propose` 每次只接收一个指标，返回该指标的形状 + entity-local 规则结果与临时 id；模型改一条、过一条；最后 `onto_commit` 做批量落盘与 global 规则校验。**判定粒度是实体，提交粒度是传输批次**。`onto_commit` 遇到 global 规则失败时只返回失败实体，不回滚已通过项。

### 6.5 9 章模板与实体映射

9 章结构与「一域一文档」是产品固定的**呈现模板**（§2.4），不是本体建模对象。模板只决定「哪些实体、按什么顺序、渲染到哪一章」：

| 模板章节（固定） | 主要实体来源 | 模型参与度 |
|---|---|---|
| 1. 需求背景 | `BusinessGoal` + 使用对象 + 决策场景 | 低（选目标时已确定） |
| 2. 可分析场景 | `AnalyticScene` | 中（提案） |
| 3. 数据指标 | `Metric`（含 `filterExpr` / `formula`）+ `MeasureCaliber` + `Dimension` | 高（定义与口径） |
| 4. 数据范围与加工逻辑 | `SourceEntity` / `SourceField` + 域表闭包；加工步骤为模板自由文本 | 中（步骤表述） |
| 5. 数据时效要求 | `TimeRequirement` + `refreshFrequencies` 词表 | 低 |
| 6. 数据输出方式 | `DeliveryObject`；使用方为模板自由文本 | 低 |
| 7. 质量检查要求 | `QualityRule` + 质量摘要缺口 | 中（规则选择） |
| 8. 优先级与验收标准 | `AcceptanceItem` + `covers` 关系 | 中（门槛表述） |
| 9. 待确认问题 | `OpenQuestion` + 阻断标记 | 低（大部分由代码从缺口生成） |

模板约束：字段引用只出现在第 3/4/7 章，且只以 `fieldRef.display` 渲染；模板未列出的实体不下发。调整章节顺序或展示列只改模板，不改实例。

第 4 章「加工步骤」与第 6 章「使用方」是模板自由文本字段，不由本体实体提供；若后续要求结构化，再新增 `ProcessingStep` / `Consumer` 实体，并排在 P2 之后。`Metric.sla` 是指标级 SLA，`TimeRequirement.deadline` 是域级产出时限，二者不互相派生；第 5 章只渲染 `TimeRequirement`，指标表渲染 `Metric.sla`。

---

## 7. 哪些能力必须由确定性代码承担（不能交给模型）

> 这一节替代「哪些部分建议长期保留现有实现」。判断标准不是「现值写得好不好」，而是**错了会不会静默通过**。

| 能力 | 为什么不能交给模型 | 失败后果 |
|---|---|---|
| 证据采集与裁剪 | 模型无法保证「只读、有界、不越权」；也无法保证同样的输入得到同样的清单 | 越权读取、预算失控、上下文被灌满 |
| 表/列/域/指标的映射 | 这是「事实」，一旦允许模型写，就会出现不存在的表和不存在的列 | 文档引用幻觉，下游建表失败 |
| 字段引用解析 | 需要精确的 id 查找与集合运算，模型只能「看起来像」 | 拼错的列名被当成合法 |
| 关系存在性与基数 | 模型倾向于补全缺失关系（它会把「应该有」写成「有」） | 图看起来完整，实际悬空 |
| 唯一性/一致性判定 | 需要全局视角与稳定排序，模型没有稳定全局视图 | 同名指标、重复短名、跨域冲突 |
| 域闭包与可见性 | 需要知道「这个域能看到哪些表」，模型只看到被喂进去的部分 | 跨域引用越界 |
| 版本钉住与冲突检测 | 需要不可变快照与确定性比对 | run 期间口径漂移，无法复现 |
| 渲染与回读断言 | 渲染必须是纯函数；回读断言必须能拒绝产出 | 文档与契约不一致，且无人发现 |
| 证据存在性校验 | 模型会把不存在的路径写进证据引用 | 审查结论无据可查 |
| 复算与 finding 关闭 | 「文字改了」不等于「问题解决了」 | 未修复问题被标记为已修复 |
| 闸门与降级判定 | 必须 fail-close，且降级原因要准确 | 目录不可用被误报成「没有数据」 |

反过来，模型应当承担的只有四类：

1. **在候选集合上做选择**（目标、场景、质量规则类型）。
2. **用业务语言表述**（指标定义、口径正文、验收门槛）。
3. **发现结构判不了的问题**（口径是否业务合理、场景是否真服务目标、粒度/单位/跨域口径语义）。
4. **提出修复建议**（挂实体的 finding）。

一句话：**模型负责「说什么」，代码负责「能不能这么说」。**

---

## 8. 部署形态

### 8.1 后端 / 本地划分（已确认）

| 内容 | 位置 | 理由 |
|---|---|---|
| 本体词表与约束（版本化、多项目共享） | 后端 | 需要统一治理与灰度发布 |
| 已确认实例（主题域、指标口径、已解决待确认问题等可复用语义） | 后端 | 跨项目复用与冲突检测的前提 |
| 常驻「语义视图」（资产清单 + 全列索引 + 关键列展示层） | 后端 | 避免 agent 读全量清单，降低上下文与越权风险 |
| 草稿实例、审查发现、章节正文、revision、证据引用 | 本地运行目录 | 高频写、需要离线可用、不应污染共享库 |
| 约束编译器与本地校验器 | 本地 | 校验必须能离线跑；每次网络往返不可接受 |
| 渲染器与工具面 | 本地 | 与工作区文件、run 目录强耦合 |
| 同步/回写/跨项目冲突检测 | 后端（本地只发请求） | 低频、需要全局视图 |

### 8.2 校验器为什么必须本地运行

- 频率：一次 run 里每个实体每次修改都要校验，网络往返数量与编辑次数同阶。
- 可用性：资产目录不可用时仍要能校验已有实例（否则整条流程停摆）。
- 可复现：同一实例 + 同一约束包必须得到同一结果，不受后端版本漂移影响。

落地方式：run 开始时从后端拉取**带签名**的约束包并缓存（签名、版本号都校验），本地判定；只有三件事走后端：
1. 提交（把本地 `confirmed` 实例写入共享库）；
2. 发布（确认某个域/指标口径成为共享基线）；
3. 跨项目冲突检测（同名指标口径不一致、同名短名冲突；默认只做精确比对）。

### 8.3 版本语义

| 版本 | 钉住时机 | 漂移后果 | 处理 |
|---|---|---|---|
| `ontologyVersion`（词表/约束） | run 开始 | 同一 run 内规则变化会让「已通过」的实体变不合规 | 钉住快照；run 中不自动升级；升级需显式重校验 |
| `semanticViewVersion`（域裁剪资产视图） | run 开始 | 表/列变化会导致字段引用突然失效 | 钉住快照；收口时提示「视图已过期」 |
| `entityRevision`（单实体） | 每次写 | 写入覆盖他人修改 | 写操作带 `expectedRevision`，不匹配返回 `E_CONFLICT_REVISION` |
| `instanceVersion`（实例全局） | 每次成功提交 | 视图之间不一致 | 渲染必须在同一只读快照上取数，否则拒绝渲染 |
| `baselineVersion`（上一共享基线） | run-diff 开始时 | 无基线则无法比对口径变更 | 返回 `unknown`，不得判通过 |
| `kitVersion`（agent 套件：`agentkit/<kit>/kit.json` 的 `kitVersion`，如 req-doc 套件） | 部署时 | 新旧工具行为不一致 | 与 `ontologyVersion` 解耦，但需在 run 元数据中同时记录 |

#### 8.3.1 版本定义与事务模型

`entityRevision`：单实体写次数；`instanceVersion`：全局单调整数，每次成功提交 +1。渲染在只读事务快照上取 `(instanceVersion, entities[])`；写操作带 `expectedRevision`，不匹配返回 `E_CONFLICT_REVISION`；finding 关闭凭据 = `{entityId, entityRevision, ruleId, instanceVersion}`。本地存储用 SQLite WAL 保证单写者事务，JSONL 只做不可变追加日志。

### 8.4 降级策略

降级拆成两条独立策略，避免「降级为只读」与「run 仍可完成」互相矛盾：

| 场景 | 行为 | 禁止 |
|---|---|---|
| ① 共享后端不可达 | 本地草稿仍可读写，标记 `notShared=true`；共享库只读 | 不得声称已共享或已做跨项目冲突检测 |
| ② 约束包无缓存 | 拒绝启动校验：可采集、可提案，但不能 `commit` / `render` | 不得跳过校验继续产出 |
| 语义视图不可达（有缓存） | 用缓存视图 + 用户口述继续；未核实项登记为 `OpenQuestion` | 不得断言「平台没有数据」 |
| 回写失败 | 本地结果保留，标记 `notShared=true` | 不得静默重试或丢弃本地结果 |
| 冲突检测不可用 | 允许本地定稿，但标记「未做跨项目冲突检测」 | 不得声称「无冲突」 |

---

## 9. 技术选型

### 9.1 三条路线对比

| 维度 | A. RDF/OWL + SHACL | B. 属性图（图数据库 + 查询语言约束） | C. 声明式词表 + 约束编译成本地校验器（推荐） |
|---|---|---|---|
| 表达能力 | 最强：类层次、推理、开放世界 | 强：遍历、路径查询 | 中：固定关系 + 闭世界约束 |
| 形状校验 | SHACL 成熟 | 需手写查询/约束 | 自研但可控，与现有 zod 经验一致 |
| 推理能力 | 有（可推导子类、等价类） | 无内置 | 无；用构建期物化视图替代 |
| 查询能力 | SPARQL（强） | Cypher/Gremlin（强） | 命名查询白名单（弱但够用） |
| 部署成本 | 需三元组库 + 推理机，桌面端偏重 | 需图数据库服务，离线困难 | 纯本地，JSON/SQLite + 内存索引 |
| 离线可用 | 差 | 差 | 好 |
| 与现有工程栈契合 | 低（TS 生态弱） | 低 | 高（TS/JSON Schema 生态成熟） |
| 校验性能 | 中（推理开销） | 中（网络往返） | 高（本地内存） |
| 迁移/治理成本 | 高（需要本体工程能力） | 中 | 低 |
| 可解释性 | 中（推理链难解释） | 中 | 高（每条规则有 id 与定位） |

### 9.2 推荐：路线 C

**理由（按权重排序）**

1. **部署形态决定了不能引入重型图基础设施**：校验器必须本地、离线、高频运行；桌面端再背一个图数据库或三元组库不现实。
2. **真正需要的表达能力有限**：本方案的关系是固定白名单（§3.2 共 20 条，MVP 用 8 条），约束是「存在性、基数、方向、一致性、闭包」五类。不需要任意深度遍历，更不需要类推理。
3. **可解释性优先**：每条 finding 必须能定位到实体 + 属性 + 规则 id，且能被复算。自研解释器的规则 id 是天然的审计锚点。
4. **词表本来就是数据**：现有实现里已经有一批枚举词表（刷新周期 5 档、质量规则 7 类、口径 5 项、问题 9 类基线）以常量形式存在，说明「词表数据化」这条路在工程上是可行的；本方案进一步把它们连同行业聚类词表一起列为配置项（§3.1.2）。【事实：`agentkit/req-doc/lib/constants.ts`】

**与 MVP 的对应**：本选型只承诺支撑 §10.1 的最小闭环——6 个语义实体 + 1 个运行级证据容器、8 条关系、5 条图规则；完整清单（16 个实体、20 条关系、10 条图规则）在同一套解释器上按 P1–P2 扩展，不更换技术路线。20 条关系的规模不需要任何超出现有索引声明（按域、按字段 id、按名称）的查询能力。

### 9.3 放弃的表达力，以及用什么补偿

| 放弃的能力 | 具体含义 | 补偿方式 |
|---|---|---|
| OWL 类推理 | 不能自动推导「目录渠道销售额 是 销售额 的子类」并继承约束 | 显式声明 `subClassOf` 关系 + 构建期展开；不追求自动推理 |
| 开放世界语义 | 「没写」不等于「不存在」；本方案取闭世界：没写就是缺口 | 与 fail-close 要求一致；缺失显式登记为 `OpenQuestion` |
| 通用图查询语言 | 不能临时写任意路径查询 | 提供 8–12 个命名查询（按域取指标、未解析字段、未覆盖场景等），新增查询走代码评审 |
| 图数据库的可视化/生态 | 没有现成图浏览器、没有 Cypher 生态 | 实例可导出 JSON-LD / N-Triples 做**单向**交换与分析；运行期仍用 JSON/SQLite |
| 大规模图算法 | 无最短路径、社区发现等 | 本场景不需要；域聚类已在事实层确定性完成 |
| 跨库联邦查询 | 不能把多个项目的图直接 join | 跨项目比对放后端，默认只做同名/同短名**精确比对**；同义检测是可选的语义任务，默认关闭 |
| 细粒度授权下的完整性 | 无权限资产不能参与判定，但也不能被当成不存在 | 语义视图显式返回 `authStatus`；`forbidden` 判为 `unknown`（`E_UNVERIFIABLE_PERMISSION`），不判 `not_found` |

补偿的核心思路：**把「需要通用查询才能表达的东西」提前物化成具名视图**。例如「本域可见字段」由 E1 在 run 开始时生成域归属，语义视图只提供资产清单与全列索引，本地不需要再遍历图去算闭包。

---

## 10. 落地路径（新系统起步）

### 10.1 第一个可跑通的端到端最小闭环

**目标**：一个域、3 条指标、1 个目标、至少 1 个场景，从证据到两类视图全部跑通，且校验能拦住至少 4 类真实缺陷。§3.4 是完整模型示例；MVP 只取「渠道退货原因分析」场景，3 条指标都是非派生指标且都服务该场景：`catalog_sales_amt`（目录渠道销售额）、`catalog_return_amt`（目录渠道退货金额）、`catalog_return_order_count`（目录渠道退货单数，§3.4.2 新增）。派生指标 `catalog_return_loss_rate`、`Dimension` / `hasDimension` 与 `derivedFrom` 留到 P1 验证；另一个场景 `trend` 也留到 P1。

范围（刻意最小）：**6 个语义实体 + 1 个运行级实体、8 条关系、5 条图规则**。

- 单一主题域（用真实 `test_db.销售渠道`，11 张表）；
- 实体类只实现 6 个语义实体：`SubjectDomain`（含 `weakReasons`）、`SourceEntity`（含 `tableKind`）、`SourceField`、`Metric`（含 `MeasureCaliber` 值对象与 `filterExpr`）、`AnalyticScene`、`BusinessGoal`；运行级只实现 `EvidenceArtifact`（证据容器，§4.6 的写入门槛依赖它）。`ReviewFinding` 只按 §5.3 的字段形状输出 finding、不落实例；`OpenQuestion` 与 `ExternalIndicator` 留到 P1；
- 关系只实现 8 条：域包含表、域共享表、表包含字段（`hasField`）、指标归属域、指标指向源字段（`fromField`）、指标服务场景（`serves`）、指标时间字段（`timeField`）、场景支撑目标（`supports`）；派生指标依赖、`materializes`、`basedOnExternal` 等在 P1 补齐；
- 校验只实现形状档 + 5 条图规则：G1（`fromField` 部分）、G2、G6（`supports`；`usesDimension` 在 P1）、G8（时间字段部分）、G9（含交付级闭包）；
- E1 同时生成本地 `fullColumnIndex`（表 → 全列）：数据来自 E0 的按库枚举与表详情，与 `SourceEntity` / `SourceField` 同批生成，供 G9 的字段存在性与可见集合判定使用；这就是 P6 之后 M8 视图的本地先行版本；
- 视图只出两个：需求文档（只渲染第 1/2/3 章）+ 交付映射；
- 存储用本地 SQLite / JSON 文件，不接后端。

**验收标准（可观察）**：

1. 固定同一份证据快照（inventory / 指标 / 质量摘要）→ E1 事实层实例（canonical JSON，不含时间戳）逐字节一致。
2. 固定同一份实例快照 → 两类视图逐字节一致。
3. 故意把一条指标的字段引用改成不存在的列（含 `filterExpr` 或口径占位符）→ 形状/图校验精确定位到该指标与该属性。
4. 故意删掉一条指标的全部 `fromField` 边 → 被 G1 拦截（这是现状拦不住的）。
5. 故意让同一交付里一条指标引用本域表、另一条引用客户域表（MVP 用指标字段；维度解析与质量规则的跨域引用在 P2 验证）→ 被 G9 按**闭包**拦截，不允许「各自满足某个域」放行；`date_dim` 类共享表因全局 `shares` 放行。
6. 故意让正文时间口径与时间字段不一致 → 被 G8 拦截（`caliber` 为值对象，按 `Metric` 内断言比对）。
7. 故意留一个没有任何指标服务的场景，或让场景没有 `supports` 边 → 被 G6 拦截。
8. 渲染出的文档与交付映射中，同一指标的**条数、指标名集合**一致；`unit` 由 `Metric.unit` 单一来源；`timeField` 与 `caliber.timeBasis.fieldRefs` 是受 G8 约束的一对断言，二者一致即视为同一事实（不做跨文档文本比对）。
9. 用 `columnInventory=unknown` 的表验证不报形状错误；用 `complete` 的表验证 `columnCount == count(hasField)`（`S-ENTITY-01`）；用 `partial` 的表验证 `hasField` 可少于 `columnCount`。

### 10.2 扩展顺序

| 阶段 | 扩展内容 | 为什么排这个顺序 | 验证方式 |
|---|---|---|---|
| P1 | 补齐剩余实体（维度、`TimeRequirement`、质量规则、验收项、待确认问题、交付对象、`ExternalIndicator`）与剩余关系（`derivedFrom`、`basedOnExternal`、`hasDimension`、`usesDimension`、`hasTimeRequirement`、`affects` / `affectsAttribute`、`covers`、`on`、`resolvesTo`、`materializes`）；`ArchiveArtifact` 随 §10.3 的历史文档迁移落地 | 它们都依赖指标实体先稳定 | 每个实体至少一条形状规则 + 一条关系规则 |
| P2 | 补齐剩余图规则（G3、G10、G11、G13、G14）、`referencesDimension` 关系与 G9 的维度/质量规则覆盖，以及语义 subtypes（`grain-conflict`、`unit-semantics`、`cross-domain-caliber`） | 需要实体齐全后才能表达；G13 用 E1 本地生成的 `fullColumnIndex`，不依赖 P6 的后端视图 | 逐条构造正反例，反例必须被拦截；语义档只验证 finding 路径合法与可复算 |
| P3 | 三视图齐全（文档 9 章 + 交付映射 + dw-dev 契约）+ 回读断言 | 视图是下游依赖，必须在规则稳定后定稿 | 契约快照比对；缺章/列数错必须拒绝产出 |
| P4 | 多域扇出 + 跨域一致性 | 单域闭环证明后才有意义 | 真实 4 域产物全量跑通；同名/同短名精确比对由 M9 执行，跨域口径一致性属语义档 `cross-domain-caliber`，需多域产物 |
| P5 | 语义审查闭环（finding 挂实体/属性 + 复算关闭） | 依赖图档稳定，否则复算没有基准 | 构造「文字改了但图没改」的用例，必须保持 open |
| P6 | 接后端：约束包发布 + 语义视图 + 已确认实例 | 本地闭环稳定后再引入网络依赖 | 断网/后端不可达两种降级分别测试 |
| P7 | 回写、跨项目冲突检测与 run-diff | 最后做，低频且需要全局/历史数据 | 构造同名不同口径、同短名冲突；同义检测默认关闭；G15 用上一基线快照验证，无基线返回 `unknown` |

### 10.3 旧数据与旧规则的处理（仅数据层）

| 对象 | 处理 | 说明 |
|---|---|---|
| 已确认主题域 | **迁移**为 `SubjectDomain` + `contains` 边 | 真实产物里已有域名、域码、每张表的 `basis`/`reason`，可确定性转换；`domainN` 类序号码需人工重命名为语义化域码；`weakReasons` 按最小表数、fact 覆盖与兜底域重算；迁移后标记 `confirmed` |
| 指标口径 | **迁移**为 `Metric` + `MeasureCaliber`，但状态为 `draft` | 旧口径是自由文本，字段引用需要重新解析；只有全部引用能解析且人工确认后才能转 `confirmed` |
| 历史文档 | **归档**为项目级 `ArchiveArtifact` + 视图快照 | `EvidenceArtifact` 只承载本次 run 的证据，不能同时作为跨 run 归档；只抽取可确定性解析的结构（指标表 7 列、章节标题），不做「反向还原整张图」的承诺 |
| 旧规则 R01–R21 | **按映射表吸收**，不作为代码继承 | 旧规则码只作为「现值/迁移」引用，不作为本文规则编号 |
| 旧目录布局 / 中间产物结构 | **不兼容** | 新系统使用自己的实例存储与渲染输出；旧目录只读保留 |

未命中词表的表按 §3.4.1 处理：标 `unclassified`、并入兜底域（固定 `weak`）、逐表登记 `OpenQuestion`（`category=scope`）。

旧规则到本文目标规则集的映射：

| 旧规则 | 目标落点 |
|---|---|
| R01 / R03 / R04 / R05 / R06 / R07 / R02 / R13 | 模板 + 渲染回读断言 |
| R09 / R18 | 形状约束 |
| R15 | 模板字段可见性（3/4/7 章）+ 语义档 |
| R08 | S-METRIC-03 |
| R10 外部引用占位合规 | `refreshFrequencies` / `qualityRuleTypes` 词表枚举 + 形状约束 |
| R11 下钻维度声明合法 | `Dimension` 实体 + G10 |
| R12 单章 JSON schema 校验 | 形状档 + 渲染回读断言 |
| R16 落盘最终门禁 | E9 渲染闸门 + 回读断言（fail-close） |
| R17 非授权写入拦截 | `onto_render` 唯一写盘入口 + 工具面边界 |
| R19 | 交付视图断言 |
| R20 | 目标证据约束 |
| R21 | G2 |
| R14 | 对应 G 规则 |

明确不做的三件事：

1. 不做「新旧实现双跑对账」——那会把旧实现的问题带进新系统。
2. 不做「旧规则码保持不变」——规则码重新编号，旧码只作为「现值/迁移」引用。
3. 不做「旧文档反向解析成完整实例」——只解析确定性可解析的部分，其余进入待确认。

### 10.4 主要风险

| 风险 | 表现 | 缓解 |
|---|---|---|
| 本体过度设计 | 实体类越加越多，约束互相打架，MVP 迟迟跑不通 | 严格按 10.1 的 6 个语义实体 + 1 个运行级证据容器起步；新增实体必须说明「拦住了什么真实缺陷」 |
| 闭世界误伤 | 真实数据不完整（列未取到）被判定为「字段不存在」 | 区分「不存在」与「无法判定」：后者给 `unknown` 而不是 `error` |
| 词表治理失效 | 各项目各自扩枚举，约束包失去共享价值 | 词表变更走后端发布流程；项目级扩展只能新增不能改语义 |
| 模型绕过结构 | 模型把结论写进正文而不写进实例 | 渲染器只接受实例；正文里的自由断言在回读断言阶段被拒绝 |
| 迁移成本低估 | 旧口径字段引用大量无法解析 | 迁移一律 `draft`；解析失败的进待确认，不阻塞新系统上线 |
| 确定性被破坏 | 同一输入两次跑出不同实例 | 事实层纯函数 + 稳定排序 + canonical JSON + 禁止时间戳参与内容；用快照比对做回归 |
| 并发写冲突 | 两个编辑覆盖彼此修改 | `expectedRevision` + `E_CONFLICT_REVISION`；SQLite WAL 单写者事务 |

---

## 11. 与现值实现的对照（速查）

| 维度 | 现值（参考） | 目标 |
|---|---|---|
| 事实源 | 章节 JSON + 文档正文 | 本体实例图 |
| 字段引用 | 三段字符串，正文与内部种子各写一套 | `fieldRef.id` + `{template, fieldRefs}` 占位符；`display` 仅在渲染时由父表 + 列名拼出 |
| 指标校验 | 批内/跨批重名 + 口径五项 + 字段引用可解析 | 上述 + `filterExpr` 必填 + 源字段存在 + 时间字段可解析 + 域闭包 + 派生依赖 |
| 场景覆盖 | 子串匹配，info | `serves` + `supports` 显式关系，error |
| 跨域冲突 | 不检测 | 同名/同短名精确比对由 M9 执行；口径一致性属语义档，跨项目冲突由后端清单处理 |
| 数据时效 | 第 5 章自由文本 | `TimeRequirement` 实体 + `refreshFrequencies` 词表 |
| 待确认问题 | 域 + 章节 | 挂实体 + 挂属性路径 + 阻断传播 |
| 渲染 | 按章 JSON → Markdown，合并写盘 | 实例 → 三类视图，回读断言 |
| 语义审查 | finding 挂章节/指标名，手工改状态 | finding 挂实体/属性路径，复算关闭 |
| 规则形态 | 代码里的 R01–R21 + 常量表 | 可发布、可版本化、带签名的声明式约束包 |
| 版本 | 文档级 revision | `entityRevision` + `instanceVersion` 快照 + run-diff 基线 |
| 离线能力 | 校验本地，资产只读降级 | 校验 + 渲染 + 实例存储全部本地；共享能力按两条独立策略降级 |

---

## 12. 核心结论

1. **把文档降级为视图，是这套方案的核心结构性变化**；其余能力（证据采集、域聚类、字段解析、渲染、写盘门禁）都是在这条主线下重新组织。
2. **图一致性档是收益最高的新增能力**：现有实现能校验「写出来的引用对不对」，但校验不了「该有的关系有没有、方向对不对、跨域一不一致」。G1、G6、G8、G9 可以确定性检出；同名/同短名精确比对由 M9 冲突检测执行；跨域口径一致性属语义档 `cross-domain-caliber`，需多域产物，单域最小闭环不覆盖；跨 run 口径变更由 M9 `run-diff` 处理，不在图档。
3. **确定性边界要画在「事实」上，不是画在「阶段」上**：同一阶段里，证据映射必须确定性，语义表述可以交给模型。域聚类的确定性以「同一词表版本」为前提；时间字段的 `*_sk` 分支以 `referencesDimension` 这类显式关系为前提。
4. **技术路线选折中方案不是妥协，而是匹配部署形态**：本地、离线、高频、可解释，这四点决定了不该引入图数据库或推理机；放弃的表达力用「固定关系 + 命名查询 + 物化视图 + 单向导出」补偿。
5. **落地从最小闭环开始，旧实现不继承**：数据层迁移三样东西（已确认域、指标口径、历史文档），实现层全部重写；旧规则按映射表吸收，不作为代码继承，旧码只作「现值/迁移」引用。

---

## 变更记录

### v4.1（2026-11-24）

按 `docs/req-doc-ontology-design-v4-issues.md` 的 27 条复核问题逐条修订；v4 已定稿的结构决策（口径 `{template, fieldRefs}`、字段引用 `id`/`display` 分离、规则作用域三档、G14 搁在域收口、G15 归 M9 `run-diff`）不变。

- **F1｜G9 的 `V(D)` 两端闭合**：`inDomain` 扩展到 `Metric` / `Dimension` / `QualityRule`；`shares` 增加确定性准入（只允许 `tableKind=dim` 且列入 S1 `sharedDimensionTables` / 用户确认清单，E1 写入、模型不得写）；`Metric.derivedFrom` 的目标指标纳入同域检查；G9 闭包只在 `onto_render` 判定，`onto_commit` 不再声称交付级闭包。
- **F2｜字段归属**：`hasField` 改为 0..n，`columnInventory=complete` 时才要求 1..n；新增 `columnInventory` 属性与 `S-ENTITY-01`（`columnCount == count(hasField)`）；补 `SourceField` 恰属一张表的反向唯一性（`S-ENTITY-02`）与「索引可多于实体」的覆盖关系。
- **F3｜G9 能力边界**：删除「防止事后改写归属」的承诺；改为「G9 只保证同一次渲染共用 `V(D)`，`inDomain` 变更留 `entityRevision` 并由 M9 `run-diff` 标记」。
- **F4｜身份统一**：`SourceField` 只存列名，`display` 由父表 + 列名渲染；`evidence.ref` 全部改为实体/字段 id；`FieldRef` 改为 `{id, display?}`，`display` 仅作导入校验断言。
- **F5｜G2 词法**：明确未绑定字面量 = 反引号包裹的三段标识符（给出正则），并复用 `field-refs.ts` 的 `UNMARKED` 判定。
- **F6｜维度类型词表**：新增 `dimensionTypes`（`time` / `geography` / `product` / `customer` / `other`），`Dimension.type` 与 G3 改为比 `code`。
- **F7｜weak 域**：G13 拆为 G13a 硬规则（error）与 G13b weak 标记（不报 error）；`onto_render` 增加 `E_WEAK_DOMAIN` 闸门与 `allowWeakDomain` 显式覆盖。
- **F8｜枚举补 code**：`refreshFrequencies` 发布 `realtime` / `hourly` / `daily` / `weekly` / `monthly`；新增 `metricUnits`、`nullHandling` 词表与 `S-METRIC-07` / `S-METRIC-08` / `S-TIME-01`；示例 `"day"` 改为 `"daily"`，并声明 `TimeGrain` 与 `refreshFrequencies` 是两套 code。
- **F9｜示例自洽**：指标 1 的 `filterExpr` 补 `not_null` 谓词；指标 2 的待确认过滤改为 `OpenQuestion(category=caliber, blocking=true)` + `draft`，并在 §3.1 明确这是唯一合法组合；`caliber.validity` 与 `filterExpr` 的一致性归语义档。
- **F10｜派生公式**：`formula` 改为 `{ref0}` / `{ref1}` 占位符，按 `derivedFrom` 顺序绑定；G1 增加「占位符数量 = `derivedFrom` 数量」。
- **F11｜MVP 指标**：§3.4.2 新增第三条非派生指标 `catalog_return_order_count`；§10.1 明确 MVP 取 3 条非派生指标（`catalog_sales_amt` / `catalog_return_amt` / `catalog_return_order_count`），派生指标与维度留 P1。
- **F12｜`contains` 补全**：销售渠道域 `contains` 补齐 11 张（新增 `store` / `web_page` / `web_site`），并标注 `contains` 是完整清单、`hasField` 才是节选。
- **F13｜归档实体**：新增项目级 `ArchiveArtifact`，历史文档归档改由它承载；`EvidenceArtifact` 仍为运行级。
- **F14｜外部指标链路**：§6.2 明确引用外部指标派生出的 `Metric` 仍须满足 G1，`basedOnExternal` 只表来源。
- **F15｜场景维度**：新增 `AnalyticScene --usesDimension--> Dimension`（1..n），删除 `AnalyticScene.dimensions` 属性；G6 增加目标存在性校验。
- **F16｜去重规则**：`dedupRule` 改为由 `caliber.counting` 渲染的视图字段，不独立存储；`definition` 与结构化口径的重复以结构化字段为准。
- **F17｜围栏**：删除 §3.4.1 多余代码围栏。
- **C1–C10**：形状约束块改为单个 JSON 数组；修正运行级实体关系描述；evidence 豁免改为显式名单（含 `SubjectDomain` / `ExternalIndicator` / `ArchiveArtifact`）；`questionCategories` 明确 9 类基线已含 `scope`、新增 `quality-gap`、共 10 类；清理 v3 版本残留；补 `kitVersion` 定义（`agentkit/<kit>/kit.json`）；补 `BusinessGoal` / `Metric` 必填属性与 `catalog_returns` 的 `hasField`；补 P6 切换/冲突仲裁与 `tableKind` 权威；补 `contains` 反向唯一；定义「已注册维度表」。

**计数变化**：完整实体 15→16（语义/项目级 12→13，运行级 3 不变）；完整关系 19→20（新增 `usesDimension`）；图规则仍 10（G1/G6/G10/G13 为扩展，不新增编号）；MVP 仍为 6 语义 + 1 运行级、8 关系、5 图规则。

### v4（2026-11-24）

窄范围修订，只处理第三轮复核发现的 9 条问题；v3 已定稿的设计决策（口径 `{template, fieldRefs}`、字段引用 `id`/`display` 分离、规则作用域三档、G14 搁在域收口、G15 归 M9 `run-diff`）不变。

- **问题 1｜字段归属**：新增 `SourceEntity --hasField--> SourceField`（1..n，强制），并给出「关系而非 `SourceField.tableId` 属性」的三条论证（单副本、G3/G9/G14 共用一次反向边查询、属性方案需重写外键约束且拿不到「表在、字段 unknown」）。G3 的「所属表」、G9 的可见集合、G14 的字段级覆盖统一按此反向边判定；§3.4.1 的 `SourceEntity` 示例补 `hasField`。
- **问题 2｜G9 闭包**：删掉「目标可属多个域时任一域可见即通过」的弱化写法，改为真正的闭包——一次交付只有一个可见集合 `V(D) = contains(D) ∪ 全局 shares`，交付内全部引用必须落在同一个 `V(D)` 内，并给出正例（`date_dim` 走 `shares`）与两个反例（跨域维度、事后拆分归属）。执行时机拆为 `onto_propose` 逐条判定 + `onto_commit` / 域收口的闭包复核（§5.4）。
- **问题 3｜G13 的索引依赖**：`fullColumnIndex` 改为 P6 之前由 E1 本地从 E0 采集产物生成（与 `SourceEntity` / `SourceField` 同批，不漂移），P6 之后可切换 M8 的同构输出；G13 因此不再依赖后端接入。§4.4 / §4.8 / §5.4 / §10.1 / §10.2 同步。
- **问题 4｜外部指标链路**：新增 `Metric --basedOnExternal--> ExternalIndicator`（0..n），说明它不进 MVP、不被任何图规则使用（G1 仍只认 `fromField` / `derivedFrom`，外部指标不能替代源字段），仅作 §6.2 派生链的结构落点。
- **问题 5｜示例证据**：三个 `Metric` 示例与两个 `AnalyticScene` 示例补 `evidence`（派生指标以依赖指标为证据，`kind=entity`）；§4.6 写明唯一豁免——事实层映射实体以 run 快照整体为证据，其余实体无证据直接拒绝。`EvidenceArtifact` 的证据类型补 `field` / `entity`，使 §5.3 的 finding 示例与声明一致。
- **问题 6｜`weakReasons` 词表**：收敛为封闭词表 `min-tables` / `no-fact` / `fallback`，逐值给出中文含义与判定条件，并移入 §3.1.2 词表章；G13 与 §3.4.1 按同一张表判定。
- **问题 7｜MVP 边界**：明确运行级实体为 `EvidenceArtifact` / `ReviewFinding` / `OpenQuestion`（`OpenQuestion` 稳定性由「实例级」改为「运行级，关闭后可回写项目级」）；MVP 只实现 6 个语义实体 + 运行级 `EvidenceArtifact`，`ReviewFinding` 只出形状、`OpenQuestion` 留 P1；§9、§10.1、§10.4 措辞对齐。
- **问题 8｜显式计数**：§3.1 开头新增计数基线——实体 **15**（语义 12 + 运行级 3）、关系 **19**、图规则 **10**、MVP 实体 6+1、MVP 关系 **8**、MVP 图规则 **5**；§3.2、§5.2、§10.1、§9.2 与本节同步。
- **问题 9｜示例补齐**：补 `TimeGrain` 六个 `kind` 实例（`hour` / `day` / `week` / `month` 为 `time`，`line` / `order` 为 `row`）；补 `filterExpr` 空与非空合法示例，明确 `{"op":"true","clauses":[]}` 语义是「无附加过滤」而非「待补」，待补必须登记 `OpenQuestion` 并停在 `draft`；新增形状约束 `S-METRIC-06` 约束 `op` 与 `clauses` 的一致性。

**计数变化**：完整关系 17→19（`hasField`、`basedOnExternal`）；MVP 关系 7→8（补 `hasField`）；完整实体数首次显式记为 15（12 语义 + 3 运行级），MVP 为 6 语义 + 1 运行级；图规则总数 10（不变），MVP 图规则 5（不变）。

### v3（2026-11-24）

- **模型层**：`Metric` 增结构化 `filterExpr` 与仅派生指标必填的 `formula`；`SubjectDomain` 增 `weakReasons[]`；`TimeGrain` 词表项增 `kind`；新增 `TimeRequirement` 实体与 `SubjectDomain --hasTimeRequirement-->`；新增 `SourceEntity --referencesDimension--> Dimension`；`shares` 明确为全局共享注册。
- **规则层**：口径文本改为 `{template, fieldRefs}` 占位符，G2 相应重写；G3 的 `*_sk` 分支落到 `referencesDimension`；G6 补场景 `supports`；G9 扩展到维度解析与质量规则；G13 改用 `fullColumnIndex` 成员判定并统一 `weak` 的「或」条件；G15 移出图档，改为 M9 `run-diff`；规则作用域改为 entity-local / global / run-diff 三档。
- **示例与流程**：三个指标示例补 `filterExpr` 与模板化口径；补 `referencesDimension`、`TimeRequirement`、`weakReasons` 示例；`unclassified` 与兜底域口径统一；E1 只产出质量摘要证据，不再产出 `QualityRule`；第 4/6 章注明模板自由文本。
- **迁移与计数**：旧规则映射补齐 R10/R11/R12/R16/R17 并澄清旧码只作现值引用；完整关系数 15→17，MVP 关系 6→7（补 `supports`）；验收 #8 改为 G8 约束下的一对断言。

### v2（2026-11-24）

- **模型层**：拆分 `fromField` / `derivedFrom`；`MeasureCaliber` 定为值对象；`SourceEntity` 增加 `tableKind`，新增 `shares`；关系基数修正为 1..n；字段引用改为 `{id, display}`；`TimeGrain` 收敛为词表；拆出 `ExternalIndicator`，补 `hasDimension` 与 `affectsAttribute`。
- **规则层**：G4 / G5 / G7 降为第三档语义 finding；G1 / G8 / G9 / G13 / G14 按新模型重写；G12 改为确认守卫；新增规则作用域与「逐条通过、global 后置」的执行语义。
- **存储与后端**：补 `entityRevision` / `instanceVersion` 定义与事务模型；M2 / M9 职责切分；降级策略拆为两条独立策略；同义冲突检测默认关闭；约束包改为白名单解释器 + 签名；语义视图分两层输出并带 `authStatus`。
- **流程与验收**：最小闭环范围与验收条目对齐新模型（确定性验收拆为两个可判命题）；旧规则处置改为映射表；域码禁止序号兜底；词表与采集预算改为可配置。
- **措辞与承诺**：明确 9 章结构 / 一域一文档为产品模板；删除「唯一结构性变化」等过度承诺；明确 G7 单域不覆盖。
