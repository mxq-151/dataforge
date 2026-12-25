# docs-agent / code-agent SQL 校验与后端语料预检方案

> 目标：把本轮 `test_project` 修复中暴露出的后端语料解析错误前移到 docs-agent / code-agent 的**文档/代码落盘与提交阶段**拦截，避免“文档或代码落盘成功、点击回写语义规约才报错”。
>
> 范围：
> 1. `dsh-agent` local staticLint 补齐低成本、确定的规范规则；
> 2. `dataforge-server` 增加**不落库**的语料预检入口（与回写共用同一解析器）；
> 3. code-agent 提交/最终确认前调用预检，并把完整诊断反馈给 agent 修复循环；
> 4. docs-agent 补齐 2.2 指标契约与 DDL/SQL 的一致性校验（来源表/目标表关系、显式物化、组件分子分母、字段与时间语义、单位/舍入/百分比等）。

---

## 1. 背景与问题

本轮 `test_project` 语料回写时，后端 `DefaultSqlCorpusParser` 一次报出 267 条诊断，覆盖：

- SQL 结构：`UNION`、`FULL OUTER JOIN`、标量子查询与派生表问题；
- 指标语义：`@metric` 引用 CTE/派生表多层聚合或窗口输出（`METRIC_EXPR_UNSUPPORTED`）、来源表不匹配、百分比/舍入/组件形式约束；
- 清洗/质检锚点：`filter-rows/dedupe` 落点、字段级 cleaning 挂在聚合/简单列、`ENUM_VALID` 不支持；
- 分区过滤：`SQL_DT_FILTER_MISSING`；
- 物化等价：`@metric-use` 等价证明失败（DWD 输出表达式 CTE 展开含聚合导致）；
- 输出列/目标表映射：`SQL_OUTPUT_COLUMN_MISMATCH`、`METRIC_TARGET_NOT_MAPPED`、`METRIC_ANCHOR_MISSING`。

但现有 code-agent 落盘前校验只有轻量 staticLint（`dsh-agent/src/core/code/sandbox.ts` 的 `staticLint`）和沙箱 dry-run/test，且：

- `staticLint` 当前只覆盖锚点格式/键、`SELECT *`、`ORDER BY` 无 `LIMIT`、join hint 等；
- `staticLint` 在 VDS 受管写入/提交门禁中通过 `codeSpecIssues` 执行（`dsh-agent/src/core/vds/store.ts`），不检查 SQL 结构、指标语义、等价证明、跨文件映射；
- 沙箱 dry-run 依赖外部引擎（`DATAFORGE_SANDBOX_ENGINE_CMD`），不是后端语义解析；
- 唯一严格校验发生在用户点击「回写语义规约」时，反馈高度滞后且错误被截断为 5 条。

---

## 2. 总体方案

两层校验，职责清晰、速度快慢分离：

| 层级 | 时机 | 能力 | 依赖 | 失败处理 |
|---|---|---|---|---|
| **L1 本地 staticLint** | 受管写入文件时 / 提交门禁 / sandbox dryrun | 低成本、单文件、确定性规则；毫秒级 | 纯 TS，无网络 | 阻断写入/提交，返回行号与规则码 |
| **L2 后端语料预检** | code-agent 最终提交前 / 批量修复后 / 用户可手动触发 | 与回写**同一解析器**的完整校验：指标语义、等价证明、跨文件唯一性、target/source 映射、质量/清洗规则 | 后端只读解析接口，不落库 | 阻断提交/最终确认；返回全量结构化诊断给 agent 修复循环 |

原则：

1. 单文件可判断的规则放 L1，避免每次写文件都请求后端；
2. 需要设计文档、跨文件状态、指标血缘/物化证明的规则放 L2；
3. L2 必须与回写解析走同一入口、同一 `ParseOptions`，防止“预检通过、回写失败”；
4. 校验结果结构化、可按 `file:line` 定位、可被 agent 迭代消费；
5. 本地规则码尽量映射后端诊断码，便于统一提示与测试。

---

## 3. L1：staticLint 补齐规则

### 3.1 现状与改造点

- 入口：`dsh-agent/src/core/code/sandbox.ts` → `staticLint(content: string): SandboxIssue[]`
- 当前 `SandboxIssue`：`{ docLine?: number; message: string }`
- 建议扩展为：

```ts
export interface SandboxIssue {
  code?: string            // 对齐后端诊断码，如 SQL_UNSUPPORTED_CONSTRUCT
  docLine?: number
  endLine?: number
  severity?: 'error' | 'warning'
  message: string
  fixHint?: string         // 建议改写（如 RIGHT JOIN 交换左右表）
}
```

调用点保持现有三处：
- `codeSpecIssues()` → VDS 受管写入 / `vds_commitCodeVersion` 门禁（错误码 `VDS_GATE_SPEC_INVALID`）
- `sqlDryrun()`、`runTest()` 前置 staticLint
- 建议额外提供给 code-agent 的写文件前检查工具（若当前写入由 VDS 管理，则复用 `codeSpecIssues` 即可）

