# 语料 SQL 语法支持扩展方案

> 面向对象：`dataforge-server` 语料解析（`com.bigdata.modules.semspec.ingest.sqlparse` 及单 SQL 契约解析/校验链路）与 `dataforge-new` 中 docs-agent / code-agent 契约和校验。
>
> 目标：在不破坏语义规约可判定性的前提下，把常见 SQL 语法（RIGHT JOIN、NATURAL/USING、CROSS JOIN、FULL OUTER JOIN、UNION、标量/关联子查询、嵌套派生表、窗口函数、`SELECT *`、复杂 JOIN ON、函数目录、质检规则类型、分区过滤、多语句 ETL 等）从“一律拒绝”改为“分层支持或规范化后支持”。

---

## 1. 背景与问题

当前语料解析器不是执行引擎，而是**静态语义抽取器**：需要从 SQL 中确定性地提取：

- 物理表血缘与列级 lineage；
- 指标定义表达式、来源表（`sourceTable`）、目标表映射；
- 聚合层级、输入输出粒度、避免扇出的连接关系；
- `@cleaning` / `@quality` 等规则锚点及过滤条件；
- `@metric-use` 与指标定义的物化等价证明。

为可判定，语料解析链路只接受受限子集：只允许 `LEFT JOIN / INNER JOIN`、`ON` 只允许列等值条件与 `dt = '${dt}'`；禁止集合运算、FULL/CROSS/逗号/NATURAL/USING、标量/相关子查询、派生表多层嵌套；派生表/CTE 输出列必须显式别名；窗口函数仅允许 CTE/派生表顶层输出项且不能被指标表达式引用；禁止 `SELECT *`、`GROUP BY` 常量/序号；ETL/质检文件只允许单条语句；物理表作用域必须带 `dt = '${dt}'` 过滤。

这些限制会让正常 SQL 写法必须大量改写，增加作者与 agent 负担。本文给出按成本分层的支持方案。

---

## 2. 现状：存在两条 SQL 解析链路（重要）

在讨论语法扩展前，必须先区分仓库里的两条链路——目前能力与严格度并不完全一致：

| 链路 | 入口/服务 | 主要组件 | 当前能力 | 用途 |
|---|---|---|---|---|
| **A. 语料解析链路** | `POST /api/semspec/binding/corpus`（语料回写） | `DefaultSqlCorpusParser` → `DefaultSqlDocumentParser` + `DefaultAnchorScanner` + 各类 Extractor/Validator | 严格受限子集；本文 §4 所列限制主要来自此链路 | 语义规约写入、资产草稿/快照、跨工件校验 |
| **B. 单 SQL 契约链路** | `POST /api/semspec/sql/parse`、`POST /api/semspec/sql/validate`（`SqlParseController`） | `SqlContractExtractionService`、`sql/ast/SqlAstSupport`、`sql/ast/SqlStatementParser`、`sql/ast/VariablePreprocessor`、`sql/facts/SqlFactsExtractor`、`validation/SqlCheckOrchestrator` | 已支持部分更宽松语法：RIGHT/FULL/CROSS JOIN、USING、SetOperationList、星号展开、窗口聚合指标、结构化质检 `quality-check-v1` params 等 | 单 SQL 预览校验；docs-agent 的 `sql-rule-validation` 回执以它作为权威门禁 |

影响：

1. 语法支持方案必须明确改动落在哪条链路，并最终**收敛到同一 AST/事实抽取层**；否则会出现“单 SQL 校验通过、语料回写失败”或相反的不一致；
2. 语料链路在 `DefaultSqlCorpusParser` 中已经按 **DDL → SchemaCatalog → ETL** 的顺序解析，SchemaCatalog 可用于 JOIN/USING/`SELECT *` 归一化；真正的缺口是单 SQL 入口 `DefaultSqlDocumentParser.parse(SqlSource, ParseOptions)` 没有 SchemaCatalog 入参，`DefaultSqlContractParser` 构造解析器时传入空 catalog；
3. docs-agent 现有 SQL 规则校验回执（`dsh-agent/src/core/design-doc-model/sql-rule-validation.ts`）已经调用 B 链路，但 B 链路目前**不等于** A 链路的语料严格解析；预检需要补一个基于 A 同一解析器的 corpus dry-run 入口，或让两条链路共用同一解析核心。

---

## 3. 现状依据（后端实现位置）

