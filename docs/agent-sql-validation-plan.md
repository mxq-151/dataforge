# docs-agent / code-agent SQL 校验与后端语料预检方案（修订版）

> 目标：把语料解析/语义校验错误前移到 docs-agent / code-agent 的**文档、代码落盘与提交阶段**拦截，避免“文档或代码落盘成功、点击回写语义规约才报错”。
>
> 本文档已于 2026-12-25 按当前代码校验并修订。当前事实基线：
> - 后端已完成 SQL 语法支持 P0–P2 落地（`119643a1` 等提交），旧解析器的“一律拒绝”清单已大量放宽；
> - 后端已提供只读语料预检接口 `POST /api/semspec/binding/corpus/dry-run`（`CorpusController#dryRun` + `CorpusContractIngestService#dryRun`），并有 `CorpusDryRunPreflightTest` 覆盖“无落库副作用”；
> - 前端 gateway 已封装 `gateway.client.dryRunCorpus()`，但 code-agent / docs-agent 尚无工具或流程调用它；
> - `dsh-agent/src/core/design-doc-model/preflight.ts` 与 `contracts/src/design-doc-model/design-spec.ts` 已覆盖大部分 2.2 文档侧字段/层级/映射校验，真正缺口是**依赖 DDL + SQL 语料解析的语义校验**。

---

## 0. 本次校验发现并修正的逻辑错误

| # | 原文档表述 | 实际情况 | 修订处理 |
|---|---|---|---|
| 1 | §4 计划新增 `POST /api/semspec/binding/corpus/precheck` | 后端已有 `POST /api/semspec/binding/corpus/dry-run`，且 gateway 已有 `dryRunCorpus()` | §4 改为复用既有 dry-run；删除重复建接口方案 |
| 2 | §3.2 把 `UNION/INTERSECT/EXCEPT`、`RIGHT/FULL/CROSS JOIN`、`USING/NATURAL`、多层派生表、`SELECT *`、`GROUP BY` 序号/常量、多语句 ETL 一律列为 error | P0–P2 已支持/归一化其中大部分：声明式多来源 `UNION`、键集合 CTE `UNION ALL`、`RIGHT JOIN` 归一化、`USING/NATURAL` 按 catalog 展开、`SELECT *` 按 DDL 列序展开、`GROUP BY` 序号替换、嵌套派生表提升、多语句 ETL（仅 `INSERT ... SELECT`）、`FULL OUTER JOIN`（仅声明式多来源） | §3.2 重写：L1 只拦“确定不支持/格式确定错误”的构造；需要 catalog/契约才能判定的规则全部交 L2，L1 不得硬拦并列出“禁止误报清单” |
| 3 | 背景称现有 `staticLint` 已覆盖 `SELECT *` | `staticLint` 明确不禁止 `SELECT * / t.*`（`code-templates.test.ts` 断言返回 `[]`，注释说明由后端按 DDL 展开） | 背景与 §3.1 改为准确描述现状 |
| 4 | §3.3 质检类型“初始 7 种”，`ENUM_VALID` 不支持 | `QualityRuleType` 现为 11 种：原 7 种 + `VALUE_DOMAIN_CONFORM / UNIQUE_KEY / FOREIGN_KEY / REGEX_FORMAT`；`ENUM_VALID` 仍不是合法类型，枚举类需求走 `VALUE_DOMAIN_CONFORM` + 2.5 值域 | §3.3 更新类型集合与映射 |
| 5 | §3.4 字段级 cleaning 目标不存在映射 `CLEANING_TARGET_UNKNOWN` | 后端无此码；锚点扫描/提取均报 `CLEANING_TARGET_NOT_FOUND` | 修正诊断码 |
| 6 | §3.4 `filter-rows` 要求“下一非空 SQL 行是 WHERE” | `DefaultAnchorScanner` 检查紧邻下一行必须匹配 `^WHERE\b`，中间有空行/注释即报 `ANCHOR_PLACEMENT_INVALID` | 改为“紧邻下一行” |
| 7 | §5.4.2 组件分子分母非可加聚合归到 `METRIC_EXPR_UNSUPPORTED / METRIC_UNION_NON_ADDITIVE` | 组件抽取实际报 `METRIC_COMPONENT_NOT_ADDITIVE`；组件列不是输出列报 `METRIC_COMPONENT_NOT_FOUND` | 修正诊断码归属 |
| 8 | §5.4.1 显式物化“或 `tableMappings.materializes` 声明” | 后端 `DefaultCrossArtifactValidator.validateMetricTargetTables` 只认 SQL 中的 `@metric` 定义目标表与显式 `@metric-use` 绑定；仅 `tableMappings.materializes`（前端会检查）不足以通过 L2 | 明确 L2 口径，避免“前端检查通过、后端仍报 `METRIC_TARGET_NOT_MAPPED`” |
| 9 | §3.5 称“同一文件同一 `@metric-use` 不重复（已有）” | 现有 `staticLint` 不检查重复 `@metric-use` 键，这是后端 `DefaultAnchorScanner` 的能力 | 改为“需新增到 L1 或交 L2” |
| 10 | §3.6 称 `add_months` 未入函数目录（并给出改写提示） | `src/main/resources/semspec/functions/common.json` 已收录 `add_months / pmod / collect_list`；`ExpressionSupport.AGGREGATES` 已改为从 `FunctionCatalog` 动态收集聚合函数 | 删除过时断言；L1 对未知函数只给 warning，不硬拦 |
| 11 | §4.1 请求/响应示例使用 `status/summary/diagnostics[].filePath/stats.files` | 实际响应为 `{parserVersion, snapshotHash, status, diagnostics, stats, resolvedEngine}`；`Diagnostic` 的定位是内嵌 `location{filePath, statementIndex, line, column, startOffset, endOffset, sqlSnippet}`；`stats` 字段为 `CorpusParseStats`；请求文件项为 `{path, content}`，无 `snapshotHash` 入参 | §4 改为真实契约 |
| 12 | §5.4 称 docs-agent preflight “对指标形态/目标表/单位/舍入等尚无完整校验，需要补齐” | `contracts/src/design-doc-model/design-spec.ts`（`warehouseDesignSpecIssues`，被 `preflightDesignDocModel` 调用）已实现指标编码/名称/定义/单位词表/统计粒度/可加性/方向/来源表格式/多来源规格/目标表必填与 dws·ads 层/目标表在 tableMappings 且 `materializes` 包含/可下钻维度缺失与格式/舍入 0–10/下钻路径 JSON/别名冲突等；`preflight.ts` 在拿到 `tableFields/sourceFields` 时还校验 timeField、drillableFields、事件时间字段、窗口字段存在性 | §6 重写为“已有能力清单 + 真实缺口（SQL 侧语义必须走 L2 dry-run）”，删除重复建设项 |
| 13 | 章节编号错位（docs-agent 内容挂在 `## 5. code-agent 接入与门禁` 下的 `5.4`） | — | 重新编号为 §6，并同步测试/路线章节 |

---

## 1. 背景与当前状态

### 1.1 仍存在的问题

- 本轮 `test_project` 语料回写时，后端 `DefaultSqlCorpusParser` 曾一次报出 267 条诊断，覆盖 SQL 结构、指标语义、清洗/质检锚点、分区过滤、物化等价、输出列映射等问题。
- 旧文档写就时，唯一严格校验发生在用户点击「回写语义规约」：失败反馈滞后，`CorpusContractIngestService.ingestSnapshot` 只把前 5 条错误拼进 400 消息，其余被截断。
- code-agent 侧本地 `staticLint`（`dsh-agent/src/core/code/sandbox.ts`）仍只做轻量文本/锚点校验；`codeSpecIssues`（`dsh-agent/src/core/vds/store.ts`）只在 VDS 受管写入/提交时以 `VDS_GATE_SPEC_INVALID` 阻断，不检查 SQL 结构、指标语义、等价证明、跨文件映射。
- 沙箱 `sqlDryrun/runTest/runDqRule` 依赖外部引擎（`DATAFORGE_SANDBOX_ENGINE_CMD`），不等价于后端语料语义解析。
- 真正缺口已收敛为：**前端/agent 未接入既有 dry-run 预检、未把预检结果纳入提交/定稿门禁**，而不是后端缺少预检能力。