> 注意：staticLint 只接收 `content` 字符串，没有文件路径、设计文档、DDL SchemaCatalog。因此只能做单文件、纯文本/轻量结构分析；无法可靠判断的规则不要硬写死，交给 L2。

### 3.2 SQL 结构规则

| 规则（建议本地码） | 对应后端诊断 | 检测方式（轻量） | 严重级别 |
|---|---|---|---|
| 禁用集合运算 | `SQL_UNSUPPORTED_CONSTRUCT` | 去除注释/字符串字面量后匹配 `\b(UNION|INTERSECT|EXCEPT)\b`（排除列名/别名误报：单独词） | error（并提示键集合改维表/桥接表或等预检支持） |
| 禁用连接类型 | `SQL_UNSUPPORTED_CONSTRUCT` | 匹配 `FULL\s+OUTER\s+JOIN`、`CROSS\s+JOIN`、`RIGHT\s+(OUTER\s+)?JOIN`、`NATURAL\s+JOIN`、`\bUSING\s*\(`；逗号连接用 FROM 子句顶层逗号启发式检查 | error（提示 `RIGHT JOIN` 交换左右表改 `LEFT JOIN`） |
| 多语句 / 禁止 DDL/DML | `SQL_UNSUPPORTED_CONSTRUCT` | 去注释/字符串后按分号判断语句数（忽略末尾分号）；ETL/质检文件匹配 `CREATE\s+TABLE|UPDATE|DELETE|MERGE|ALTER|DROP` | error |
| 禁止 `SELECT *` / `t.*` | `SQL_UNSUPPORTED_CONSTRUCT` | 匹配 `SELECT\s+\*` 或 `\b\w+\.\*` | error |
| `GROUP BY` 常量/序号 | `SQL_UNSUPPORTED_CONSTRUCT` | 提取 `GROUP BY` 子句，检查纯数字或字面量项 | error |
| 派生表缺别名/多层嵌套 | `SQL_UNSUPPORTED_CONSTRUCT` | 在 FROM/JOIN 后出现 `(` + `SELECT` 时：匹配闭合后是否有别名；检查派生表内是否再出现 FROM/JOIN 嵌套派生 | error |
| 派生表/CTE 输出列缺少显式别名 | `SQL_UNSUPPORTED_CONSTRUCT` | 对顶层 SELECT 项做轻量逗号切分（跳过括号/字符串），检查非简单列表达式是否有 `AS alias`；CTE 主体同样检查 | error（可先 warning 灰度） |
| CTE 重复/嵌套 WITH/非单 SELECT | `SQL_UNSUPPORTED_CONSTRUCT` | 解析 `WITH name AS (` 列表；检测同名、`WITH` 出现在 CTE 体内、CTE 内 UNION | error |
| 主查询/CTE 只允许单 SELECT | `SQL_UNSUPPORTED_CONSTRUCT` | 顶层语句类型与集合运算检查 | error |
| 窗口函数位置/别名 | `SQL_UNSUPPORTED_CONSTRUCT` | 检测 `OVER\s*\(`，若位于主查询而非 CTE/派生表顶层，或输出项无别名 → error/warning | warning（若后端规则放宽为依赖限制则改为仅检查别名） |
| 物理表未全限定 | `SQL_UNSUPPORTED_CONSTRUCT` | FROM/JOIN 识别裸表名（排除 CTE 名、派生表、函数表） | error |
| 非法变量占位符 | `SQL_UNSUPPORTED_CONSTRUCT` | 匹配 `\$\{[^}]+\}` 且不为 `${dt}`（注意排除字符串字面量/注释） | error |
| `dt='${dt}'` 分区过滤缺失 | `SQL_DT_FILTER_MISSING` | 轻量扫描每个 SELECT 作用域：`FROM` 表要求 `WHERE` 中出现 `alias.dt = '${dt}'` 或单表裸 `dt`；`LEFT JOIN` 表要求 `ON` 中出现 `alias.dt = '${dt}'`；`INNER JOIN` 允许 `ON` 或 `WHERE`；`dt` 条件必须与别名匹配 | error |

> 对 `SQL_DT_FILTER_MISSING` 的轻量实现建议：
> - 按语句拆出 FROM/JOIN 子句与 WHERE/ON 子句，提取表别名；
> - 仅在能确定 scopes 时判断，无法解析时降级为 warning 或跳过（交给 L2），避免误杀复杂合法 SQL；
> - 未来支持分区契约（非分区表豁免）后，L1 规则可读取 DDL 的 `PARTITIONED BY` 或提示“需 L2 校验”。

### 3.3 质检锚点与文件规则