| 规则/组件 | 位置与说明 |
|---|---|
| 语料解析主入口 | `ingest/sqlparse/corpus/DefaultSqlCorpusParser.java`；已按 DDL → SchemaCatalog → ETL 顺序处理 |
| 语料严格解析器 | `ingest/sqlparse/parse/DefaultSqlDocumentParser.java`；其中 `SourceRef`、`CteDef`、`JoinRecord`、`LeafResolution` 为私有内部类型；`LeafResolution.throughAggregateOrWindow` 是字段；`parse(SqlSource, ParseOptions)` 无 catalog 入参 |
| 跨工件校验 | `ingest/sqlparse/validate/DefaultCrossArtifactValidator.java`；输出列必须与 DDL 业务列**顺序严格相等且不含 dt**；目标表多 producer 会报 `DEPENDENCY_MULTIPLE_PRODUCERS` |
| 指标表达式与来源表提取 | `ingest/sqlparse/extract/DefaultMetricDefinitionExtractor.java`；`pickSourceTable` 为私有静态单值方法 |
| `@metric-use` 提取 | `ingest/sqlparse/extract/DefaultMetricUseExtractor.java` |
| 物化等价证明 | `ingest/sqlparse/validate/DefaultMetricMaterializationVerifier.java`（SUM/COUNT rollup、组件形式 `component_ratio`） |
| 清洗规则锚点 | `ingest/sqlparse/extract/DefaultCleaningRuleExtractor.java` |
| 质检规则锚点 | `ingest/sqlparse/extract/DefaultQualityRuleExtractor.java`；`DefaultAnchorScanner` 固定已知键并校验类型枚举 |
| 单 SQL 解析/校验链路 | `ingest/SqlContractExtractionService.java`、`sql/ast/*`、`sql/facts/SqlFactsExtractor.java`、`validation/SqlCheckOrchestrator.java`、`controller/SqlParseController.java` |
| 质检结构化分析 | `ingest/analysis/QualityCheckStructureAnalyzer.java`（`quality-check-v1`：predicate/having/aggregation/comparison/timePartition） |
| 函数目录 | `semspec.sql.function.FunctionCatalog` / `BuiltinFunctionCatalog` / `CompositeFunctionCatalog` / `FunctionDescriptor`；自定义函数已支持 `@function` / `CREATE FUNCTION` 声明；`ExpressionSupport.AGGREGATES` 另有一份聚合函数硬编码集合 |
| 设计文档解析 | `ingest/sqlparse/parse/DefaultDesignDocParser.java`：2.2/2.4 表头精确匹配；2.4 明确把「规则类型、参数、阈值/预期、检查 SQL」列为 `QUALITY_LEGACY` 禁止列 |
| 单文件多语句限制 | `DefaultSqlDocumentParser` 对 ETL/QUALITY 只接受单条语句；`ParsedSqlDocument.mainStatement()` 取首个 INSERT/SELECT |
| 前端契约 | `dataforge-new`: `contracts/src/design-doc-model/*`（projector/preflight/schema/types），`dsh-agent/src/core/code/sandbox.ts` staticLint，`dsh-agent/src/core/design-doc-model/preflight.ts`、`sql-rule-validation.ts` |

其他当前仍存在的细节约束：

- 变量占位符目前只识别 `${dt}` 形式；
- 质检 SQL 为只读，禁止 DDL/DML；
- 禁止 CTE 内嵌套 WITH、CTE 名称重复、CTE 输出列缺别名；
- 物理表必须使用 `db.table` 全限定名；
- 窗口函数必须是顶层 `AnalyticExpression` 且输出项显式别名；
- 单 SQL 链路 `SqlFactsExtractor` 做 `SELECT *` 展开时按列名排序，而语料链路要求与 DDL 业务列顺序完全一致——规范化时必须统一按 DDL 列序展开。

---

## 4. 设计原则

| 层级 | 方案类型 | 是否改契约模型 | 典型语法 |
|---|---|---|---|
| L0 | 解析前 AST 级等价改写/规范化 | 否 | RIGHT JOIN、USING/NATURAL、嵌套派生表提升、SELECT * 展开、GROUP BY 序号、CAST 等值 JOIN、函数目录补齐、分区契约驱动 dt 校验 |
| L1 | 扩展现有 SQL 事实模型/提取器 | 少量/局部 | 单行源 CROSS JOIN、无关联标量子查询/IN/EXISTS、窗口列依赖模型、质检结构化类型扩展 |
| L2 | 扩展 2.2/2.3/2.4 契约模型与校验 | 是 | UNION 键集合/多来源指标、FULL OUTER JOIN 键合并、窗口派生指标、多语句 ETL/多 producer |