### 1.2 后端已具备的能力（P0–P2 之后，L1 不得与之冲突）

已支持（或在满足上下文条件时支持）：

| 语法/能力 | 生效条件 | 位置/备注 |
|---|---|---|
| `RIGHT JOIN` | 归一化为 `INNER/LEFT JOIN` 并重排 `dt` 过滤 | `SqlSelectNormalizer`；`SqlSyntaxSupportP0Test` |
| `USING` / `NATURAL JOIN` | 需要 `SchemaCatalog` 展开为显式 `ON` | `SqlSelectNormalizer` |
| `SELECT *` / `t.*` | 需要 DDL 展开为显式列（按 DDL 业务列顺序） | `SqlSelectNormalizer` |
| `GROUP BY` 序号/常量 | 序号替换为对应 SELECT 项；常量分组忽略并告警 | `SqlSelectNormalizer` |
| 嵌套派生表 | 归一化提升/递归处理 | `SqlSelectNormalizer` |
| 主查询 `UNION / UNION ALL` | 仅 ETL 中且 2.2 来源表显式声明 `UNION_ALL(...)` / `UNION_DISTINCT(...)` 的多来源指标 | `DefaultSqlDocumentParser.hasUnionContract` |
| 键集合 CTE/派生表 `UNION [ALL]` | 输出列显式别名、列名/顺序一致；输出列标记 `multiSourceKey`，禁止被指标/时间/过滤/清洗/质检引用 | `parseSetOperation` / `validateKeySet` |
| `FULL OUTER JOIN` | 仅 2.2 声明式多来源（`FULL_OUTER`）或键集合场景 | `hasFullOuterContract` |
| `CROSS JOIN` / 逗号连接 | 仅可证明单行基数（标量聚合、常量行、单行维表等） | `SqlSyntaxSupportP1Test` |
| 无关联标量子查询 / `IN` / `EXISTS` | 部分支持（单条 SELECT、无嵌套 WITH、可展开） | `SqlSubqueryNormalizer`；P1 |
| 多语句 ETL | 允许多条 `INSERT OVERWRITE / INSERT INTO ... SELECT`；同目标多条 OVERWRITE 或 OVERWRITE/APPEND 混用报 `DEPENDENCY_MULTIPLE_PRODUCERS`；`@entity` 须在写入目标集合中 | `StatementSetBuilder`；P2 |
| 函数目录 | `add_months`、`pmod`、`collect_list` 等已在 `resources/semspec/functions/common.json`；聚合集合 `ExpressionSupport.AGGREGATES` 与 `FunctionCatalog` 同源，`ADDITIVE_AGGREGATES = {sum, count}` | `BuiltinFunctionCatalog` / `ExpressionSupport` |
| 质检类型 | 11 种注册类型 + `quality-check-v1` 结构化 `params` | `QualityRuleType` / `QualityRuleTypeRegistry` |

仍拒绝/受限（L1 可按“确定不支持”处理或交 L2）：

- `INTERSECT` / `EXCEPT`；未由 2.2 声明或非 ETL 的主查询 `UNION`；
- 复杂相关子查询、子查询内嵌套 `WITH`、递归 CTE、CTE 名重复、CTE 内嵌套 `WITH`；
- CTE/派生表输出列缺显式别名、派生表缺别名（简单列推断仅限归一化支持范围）；
- 除 `${dt}` 外的变量占位符；
- 质检文件：仅允许单条只读 `SELECT`（多语句/写操作分别报 `SQL_UNSUPPORTED_CONSTRUCT` / `SQL_READ_ONLY_VIOLATION`）；
- ETL 文件：禁止 `CREATE TABLE/ALTER/DROP` 等 DDL 与 `UPDATE/DELETE/MERGE/TRUNCATE`；禁止非 `INSERT ... SELECT` 语句；
- 物理表必须 `db.table` 全限定（表别名重复报错）；
- 数据写入/赋值类限制，如 `@publish`、`@entity`、`@layer` 文件头锚点等。

### 1.3 现有本地校验现状（准确描述）

- `staticLint`（`dsh-agent/src/core/code/sandbox.ts`）当前覆盖：
  - Join/广播 hint 关键词白名单；
  - 块注释闭合、单引号/括号配平、模板变量未闭合（仅检查 `${...` 语法形态）；
  - `ORDER BY` 无 `LIMIT`；
  - 旧锚点（`@rule`、`@segment dq`、`@metric-binding`）拒绝；
  - `@metric` / `@metric-time` / `@metric-drillable` / `@metric-use` 的块连续性与列形式紧邻输出列、`column=` 与输出别名一致、同列不得同时 `@metric` 与 `@metric-use`；
  - `@quality` 键白名单、`target` 格式、`metricRef` 格式与 `type` 关联；
  - `@metric-time` 4 键与 `grain` 枚举；
  - `@cleaning` 的 `action/version/target` 基础格式；
  - `@entity` / `@layer` 文件头要求；
  - ETL 文件禁止 DDL 语句、同目标多条 INSERT OVERWRITE / 混用 APPEND 的 `DEPENDENCY_MULTIPLE_PRODUCERS`、`ETL_ENTITY_TARGET_MISMATCH`。
  - **不覆盖**：`SELECT *`（明确允许）、`UNION`/JOIN 类型/窗口/子查询的语义限制。
- `staticLint` 结果为 `SandboxIssue[]`，目前只有 `docLine + message`，无诊断码/严重级别/修复建议；`codeSpecIssues` 在 `vds/store.ts:981` 调用它并把问题包装为 `VDS_GATE_SPEC_INVALID`。
- `evaluateCodeCommitGate`（`dsh-agent/src/core/code/verification.ts`）现行三绿门：dry-run / 样例执行 / DQ 样例 + `@publish` + stale 实体 + 调度代码头；验证记录按文件 `contentHash` 存在 `VdsStore.verificationLog`（按 file 索引的 `VerificationRecord`），目前没有“工作区级语料预检回执”概念。

---

## 2. 总体方案

| 层级 | 时机 | 能力 | 依赖 | 失败处理 |
|---|---|---|---|---|
| **L1 本地 staticLint** | 受管写入文件时 / 提交门禁 / sandbox 前置 | 单文件、纯文本可确定判断的规则；毫秒级；不依赖 DDL/契约/网络 | 纯 TS | 阻断写入/提交，返回 `code/docLine/message` |
| **L2 后端语料 dry-run 预检** | code-agent 提交前 / 批量修复后 / docs-agent 定稿前 / 用户手动触发 | 与回写**同一解析器**的完整校验：语法归一化、指标语义、等价证明、跨文件唯一性、target/source 映射、清洗/质检规则 | 既有 `POST /api/semspec/binding/corpus/dry-run`，不落库 | 阻断提交/定稿；返回全量结构化诊断给 agent 修复循环 |

原则：

1. **需要 `SchemaCatalog`、2.2 设计契约、跨文件状态才能判定的规则，一律不在 L1 硬拦**；L1 只拦“无论如何都会被后端拒绝且纯文本可确定”的规则，其余最多 warning。
2. L2 必须与回写同源：既有 `dryRun()` 与 `ingestSnapshot()` 都走 `new DefaultSqlCorpusParser().parse(toRequest(snapshot))`，路径归类与 `ParseOptions.defaults()` 一致，禁止另建第二套解析/归类逻辑。
3. 本地诊断码尽量对齐后端真实诊断码（见 §3 修正后的码），便于统一提示与测试；不存在于后端的码不得臆造。
4. 校验结果结构化、可按 `filePath:line`（以及指标的 `relatedCode`）定位，供 agent 迭代修复与前端映射回 2.2/2.3/2.4 条目。