| 规则 | 对应后端诊断 | 检测方式 |
|---|---|---|
| 质检规则类型枚举 | `QUALITY_TYPE_UNSUPPORTED` | 解析 `-- @quality: <code> type=<T>`，`T` 必须属于当前后端支持集合（初始 7 种：`PRIMARY_KEY_UNIQUE / NOT_NULL / VALUE_RANGE / ROW_COUNT_FLUCTUATION / METRIC_CONSISTENCY / UPSTREAM_DOWNSTREAM_RECON / ROW_COUNT_MOM`）；后端枚举变化时通过共享常量/JSON 同步 |
| `metricRef` 约束 | 现有 staticLint 已覆盖 | 仅 `METRIC_CONSISTENCY` 必填、`UPSTREAM_DOWNSTREAM_RECON` 可选，其他类型禁止（保留） |
| 质检输出列约束 | `QUALITY_OUTPUT_ALIAS_INVALID`（后端提取器诊断） | 质检 SQL 最终 SELECT 仅一列（轻量顶层 select 项计数），别名只能是 `abnormal_cnt / abnormal_rate / pass_rate`；能读取 `@quality` 验收文本时检查别名与指标一致 |
| 质检 SQL 只读/单语句 | `SQL_UNSUPPORTED_CONSTRUCT` | 复用 3.2 多语句/DML 检查 |
| quality target 存在性 | 后端质量提取器 | 能解析 FROM/JOIN 表列表时检查 `@quality target=db.table` 是否出现在源表集合（含 CTE 展开时跳过，交给 L2） |

### 3.4 清洗锚点细化

| 规则 | 对应后端诊断 | 检测方式 |
|---|---|---|
| `filter-rows` target/位置 | `ANCHOR_FORMAT_INVALID` / 提取器 | `-- @cleaning: <code> action=filter-rows ... target=row`；锚点下一非空 SQL 行必须是 `WHERE ...` |
| `dedupe` target/位置 | `ANCHOR_PLACEMENT_INVALID` | `action=dedupe` 必须 `target=row`；锚点位于 SELECT 项上方；紧邻输出项片段必须包含 `ROW_NUMBER(...) OVER`（去重必须通过窗口实现，不能仅 GROUP BY） |
| 字段级 cleaning target 存在性 | `CLEANING_TARGET_UNKNOWN` | `target=<alias>` 必须是当前 SQL 最终输出列别名之一；不能是 `row`（除非整行动作） |
| 字段级 cleaning 表达式约束 | `CLEANING_ON_AGGREGATE_COLUMN` | 取锚点下一行表达式，剥离 `CAST(...)`/`ROUND(...)`/外层括号后：若是简单列（`a`/`t.a`）→ error；若包含聚合函数（`SUM/COUNT/AVG/MIN/MAX`）→ error；需为 `COALESCE`/`CASE`/算术等非简单、非聚合派生表达式 |
| action/version/target 语法 | 现有 staticLint 已覆盖 | 保留现有规则，并在错误信息里附上对应后端保留码 `ANCHOR_FORMAT_INVALID` / `ANCHOR_PLACEMENT_INVALID` |

### 3.5 指标锚点细化（本地能做的部分）

| 规则 | 对应后端诊断 | 检测方式 |
|---|---|---|
| `@metric` 列形式只能位于最终 SELECT 输出项 | `ANCHOR_PLACEMENT_INVALID` | 现有检查只看下一行不是子句；新增轻量作用域判断：记录锚点前出现的 `WITH`/`(` 嵌套深度，判断是否处于 CTE/派生表内部（保守：若在 `WITH name AS (` 作用域内则报错）；组件形式 `@metric: code numerator=... denominator=...` 必须位于首个 SQL 语句前文件头 |
| `@metric` 输出表达式需含聚合或组件比率 | `METRIC_EXPR_UNSUPPORTED` | 对列形式 `@metric`，取下一行表达式：若明显为简单列/字面量（无聚合函数、无除号/组件标记）→ error 提示；复杂表达式无法判断时交给 L2 |
| `@metric-use` 位置与 column 匹配 | `ANCHOR_PLACEMENT_INVALID` / 重复绑定 | 列形式必须在输出列正上一行；`column=<alias>` 必须等于输出列别名；同一列不得同时有 `@metric` 与 `@metric-use`（已有）；同一文件同一 `@metric-use` 不重复（已有）；同一输出列重复绑定检查 |
| `@metric-time` 键/枚举 | `METRIC_TIME_*` | 现有 6 键 + grain 枚举检查（保留）；校验 `required_filter` 只能为 `true/false` |
| 组件形式基本字段 | `METRIC_SOURCE_TABLE_MISMATCH` / 提取器 | `numerator=`/`denominator=` 必须同时出现且非空；是否可加聚合、来源表等于目标表等无法本地判定，交给 L2 |
| `@publish:` / `@entity` / `@layer` | 现有检查 | 保留 |

### 3.6 函数白名单

- 新增共享函数目录（建议从后端 `FunctionDescriptor` 数据生成 JSON，随 `sandbox.ts` 打包或在构建时同步）；
- 用去注释/字符串后的文本匹配函数调用 `\b([a-zA-Z_][\w]*)\s*\(`，过滤 SQL 关键字/类型名（SELECT/FROM/CASE/CAST/OVER/PARTITION 等）；
- 校验：
  1. 函数名在目录中（大小写不敏感，含 aliases）；
  2. 若为聚合函数，检查是否在 `ExpressionSupport.AGGREGATES` 对应的同一集合（例如 `collect_list` 需后端同步加入）；
  3. 标注已知不支持/非确定性函数：如当前 `add_months` 未入目录，给出 error + `fixHint`（可用受支持的 `date_sub(to_date(concat(...)), 1)` 组合或等待后端目录扩展）；
  4. 未知函数在 L1 先报 warning（避免误杀自定义函数/新函数），L2 后端预检会按真实 `FunctionCatalog` 精确拒绝。