实施原则：

1. **可判定性优先**：必须能确定输出列名/列血缘/来源表候选/聚合与窗口依赖/过滤归属；
2. **向后兼容**：现有字段不删，只加可选扩展；旧语料与 golden fixture 继续通过；
3. **两条链路同步**：任何语法支持都要么同时落地 A/B，要么明确 B 链路先行用于预览、A 链路按同一规则实现后再启用回写；
4. **规范化保留锚点行号**：AST 改写不得破坏锚点位置/行号/输出别名映射（`@metric`/`@cleaning`/`@quality` 锚点扫描与 `SqlSourceLocation` 依赖原 SQL 位置）；
5. **错误可解释**：仍不支持的组合要给出明确诊断码和建议改写方式。

---

## 5. 各语法支持方案

### 5.1 `RIGHT JOIN`

**现状**：语料链路中 `join.isRight()` 报 `SQL_UNSUPPORTED_CONSTRUCT`；单 SQL 链路已支持 RIGHT/FULL/CROSS。

**方案（L0，不改契约）**：在 `DefaultSqlDocumentParser` 解析语句后、进入 `analyzeSelect` 前做 **AST 级归一化**（不是字符串替换，需保留原始 SQL 位置映射）：

```sql
-- 输入
SELECT ...
FROM a
RIGHT JOIN b ON a.k = b.k AND b.dt = '${dt}'
WHERE a.dt = '${dt}'

-- 归一化后的静态解析输入（示意）
SELECT ...
FROM b
LEFT JOIN a ON b.k = a.k AND b.dt = '${dt}' AND a.dt = '${dt}'
WHERE b.dt = '${dt}'
```

> 说明：上面的示例只用于说明解析器角色与分区条件的归属重排，**不是严格的等价 SQL 改写**。原 `WHERE a.dt = '${dt}'` 会过滤掉 RIGHT JOIN 未匹配的行（实际效果接近 INNER JOIN）；直接把它搬到 `LEFT JOIN ... ON` 会保留未匹配行、改变语义。实现时必须做语义等价处理：要么检测到原左表在 WHERE 中存在非空/过滤谓词时改写为 `INNER JOIN`，要么在归一化后保留原 WHERE 谓词（不能仅下推到 ON），再补齐 `FROM/LEFT_JOIN` 角色要求的 dt 归属校验。

注意 `dt` 归属必须随角色重排（现状 `DefaultSqlDocumentParser` 校验规则）：

- `FROM` 角色的物理表只认 `WHERE dt = '${dt}'`；
- `LEFT_JOIN` 右侧只认 `ON` 里的 `dt = '${dt}'`；
- `INNER_JOIN` 右侧可在 `WHERE` 或 `ON`。

因此不能简单交换左右表并沿用原 `WHERE/ON`，归一化器必须：

1. 把原右表 `b` 的 `dt` 条件从 `ON` 移到新 `WHERE`；
2. 把原左表 `a` 的 `dt` 条件从 `WHERE` 移到新 `LEFT JOIN ... ON`（或移至新右表 role 对应位置）；
3. 没有显式 `dt` 的 RIGHT JOIN 仍按 `SQL_DT_FILTER_MISSING` 报错。

其他影响：

- 归一化会改变 `sourceTables` 顺序。现状 `pickSourceTable` 是无契约入参的私有静态方法，只按 `referencedTables/sourceTables` 顺序兜底，候选并列时返回 null，之后才由提取器把结果与契约 `sourceTable` 比对；因此并列场景需要在归一化时保留稳定顺序，或扩展提取器让其显式接受契约来源表优先；
- `leftAlias` 链与 `DefaultMetricDefinitionExtractor` 的 `joinPathFor` 基于 JOIN 顺序生成，需要确认归一化后的连接路径仍可确定；可记录 `originalJoinType` / `originalSourceOrder` 供展示与兼容；
- 归一化在锚点扫描之后、语义分析之前执行，并保留原始 `startOffset/line/column` 映射表，避免锚点位置漂移。

---

### 5.2 `NATURAL JOIN` / `USING`

**方案（L0）**：基于 SchemaCatalog 展开为显式 `ON`。