---

## 3. L1：staticLint 补齐规则（修正后）

### 3.1 `SandboxIssue` 扩展与调用点

```ts
export interface SandboxIssue {
  code?: string            // 对齐后端诊断码，如 SQL_UNSUPPORTED_CONSTRUCT / ANCHOR_PLACEMENT_INVALID
  docLine?: number
  endLine?: number
  severity?: 'error' | 'warning'   // 缺省按 error 处理，保持现有调用点行为
  message: string
  fixHint?: string
}
```

调用点保持：

- `codeSpecIssues()` → VDS 受管写入 / `vds_commitCodeVersion` 门禁（错误码 `VDS_GATE_SPEC_INVALID`；仅 `severity='error'` 阻断，warning 可选透传/记录）；
- `sqlDryrun()` / `runTest()` / `runDqRule()` 前置 staticLint；
- code-agent 写文件 / 提交前检查（经 VDS 或新工具暴露）。

> 约束：`staticLint(content)` 只有文本，没有 DDL catalog、2.2 契约、文件路径。凡依赖这些上下文的规则（见 §3.2“交 L2”清单）不得在 L1 报 error。

### 3.2 SQL 结构规则（与后端当前能力对齐）

#### A. L1 可确定报错（不依赖 DDL/契约）

| 规则 | 对应后端诊断码 | 检测方式（轻量、去注释/字符串后） | 级别 |
|---|---|---|---|
| 禁用集合运算 `INTERSECT` / `EXCEPT` | `SQL_UNSUPPORTED_CONSTRUCT` | 词边界匹配 `\b(INTERSECT|EXCEPT)\b`，排除列名/别名的保守处理（至少要求出现在 SELECT 顶层或与 UNION 组合场景时；不确定时可只报 warning 交 L2） | error |
| 质检文件多语句 / 非只读 | `SQL_UNSUPPORTED_CONSTRUCT` / `SQL_READ_ONLY_VIOLATION` | 质检文件（若路径已知；`staticLint` 无路径时可由调用方传入 `filePath` 可选参数）：按顶层分号计数 >1，或出现 `INSERT/UPDATE/DELETE/MERGE/ALTER/DROP/TRUNCATE/CREATE` | error |
| ETL 禁用 DDL / 写操作语句 | `SQL_UNSUPPORTED_CONSTRUCT` | 去注释/字符串后检测 `CREATE TABLE/ALTER/DROP`、`UPDATE/DELETE/MERGE/TRUNCATE`（现有 DDL 检查可复用） | error |
| 多语句 ETL 中混入非 `INSERT ... SELECT` | `SQL_UNSUPPORTED_CONSTRUCT` | 顶层分号切分后检查每条语句类型；**多条 `INSERT OVERWRITE / INSERT INTO ... SELECT` 是合法的，不得按语句数直接拒绝**；保留同目标多条 OVERWRITE / OVERWRITE+APPEND 的 `DEPENDENCY_MULTIPLE_PRODUCERS` 检查 | error |
| 非法变量占位符 | `SQL_UNSUPPORTED_CONSTRUCT` | 去注释/字符串后匹配 `\$\{[^}]+\}`，只允许 `${dt}` | error |
| 旧锚点 / 锚点位置与格式 | 见 §3.3–§3.5 | 现有规则 + 新增锚点细则 | error/warning |
| `ORDER BY` 无 `LIMIT` | 本地规范（无后端对应码） | 现有实现保留（静态提示，可按配置降级 warning） | error/warning |
| Join/广播 hint 白名单 | 本地规范 | 现有实现保留 | error |

#### B. 交 L2 判定（L1 不得硬拦；如需提示只能 warning）

| 构造 | 为何不在 L1 硬拦 | L2 权威诊断 |
|---|---|---|
| 主查询 `UNION/UNION ALL` | 是否允许取决于 2.2 是否声明多来源与是否在 ETL | `SQL_UNSUPPORTED_CONSTRUCT` / `UNION_COLUMN_MISMATCH` / `METRIC_SOURCE_TABLE_MISMATCH` 等 |
| `RIGHT JOIN`、`USING`/`NATURAL JOIN`、`CROSS JOIN`、`FULL OUTER JOIN` | 归一化/基数证明/声明式多来源需要 catalog 与契约；合法写法会被后端接受 | `SQL_UNSUPPORTED_CONSTRUCT` / `CROSS_JOIN_CARDINALITY_UNDETERMINED` 等 |
| `SELECT *` / `t.*` | 后端按 DDL 列序展开；无 DDL 时才会报错 | `SQL_UNSUPPORTED_CONSTRUCT`（未展开残留） / `SQL_OUTPUT_COLUMN_MISMATCH` |
| `GROUP BY` 序号/常量 | 后端会替换/忽略 | 归一化后仍残留才报 `SQL_UNSUPPORTED_CONSTRUCT` |
| 嵌套派生表 | 归一化器会提升 | `ANCHOR_PLACEMENT_INVALID` / `SQL_UNSUPPORTED_CONSTRUCT`（缺别名、嵌套 WITH 等） |
| 窗口函数 | P1 已改为“依赖限制”：允许最终 SELECT 输出，但不能被指标表达式/清洗/质检引用 | `METRIC_EXPR_UNSUPPORTED` / `CLEANING_ON_WINDOW_COLUMN` / `QUALITY_WINDOW_OUTPUT_UNSUPPORTED` |
| 标量/IN/EXISTS 子查询 | 仅无关联简单形态支持，判断依赖 AST/归一化 | `SQL_UNSUPPORTED_CONSTRUCT` |
| `dt = '${dt}'` 分区过滤 | 需按物理表角色（FROM/LEFT JOIN/INNER JOIN）与分区契约判断，且受 CTE/派生表/键集合影响 | `SQL_DT_FILTER_MISSING` |
| 物理表是否全限定 | CTE 名、派生表别名、函数表容易误判 | `SQL_UNSUPPORTED_CONSTRUCT`/解析错误（后端 `ref.database()` 校验） |

> 若仍希望给作者即时反馈，可在 L1 输出 warning（携带 suggest 改写，如 RIGHT JOIN 可由后端自动归一化、`SELECT *` 需有 DDL 才会展开），但**不得阻断写入/提交**。

### 3.3 质检锚点规则