- 质检/ETL SQL 共用同一函数检查。

### 3.7 本地跨文件/workspace 级可选规则

- 在 code-agent 的“提交前/最终确认前”可做一次工作区扫描（不调用后端也能做）：
  - 统计所有 SQL 文件中的 `@metric: <code>` 列形式定义，检测同一 metricCode 多个定义（后端会报 `METRIC_DEFINITION_DUPLICATE`）；
  - 同一指标多个 `@metric-use` 列绑定合法性；
- 注意静态扫描无法理解指标契约，最终仍以 L2 为准；如果实现成本高可直接依赖 L2。

---

## 4. L2：后端不落库语料预检接口

### 4.1 接口形式

在 `dataforge-server` 增加只读预检接口，建议：

```http
POST /api/semspec/binding/corpus/precheck
```

或独立控制器 `CorpusPrecheckController`，权限与语料上传保持一致（`SUPER_ADMIN` / `OPS_ENGINEER`）。

请求体（复用/对齐 `StorageBindingCorpusService.UploadRequest` 的文件结构）：

```json
{
  "designDocPath": "docs/olist/olist_数仓设计.md",
  "batchId": "test_project_olist_数仓设计.md",
  "snapshotHash": "optional-client-hash",
  "files": [
    { "path": "docs/olist/olist_数仓设计.md", "content": "..." },
    { "path": "ddl/hive/....sql", "content": "..." },
    { "path": "sql/hive/....sql", "content": "..." }
  ]
}
```

响应体：

```json
{
  "status": "OK | REJECTED | PARTIAL",
  "snapshotHash": "...",
  "stats": {
    "files": 64,
    "metrics": 36,
    "materializations": 10,
    "cleaningRules": 41,
    "qualityRules": 14,
    "rejected": 0
  },
  "summary": { "errorCount": 0, "warningCount": 0, "truncated": false },
  "diagnostics": [
    {
      "severity": "ERROR",
      "code": "SQL_UNSUPPORTED_CONSTRUCT",
      "filePath": "sql/hive/ads/....sql",
      "line": 15,
      "column": 1,
      "message": "语句包含禁止的构造: [UNION]"
    }
  ]
}
```

要点：

- **返回全量诊断**（或至少有上限的高上限，如 500 条 + `truncated=true`），不要沿用上传接口错误消息的最多 5 条截断；
- 诊断字段保留 `SourceLocation` 的 filePath/line/column/startOffset，便于前端/VDS 映射到行；
- 无错误时 `status=OK`；解析有错误时 `status=REJECTED`（或与 `CorpusParseResult.status()` 一致），HTTP 仍返回 200 + 结构化结果，不要把业务校验错误变成 500；
- 仅做解析，不创建快照、不写 `semspec_*` 实体、不建 batch、不创建审批草稿、不写操作审计、不触发 `builtinFunctionSeedService.seedMissing` 等写操作。

### 4.2 后端实现设计

现有 `CorpusContractIngestService.upload()`：

```text
upload(request, actor)
  ├─ corpusService.saveSnapshot(request, actor)   // 落库
  └─ ingestSnapshot(snapshot, batchId, actor)
        ├─ new DefaultSqlCorpusParser().parse(toRequest(snapshot))
        ├─ errors? throw BusinessException(400, "语料语义规约解析失败: " + limit(5))
        └─ writeSourceEntities / writeMetrics / writeCleaningRules / ...
```

改造方案：

1. 从 `CorpusContractIngestService` 抽取纯解析方法：

```java
public CorpusParseResult precheck(StorageBindingCorpusService.UploadRequest request) {
    // 内存构造与 toRequest(snapshot) 等价的 CorpusParseRequest，不调用 saveSnapshot
    CorpusParseRequest parseRequest = toParseRequest(
        request.files(), request.designDocPath(), request.batchId(), request.engine());
    return new DefaultSqlCorpusParser().parse(parseRequest);
}
```

2. `upload()` 与 `precheck()` 共用 `toParseRequest` / 同一 `DefaultSqlCorpusParser` / `ParseOptions`，防止两套文件归类/引擎识别逻辑漂移；
3. `CorpusController` 新增：

```java
@PostMapping("/precheck")
public Result<CorpusPrecheckResponse> precheck(@RequestBody(required = false) UploadRequest request) {
    return Result.success(ingestService.precheckResponse(request));
}
```

4. `UploadRequest.files` 为空校验、文件大小/数量限制（例如总大小 ≤ 20MB、文件数 ≤ 2000，可配置）在预检和上传共用；
5. 预检不包 `@Transactional`，也不应触发任何写 DB 的副作用；可加单测用 Spy/DB 计数断言无新增行；
6. 可选优化：按请求 `snapshotHash` + parser version 缓存预检结果（内存/LRU），减少重复提交大语料；返回 `parserVersion`。

### 4.3 一致性保障