- `USING(order_id, seller_id)` → `ON left.order_id = right.order_id AND left.seller_id = right.seller_id`；
- `NATURAL JOIN` 通过 DDL 字段交集推导等值键；无 schema、无公共列时继续拒绝；
- 前提：需要给解析入口传入 SchemaCatalog。语料链路已具备；单 SQL 链路需要给 `DefaultSqlDocumentParser.parse(SqlSource, ParseOptions)` 增加可选 SchemaCatalog/catalog provider 参数（或统一走 `SqlAstSupport` 的 catalog）；
- 物理表仍要求 `db.table` 全限定，避免同名表歧义。

风险：低；`NATURAL JOIN` 依赖 DDL 字段一致性。

---

### 5.3 `CROSS JOIN` / 逗号 JOIN / 无 `ON`

**方案（L1）**：只允许“可证明一侧为单行”的笛卡尔连接。

允许场景：

1. 一侧是无 `GROUP BY` 的标量聚合子查询/CTE（如 `SELECT SUM(x) AS v FROM t`）；
2. 一侧是常量行 `SELECT 1 AS join_key`；
3. 一侧是已声明唯一过滤条件/单行维度表。

模型调整（现有公共 `JoinFact` 记录已有 `onPredicates`，需要新增基数信息）：

```text
JoinFact {
  leftTable, rightTable,
  joinType: 'LEFT_JOIN' | 'INNER_JOIN' | 'CROSS_JOIN',
  cardinality: 'ONE_TO_ONE' | 'ONE_TO_MANY' | 'CROSS_ONE_ROW',
  leftKeys, rightKeys, onPredicates, location
}
```

校验规则：

- `CROSS_JOIN` 必须通过单行基数证明，否则报 `CROSS_JOIN_CARDINALITY_UNDETERMINED`；
- `ON 1=1` 仅在两侧均可证明单行时允许；
- 普通事实表之间笛卡尔积继续拒绝；
- 需要同步更新 `DefaultSqlDocumentParser` 内部的 `JoinRecord`、`ON` 解析以及 `dt` 归属校验。

---

### 5.4 `FULL OUTER JOIN`

**方案（L2，不用于事实指标）**：只在键集合/维表构建场景放开。

1. 现有 `JoinFact.joinType` 扩展 `FULL`，解析模型记录两侧均可空（目前 `JoinFact` 字段有限，需扩数据结构/新建事实类型）；
2. CTE/派生表若只用于构造维键集合：
   - 允许 `FULL OUTER JOIN`；
   - 输出键必须显式 `COALESCE(left.key, right.key) AS key`，模型记录 `keySources: [left, right]`；
   - 该输出列标记 `multiSourceKey=true`，只能用于后续 `GROUP BY` / 维度关联，不能被指标表达式、`pickSourceTable`、时间字段或过滤依赖引用；
3. 分区过滤：两侧分别按当前 `FROM/LEFT_JOIN/INNER_JOIN` 规则校验 `dt` 条件；
4. 若未来要支持“FULL JOIN 两侧都参与同一指标”，需要把 `MetricContract.sourceTable` 扩展为来源集合（见 §5.5 `MetricSourceSpec`）。

**替代建模建议**：优先用一致性维表/键桥接表，避免在指标查询里写 FULL OUTER JOIN。

---

### 5.5 `UNION / INTERSECT / EXCEPT`

注意：单 SQL 链路已支持 `SetOperationList`；语料链路当前完全禁止。若要支持，必须先决定是否让 A/B 共用此能力，并保持物化等价规则一致。

#### 档位一（L1）：只放开“键/维表 CTE”

- 允许 `UNION [ALL]` 出现在不承载指标表达式的 CTE/派生表中；
- 分支输出列必须显式别名、列数与列名一致；
- 输出列血缘记录为 `branchLineages[]`，标记 `multiSourceKey=true`；
- 任何 `@metric` / `@metric-use` 表达式、时间字段绑定、过滤依赖引用这些列时拒绝；
- 每个分支独立校验 `dt = '${dt}'`（`FROM/LEFT_JOIN/ON` 规则同普通分支）；
- CTE 展开与 `resolveColumnRef` 需要对 `branchLineages` 做合并去重，`throughAggregateOrWindow` 按分支判断。

#### 档位二（L2）：契约模型支持多来源指标