| 规则 | 对应后端诊断码 | 检测方式 |
|---|---|---|
| `@quality` 只能位于质检 SQL 文件头 | `ANCHOR_PLACEMENT_INVALID` / `ANCHOR_CONTEXT_FORBIDDEN` | 锚点须在首个 SQL 语句前；非质检文件出现报 `ANCHOR_CONTEXT_FORBIDDEN` |
| 键白名单 | `ANCHOR_UNKNOWN_KEY` | 仅允许 `type / target / fields / metricRef`（现有实现保留） |
| 规则类型枚举 | `QUALITY_TYPE_UNSUPPORTED` | `type` 必须属于 11 种当前枚举：`PRIMARY_KEY_UNIQUE / NOT_NULL / VALUE_RANGE / ROW_COUNT_FLUCTUATION / METRIC_CONSISTENCY / UPSTREAM_DOWNSTREAM_RECON / ROW_COUNT_MOM / VALUE_DOMAIN_CONFORM / UNIQUE_KEY / FOREIGN_KEY / REGEX_FORMAT`；`ENUM_VALID` **不是合法类型**，枚举值约束应走 `VALUE_DOMAIN_CONFORM` 并关联 2.5 值域（不要在锚点自造 `domain=` 键）。类型集合应与后端注册表共享/生成，避免漂移 |
| 必填 `fields` | `QUALITY_TARGET_FIELDS_MISSING` | 需要字段的类型（`PRIMARY_KEY_UNIQUE / NOT_NULL / VALUE_RANGE / VALUE_DOMAIN_CONFORM / UNIQUE_KEY / FOREIGN_KEY / REGEX_FORMAT`）必须提供非空 `fields=`（本地可检查语法非空；字段是否存在交 L2） |
| `target` 格式 | `ANCHOR_FORMAT_INVALID` | `target` 必须匹配 `db.table` |
| `metricRef` 约束 | `QUALITY_METRIC_REF_MISSING` / `QUALITY_METRIC_REF_CONFLICT` / `QUALITY_METRIC_REF_UNKNOWN` / `QUALITY_METRIC_REF_NOT_ALLOWED` | 仅 `METRIC_CONSISTENCY` 必填（2.4 与锚点都需声明且一致）、`UPSTREAM_DOWNSTREAM_RECON` 可选，其他类型禁止；编码格式 `^[a-z][a-z0-9_]*$`；是否存在于 2.2 由 L2 判断 |
| 输出列别名 | `QUALITY_OUTPUT_ALIAS_INVALID` | 质检 SQL 必须恰好输出一列（轻量顶层 SELECT 项计数，复杂结构跳过交 L2），别名只能是 `abnormal_cnt / abnormal_rate / pass_rate`（可结合 2.4 验收标准进一步校验，L2 报 `QUALITY_ACCEPTANCE_MISMATCH`） |
| `target` 在 FROM/JOIN 中 / `fields` 存在于 DDL | `QUALITY_TARGET_NOT_FOUND` / `QUALITY_FIELD_NOT_FOUND` | 纯文本只能做启发式匹配；存在 CTE/子查询/多表时可跳过并注明“交 L2”，不要误杀 |

### 3.4 清洗锚点规则

| 规则 | 对应后端诊断码 | 检测方式 |
|---|---|---|
| 仅允许出现在 ETL SQL | `ANCHOR_CONTEXT_FORBIDDEN` | DDL / quality 文件中出现报错 |
| `action` 必须合法、`version` 必填且匹配 `^v\d+(\.\d+)?$`、`target` 必填 | `CLEANING_ACTION_UNKNOWN` / `CLEANING_VERSION_MISSING` / `CLEANING_VERSION_INVALID` / `CLEANING_TARGET_NOT_FOUND` | 现有规则补齐诊断码 |
| `filter-rows` | `ANCHOR_PLACEMENT_INVALID` / `CLEANING_TARGET_NOT_FOUND` | `target=row`；锚点紧邻的**下一行**（中间不能有空行/注释）必须以 `WHERE` 开头 |
| `dedupe` | `ANCHOR_PLACEMENT_INVALID` / `CLEANING_TARGET_NOT_FOUND` | `target=row`；紧邻下一行是 SELECT 输出项且片段包含 `ROW_NUMBER`（不区分大小写）；去重必须通过窗口实现，不能仅靠 `GROUP BY` |
| 字段级 `target` 存在性 | `CLEANING_TARGET_NOT_FOUND` / `CLEANING_ON_WINDOW_COLUMN` / `CLEANING_ON_MULTI_SOURCE_COLUMN` | `target=<alias>` 必须是当前语句输出列别名且不能是 `row`；不得是窗口输出列/键集合多来源列（多语句/复杂查询时交 L2） |
| 字段级表达式约束 | `CLEANING_ON_AGGREGATE_COLUMN` | 取锚点紧邻输出项表达式，剥离 `CAST(...)` / `ROUND(...)` / 外层括号（与 `ExpressionSupport.stripDisplayWrappers` 一致）后：若为简单列或包含聚合函数（`SUM/COUNT/AVG/MIN/MAX` 及目录聚合）→ error；只能挂在真正发生值变换的派生表达式（`COALESCE/CASE/算术` 等） |
| `params` | `CLEANING_PARAMS_INVALID` | 若写 `params=`，必须是合法 JSON 对象 |
| 规则编码在 2.3 | `CLEANING_CODE_UNKNOWN` | L2 检查（需设计文档） |

### 3.5 指标锚点规则（本地可确定部分）

| 规则 | 对应后端诊断码 | 检测方式 |
|---|---|---|
| `@metric` 仅允许 ETL，不得位于 DDL/质检 | `ANCHOR_CONTEXT_FORBIDDEN` | 文件类型判断（调用方可传 `filePath` 时） |
| 列形式 `@metric` 位置 | `ANCHOR_PLACEMENT_INVALID` | 锚点不得在首个 SQL 语句之前；跳过连续块内子锚点后，紧邻下一行必须是最终 SELECT 输出项（不能空行/注释/子句）；括号深度 > 0（位于 CTE/派生表内）报错；块内子锚点只能紧跟 `@metric-time / @metric-drillable / @metric-drill-paths` |
| 组件形式 `@metric` | `ANCHOR_FORMAT_INVALID` / `ANCHOR_PLACEMENT_INVALID` | 同时提供非空 `numerator=` 与 `denominator=`（缺一报格式错）；必须位于首个 SQL 语句之前的文件头 |
| `@metric` 缺少 `@metric-time` | `METRIC_TIME_MISSING` | 列形式/组件形式均要求 `@metric-time` 块（现有检查保留，补充角色枚举） |
| `@metric-time` 键与枚举 | `METRIC_TIME_MISSING` / `ANCHOR_FORMAT_INVALID` | 4 键齐全：`field/grain/role/required_filter`；`grain ∈ {minute,hour,day,week,month,quarter,year}`；`role ∈ {order,pay,ship,refund,snapshot,other}`；`required_filter ∈ {true,false}` |
| `@metric-use` 列形式位置 | `ANCHOR_PLACEMENT_INVALID` | 不得在首个 SQL 语句前；紧邻下一行必须是最终 SELECT 输出项（与列形式 `@metric` 相同，括号深度检查） |
| `@metric-use column=` | `ANCHOR_FORMAT_INVALID` / `METRIC_USE_COLUMN_NOT_FOUND` | 列形式必须提供 `column=`；`column=` 必须等于紧邻输出列的别名（现有检查保留并补齐 code） |
| `@metric-use` 组件形式 | `ANCHOR_FORMAT_INVALID` / `ANCHOR_PLACEMENT_INVALID` | `numerator=`、`denominator=` 同时非空，且位于文件头 |
| `@metric-use` 重复绑定 | `ANCHOR_DUPLICATE` | `code + column`（列形式）或 `code + numerator/denominator`（组件形式）在同文件内不得重复（后端已做，L1 可选新增；原文档误标为已有） |
| 同列同时 `@metric` 与 `@metric-use` | 本地现有规则（后端物化重复绑定检查） | 现有检查保留 |
| `@metric` / `@metric-use` 编码重复 | `ANCHOR_DUPLICATE` | 后端扫描器检查；L1 可作为可选增强或交 L2 |
| `@metric-drillable` 字段格式 | `ANCHOR_FORMAT_INVALID` | 每项必须 `db.table.column` 三段式；`@metric-drill-paths` 必须为 JSON 数组 |

> 指标表达式级规则（`METRIC_EXPR_UNSUPPORTED`、`METRIC_PERCENT_SCALE_MISSING`、`METRIC_ROUNDING_MISMATCH`、`METRIC_RATIO_SPLIT_UNRESOLVED`、`METRIC_COMPONENT_*`、`METRIC_TIME_REQUIRED_FILTER_UNSATISFIED`、`METRIC_SOURCE_TABLE_MISMATCH`、`METRIC_USE_EQUIVALENCE_UNPROVEN` 等）依赖 AST、DDL、2.2 契约，全部由 L2 dry-run 判定，L1 不硬猜。