- `CorpusContractIngestService` 内部 `parseSnapshot()` 提取为 `parseStoredFiles(...)`，让 `upload` / `ingest` / `precheck` 都调用同一方法；
- 单测校验：对同一组 files，`precheck().diagnostics()` 与 `upload().parse diagnostics` 在错误码/位置/数量上完全一致（除上传接口外层 message 截断）；
- 注意 `upload()` 错误消息当前只取前 5 条，预检返回全量；建议后续让上传错误对象也附带结构化 `diagnostics` 以便前端展示。

---

## 5. code-agent 接入与门禁

### 5.1 新增/调整工具

1. **`sandbox_corpusPrecheck`（新工具，df-code-mode 插件）**
   - 参数：可选 `paths`（默认按语料规则自动收集）；默认收集：
     - `docs/**/*.md`（设计文档，取 designDocPath 或 `.vds/design-docs` 对应文档）
     - `ddl/**/*.sql`
     - `sql/**/*.sql`（含 `sql/{engine}/quality/**`）
     - `functions/**/*.sql`
     - 与后端 `CorpusContractIngestService.toRequest` 的路径分类保持一致；
   - 调用 `POST /api/semspec/binding/corpus/precheck`；
   - 返回给模型的内容压缩：按文件分组 + 错误码统计 + 前 N 条明细（控制 token），完整结果写入工具 `details`/临时结果文件供 agent 按需查询；
   - 结果记录到 sandbox 验证记录（可按内容 hash/workspace revision 绑定）。

2. **本地 staticLint 接入点**
   - 现有 `codeSpecIssues()` 在 SQL 受管写入/提交时自动执行 staticLint，新规则加入后立即生效；
   - `sqlDryrun` / `runTest` 继续先跑 staticLint，错误数量/码透传。

3. **提交/最终确认门禁（VDS gate）**
   - 方案 A（推荐）：对 `vds_commitCodeVersion` / code-agent 最终确认增加 L2 预检门禁：
     * 计算本次待提交 SQL/DDL/docs 的 workspace hash；
     * 若存在预检记录且绑定同一 hash 且 `errorCount === 0` 则通过；
     * 否则报 `VDS_GATE_CORPUS_PRECHECK_MISSING`（未执行）或 `VDS_GATE_CORPUS_PRECHECK_FAILED`（有错误）；
   - 若担心每次单文件提交都重跑全语料太慢，可做增量：
     * 仅当本次提交涉及 SQL 或设计文档时要求预检；
     * 按 workspace hash / parserVersion 缓存通过回执；
     * 或在“最终确认/批量完成”阶段强制，而 `vds_commitCodeVersion` 提供 warning + `corpusPrecheck` 结果。
   - 保留现有三绿门（dry-run / 样例执行 / DQ）不变；语料预检作为并行门禁（`VDS_GATE_CORPUS_PRECHECK_*`）。

### 5.2 Agent 修复循环

1. agent 修改 SQL/DDL/文档 → L1 写入时 staticLint 拦截格式/结构明显错误；
2. agent 执行 `sandbox_corpusPrecheck` → 获得结构化诊断；
3. agent 按 `code + file:line + message + fixHint` 批量修复，再预检，直到 `errorCount=0`；
4. 提交/最终确认时门禁校验预检回执，通过后写入 VDS 版本；
5. 用户之后点击「回写语义规约」仍再由后端完整解析（权威兜底）。

### 5.3 错误呈现建议

- 按文件分组、按错误码聚合；每条含 `code / filePath:line / message`；
- 对高频可修复码给出 `fixHint`：
  - `SQL_UNSUPPORTED_CONSTRUCT(UNION)` → “拆成多条分支/键集合改用维表，或等待后端支持”；
  - `METRIC_EXPR_UNSUPPORTED` → “@metric 列表达式不能引用 CTE/派生表的聚合或窗口输出，改用组件形式或把指标定义放到直接聚合物理表的 DWD/DWS 层”；
  - `CLEANING_ON_AGGREGATE_COLUMN` → “清洗锚点需挂在 COALESCE/CASE 等非简单、非聚合表达式上方”；
  - `METRIC_SOURCE_TABLE_MISMATCH` → “检查 2.2 来源表与表达式血缘表是否一致；组件指标来源表需等于承载表”；
- token 预算控制：默认最多返回例如 60 条明细 + 其余按 code 计数，agent 可指定 `filePath` 获取该文件全部诊断。

### 5.4 docs-agent 设计文档契约校验补齐（2.2 指标契约）

现有 `dsh-agent/src/core/design-doc-model/preflight.ts` 对 2.2 指标主要只校验：来源表能被解析到 tableMappings/已发布资产（warning）、可下钻维度能解析到 dim 层、时间维度/事件时间字段与来源字段一致等；对**指标形态（列形式/组件形式）与 sourceTable/targetTable 的契约关系、目标表显式物化、组件分子分母可加聚合、DDL 字段/时间字段/单位/舍入的一致性**尚无完整校验，需要补齐。