```text
MetricContract {
  code: string
  source: MetricSourceSpec        // 由单一 sourceTable 升级；旧字段保留兼容
  targetTables: string[]
  ...
}

MetricSourceSpec {
  combine: 'SINGLE' | 'UNION_ALL' | 'UNION_DISTINCT'
  sources: MetricSourceRef[]
}

MetricSourceRef {
  table: string
  branchFilter?: string
  timeField?: string
  drillableFields?: string[]
}
```

配套改造：

1. 解析模型新增 `SetOperationFact { operator, all, branches }`，输出列血缘用 `branchLineages[]`；
2. `DefaultMetricDefinitionExtractor.pickSourceTable`（当前私有静态、返回单值）改为返回候选来源集合，并与契约 `sources` 匹配；指标表达式按分支逐一解析；
3. `DefaultMetricMaterializationVerifier` 按分支比较规范定义；只允许**可加聚合**（`SUM`、`COUNT`）跨 `UNION ALL` 上卷，`COUNT(DISTINCT)` / `AVG` 必须使用组件形式（分子/分母为可加原子量）；
4. `UNION DISTINCT` 破坏可加性，默认禁止用于事实指标，只允许非指标键集合或契约显式声明；
5. `INTERSECT` / `EXCEPT` 语义非可加，建议只允许键集合 CTE；
6. 2.2 增加“来源组合”列或扩展 `来源表` 多值语法时，会触发 `DefaultDesignDocParser` 的 2.2 精确表头与 `db.table` 全限定校验，需要同步改 design-doc 解析、`contracts/src/design-doc-model/projector.ts`、`preflight.ts` 的单表假设（当前 `sourceTable` 仅做单表字符串校验），以及 `dataforge-new` 的类型与文档投影。

---

### 5.6 标量/相关子查询、`IN (SELECT)`、`EXISTS (SELECT)`

分阶段支持；注意解析层子查询限制报 `SQL_UNSUPPORTED_CONSTRUCT`（`DefaultSqlDocumentParser`），指标表达式引用 CTE/派生表多层聚合才报 `METRIC_EXPR_UNSUPPORTED`（`DefaultMetricDefinitionExtractor`），文档/提示不要混用诊断码。

#### 阶段一（L1）：无关联标量聚合子查询

```sql
SELECT a.*, (SELECT SUM(x) FROM b WHERE b.dt = '${dt}') AS total
FROM a
```

归一化为单行聚合 CTE + 单行基数证明 JOIN：

```sql
WITH scalar_agg AS (
  SELECT SUM(x) AS total FROM b WHERE b.dt = '${dt}'
)
SELECT a.*, s.total AS total
FROM a
CROSS JOIN scalar_agg s
```

要求：子查询无外层相关引用、无 `GROUP BY`（或可证明单行）、内部物理表 `dt` 过滤齐全、输出别名显式。

#### 阶段二（L1）：无关联 `IN / EXISTS`

- `JoinFact` 增加 `joinType = SEMI_JOIN / ANTI_JOIN`；
- 右侧只作为过滤依赖，不作为指标来源表；
- `NOT EXISTS / NOT IN` 对应 anti join。

#### 阶段三：简单关联子查询

只允许关联条件可拆为等值键的形式，改写为派生聚合 CTE + 等值 JOIN；复杂相关/多层聚合继续报解析层 `SQL_UNSUPPORTED_CONSTRUCT` 或提取层 `METRIC_EXPR_UNSUPPORTED`。

约束：指标表达式内部仍不允许子查询；子查询必须在指标定义提取前完成扁平化。

---

### 5.7 派生表多层嵌套 / 隐式输出别名

**方案（L0）**：

1. **嵌套派生提升**：解析前将嵌套派生表展开为平级 CTE，再走现有 CTE 血缘展开：

```sql
FROM (SELECT ... FROM (SELECT ... FROM t) x) y
-- 归一化
WITH q1 AS (... FROM t), q2 AS (... FROM q1)
FROM q2 y
```

需注意当前 CTE 规则：禁止 CTE 内嵌套 WITH、禁止 CTE 名重复、CTE 输出列必须显式别名；提升时需生成不冲突的 CTE 名并保留列别名。

2. **隐式别名推导**：
   - 简单列：使用列名；
   - 显式 `AS alias`：使用 alias；
   - 复杂表达式无别名：建议保留要求显式别名，或生成 `_expr_N` 并给 warning（可能与 DDL 字段对齐失败）；
   - 推导出的别名需在作用域内唯一，避免列名遮蔽；同时保留 `aliasInferred` 元数据供诊断。