### 3.6 函数检查

- 内置函数目录已包含 `add_months`、`pmod`、`collect_list` 等（`dataforge-server/src/main/resources/semspec/functions/common.json`）；`ExpressionSupport.AGGREGATES` 已由目录动态收集聚合函数及别名；`ADDITIVE_AGGREGATES` 仍为 `{sum, count}`。
- L1 无引擎/方言上下文，且语料允许通过 `@function` / `CREATE FUNCTION` 声明自定义函数：
  - 未知函数在 L1 **只能报 warning**（或仅提示），不得阻断；严格校验（确定性、参数个数、聚合/可加性）由 L2 报 `METRIC_EXPR_UNSUPPORTED` / `FUNCTION_*` / `METRIC_COMPONENT_NOT_ADDITIVE`；
  - 若引入本地函数清单，建议从后端 `FunctionDescriptor` 生成共享 JSON/TS 常量，且仅用于“已知不支持函数”的 `fixHint` 提示，不改变 warning 属性。

### 3.7 工作区级静态扫描（可选，非必需）

- 跨文件唯一性（同 `metricCode` 多个 `@metric` 定义、同 `@metric-use` 绑定重复、规则编码重复等）最终以 L2 为准（`METRIC_DEFINITION_DUPLICATE`、`ANCHOR_DUPLICATE`、`METRIC_USE_*`）。
- 若实现成本高，直接依赖 L2 dry-run，不在本地重复实现语义规则。

---

## 4. L2：后端语料预检（已落地，复用即可）

### 4.1 既有接口

```http
POST /api/semspec/binding/corpus/dry-run
```

- 控制器：`CorpusController#dryRun`（类级 `@PreAuthorize("hasAnyRole('SUPER_ADMIN', 'OPS_ENGINEER')")`）。
- 服务：`CorpusContractIngestService#dryRun(request)`：

```java
public CorpusParseResult dryRun(StorageBindingCorpusService.UploadRequest request) {
    StorageBindingCorpusService.StoredSnapshot snapshot = corpusService.prepareSnapshot(request);
    return new DefaultSqlCorpusParser().parse(toRequest(snapshot));
}
```

- `prepareSnapshot(request)` 只做校验/内存组装（不写库）：校验 `files` 非空、文件路径合法/不重复、单文件 ≤ 8MB、总数 ≤ 5000、总大小 ≤ 64MB、`designDocPath` 必须位于 `docs/` 且为上传中的 `.md` 等。
- `toRequest(snapshot)` 的路径归类（与上传/回写共用）：
  - `designDocPath` 对应文件 → 设计文档；
  - `ddl/` 开头或 `*.ddl.sql` → DDL；
  - `functions/` 开头 → 函数声明；
  - `sql/` 开头且路径含 `/quality/` → 质检；其余 `sql/` → ETL。
- 不创建快照实体、不写 `semspec_*` 草稿、不建 batch、不触发 `builtinFunctionSeedService.seedMissing`、不写审计、无 `@Transactional`；已有 `CorpusDryRunPreflightTest` 断言不调用 `saveSnapshot` 与 `createTypedDraft`。
- 与 `upload()` / `ingestSnapshot()` 使用同一 `DefaultSqlCorpusParser`、同一 `toRequest()` 与同一 `ParseOptions.defaults()`。

### 4.2 请求/响应真实契约

请求体（`StorageBindingCorpusService.UploadRequest`）：

```json
{
  "files": [
    { "path": "docs/olist/olist_数仓设计.md", "content": "..." },
    { "path": "ddl/hive/olist_dwd/dwd_olist_order_fact_d.sql", "content": "..." },
    { "path": "sql/hive/dwd/olist_dwd.dwd_olist_order_fact_d.sql", "content": "..." }
  ],
  "designDocPath": "docs/olist/olist_数仓设计.md",
  "batchId": "test_project_olist_数仓设计.md"
}
```

响应 `Result<DryRunResponse>`（`CorpusController.DryRunResponse`）：

```json
{
  "parserVersion": "sqlparse-v3.0.0",
  "snapshotHash": "...",
  "status": "OK",
  "diagnostics": [
    {
      "code": "SQL_UNSUPPORTED_CONSTRUCT",
      "severity": "ERROR",
      "message": "语句包含禁止的构造: [INTERSECT]",
      "location": {
        "filePath": "sql/hive/ads/xxx.sql",
        "statementIndex": 0,
        "line": 15,
        "column": 1,
        "startOffset": 512,
        "endOffset": 530,
        "sqlSnippet": "..."
      },
      "relatedCode": null,
      "suggestion": null
    }
  ],
  "stats": {
    "ddlFiles": 12,
    "etlFiles": 40,
    "qualityFiles": 10,
    "tables": 30,
    "fields": 260,
    "metrics": 23,
    "materializations": 10,
    "cleaningRules": 41,
    "qualityRules": 14,
    "lineageEdges": 120,
    "rejected": 0
  },
  "resolvedEngine": "hive"
}
```

要点：

- `diagnostics` 为**全量**（parser 去重后返回，不做前 5 条截断；业务校验错误以 HTTP 200 + `Result` 返回，不抛 500）；`severity` 为 `ERROR/WARNING/INFO`；定位字段在 `location` 内，不是顶层平铺；`relatedCode` 常为指标/规则编码。
- `status` 取 `ParseStatus` 枚举：`OK / PARTIAL / REJECTED`。
- 前端已有类型与方法：`dsh-agent/src/core/gateway/client.ts` 的 `CorpusDryRunRequestVO` / `CorpusDryRunResponseVO` / `dryRunCorpus(req)`。

### 4.3 仍需补齐/可选的测试与一致性保障

- 已有：无副作用测试（`CorpusDryRunPreflightTest`）；解析器与上传共用入口。
- 建议补：
  1. 同一组 `files` 下，`dryRun` 诊断的 `(code, severity, location.filePath, location.line, relatedCode)` 集合与上传解析阶段（`ingestSnapshot` 抛出前的那批 `ERROR`）一致；注意 `upload()` 的 400 消息仍只拼接前 5 条，不要用消息文本断言；
  2. 坏语料返回 >5 条诊断且不截断；
  3. 空请求、重复路径、超限、`designDocPath` 非法时均在校验阶段返回 400 业务错误（不进入解析、不写库）；
  4. 鉴权（非 `SUPER_ADMIN / OPS_ENGINEER` 拒绝）。
- 可选：按 `snapshotHash + parserVersion` 缓存 dry-run 结果（当前未实现）；返回 `snapshotHash` 已可供前端作为回执键。

---

## 5. code-agent 接入与门禁（Phase 3 已落地）

> 现状说明：code-agent 侧 `sandbox_corpusPrecheck` 工具与提交门禁语料回执已移除；语料预检仅保留在 docs-agent 的 validate/finalize 链路（后端 `/api/semspec/binding/corpus/dry-run`）。以下为原 Phase 3 实现记录。

> 实现位置：`dsh-agent/src/core/code/corpus-precheck.ts`（语料收集/工作区哈希/摘要压缩/回执）、`dsh-agent/src/plugins/df-code-mode/index.ts` 的 `sandbox_corpusPrecheck`、`dsh-agent/src/core/code/verification.ts` + `dsh-agent/src/core/vds/store.ts` 的灰度回执门禁；灰度开关：配置 `corpusPrecheckRequired: true`（或 `corpusPrecheck: true` / 环境变量 `DATAFORGE_CORPUS_PRECHECK_REQUIRED=1`），仅对 `.sql` 代码提交生效。

### 5.1 新增工具 `sandbox_corpusPrecheck`（已实现）