职责划分：
- **docs-agent preflight（设计文档本地、无 SQL 解析时）**：能做的设计模型自洽校验（表映射/层/字段引用/单位词表/舍入格式/目标表声明完整性）尽量提前给 error/warning；
- **L2 语料预检（有权威解析器/DDL+SQL 语料时）**：指标形态、来源表血缘、组件分子分母、显式物化、等价证明等必须由后端同源解析校验；docs-agent 在文档定稿前调用 `sandbox_corpusPrecheck`（或由 `sql-rule-validation.ts` 增加 corpus 预检回执）。

#### 5.4.1 指标形态与 `sourceTable` / `targetTable` 的契约关系

| 校验点 | 规则 | 后端对应诊断码 | 建议落地 |
|---|---|---|---|
| 列形式 `@metric: <code>` 定义来源表 | 列形式定义必须锚定在**最终 SELECT 输出项**，表达式含聚合（或组件比率按规则）；解析血缘得到的主物理表必须等于 2.2 `来源表` | `METRIC_SOURCE_TABLE_MISMATCH`；表达式不合法时 `METRIC_EXPR_UNSUPPORTED` | L2 语料预检（提取器权威）；docs-agent 提示/引导检查 |
| 组件形式 `@metric: <code> numerator=... denominator=...` 来源表 | 组件形式定义位于文件头；2.2 `来源表` 必须等于**承载该组件定义的 DWS/ADS 目标表本身**（后端 `extractComponent` 用 targetEntity 与 contract.sourceTable 比对），不能仍写 DWD 源表 | `METRIC_SOURCE_TABLE_MISMATCH` | L2 语料预检；docs-agent preflight 对组件指标做来源表=承载表的引用一致性提示 |
| 多来源/UNION 契约（如启用 `MetricSourceSpec`） | 2.2 来源表支持多来源组合时，需与 SQL 分支来源表集合/组合方式（如 UNION ALL）一致，分支来源表校验通过 | `METRIC_SOURCE_TABLE_MISMATCH` / `METRIC_UNION_NON_ADDITIVE` 等 | L2 预检；契约模型/投影器支持后再启用 docs 侧校验 |
| 目标表层级合法 | 2.2 `目标表` 每个表必须属于 `dws/ads` 层；来源表为 `ods/dwd` 时目标表不能为空且至少一个属于 `dws/ads` | `METRIC_TARGET_TABLE_REQUIRED`、`METRIC_TARGET_LAYER_INVALID` | docs-agent preflight（设计模型 tableMappings 层信息可判定）+ L2 预检 |
| 目标表存在性 | `目标表` 必须在 `tableMappings`/DDL `SchemaCatalog` 中声明存在 | `METRIC_TARGET_NOT_MAPPED` | docs-agent preflight（tableMappings/已发布表）+ L2（DDL 目录） |
| 目标表显式物化 | 2.2 列出的每个目标表必须在 ETL SQL 上有**显式** `@metric` 定义或 `@metric-use` 绑定，或 `tableMappings.materializes` 声明；仅靠直通投影继承物化（INHERITED）不算显式目标映射 | `METRIC_TARGET_NOT_MAPPED`、`METRIC_ANCHOR_MISSING`、`METRIC_DEFINITION_DUPLICATE` | L2 语料预检（跨文档/SQL 文件）；docs-agent 汇总展示 |
| 指标定义全局唯一 | 同一 `metricCode` 只能有一个被接受的 `@metric` 定义（多个承载目标表时其余用 `@metric-use`），否则拒绝相关定义 | `METRIC_DEFINITION_DUPLICATE` | L2 预检；L1/workspace 扫描可做低成本重复提示 |

#### 5.4.2 组件形式 `numerator` / `denominator` 约束

| 校验点 | 规则 | 后端对应诊断码 |
|---|---|---|
| 必填与完整 | `@metric`/`@metric-use` 组件形式必须同时提供非空 `numerator=` 与 `denominator=`，且位于文件头（`@metric-use` 组件形式同理） | `ANCHOR_FORMAT_INVALID` / `ANCHOR_PLACEMENT_INVALID` |
| 输出列/DDL 字段存在 | `numerator`、`denominator` 必须同时是承载表 SQL 的最终输出列别名，并存在于目标表 DDL；SQL 输出列与 DDL 必须按名称/顺序一致 | `DESIGN_FIELD_NOT_FOUND`、`SQL_OUTPUT_COLUMN_MISMATCH` |
| 只允许可加聚合 | 分子/分母对应输出列的表达式必须是可加聚合：当前后端 `ExpressionSupport.isAdditiveAggregate` 判定顶层为 `SUM`/`COUNT` 且不包含窗口函数；`AVG`、`MIN/MAX`、纯列、带窗口的聚合等不允许；`COUNT(DISTINCT)` 语义上不可跨分支相加，多来源/UNION 场景下应通过 `METRIC_UNION_NON_ADDITIVE` 拒绝（组件分子分母本身也应写成可加原子量） | `METRIC_EXPR_UNSUPPORTED`、`METRIC_UNION_NON_ADDITIVE` |
| 组件比率指标列输出 | 目标表的比率输出列（如 `cancel_rate`）由上游 `numerator`/`denominator` 重算，不需要挂 `@metric` 列定义；其表达式应与 2.2 舍入/百分比一致（`unit=%` 时 `100.0 *`） | `METRIC_PERCENT_SCALE_MISSING`、`METRIC_ROUNDING_MISMATCH` |
| 下游绑定组件 | `@metric-use: <code> numerator=<col> denominator=<col>` 的分子分母列名必须与定义 draft 记录的 component columns 一致，且列存在于当前表输出/DDL | 物化等价（`METRIC_USE_EQUIVALENCE_UNPROVEN`） |