---

### 5.8 窗口函数位置

**方案（L1）：从“位置限制”改为“依赖限制”。**

现状：窗口函数必须位于 CTE/派生表顶层输出项（`DefaultSqlDocumentParser` 检查 `AnalyticExpression` 位置/别名）。改为：

- 允许窗口函数出现在最终 SELECT 项，但：
  - 该输出列不能带 `@metric`；
  - 该输出列不能被 `@metric` / `@metric-use` 表达式、时间字段绑定、清洗/质检规则引用；
- 现有 `OutputColumnFact` 只有 7 个字段，无 `containsWindow`，需要扩展 `OutputColumnFact` 或新增 `WindowDependencyFact`；`LeafResolution.throughAggregateOrWindow` 字段的判定要递归包含窗口依赖；
- 单 SQL 链路已存在窗口聚合指标能力，需与语料链路的等价/物化规则对齐。

窗口派生指标另立契约扩展（L2）：

```text
MetricContract.derivation = SINGLE_AGG | WINDOW
WindowSpec { partitionBy, orderBy, frame }
```

窗口派生指标不允许参与普通 `SUM/COUNT` 物化等价证明，需要单独校验窗口语义。

---

### 5.9 `SELECT *`、`GROUP BY` 常量/序号

**方案（L0）**：依赖 SchemaCatalog 展开。

- `SELECT *` / `t.*` → 按 DDL 业务列顺序展开为显式列（注意：单 SQL 链路 `SqlFactsExtractor` 目前按列名排序展开，与语料链路“输出列需与 DDL 顺序严格一致”冲突，需统一为 DDL 列序）；
- `GROUP BY 1,2` → 替换为对应 SELECT 项表达式；
- `GROUP BY` 常量 → 规范化忽略或提示移除；
- 展开后继续执行“SQL 输出列 = DDL 业务列（顺序一致、不含 dt）”一致性校验。

前置条件：需要给解析入口补 SchemaCatalog 入参（语料链路已有；单 SQL 链路需补）。

---

### 5.10 `JOIN ON` 复杂条件

**方案（L0/L1）**：拆分为等值键 + 非等值谓词。

```text
JoinFact {
  ...,
  equiKeys: [{ leftExpr, rightExpr }],
  nonEquiPredicates: string[],
  dtPredicates: string[]
}
```

- 允许 `CAST(a AS ...) = b`、`DATE_FORMAT(a, 'yyyy-MM') = b` 等在两侧均可解析为列血缘的等值键；
- 允许非等值谓词（如 `a.ts >= b.start_ts`），但禁止引用聚合/窗口/子查询；
- `dt = '${dt}'` 单独识别，按角色/分区字段处理；
- 指标 `pickSourceTable` 只依赖输出列表达式的列血缘，不受 ON 复杂表达式影响；但 `JoinFact` 当前只保留 `leftKeys/rightKeys/onPredicates`，需要扩结构化字段并同步清洗/指标关联分析器。

---

### 5.11 函数目录

**方案（L0 + 现有函数模型扩展）**：项目已有 `FunctionDescriptor`（engine、namespace、name、kind、origin、determinism、params、returnType、body、aliases、description）、`FunctionCatalog` / `BuiltinFunctionCatalog` / `CompositeFunctionCatalog`，并已支持 `@function` / `CREATE FUNCTION` 自定义函数声明。**不要另造 `FunctionDef`**，应复用现有模型：

- 在 `FunctionDescriptor` 中补充/使用 `engine/kind/determinism/params` 校验；
- 补齐常用内建函数（如 `add_months`、`pmod`、`collect_list`）；
- 对聚合函数，还要同步 `ExpressionSupport.AGGREGATES` 硬编码集合（当前独立于 FunctionCatalog）；
- 自定义函数继续走 `@function` / `CREATE FUNCTION` + `CompositeFunctionCatalog`；
- 非确定性/影响时间语义的未知函数继续拒绝。

---

### 5.12 质检规则类型