- 位置：`dsh-agent/src/plugins/df-code-mode/index.ts`；参数：`paths?`、`designDocPath?`、`filePath?`、`maxDetails?`。
- 默认按允许路径自动收集（与后端 `StorageBindingCorpusService.validatePath` 一致）：
  - `docs/**/*.md`（设计文档；默认优先 `*_数仓设计.md`，否则字典序首个 `docs/**/*.md`；可用 `designDocPath` 指定）
  - `sql/{engine}/**/*.sql`、`ddl/{engine}/**/*.sql`、`functions/{engine}/**/*.sql`（`engine` 仅限后端 `StorageEngine` 规范名：hive/spark/flink/doris/mysql/postgresql/oracle；quality 由路径 `/quality/` 归类）
  - 文件内容读取为 `{path, content}` 并排序；`paths` 指定子集时仍自动补齐设计文档（后端解析必需）。
- 调用：`gateway.client.dryRunCorpus({ files, designDocPath })`；返回摘要 `{precheckOk, status, parserVersion, snapshotHash, workspaceHash, designDocPath, checkedFiles, resolvedEngine?, stats?, errorCount, warningCount, totalDiagnostics, truncated, detailsReturned, byCode, byFile, details, receipt}`：
  - `byCode` 按错误码聚合计数 + `fixHint`；`byFile` 按文件聚合；`details` 默认前 60 条（`maxDetails` 可调，上限 500），ERROR 优先并按文件/行号排序；
  - 传 `filePath` 时返回该文件全部诊断（默认上限 500，仍以 `truncated` 标识是否截断）；也可通过重复调用按需查询，不额外落盘临时文件；
  - 后端不可达/参数错误时抛 `SEMSPEC_BACKEND_ERROR` / `E_ARGS`，不写回执。
- 记录：工作区级回执保存在 `VdsStore`（不写入工作区文件，避免伪造），结构：
  ```ts
  interface CorpusPrecheckReceipt {
    schemaVersion: "corpus-precheck/v1"
    workspaceHash: string       // 排序后的相对路径 + 内容指纹 + designDocPath（sha256）
    parserVersion: string
    snapshotHash: string
    status: "OK" | "PARTIAL" | "REJECTED"
    errorCount: number
    warningCount: number
    recordedAt: string
  }
  ```
- 语料任一路径/设计文档/内容变化都会改变 `workspaceHash`，旧回执自然失效；`snapshotHash`/`parserVersion` 随回执一并返回。

### 5.2 提交/最终确认门禁（已实现，灰度）

- `evaluateCodeCommitGate` 保留三绿门与既有检查，新增可选 `corpusPrecheck` 输入；`VdsStore.enforceCommitGate` 在配置开启且提交文件为 `*.sql` 时，用同一语料收集逻辑重算当前 `workspaceHash` 并绑定回执：
  - 无回执 → `VDS_GATE_CORPUS_PRECHECK_MISSING`；
  - 回执哈希与当前工作区不一致 / `status=REJECTED` / `errorCount>0` / 可选 `expectedParserVersion` 不匹配 → `VDS_GATE_CORPUS_PRECHECK_FAILED`；
  - 通过则与三绿门一起放行；非 SQL 代码（Java/Scala/Python）不要求语料回执。
- 灰度默认关闭（保持既有代码提交行为）；`DATAFORGE_CORPUS_PRECHECK_REQUIRED=1` 或配置 `corpusPrecheckRequired: true` 启用；回执存于运行时内存 store（与 `verificationLog` 同层，不接受来自工作区文件的自证回执）。

### 5.3 Agent 修复循环

1. 修改 SQL/DDL/文档 → L1 `staticLint` 拦截确定的格式/锚点/禁用构造错误；
2. 调用 `sandbox_corpusPrecheck` → 获得结构化全量诊断（或摘要 + 明细查询）；
3. 按 `code + location.filePath:line + relatedCode + message` 批量修复后重跑，直到 `errorCount === 0`；
4. 提交/最终确认门禁校验回执（hash + parserVersion）；
5. 用户点击「回写语义规约」时后端仍完整解析（权威兜底）。

### 5.4 错误呈现与修复提示

- 按文件分组、按 `code` 聚合；每条含 `code / filePath:line / message / relatedCode`。
- 高频码 `fixHint` 示例（以真实码为准）：
  - `CLEANING_ON_AGGREGATE_COLUMN`：清洗锚点只能挂在经过 `COALESCE/CASE/算术` 等真实值变换的列，禁止挂在聚合/透传/简单列上；
  - `ANCHOR_PLACEMENT_INVALID`（`@cleaning filter-rows`）：锚点紧邻下一行必须是 `WHERE ...`；`dedupe` 紧邻项必须含 `ROW_NUMBER()`；
  - `QUALITY_TYPE_UNSUPPORTED`：使用 11 种注册类型；枚举值约束用 `VALUE_DOMAIN_CONFORM` 关联 2.5 值域；
  - `METRIC_COMPONENT_NOT_ADDITIVE`：组件形式分子/分母必须来自 `SUM/COUNT` 可加聚合且不含窗口；
  - `METRIC_COMPONENT_NOT_FOUND`：确认 `numerator` / `denominator` 是当前语句最终输出列别名；
  - `METRIC_SOURCE_TABLE_MISMATCH`：核对 2.2 来源表/来源规格与表达式血缘、组件承载目标表是否一致；
  - `METRIC_TARGET_NOT_MAPPED`：确认目标表已在 DDL/映射声明，且 SQL 中有显式 `@metric`（定义目标表）或 `@metric-use` 绑定（仅 `tableMappings.materializes` 不足以通过 L2）。

---

## 6. docs-agent 设计文档契约校验（现状 + 真实缺口）

### 6.1 已具备的文档侧本地校验（无需重复开发）

`contracts/src/design-doc-model/design-spec.ts`（经 `preflightDesignDocModel` 调用的 `warehouseDesignSpecIssues`）与 `dsh-agent/src/core/design-doc-model/preflight.ts` 已覆盖：

- 2.2 指标：编码格式、名称/业务定义必填、单位必须属于 `metricUnits` 词表（`DESIGN_METRIC_MISSING`）、统计粒度/可加性/指标方向、`sourceTable`/`sourceSpec` 语法与一致性（多来源 `UNION_ALL / UNION_DISTINCT / FULL_OUTER` 及元数据 `branchFilter/timeField/drillableFields`）、来源表为 ods/dwd 时目标表必填且至少一个为 dws/ads（`METRIC_TARGET_TABLE_REQUIRED` / `METRIC_TARGET_LAYER_INVALID`）、目标表须在 `tableMappings` 声明且 `materializes` 包含该指标（`METRIC_TARGET_NOT_MAPPED`）、可下钻维度缺失与格式（`METRIC_DRILLABLE_MISSING`）、舍入精度 0–10 整数、下钻路径 JSON 数组、别名冲突（`DESIGN_ALIAS_CONFLICT`）、旧字段/旧锚点禁止（`DESIGN_LEGACY_COLUMN`）等；
- 跨模型/物理侧：表映射数据库/来源/目标层一致性、`materializes` 引用存在性、ads 表需绑定交付对象且至少物化 1 指标、表 grain/依赖、清洗/质检映射层校验等；
- `preflight.ts` 携带 `tableFields/sourceFields/...` 上下文时：来源表 `timeField`/`drillableFields` 列存在性、窗口规格列存在性、事件时间字段是否为已发布 SourceField、可下钻维度解析到 dim 层/已发布维度（`METRIC_TIME_FIELD_NOT_FOUND`、`METRIC_TIME_FIELD_IS_PARTITION` 等映射已存在于 `diagnostic-codes.ts`）；
- `docs-mode` 的 `docs_designDoc` `validate/finalize` 已调用 `preflightDesignDocModel` 并在阻断错误时拒绝定稿（`E_PREFLIGHT_FAILED`）。

### 6.2 真实缺口：依赖 DDL + SQL 语料的语义校验（必须由 L2 dry-run 承担）