#### 5.4.3 指标元数据与 DDL / SQL 一致性

| 校验点 | 规则 | 后端对应诊断码 |
|---|---|---|
| 字段客观存在 | 2.2 `来源表`、`目标表`、可下钻维度（`db.table.column` 全限定）、下钻路径 `rootField/field` 必须能在 DDL `SchemaCatalog` 中解析到对应表/列 | `DESIGN_FIELD_NOT_FOUND` |
| 可下钻维度完整性 | 2.2 可下钻维度与 `@metric-drillable` 二选一至少有一个，且若都填写须一致；下钻路径同理 | `METRIC_DRILLABLE_MISSING`、`METRIC_METADATA_CONFLICT` |
| 时间字段存在性 | `@metric-time.field` 不能是分区列 `dt`；必须在来源表 DDL 中存在（多来源时逐个来源表校验） | `METRIC_TIME_FIELD_IS_PARTITION`、`METRIC_TIME_FIELD_NOT_FOUND` |
| 时间过滤约束 | `required_filter=true` 时，指标表达式或同作用域过滤条件必须包含该时间字段的非空/范围约束（如 `IS NOT NULL`、`>=/<`、`BETWEEN`、`=`），否则拒绝 | `METRIC_TIME_REQUIRED_FILTER_UNSATISFIED` |
| 时间/可下钻元数据冲突 | 2.2 文档与锚点内容不一致（可下钻、下钻路径等） | `METRIC_METADATA_CONFLICT` |
| 单位合法 | 2.2 单位必须非空且在 `metricUnits` 词表中；统计粒度、可加性、备注等治理字段也必填合法性校验 | `DESIGN_METRIC_MISSING`、`DESIGN_REMARK_REQUIRED` |
| 百分比缩放 | `unit=%` 的列形式指标表达式必须显式包含 `100.0 *`；组件形式生成的比率计算自动带 `100.0 *` | `METRIC_PERCENT_SCALE_MISSING` |
| 舍入精度一致 | 表达式 `ROUND(x, n)` 的小数位 `n` 必须等于 2.2 舍入精度（组件形式无显式 ROUND 时按组件契约/输出列规则校验） | `METRIC_ROUNDING_MISMATCH` |
| 比率可拆分 | 列形式指标表达式若含 `/`，必须可按顶层 `/` 拆分为分子/分母（可带 `ROUND` 与 `100.0 *`）；否则应改写成可拆分表达式或组件形式 | `METRIC_RATIO_SPLIT_UNRESOLVED` |
| 函数与表达式限制 | 指标表达式中的函数必须在函数目录中、确定性且参数个数匹配；禁止窗口/子查询/引用 CTE 聚合输出导致无法唯一展开 | `METRIC_EXPR_UNSUPPORTED` |
| 文档编码/别名治理 | 2.2 指标编码唯一、指标名归一冲突、别名冲突等 | `DESIGN_CODE_DUPLICATE`、`DESIGN_ALIAS_CONFLICT` |

#### 5.4.4 docs-agent 落地方式

1. **docs-agent preflight 本地补齐**（`contracts/src/design-doc-model` + `dsh-agent/src/core/design-doc-model/preflight.ts`）：
   - 在 `PreflightReferenceContext` 中传入/复用 tableMappings 层信息、DDL 表字段（若已有 `tableFields`）与指标形态信息（可读取当前 2.2/实现 SQL 锚点或由 `sql-rule-validation` 回执提供）；
   - 新增 issues：`metric-source-target-layer-invalid`、`metric-target-not-mapped`、`metric-component-source-mismatch`、`metric-component-missing`、`metric-unit-invalid`、`metric-rounding-invalid`、`metric-drillable-missing/conflict` 等，尽量映射后端码并给出定位（指标编码）；
   - 编辑器/文档保存/定稿时阻断 error；无 DDL/跨文件上下文时降级 warning 并明确“需 L2 语料预检确认”。
2. **docs-agent 定稿前调用 L2 预检**：
   - 在 `docs_designDoc`/文档定稿流程里组装工作区当前语料（docs + ddl + sql）调用 `sandbox_corpusPrecheck`（与 code-agent 同一后端接口），将 `METRIC_*` / `DESIGN_*` 错误映射回 2.2 对应指标行；
   - 现有 `sql-rule-validation.ts` 仍用于单 SQL 规则回执，但语料预检作为落盘/定稿前最终门禁，避免单 SQL 解析与语料回写规则不一致漏过问题。