**重要约束**：
- `DefaultDesignDocParser` 的 2.4 表头要求精确匹配，且把「规则类型、参数、阈值/预期、检查 SQL」列为 `QUALITY_LEGACY` 禁止列，命中即 `DESIGN_LEGACY_COLUMN`；
- `DefaultAnchorScanner` 的 `@quality` 键是固定白名单（当前允许 `type / target / fields / metricRef` 等），未知键报 `ANCHOR_UNKNOWN_KEY`；
- `dsh-agent/src/core/code/sandbox.ts` 的 staticLint 也只允许 `type/target/fields/metricRef`；
- 当前质检类型枚举固定为 `PRIMARY_KEY_UNIQUE / NOT_NULL / VALUE_RANGE / ROW_COUNT_FLUCTUATION / METRIC_CONSISTENCY / UPSTREAM_DOWNSTREAM_RECON / ROW_COUNT_MOM`。

因此**不能通过给 2.4 Markdown 加列或给 `@quality` 加任意键**来扩展；应复用单 SQL 链路的 `quality-check-v1` 结构化模型（`QualityCheckStructureAnalyzer` 产出的 `QualityCheckStructureSpec`：predicate / having / aggregation / comparison / timePartition）：

1. 扩展契约 / 定义层的规则类型枚举与注册表（如新增 `VALUE_DOMAIN_CONFORM`、`UNIQUE_KEY`、`FOREIGN_KEY`、`REGEX_FORMAT` 等）；
2. 对 `ENUM_VALID` 类需求，优先复用 2.5 值域契约（`ValueDomainContract` 当前字段为 `code/referencedFields/...`，没有 `domain` 键）：规则通过 `target`/`fields` 或结构化 `params` 关联到 2.5 的 `值域编码`，而不是在锚点里新造 `domain=` 键；若确需新键，必须同时改 `DefaultAnchorScanner` 已知键、`DefaultQualityRuleExtractor`、sandbox allowed keys 与文档说明；
3. 规则参数以结构化 `params` payload 持久化，不写进 2.4 表头；
4. 质检 SQL 仍保持只读、单语句、单 SELECT、输出单列别名（`abnormal_cnt / abnormal_rate / pass_rate`）并与验收标准一致。

---

### 5.13 `dt = '${dt}'` 分区过滤

**方案（L0/L1）：由硬编码改为表分区契约校验。**

- 从 DDL `PARTITIONED BY` 推导每张表的 `partitionColumns`（`ColumnSchema.partition` 已可识别；当前 DDL 只允许 `dt STRING` 分区）；
- 变量占位符目前只识别 `${dt}`（语料链路中由 `DefaultSqlDocumentParser` 的内联正则校验；`VariablePreprocessor` 属于 `sql/ast` 的单 SQL 链路）；若未来支持范围/其他变量，需要扩展两条链路的变量识别与 `PartitionFilterFact`；
- ETL/质检校验：
  - 分区表：每个作用域必须对分区列有 `${dt}` 过滤（`=` / `IN` / 范围，需定义支持算子）；
  - 非分区/快照表：允许无分区过滤；
- 保留现有角色规则：`FROM` 侧重 `WHERE`，`LEFT_JOIN` 右侧侧重 `ON`，`INNER_JOIN` 两侧均可；
- 模型新增 `PartitionFilterFact { table, column, op, value, scope }`，跨 UNION/FULL JOIN 分支分别校验；
- 时间语义 `@metric-time ... required_filter=true` 与表级分区契约分开处理，避免要求用户写恒真谓词。

---

### 5.14 多语句 ETL / 递归 CTE / 其他 DDL 语句

**多语句 ETL 不能当作 L1 简单改动**，当前实现多处与之冲突：

- `DefaultSqlDocumentParser` 对 ETL/QUALITY 文件强制单语句；
- `@entity` 是文件级锚点；
- `ParsedSqlDocument.mainStatement()` 只取首个 INSERT/SELECT；
- 语料解析器按 `mainStatement()` 抽取锚点；
- `DefaultCrossArtifactValidator` 对同一目标表多 producer 直接报 `DEPENDENCY_MULTIPLE_PRODUCERS`。

若确实要支持，需要作为 **L2 专项设计**：
- 引入 `StatementSet` + 写入 DAG；
- 文件内允许多条 `INSERT OVERWRITE / INSERT INTO ... SELECT`，每条仍是单 SELECT；
- 目标表声明 `write_mode`（`OVERWRITE/APPEND`）与多生产者语义，并重写跨工件依赖/多 producer 校验；
- `@entity`、锚点归属、`mainStatement()`、corpus parser 与单 SQL 链路都要支持语句级定位；
- 在此之前保持“单文件单语句”，多分支加载先拆成多个独立表/ETL 文件（但注意当前同一目标表仍禁止多 producer，需要拆到不同物理表再汇总）。