| 校验点 | 规则（以后端权威解析为准） | 后端诊断码 |
|---|---|---|
| 列形式 `@metric` 来源表 | 表达式血缘主物理表 / 分支来源表必须与 2.2 来源表/来源规格一致 | `METRIC_SOURCE_TABLE_MISMATCH`、`METRIC_SOURCE_TABLE_UNDETERMINED`、`METRIC_SOURCE_SPEC_INVALID` |
| 组件形式来源表 | 单来源时承载组件定义的 `targetTable` 必须等于 2.2 `来源表`；多来源按声明规格匹配 | `METRIC_SOURCE_TABLE_MISMATCH` |
| 组件输出列存在性 | `numerator` / `denominator` 必须是承载语句最终输出别名 | `METRIC_COMPONENT_NOT_FOUND` |
| 组件可加性 | 分子/分母对应表达式必须是 `SUM/COUNT` 可加聚合且不含窗口；`AVG/MIN/MAX`、纯列、带窗口聚合均拒绝 | `METRIC_COMPONENT_NOT_ADDITIVE` |
| 多来源组件 | 多来源/UNION 场景下非可加聚合或不一致的分支列名/顺序被拒绝 | `METRIC_UNION_NON_ADDITIVE`、`UNION_COLUMN_MISMATCH`、`METRIC_WINDOW_UNION_UNSUPPORTED` |
| 目标表与显式物化 | 2.2 列出的每个目标表必须存在显式 `@metric` 定义目标表或显式 `@metric-use` 绑定；仅输出列/来源表启发式或仅 `tableMappings.materializes` 不算通过 L2 | `METRIC_TARGET_NOT_MAPPED`、`METRIC_ANCHOR_MISSING`、`METRIC_DEFINITION_DUPLICATE`、`METRIC_CODE_UNKNOWN` |
| 定义全局唯一 | 同一 `metricCode` 多个 `@metric` 定义报错；缺定义报 `METRIC_ANCHOR_MISSING` | `METRIC_DEFINITION_DUPLICATE`、`METRIC_ANCHOR_MISSING` |
| 时间字段 | 不能为分区列 `dt`；必须在来源表 DDL 中存在；`@metric-time` 4 键/枚举齐全 | `METRIC_TIME_FIELD_IS_PARTITION`、`METRIC_TIME_FIELD_NOT_FOUND`、`METRIC_TIME_MISSING` |
| 时间过滤约束 | `required_filter=true` 时表达式或同作用域过滤条件必须包含该时间字段的非空/范围约束（`IS NOT NULL / >= / <= / > / < / BETWEEN / =`） | `METRIC_TIME_REQUIRED_FILTER_UNSATISFIED` |
| 下钻元数据一致性 | 2.2 可下钻维度/下钻路径/时间语义与锚点（`@metric-drillable` / `@metric-drill-paths`）冲突或缺失；字段需在 DDL 中存在 | `METRIC_METADATA_CONFLICT`、`METRIC_DRILLABLE_MISSING`、`DESIGN_FIELD_NOT_FOUND` |
| 百分比缩放 | `unit=%` 的列形式指标表达式必须显式包含 `100.0 *`；组件形式生成的比率计算自动按 `unit=%` 缩放 | `METRIC_PERCENT_SCALE_MISSING` |
| 舍入一致 | 表达式 `ROUND(x, n)` 的 `n` 必须等于 2.2 舍入精度；否则拒绝 | `METRIC_ROUNDING_MISMATCH` |
| 比率可拆分 | 列形式含 `/` 时需可按顶层 `/` 拆分为分子/分母，否则必须改写为可拆分表达式或组件形式 | `METRIC_RATIO_SPLIT_UNRESOLVED` |
| 函数/表达式限制 | 未知/非确定性/参数个数不匹配、引用 CTE/派生表多层聚合或窗口输出导致无法展开 | `METRIC_EXPR_UNSUPPORTED` |
| 下游绑定等价 | 显式 `@metric-use` 必须能通过物化等价证明（含组件形式 `component_ratio`） | `METRIC_USE_EQUIVALENCE_UNPROVEN` |
| 输出列与 DDL | SQL 输出列与目标表 DDL 业务列顺序/名称一致 | `SQL_OUTPUT_COLUMN_MISMATCH` |
| 清洗/质检跨文件 | 规则编码引用 2.3/2.4、`@quality target` 真实出现在 FROM/JOIN、fields 在 DDL、质检输出别名与验收标准一致 | `CLEANING_CODE_UNKNOWN`、`CLEANING_TARGET_NOT_FOUND`、`QUALITY_CODE_UNKNOWN`、`QUALITY_TARGET_NOT_FOUND`、`QUALITY_FIELD_NOT_FOUND`、`QUALITY_ACCEPTANCE_MISMATCH`、`QUALITY_OUTPUT_ALIAS_INVALID` |

### 6.3 docs-agent 落地方式（Phase 4 已落地）

> 实现位置：`dsh-agent/src/core/design-doc-model/corpus-preflight.ts`（dry-run 调用、诊断→条目映射、摘要、缓存）、`dsh-agent/src/plugins/df-docs-mode/index.ts` 的 `docs_designDoc validate/finalize`、`contracts/src/design-doc-model/diagnostic-codes.ts`（SQL 侧诊断码双向映射补齐，未知码保留原码透传）。

1. **保留现有本地 preflight**（离线、确定性、字段/格式/层级/映射校验）；不把 §6.2 的 SQL 语义规则重复写进 `contracts`。
2. **定稿/校验时调用 L2 dry-run**：
   - 在 `df-docs-mode` 的 `docs_designDoc operation=validate|finalize` 中，本地 preflight 与语料 dry-run 同时执行；语料按允许路径收集（设计文档 + `ddl/**` + `sql/**` + `functions/**`），诊断 `location.filePath/line/column` 与 `relatedCode` 映射回 2.2/2.3/2.4 条目（`itemType` = `indicators/cleaningRules/qualityRules`），无法归属的通用 SQL/DDL 诊断归 `artifacts`（`itemRef=filePath`）；
   - `issues` 合并本地与语料问题（携带 `backendCode/itemType/itemRef/location/relatedCode/fixHint/source`）；`WARNING` 展示不阻断；`ERROR` 阻断 `finalize`：仅语料失败返回 `E_CORPUS_PRECHECK_FAILED`，含本地错误时保持 `E_PREFLIGHT_FAILED`；
   - 结果在插件会话内按 `workspaceHash` 缓存（语料/设计文档内容变化即失效）；`validate/finalize` 返回 `corpusPrecheck` 摘要（`available/ok/status/parserVersion/snapshotHash/workspaceHash/errorCount/warningCount/byCode/cacheHit`）；
   - 后端 dry-run 不可用时默认降级为 `corpus-precheck-unavailable` warning（不阻断本地定稿，保持“文档先落盘”）；`config.corpusPrecheckStrict=true` 或环境变量 `DATAFORGE_DOCS_CORPUS_PRECHECK_STRICT=1` 时升级为 error 阻断。
3. **诊断码映射**：`contracts/src/design-doc-model/diagnostic-codes.ts` 已补齐 `METRIC_COMPONENT_NOT_ADDITIVE/NOT_FOUND`、`METRIC_PERCENT_SCALE_MISSING`、`METRIC_ROUNDING_MISMATCH`、`METRIC_RATIO_SPLIT_UNRESOLVED`、`METRIC_USE_EQUIVALENCE_UNPROVEN`、`UNION_COLUMN_MISMATCH`、`METRIC_UNION_NON_ADDITIVE`、`QUALITY_ACCEPTANCE_MISMATCH`、`QUALITY_OUTPUT_ALIAS_INVALID`、`CLEANING_ON_*`、`SQL_DT_FILTER_MISSING`、`SQL_OUTPUT_COLUMN_MISMATCH`、锚点/版本/语法等码的双向映射；未收录后端码按原码透传，避免静默丢弃。
4. `sql-rule-validation.ts` 单 SQL 链路继续用于规则预览/条目校验；**语料回写权威门禁以 dry-run 为准**，避免单 SQL 解析与语料解析差异漏过。
5. 展示修复提示：`issues[].fixHint` 与 `corpusPrecheck.byCode[].fixHint` 复用 `core/code/corpus-precheck.ts` 的高频码提示（如 `METRIC_PERCENT_SCALE_MISSING` → 100.0 *、`METRIC_ROUNDING_MISMATCH` → 对照 2.2 舍入精度、`CLEANING_ON_AGGREGATE_COLUMN` → COALESCE/CASE 等）。