3. **错误可修复提示**：
   - `METRIC_SOURCE_TABLE_MISMATCH` → 提示列形式检查表达式血缘源表，或组件形式把 2.2 来源表改为承载 DWS/ADS 表；
   - `METRIC_TARGET_NOT_MAPPED` → 提示目标表缺 `@metric`/`@metric-use` 显式绑定或未在 DDL/映射中声明；
   - `METRIC_TIME_FIELD_NOT_FOUND` → 提示时间字段应为来源表 DDL 字段且不能写 `dt`；
   - `METRIC_PERCENT_SCALE_MISSING` / `METRIC_ROUNDING_MISMATCH` → 给出 2.2 单位/舍入值要求。

---

## 6. 测试计划

### 6.1 staticLint 单测（`dsh-agent`）

对每条新增规则覆盖：
- 命中：典型失败 SQL（UNION、FULL OUTER JOIN、RIGHT JOIN、CROSS JOIN、标量子查询、派生表缺别名/嵌套、`SELECT *`、GROUP BY 1、缺 `dt` 过滤、quality `ENUM_VALID`、`add_months`、cleaning 挂在 `MAX()` 或简单列、`@metric` 位于 CTE 内、`@metric-use` 别名不匹配等）；
- 不误报：注释/字符串中出现关键字；合法的 CTE/派生表/LEFT JOIN ON dt/聚合表达式/组件指标、自定义函数未知 warning 不阻断；
- 行号准确性（`docLine`）。

### 6.2 后端预检单测（`dataforge-server`）

1. 对当前 `test_project` 修复版语料返回 `status=OK`、`errorCount=0`，统计值（36 指标等）正确；
2. 对故意构造的坏语料返回全量诊断（>5 条不截断），每条有 code/filePath/line；
3. **无副作用断言**：调用预检前后 DB 快照、审计、asset/snapshot 表行数不变；不创建 batch/草稿；
4. 与 upload 解析一致性测试：同一请求 `precheck` 与 `upload` 解析阶段的错误码集合一致；
5. 鉴权、空请求、超大请求限制测试。

### 6.3 Agent 集成测试

- 使用修复前的典型错误语料（`UNION` 多来源、`@metric` 引用 CTE 聚合、cloning/quality 非法类型、DWD 展开等价失败等）验证：
  - 写入/提交被 staticLint 或预检拦截；
  - 返回的诊断可被 agent 解析并触发修复；
- 对金标准 fixture 运行预检通过；
- VDS 提交门禁：缺少预检回执/预检失败时 `vds_commitCodeVersion` 按配置报错；预检通过且 binding hash 一致时放行。

### 6.4 docs-agent 指标契约校验测试

- 构造 2.2/DDL/SQL 不一致 fixture，验证 preflight / 语料预检均在文档定稿前报错：
  - 列形式指标 `sourceTable` 与表达式血缘主表不一致；
  - 组件形式指标 `sourceTable` 仍写 DWD 而不是承载 DWS/ADS；
  - 2.2 目标表属于 ods/dwd 层、不存在、或无语义显式 `@metric`/`@metric-use` 绑定；
  - 组件 `numerator/denominator` 缺失、不是目标表输出/DDL 列、或对应表达式为 `AVG`/窗口/纯列（非可加聚合）；
  - 可下钻维度/时间字段在 DDL 中不存在、时间字段写成 `dt`、`required_filter=true` 但表达式/过滤无时间约束；
  - 2.2 单位为 `%` 但表达式无 `100.0 *`、`ROUND` 小数位与 2.2 舍入不一致、比率含 `/` 不可顶层拆分；
  - 单位不在 `metricUnits` 词表、指标编码/名称/别名冲突、2.2 与 `@metric-drillable` 元数据冲突。

---

## 7. 落地顺序与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| Phase 1 | 扩展 `SandboxIssue`；在 `sandbox.ts` 实现 §3.2-§3.5 的确定性规则 + 函数白名单常量；补单测 | 规则单测全绿；现有 staticLint 测试不回归；错误带 code/docLine |
| Phase 2 | 后端抽取公共解析方法，新增 `/api/semspec/binding/corpus/precheck`；补无副作用/一致性测试 | 坏语料返回全量诊断；好语料 0 错误；DB 无写入；与 upload 解析一致 |
| Phase 3 | code-agent 接入 `sandbox_corpusPrecheck` 工具、结果压缩与修复提示；提交门禁加预检回执（可按配置灰度） | code-agent 在提交前能拦截本轮典型错误；修复循环可跑通；门禁按 hash 绑定校验 |
| Phase 4 | docs-agent preflight 补齐 2.2 指标契约设计侧校验（目标表层/存在性/单位/治理字段等）；docs-agent 文档定稿前调用 `sandbox_corpusPrecheck` 覆盖 sourceTable/目标物化/组件分子分母/DDL 字段/时间/舍入/百分比等跨文档+SQL 校验；与单 SQL 链路收敛 | docs-agent 修改 2.2/2.3/2.4 后不再产生回写阶段才发现的结构/语义错误；新增 6.4 用例全绿 |

验收底线：

- 任何后端 `DefaultSqlCorpusParser` 会报 `ERROR` 的规则，要么在 L1 有对应拦截，要么在 L2 预检中必然被拦截并结构化返回；
- 预检结果与真实回写解析结果一致；
- 预检绝不产生数据库/文件/审计副作用；
- 不误杀已通过的 `test_project` 与金标准 fixture。