**递归 CTE 建议继续禁止**：展开可能不收敛，来源表集合/聚合层级无法静态确定。
**ETL 内 `CREATE TABLE / UPDATE / DELETE / MERGE / ALTER / DROP` 继续禁止**：DDL 走独立 DDL 工件，ETL 只做只读转换 + 写目标表。

---

## 6. 优先级与落地路线

| 优先级 | 内容 | 契约模型影响 | 预计主要改动点 |
|---|---|---|---|
| P0 | 统一两条链路的 AST/事实抽取与 SchemaCatalog 入参；提供基于语料解析器的 corpus dry-run 预检接口；RIGHT JOIN AST 归一化 + dt 归属重排；USING/NATURAL 展开；嵌套派生提升 CTE；SELECT */GROUP BY 序号按 DDL 列序展开；函数目录扩展（`FunctionDescriptor` + `ExpressionSupport.AGGREGATES`）；dt 分区契约校验；`sql-rule-validation` 与 staticLint 对齐 | 无 | `DefaultSqlDocumentParser`/`DefaultSqlCorpusParser`/`SqlContractExtractionService`/`sql/ast/VariablePreprocessor`/`sql/facts`/`FunctionCatalog`/`sandbox.ts`/`sql-rule-validation.ts` |
| P1 | 单行源 CROSS JOIN；无关联标量子查询/IN/EXISTS；窗口列依赖校验（扩展 `OutputColumnFact`）；质检类型注册表 + `quality-check-v1` 结构化 params；键集合 CTE 的 UNION/FULL JOIN（只作为键/维表，不进入指标表达式与物化来源） | 局部（JoinFact、OutputColumnFact、质检结构化 param、跨工件校验） | 解析器、提取器、跨工件校验、QualityRuleExtractor、contracts |
| P2 | UNION 多来源指标 `MetricSourceSpec`、FULL OUTER JOIN 双侧来源扩展、窗口派生指标、多语句 ETL/多 producer、2.2 多来源来源表投影与前端血缘图 | 是（2.2/2.3/2.4 模型升级） | `MetricContract`/`DefaultDesignDocParser`/`DefaultMetricDefinitionExtractor`/`DefaultMetricMaterializationVerifier`/`DefaultCrossArtifactValidator`/contracts projector/preflight/UI |

每个阶段验收要求：

1. 新增 golden fixture 覆盖“支持场景 + 拒绝场景”，并检查两条链路结果一致（或明确列出差异白名单）；
2. `OlistV3CorpusGoldenTest` 等既有测试全部保持通过；
3. 新诊断码可读，并同步到 `dataforge-new` docs-agent preflight / code-agent staticLint；
4. 对不支持组合给出明确改写建议；
5. 锚点行号/位置与原始 SQL 文本保持一致。

---

## 7. 与 docs-agent / code-agent 的联动

- **code-agent**：`dsh-agent/src/core/code/sandbox.ts` 当前 staticLint 只检查锚点格式/键、`SELECT *`、`ORDER BY` 无 `LIMIT`、join hint 等，并**不限制** UNION/JOIN/窗口/子查询；语料解析语法支持变化后要同步更新 staticLint（避免误报已支持写法，并在语料链路仍严格时提示规范写法）；
- **docs-agent**：
  - `sql-rule-validation.ts` 已通过单 SQL 链路做指标/清洗/质检规则预览回执，但该链路目前与语料解析链路不是同一套严格规则；建议为语料回写增加同一解析器的 dry-run 预检；
  - 设计文档 2.2 多来源模型扩展会涉及 `contracts/src/design-doc-model/schema.ts`、`projector.ts`（2.2 固定 16 列投影）、`preflight.ts`（当前 `sourceTable` 单表/引用表校验）以及 `dataforge-server` 的 `DefaultDesignDocParser` 精确表头校验；
  - 质检规则扩展应走 `quality-check-v1` 结构化 params/契约注册表，不要在 2.4 Markdown 复活 `QUALITY_LEGACY` 禁止列，也不要在 `@quality` 锚点随意增加未知键；
- 最终目标：`dataforge-server` 的语料解析与单 SQL 解析/校验共享同一 SQL AST/事实抽取层，前端与 agent 只维护一份语法能力描述，避免两套规则漂移。