---

## 7. 测试计划

### 7.1 staticLint 单测（`dsh-agent`）

- 新增/补齐规则命中：`INTERSECT/EXCEPT`、质检多语句与写关键词、ETL 非 `INSERT ... SELECT` 多语句、非法占位符 `${date}`、锚点位置（`filter-rows` 下一行非 WHERE / 有空行、`dedupe` 缺 `ROW_NUMBER`、`@metric` 位于 CTE 内/文件头、`@metric-use column` 不匹配、`@metric-use` 重复、`@cleaning` 挂聚合函数/简单列、`@quality` 非法类型/缺 fields/`metricRef` 误用、`@metric-time` 缺失/枚举非法）。
- 不误报回归（必须为 error 数量 0，允许 warning）：
  - 注释/字符串中出现关键字；
  - `SELECT *` / `t.*`；`RIGHT JOIN`；`USING(...)`；嵌套派生表；`GROUP BY 1`；声明/键集合形态的 `UNION ALL`；
  - 多语句 ETL（多条 `INSERT INTO/OVERWRITE ... SELECT`，符合后端 append/overwrite 规则）；`ON EXISTS/IN` 子查询；
  - 含 `add_months/pmod/collect_list` 的表达式、自定义 `@function` 未知函数（仅 warning）；
  - 合法组件形式 `@metric` / 合法 `@quality type=VALUE_DOMAIN_CONFORM` 等。
- 行号准确性（`docLine`）与诊断码映射。

### 7.2 后端 dry-run 单测（`dataforge-server`）

- 已有：`CorpusDryRunPreflightTest` 验证 `status=OK`、无 `saveSnapshot`/`createTypedDraft`。
- 补齐：坏语料全量诊断（>5 条不截断且含 `location`）；与上传解析阶段诊断一致性；空请求/重复路径/超限/`designDocPath` 非法的 400；鉴权；大语料下性能与资源限制（`ParseOptions` 上限）。

### 7.3 code-agent 集成测试

- 使用典型错误语料（`INTERSECT`、质检写成写操作、`@cleaning` 挂 `MAX()`、组件指标分子用 `AVG`、`unit=%` 缺 `100.0 *`、`@metric` 引用窗口输出等）验证：
  - L1 拦截确定的格式错误；需要后端上下文的错误由 `sandbox_corpusPrecheck` 返回全量诊断；
  - 修复后重跑 `errorCount=0`；
  - 提交门禁：无回执/回执 hash 不匹配/预检失败分别报 `VDS_GATE_CORPUS_PRECHECK_MISSING/FAILED`；通过后放行，且三绿门逻辑不变。
- 金标准 fixture（`test_project` / olist V3 语料）预检 `status=OK`。

### 7.4 docs-agent 测试

- 本地 preflight 既有用例全部保持通过（单位、舍入范围、来源/目标层、`materializes`、可下钻维度、别名冲突等）。
- 新增定稿门禁测试：构造 DDL + SQL + 设计文档不一致 fixture，验证 `validate/finalize` 调用 dry-run 后阻断并给出对应 code：
  - 列形式 `sourceTable` 与表达式血缘表不一致（`METRIC_SOURCE_TABLE_MISMATCH`）；
  - 组件形式 `sourceTable` 写 DWD 而非承载表（`METRIC_SOURCE_TABLE_MISMATCH`）；
  - 目标表缺 `@metric`/`@metric-use` 显式绑定（仅 `tableMappings.materializes` 不足，`METRIC_TARGET_NOT_MAPPED`）；
  - 组件 `numerator/denominator` 缺失或非输出列（`METRIC_COMPONENT_NOT_FOUND`）、非可加聚合（`METRIC_COMPONENT_NOT_ADDITIVE`）；
  - 时间字段为 `dt` / 不在 DDL / `required_filter=true` 但无约束（`METRIC_TIME_*`）；
  - `unit=%` 无 `100.0 *`、`ROUND` 小数位不一致、比率不可拆分（`METRIC_PERCENT_SCALE_MISSING` / `METRIC_ROUNDING_MISMATCH` / `METRIC_RATIO_SPLIT_UNRESOLVED`）；
  - 下游 `@metric-use` 等价证明失败（`METRIC_USE_EQUIVALENCE_UNPROVEN`）；
  - 多来源 UNION 非可加/分支列不一致（`METRIC_UNION_NON_ADDITIVE` / `UNION_COLUMN_MISMATCH`）。
- 预检不可用时的降级提示测试（不误报通过）。

---

## 8. 落地顺序与验收

| 阶段 | 内容 | 状态/验收 |
|---|---|---|
| Phase 0（已完成，本次仅核对） | 后端 P0–P2 语法支持；`POST /api/semspec/binding/corpus/dry-run` 只读预检；`CorpusDryRunPreflightTest`；gateway `dryRunCorpus()` | 已有实现与测试；无副作用 |
| Phase 1（已完成） | 扩展 `SandboxIssue`；按 §3 修正后的规则实现 L1（只拦确定错误 + warning 提示），补单测与“不误报”回归 | 单测全绿；现有 staticLint 用例不回归；`SELECT */RIGHT JOIN/多语句 ETL/add_months` 等不被误杀（`static-lint-rules.test.ts` 21 用例） |
| Phase 2 | 复用既有 dry-run，仅补 §4.3 一致性/边界/鉴权测试（如需）；不再新建接口 | 诊断全量、定位完整、无落库副作用、与上传解析一致 |
| Phase 3（已完成） | code-agent 新增 `sandbox_corpusPrecheck`（调用 `dryRunCorpus`）、工作区级回执、提交门禁 `VDS_GATE_CORPUS_PRECHECK_*`（灰度默认关闭，可配置开启） | 修复循环可跑通；回执按 workspaceHash + parserVersion 绑定；三绿门不变（`corpus-precheck.test.ts` 单测/集成验证） |
| Phase 4（已完成） | docs-agent `validate/finalize` 接入 dry-run；诊断映射回 2.2/2.3/2.4；错误提示；诊断码映射补齐；§7.4 用例 | 文档定稿前可阻断 SQL 侧语义错误；本地 preflight 既有能力不回归（`design-doc-workflow.test.ts` 新增 2 集成用例 + `docs-corpus-preflight.test.ts` 3 单测） |

验收底线：

- 本地 L1 不得拒绝后端可归一化/已支持的合法构造（`SELECT *`、RIGHT JOIN、USING/NATURAL、嵌套派生、声明式 UNION 多来源、键集合 CTE UNION、多语句 ETL、目录内函数等）；
- 任何后端 `DefaultSqlCorpusParser` 报 `ERROR` 的规则，要么在 L1 有确定拦截，要么通过 L2 dry-run 被拦截并以结构化诊断返回；
- dry-run 结果与真实回写解析结果一致（同一入口与 `toRequest`）；
- 预检不产生数据库/文件/审计副作用，不截断诊断；
- 不误杀 `test_project` 与金标准 fixture；
- docs-agent 文档侧本地能力与后端 L2 口径明确分工，不再重复实现或互相矛盾。
